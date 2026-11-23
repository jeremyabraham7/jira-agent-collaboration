'use strict';
// Builds the object every command works through: config, the Jira API layer
// over the right transport, the caller, injectable today/now, output helpers,
// and the snapshot.

const os = require('node:os');
const { loadConfig } = require('../config');
const { loadCredentials, assertSameSite } = require('../credentials');
const { createRestTransport } = require('../transport/rest');
const { withDryRun } = require('../transport/dry-run');
const { createJira } = require('../jira/api');
const { createGithub } = require('../github');
const { loadSnapshot, invalidateSnapshot } = require('../model/snapshot');

function localDate(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// The current git branch via deps.exec (child_process.execFile style); null
// when git fails, the directory is not a repository, or HEAD is detached.
function currentBranch(exec, cwd) {
  if (typeof exec !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }, (err, stdout) => {
        const branch = err ? '' : String(stdout || '').trim();
        resolve(branch && branch !== 'HEAD' ? branch : null);
      });
    } catch {
      resolve(null);
    }
  });
}

// deps.exec is child_process.execFile style; the GitHub wrapper wants
// exec(cmd, args) -> Promise<stdout>. gh JSON with PR bodies overflows
// execFile's 1 MB default buffer, so allow 10 MB.
const MAX_BUFFER = 10 * 1024 * 1024;

function promisedExec(exec, cwd) {
  if (typeof exec !== 'function') return null;
  return (cmd, args) => new Promise((resolve, reject) => {
    exec(cmd, args, { cwd, maxBuffer: MAX_BUFFER }, (err, stdout) => (err ? reject(err) : resolve(String(stdout || ''))));
  });
}

// createContext(deps, flags) -> ctx. deps = { env, cwd, stdout, stderr, fetch,
// exec, transport?, cacheDir?, home?, gh? }. A given deps.transport replaces the
// REST transport and skips credential loading (tests, embedding).
async function createContext(deps, flags = {}) {
  const env = deps.env || {};
  const out = (line) => { deps.stdout.write(`${line}\n`); };
  const warn = (line) => { deps.stderr.write(`warning: ${line}\n`); };

  const { config } = loadConfig({ cwd: deps.cwd });

  let transport = deps.transport;
  if (!transport) {
    const credentials = loadCredentials({ env, home: deps.home || os.homedir() });
    assertSameSite(config.site, credentials);
    for (const w of credentials.warnings) warn(w);
    transport = createRestTransport({ site: credentials.site, email: credentials.email, token: credentials.token, fetch: deps.fetch });
  }
  const dryRun = Boolean(flags['dry-run']);
  if (dryRun) transport = withDryRun(transport, { print: out });

  const jira = createJira(transport, config, { warn });
  const me = await jira.myself();
  const cacheDir = deps.cacheDir || env.JAC_CACHE_DIR || os.tmpdir();
  const now = env.JAC_NOW ? new Date(env.JAC_NOW) : new Date();

  let memo = null;
  const ctx = {
    config,
    jira,
    gh: deps.gh || createGithub({ exec: promisedExec(deps.exec, deps.cwd) }),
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
    // Called after a real write. A dry run changed nothing, so the cache stays.
    invalidate() {
      if (dryRun) return;
      memo = null;
      invalidateSnapshot(config, { cacheDir });
    },
  };
  return ctx;
}

module.exports = { createContext, currentBranch, localDate };
