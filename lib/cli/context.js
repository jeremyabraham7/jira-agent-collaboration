'use strict';
// Builds the object every command works through: config, the Jira API layer
// over the right transport, the caller, injectable today/now, output helpers,
// the snapshot (old model), the board (Jira-native model), and the code host.

const os = require('node:os');
const { loadConfig } = require('../config');
const { loadCredentials, assertSameSite } = require('../credentials');
const { createRestTransport } = require('../transport/rest');
const { withDryRun, isReadRequest } = require('../transport/dry-run');
const { staleness } = require('../version');
const { RefusalError } = require('../errors');
const { createJira } = require('../jira/api');
const { createGithub } = require('../github');
const { promisedExec } = require('../exec');
const { loadSnapshot, invalidateSnapshot } = require('../model/snapshot');
const { loadBoard, invalidateBoard } = require('../model/board');
const { createCodeHost, codeProjectFor } = require('../codehost');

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
        const refusal = new RefusalError(said, { override: 'allow-stale', hint: 'update the jira-agent-collaboration plugin' });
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

// createContext(deps, flags) -> ctx. deps = { env, cwd, stdout, stderr, fetch,
// exec, transport?, cacheDir?, home?, gh?, codeHost? }. A given deps.transport
// replaces the REST transport and skips credential loading (tests, embedding);
// a given deps.codeHost replaces the one built from config and the origin remote.
async function createContext(deps, flags = {}) {
  const env = deps.env || {};
  const out = (line) => { deps.stdout.write(`${line}\n`); };
  const warn = (line) => { deps.stderr.write(`warning: ${line}\n`); };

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
  if (dryRun) transport = withDryRun(transport, { print: out });

  const cacheDir = deps.cacheDir || env.JAC_CACHE_DIR || os.tmpdir();
  const now = env.JAC_NOW ? new Date(env.JAC_NOW) : new Date();
  const jira = createJira(transport, config, { warn, cacheDir, now });
  const me = await jira.myself();

  const run = promisedExec(deps.exec, deps.cwd);
  const codeHost = deps.codeHost
    || createCodeHost({ config, exec: run, remoteUrl: await originUrl(run) });
  let codeProject = null;

  let memo = null;
  let boardMemo = null;
  const ctx = {
    config,
    jira,
    gh: deps.gh || createGithub({ exec: run }),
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
    dryRun,
    flags,
    cacheDir,
    branch: await currentBranch(deps.exec, deps.cwd),
    // One load per process; --fresh (flag or argument) bypasses the disk cache.
    async snapshot({ fresh } = {}) {
      const wantFresh = fresh === undefined ? Boolean(flags.fresh) : fresh;
      if (memo && !wantFresh) return memo;
      memo = await loadSnapshot(ctx, { fresh: wantFresh });
      return memo;
    },
    // The Epic board (lib/model/board), with the same memo and --fresh rules.
    async board({ fresh } = {}) {
      const wantFresh = fresh === undefined ? Boolean(flags.fresh) : fresh;
      if (boardMemo && !wantFresh) return boardMemo;
      boardMemo = await loadBoard(ctx, { fresh: wantFresh });
      return boardMemo;
    },
    // Called after a real write. A dry run changed nothing, so the cache stays.
    invalidate() {
      if (dryRun) return;
      memo = null;
      boardMemo = null;
      invalidateSnapshot(config, { cacheDir });
      invalidateBoard(config, { cacheDir });
    },
  };
  return ctx;
}

module.exports = { createContext, currentBranch, localDate };
