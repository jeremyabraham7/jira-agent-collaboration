'use strict';
// Builds the object every command works through: config, the Jira API layer
// over the right transport, the caller, injectable today/now, output helpers,
// the board (Jira-native model), and the code host.

const os = require('node:os');
const { loadConfig } = require('../config');
const { loadCredentials, userCodeHosts, assertSameSite } = require('../credentials');
const { createRestTransport } = require('../transport/rest');
const { withDryRun, isReadRequest } = require('../transport/dry-run');
const { staleness } = require('../version');
const { RefusalError } = require('../errors');
const { createJira } = require('../jira/api');
const { promisedExec } = require('../exec');
const { loadBoard, invalidateBoard } = require('../model/board');
const { createCodeHost, codeProjectFor } = require('../codehost');
const { parseRemote } = require('../codehost/core');

function localDate(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// The current git branch via deps.exec (child_process.execFile style); null
// when git fails, the directory is not a repository, or HEAD is detached.
async function currentBranch(exec, cwd) {
  const run = promisedExec(exec, cwd);
  if (!run) return null;
  try {
    const branch = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    return branch && branch !== 'HEAD' ? branch : null;
  } catch {
    return null;
  }
}

// The repository's default branch names, read locally (no network), first
// answer wins: the branch origin/HEAD points at; else, with exactly one
// remote, that remote's HEAD; else git config init.defaultBranch; else
// ["main", "master"]. Never throws. Left: a repository whose remote HEAD is
// not recorded and whose default is none of these (README, "Hooks").
async function defaultBranches(exec, cwd) {
  const run = promisedExec(exec, cwd);
  const git = async (args) => {
    if (!run) return '';
    try { return (await run('git', args)).trim(); } catch { return ''; }
  };
  const headOf = async (remote) => {
    const ref = await git(['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`]);
    return ref.startsWith(`${remote}/`) && ref.length > remote.length + 1 ? ref.slice(remote.length + 1) : '';
  };
  const origin = await headOf('origin');
  if (origin) return [origin];
  const remotes = (await git(['remote'])).split('\n').map((r) => r.trim()).filter(Boolean);
  if (remotes.length === 1 && remotes[0] !== 'origin') {
    const only = await headOf(remotes[0]);
    if (only) return [only];
  }
  const configured = await git(['config', '--get', 'init.defaultBranch']);
  if (configured) return [configured];
  return ['main', 'master'];
}

// The origin remote's URL via deps.exec; null when git fails or there is none.
async function originUrl(run) {
  if (!run) return null;
  try {
    return (await run('git', ['remote', 'get-url', 'origin'])).trim() || null;
  } catch {
    return null;
  }
}

// The stale-copy guard (spec: tool.minVersion). Wraps the real transport, so it
// sits under --dry-run: a dry run still prints its writes and sends nothing.
// Any request isReadRequest does not call a read is refused before it is sent,
// which is before a command's first write, so a refused command wrote nothing.
// Reads pass with one warning per context (one per jac process). The refusal
// carries `stale: true`.
function withStaleGuard(transport, { have, want }, warn) {
  const said = `this jac is ${have}; this repository needs ${want} or newer`;
  let warned = false;
  return {
    async request(method, path, opts) {
      if (!isReadRequest(method, path)) {
        const refusal = new RefusalError(said, { override: 'allow-stale', hint: 'update the jira-agent-collaboration plugin: claude plugin update jira-agent-collaboration@jira-agent-collaboration, then /reload-plugins' });
        // Marked so a per-item catch around a write rethrows it (once one
        // write is refused, every later one is too) instead of recording it.
        refusal.stale = true;
        throw refusal;
      }
      if (!warned) {
        warned = true;
        warn(`${said}; writes are refused until you update the jira-agent-collaboration plugin (or pass --allow-stale)`);
      }
      return transport.request(method, path, opts);
    },
  };
}

// How the markdown jac writes links a change request reference (lib/adf.js
// `linkRef`): the token must use this host's noun (`PR` on GitHub, `MR` on
// GitLab) when it has one and this host's sigil (`#` on GitHub, `!` on GitLab),
// and codeHost.parseRef must accept it; the link is the ref's URL. A bare
// `!12` links on GitLab; a bare `#12` never links (ordinary prose, and an
// issue on GitLab), only `PR #12` or `owner/repo#12` does. A number alone links
// to `defaultProject`, so with none only project-qualified references link.
// No code host configured: undefined (no linker), so the text stays plain.
// parseRef and urlFor need no CLI, so an unavailable host still links.
function refLinker(codeHost, defaultProject) {
  if (!codeHost || !codeHost.provider || typeof codeHost.parseRef !== 'function') return undefined;
  const noun = codeHost.noun && codeHost.noun.short;
  const sigil = codeHost.provider === 'gitlab' ? '!' : '#';
  return (token) => {
    const named = /^(PR|MR) (.+)$/.exec(token);
    if (named && named[1] !== noun) return null;
    const ref = named ? named[2] : token;
    const at = ref.search(/[#!]\d+$/);
    if (at < 0 || ref[at] !== sigil) return null;
    if (at === 0 && sigil === '#' && !named) return null;
    const parsed = codeHost.parseRef(ref, { defaultProject: defaultProject || undefined });
    return parsed ? parsed.url : null;
  };
}

// Where jac keeps its caches and hook markers: deps.cacheDir, JAC_CACHE_DIR,
// else the OS temp directory.
const cacheDirOf = (deps) => deps.cacheDir || (deps.env || {}).JAC_CACHE_DIR || os.tmpdir();

// createContext(deps, flags) -> ctx. deps = { env, cwd, stdout, stderr, fetch,
// exec, transport?, cacheDir?, home?, codeHost? }. A given deps.transport
// replaces the REST transport and skips credential loading (tests, embedding);
// a given deps.codeHost replaces the one built from config and the origin remote.
async function createContext(deps, flags = {}) {
  const env = deps.env || {};
  const out = (line) => { deps.stdout.write(`${line}\n`); };
  const warn = (line) => { deps.stderr.write(`warning: ${line}\n`); };
  // A nudge (lib/nudges.js): advice that never blocks the command.
  const advise = (line) => { deps.stderr.write(`advice: ${line}\n`); };

  const { config } = loadConfig({ cwd: deps.cwd });
  // Checked before any request, so a malformed tool.minVersion sends nothing.
  const stale = staleness(config);

  let transport = deps.transport;
  if (!transport) {
    const credentials = loadCredentials({ env, home: deps.home || os.homedir() });
    assertSameSite(config.site, credentials);
    for (const w of credentials.warnings) warn(w);
    transport = createRestTransport({ site: credentials.site, baseUrl: credentials.baseUrl, email: credentials.email, token: credentials.token, fetch: deps.fetch });
  }
  if (stale.stale && !flags['allow-stale']) transport = withStaleGuard(transport, stale, warn);
  const dryRun = Boolean(flags['dry-run']);
  // Under --json, stdout holds only the JSON: the printed writes go to stderr.
  // deps.dryRunWrites (set by the dispatcher, lib/cli/main.js) counts the
  // writes held back, for its closing `dry run: nothing was written` line.
  const printWrite = flags.json ? (line) => { deps.stderr.write(`${line}\n`); } : out;
  const onWrite = () => { if (deps.dryRunWrites) deps.dryRunWrites.count += 1; };
  if (dryRun) transport = withDryRun(transport, { print: printWrite, onWrite });

  const cacheDir = cacheDirOf(deps);
  const now = env.JAC_NOW ? new Date(env.JAC_NOW) : new Date();

  const run = promisedExec(deps.exec, deps.cwd);
  const remoteUrl = await originUrl(run);
  // Built before the first request, so a codeHost.host the user did not allow
  // (lib/codehost/index.js) fails the command with nothing sent.
  const allowedHosts = () => userCodeHosts({ env, home: deps.home || os.homedir() });
  const codeHost = deps.codeHost || createCodeHost({ config, exec: run, remoteUrl, allowedHosts });
  // The same project codeProject() resolves for the real adapters (their
  // resolveProject parses this remote), read without another git call.
  const remote = parseRemote(remoteUrl);
  const linkRef = refLinker(codeHost, codeProjectFor(config.codeHost, remote && remote.project));
  let codeProject = null;

  const jira = createJira(transport, config, { warn, cacheDir, now, linkRef });
  const me = await jira.myself();

  let boardMemo = null;
  const ctx = {
    config,
    jira,
    codeHost,
    // The project commands work in (lib/codehost codeProjectFor), resolved once.
    codeProject() {
      if (!codeProject) {
        codeProject = (async () => {
          let remote = null;
          try {
            remote = await codeHost.resolveProject(deps.cwd);
          } catch {
            remote = null;
          }
          return codeProjectFor(config.codeHost, remote && remote.project);
        })();
      }
      return codeProject;
    },
    me: { accountId: me.accountId, displayName: me.displayName },
    today: env.JAC_TODAY || localDate(now),
    now,
    out,
    warn,
    advise,
    dryRun,
    flags,
    cacheDir,
    branch: await currentBranch(deps.exec, deps.cwd),
    // The Epic board (lib/model/board): one load per process; --fresh (flag or
    // argument) bypasses the disk cache.
    async board({ fresh } = {}) {
      const wantFresh = fresh === undefined ? Boolean(flags.fresh) : fresh;
      if (boardMemo && !wantFresh) return boardMemo;
      boardMemo = await loadBoard(ctx, { fresh: wantFresh });
      return boardMemo;
    },
    // Called after a real write. A dry run changed nothing, so the cache stays.
    invalidate() {
      if (dryRun) return;
      boardMemo = null;
      invalidateBoard(config, { cacheDir });
    },
  };
  return ctx;
}

module.exports = { createContext, cacheDirOf, currentBranch, defaultBranches, localDate, refLinker };
