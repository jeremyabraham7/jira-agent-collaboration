'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { epicEnv, cr, fakeHost, tmpDir } = require('./helpers');
const { sessionStart } = require('./../hooks/session-start');
const { stop } = require('./../hooks/stop');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);
const quiet = (deps) => ({ ...deps, env: { ...deps.env, JAC_QUIET: '1' } });
const down = { request: async () => { throw new Error('network down'); } };

// SessionStart reads `next --for me --json` on the Epic board. alex (the
// caller) has two decisions waiting (TEAM-14, TEAM-20).
test('session-start prints counts and the re-read pointer', async () => {
  const codeHost = fakeHost([
    cr({ id: 41, title: 'TEAM-11 Address autocomplete', reviewers: [{ login: 'alex-r', state: 'requested' }] }),
    cr({ id: 60, title: 'TEAM-14 Provider notes', author: { login: 'alex-r' } }),
    cr({ id: 61, title: 'TEAM-20 Vendor', author: { login: 'alex-r' }, draft: true }),
  ]);
  const e = epicEnv({ codeHost, mutate: (seed) => { issue(seed, 'TEAM-12').assignee = 'acc-alex'; issue(seed, 'TEAM-13').assignee = 'acc-alex'; } });
  assert.equal(await sessionStart(e.deps), [
    'jac: 1 late, 3 waiting on you, 1 yours — jac next',
    'open pull requests: PR #60, PR #61 — re-read the task before you open, mark ready or merge (jac open-loops)',
  ].join('\n'));
  // No open change requests of the caller: the counts line alone.
  const plain = epicEnv();
  assert.equal(await sessionStart(plain.deps), 'jac: 0 late, 2 waiting on you, 0 yours — jac next');
  // GitLab says merge requests.
  const mr = epicEnv({ codeHost: fakeHost([cr({ provider: 'gitlab', host: 'gitlab.com', project: 'example/app', id: 12, title: 'TEAM-10 Form', author: { login: 'alex-r' } })], { provider: 'gitlab' }) });
  assert.match(await sessionStart(mr.deps), /\nopen merge requests: MR !12 — re-read the task/);
});

test('session-start makes no detail read; the next command does', async () => {
  const codeHost = fakeHost([
    cr({ id: 41, title: 'TEAM-11 Address autocomplete', reviewers: [{ login: 'alex-r', state: 'requested' }] }),
    cr({ id: 60, title: 'TEAM-14 Provider notes', author: { login: 'alex-r' } }),
  ]);
  const gets = [];
  const realGet = codeHost.get;
  codeHost.get = async (project, id, options) => { gets.push(id); return realGet(project, id, options); };
  const e = epicEnv({ codeHost });
  assert.equal(await sessionStart(e.deps), [
    'jac: 0 late, 3 waiting on you, 0 yours — jac next',
    'open pull requests: PR #60 — re-read the task before you open, mark ready or merge (jac open-loops)',
  ].join('\n'));
  assert.deepEqual(gets, []);
  assert.equal((await e.jac(['next'])).code, 0);
  assert.deepEqual(gets, [60, 41]);
});

test('session-start prints the Jira counts when the code host is unavailable or hangs', async () => {
  for (const codeHost of [fakeHost([], { unavailable: 'gh is not installed' }), fakeHost([], { hang: true })]) {
    assert.equal(await sessionStart(epicEnv({ codeHost }).deps), 'jac: 0 late, 2 waiting on you, 0 yours — jac next');
  }
});

test('session-start is silent without config, with JAC_QUIET, when all zero, and on errors', async () => {
  const e = epicEnv();
  assert.equal(await sessionStart({ ...e.deps, cwd: tmpDir('jac-noconfig-') }), null);
  assert.equal(await sessionStart(quiet(e.deps)), null);
  assert.equal(e.calls.length, 0, 'JAC_QUIET makes no requests');
  assert.equal(await sessionStart({ ...e.deps, transport: down }), null);
  const empty = epicEnv({ mutate: (seed) => { for (const i of seed.issues) delete i.assignee; } });
  assert.equal(await sessionStart(empty.deps), null);
});

test('session-start gives up after the timeout and stays silent', async () => {
  const e = epicEnv();
  const hang = { request: () => new Promise(() => {}) };
  const started = Date.now();
  assert.equal(await sessionStart({ ...e.deps, transport: hang }, { timeoutMs: 50 }), null);
  assert.ok(Date.now() - started < 2000);
});

// The Stop hook on the Epic board: the branch feat/launch-form maps to the
// Launch initiative; alex (acc-alex, login alex-r) is the caller. `counted`
// wraps the code host so a test can see every call it received.
function counted(codeHost) {
  const calls = [];
  for (const name of ['available', 'whoami', 'listOpen', 'listUpdatedSince', 'forBranch', 'get']) {
    const real = codeHost[name];
    codeHost[name] = (...args) => { calls.push([name, ...args]); return real(...args); };
  }
  return { codeHost, calls };
}

function hookEnv({ branch = 'feat/launch-form', crs = [], host = {}, ...opts } = {}) {
  const { codeHost, calls } = counted(fakeHost(crs, host));
  const e = epicEnv({ branch, codeHost, ...opts });
  return { ...e, hostCalls: calls };
}

const comment = (key, body) => (seed) => {
  const target = issue(seed, key);
  target.comments = target.comments || [];
  target.comments.push({ author: 'acc-sam', body, created: '2026-11-22T10:00:00.000Z' });
};
const lanes = (key, ref) => `jac link ${key} ${ref} --hand-to <person> | --notify <person> --note "..." | --hold "..."`;
// The words a POSIX shell makes of `line` (single quotes and plain words only).
const shellWords = (line) => [...line.matchAll(/'([^']*)'|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1] : m[2]));
const onBranch = (overrides) => cr({ sourceBranch: 'feat/launch-form', ...overrides });

test('stop reminds once per branch per day for a change request with no item key', async () => {
  const e = hookEnv({ crs: [onBranch({ id: 57, title: 'Checkout form' })] });
  assert.equal(await stop(e.deps), "jac: PR #57 isn't on the board — put <KEY> in its title, then: jac link <KEY> 'example/app#57'");
  assert.equal(await stop(e.deps), null, 'a second stop the same day is silent');
  assert.ok(fs.readdirSync(e.cacheDir).some((f) => /^jac-stop-[0-9a-f]+-2026-11-23$/.test(f)));
  const tomorrow = { ...e.deps, env: { ...e.deps.env, JAC_TODAY: '2026-11-24' } };
  assert.match(await stop(tomorrow), /^jac: PR #57 isn't on the board/);
});

test('stop is silent about the board when the title carries an item key, whatever comments say', async () => {
  // TEAM-11 is in review: on the board, no lane to pick. A comment calling it
  // missing changes nothing, and no comment is read.
  const keyed = hookEnv({ crs: [onBranch({ id: 57, title: 'TEAM-11 Address autocomplete' })], mutate: comment('TEAM-11', "PR #57 isn't on the board") });
  assert.equal(await stop(keyed.deps), null);
  assert.ok(!keyed.calls.some((c) => /\/comment/.test(c.path)), 'no comment is read');
  // A closed item still counts: its key is in the title.
  const closed = hookEnv({ crs: [onBranch({ id: 57, title: 'TEAM-16 Cart summary follow-up' })] });
  assert.equal(await stop(closed.deps), null);
  // A comment or description that mentions the change request puts nothing on the board.
  const mentioned = hookEnv({
    crs: [onBranch({ id: 57, title: 'Checkout form' })],
    mutate: (seed, config) => { comment('TEAM-10', 'PR #57 is up')(seed, config); issue(seed, 'TEAM-1').description = 'Tracked in PR #57'; },
  });
  assert.match(await stop(mentioned.deps), /^jac: PR #57 isn't on the board/);
  // A key of this Jira project that the board does not hold is not on the board.
  const unknown = hookEnv({ crs: [onBranch({ id: 57, title: 'TEAM-999 Checkout form' })] });
  assert.match(await stop(unknown.deps), /^jac: PR #57 isn't on the board/);
  // An Epic key or a step key is not an item key.
  const epic = hookEnv({ crs: [onBranch({ id: 57, title: 'TEAM-1 Checkout' }), onBranch({ id: 58, title: 'TEAM-18 Verify' })] });
  assert.equal(await stop(epic.deps), [
    "jac: PR #57 isn't on the board — put <KEY> in its title, then: jac link <KEY> 'example/app#57'",
    "jac: PR #58 isn't on the board — put <KEY> in its title, then: jac link <KEY> 'example/app#58'",
  ].join('\n'));
});

test('stop uses the current repository remote, not the configured default project', async () => {
  const e = hookEnv({
    remote: 'git@github.com:example/web.git',
    host: { project: 'example/web' },
    crs: [onBranch({ project: 'example/web', id: 57, title: 'Checkout form' }), onBranch({ id: 57, title: 'TEAM-11 In the default project' })],
    mutate: (seed, config) => { config.codeHost.projects.push('example/web'); },
  });
  assert.equal(await stop(e.deps), "jac: PR #57 isn't on the board — put <KEY> in its title, then: jac link <KEY> 'example/web#57'");
  assert.deepEqual(e.hostCalls.filter((c) => c[0] === 'forBranch'), [['forBranch', 'example/web', 'feat/launch-form']]);
});

test('stop says MR !12 on gitlab', async () => {
  const mr = cr({ provider: 'gitlab', host: 'gitlab.com', project: 'example/app', id: 12, title: 'Checkout form', sourceBranch: 'feat/launch-form' });
  const e = hookEnv({ remote: 'git@gitlab.com:example/app.git', host: { provider: 'gitlab' }, crs: [mr] });
  assert.equal(await stop(e.deps), "jac: MR !12 isn't on the board — put <KEY> in its title, then: jac link <KEY> 'example/app!12'");
});

test('stop suggests the lanes for an open change request whose item is still developing', async () => {
  const e = hookEnv({ crs: [onBranch({ id: 57, title: 'TEAM-10 Payment form' })] });
  assert.equal(await stop(e.deps),
    `jac: PR #57 is open for TEAM-10 — pick a lane: ${lanes('TEAM-10', "'example/app#57'")}`);
  // Two developing items: a lane line each.
  const two = hookEnv({ crs: [onBranch({ id: 57, title: 'TEAM-10 TEAM-12 Payment form and tax' })] });
  assert.equal(await stop(two.deps), [
    `jac: PR #57 is open for TEAM-10 — pick a lane: ${lanes('TEAM-10', "'example/app#57'")}`,
    `jac: PR #57 is open for TEAM-12 — pick a lane: ${lanes('TEAM-12', "'example/app#57'")}`,
  ].join('\n'));
  // A key on the board and one it does not hold: on the board, one lane line.
  const mixed = hookEnv({ crs: [onBranch({ id: 57, title: 'TEAM-10 TEAM-999 Payment form' })] });
  assert.equal(await stop(mixed.deps), `jac: PR #57 is open for TEAM-10 — pick a lane: ${lanes('TEAM-10', "'example/app#57'")}`);
  // A draft is not ready for a lane yet.
  const draft = hookEnv({ crs: [onBranch({ id: 57, title: 'TEAM-10 Payment form', draft: true })] });
  assert.equal(await stop(draft.deps), null);
});

test('stop points the verifier at done when the item\'s change request merged', async () => {
  const merged = cr({ id: 41, title: 'TEAM-11 Address autocomplete', state: 'merged', sourceBranch: 'feat/launch-address', updatedAt: '2026-11-22T09:00:00.000Z' });
  const mine = (seed) => { issue(seed, 'TEAM-18').assignee = 'acc-alex'; };
  const e = hookEnv({ crs: [merged], mutate: mine });
  assert.equal(await stop(e.deps), 'jac: TEAM-18 looks finished — jac done TEAM-18');
  // Someone else's Verify step, or a change request still open, says nothing.
  assert.equal(await stop(hookEnv({ crs: [merged] }).deps), null);
  assert.equal(await stop(hookEnv({ crs: [{ ...merged, state: 'open' }], mutate: mine }).deps), null);
  // The window is 14 days before the pinned clock (2026-11-23T12:00Z).
  const at = (updatedAt) => hookEnv({ crs: [{ ...merged, updatedAt }], mutate: mine }).deps;
  assert.equal(await stop(at('2026-11-09T12:00:00.000Z')), 'jac: TEAM-18 looks finished — jac done TEAM-18');
  assert.equal(await stop(at('2026-11-09T11:59:59.000Z')), null);
  // No open Verify step of the caller: the merged list is never read.
  const none = hookEnv({ crs: [merged] });
  await stop(none.deps);
  assert.ok(!none.hostCalls.some((c) => c[0] === 'listUpdatedSince'));
});

test('stop is silent for an unmapped branch, no config, JAC_QUIET, an unavailable or hanging code host, and errors', async () => {
  const crs = [onBranch({ id: 57, title: 'Checkout form' })];
  const unmapped = hookEnv({ branch: 'main', crs: [{ ...crs[0], sourceBranch: 'main' }] });
  assert.equal(await stop(unmapped.deps), null);
  assert.deepEqual(unmapped.calls, [], 'no Jira requests for an unmapped branch');
  assert.deepEqual(unmapped.hostCalls, [], 'no code-host calls for an unmapped branch');
  assert.equal(await stop(hookEnv({ branch: null, crs }).deps), null);
  const e = hookEnv({ crs });
  assert.equal(await stop({ ...e.deps, cwd: tmpDir('jac-noconfig-') }), null);
  assert.equal(await stop(quiet(e.deps)), null);
  assert.deepEqual(e.calls, [], 'JAC_QUIET makes no requests');
  assert.equal(await stop({ ...e.deps, transport: down }), null);
  assert.equal(await stop(hookEnv({ crs, host: { unavailable: 'gh is not installed' } }).deps), null);
  assert.equal(await stop(hookEnv({ crs, host: { hang: true } }).deps), null);
  const broken = hookEnv({ crs });
  broken.deps.codeHost.forBranch = async () => { throw new Error('boom'); };
  assert.equal(await stop(broken.deps), null);
  // A code host that never answers: silent within the bound.
  const hung = hookEnv({ crs });
  hung.deps.codeHost.available = () => new Promise(() => {});
  const started = Date.now();
  assert.equal(await stop(hung.deps, { timeoutMs: 50 }), null);
  assert.ok(Date.now() - started < 2000);
});

test('stop prints a lane command that link accepts as written, on GitHub and GitLab', async () => {
  const cases = [
    { crs: [onBranch({ id: 57, title: 'TEAM-10 Payment form' })] },
    {
      remote: 'git@gitlab.com:example/app.git', host: { provider: 'gitlab' },
      crs: [cr({ provider: 'gitlab', host: 'gitlab.com', id: 12, title: 'TEAM-10 Payment form', sourceBranch: 'feat/launch-form' })],
      mutate: (seed, config) => { config.codeHost.provider = 'gitlab'; },
    },
  ];
  for (const opts of cases) {
    const e = hookEnv(opts);
    const line = await stop(e.deps);
    const command = line.split('pick a lane: ')[1].split(' | ')[0].replace('<person>', 'sam');
    const argv = shellWords(command);
    assert.deepEqual(argv.slice(0, 2), ['jac', 'link']);
    // A second open change request on the branch: the ref still picks one.
    e.deps.codeHost = hookEnv({ crs: [...opts.crs, { ...opts.crs[0], id: 99, title: 'TEAM-10 More' }], host: opts.host }).deps.codeHost;
    const r = await e.jac([...argv.slice(1), '--dry-run']);
    assert.equal(r.code, 0, `${command}\n${r.stderr}`);
    assert.match(r.stdout, /DRY RUN/);
  }
});

test('a hanging Stop costs one bounded attempt, then the marker skips all work', async () => {
  const e = hookEnv({ crs: [onBranch({ id: 57, title: 'Checkout form' })] });
  e.deps.codeHost.available = () => new Promise(() => {});
  assert.equal(await stop(e.deps, { timeoutMs: 50 }), null);
  const requests = e.calls.length;
  const host = e.hostCalls.length;
  assert.equal(await stop(e.deps, { timeoutMs: 50 }), null);
  assert.equal(e.calls.length, requests, 'no Jira request on the next stop');
  assert.equal(e.hostCalls.length, host, 'no code-host call on the next stop');
});

test('a mapped branch with no code-host project is checked once, then skipped', async () => {
  const e = hookEnv({
    remote: null,
    crs: [onBranch({ id: 57, title: 'Checkout form' })],
    mutate: (seed, config) => { config.codeHost.projects = []; config.codeHost.defaultProject = null; },
  });
  e.deps.codeHost.resolveProject = async () => null;
  assert.equal(await stop(e.deps), null);
  assert.ok(!e.hostCalls.some((c) => c[0] === 'forBranch'));
  const requests = e.calls.length;
  const host = e.hostCalls.length;
  assert.equal(await stop(e.deps), null);
  assert.equal(e.calls.length, requests, 'no Jira request on the next stop');
  assert.equal(e.hostCalls.length, host, 'no code-host call on the next stop');
});

test('stop does no code-host work while the marker is fresh', async () => {
  // Nothing to say: the branch is marked checked for a while.
  const e = hookEnv({ crs: [onBranch({ id: 57, title: 'TEAM-11 Address autocomplete' })] });
  assert.equal(await stop(e.deps), null);
  const requests = e.calls.length;
  const host = e.hostCalls.length;
  assert.ok(requests > 0 && host > 0);
  assert.equal(await stop(e.deps), null);
  assert.equal(e.calls.length, requests, 'no Jira requests on the second stop');
  assert.equal(e.hostCalls.length, host, 'no code-host calls on the second stop');
  // After a reminder: nothing more that day, and no work either.
  const reminded = hookEnv({ crs: [onBranch({ id: 57, title: 'Checkout form' })] });
  assert.match(await stop(reminded.deps), /PR #57/);
  const after = [reminded.calls.length, reminded.hostCalls.length];
  assert.equal(await stop(reminded.deps), null);
  assert.deepEqual([reminded.calls.length, reminded.hostCalls.length], after);
});

test('the Stop hook prints its reminder as a systemMessage JSON object (shown to the user)', () => {
  const { hookOutput } = require('./../hooks/common');
  assert.equal(hookOutput('jac: PR #5 isn\'t on the board', { json: true }), '{"systemMessage":"jac: PR #5 isn\'t on the board"}\n');
  assert.equal(hookOutput('3 items due', {}), '3 items due\n');
  assert.equal(hookOutput(null, { json: true }), '');
});

test('hooks.json runs SessionStart on startup, resume and clear', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8'));
  assert.equal(hooks.hooks.SessionStart[0].matcher, 'startup|resume|clear');
});

test('hook scripts exit 0 and print nothing when run with no config', () => {
  for (const script of ['session-start.js', 'stop.js']) {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'hooks', script)], {
      cwd: tmpDir('jac-noconfig-'), input: '{}', encoding: 'utf8', env: { ...process.env, JAC_CACHE_DIR: tmpDir() },
    });
    assert.equal(r.status, 0, script);
    assert.equal(r.stdout, '');
  }
});

test('boundedBy resolves null on timeout with nothing else keeping the loop alive', async () => {
  const { boundedBy } = require('../hooks/common');
  assert.equal(await boundedBy(new Promise(() => {}), 20), null);
  assert.equal(await boundedBy(Promise.resolve('x'), 20), 'x');
  assert.equal(await boundedBy(Promise.reject(new Error('no')), 20), null);
});

test('both hooks stay silent, and send nothing, when codeHost.host names a host the user did not allow', async () => {
  const e = epicEnv({ branch: 'feat/launch-form', remote: 'git@work-alias:example/app.git' });
  delete e.deps.codeHost;
  e.deps.home = tmpDir('jac-home-');
  const file = path.join(e.cwd, '.jira-agent.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.codeHost = { provider: 'github', host: 'ghe.example.com', projects: ['example/app'], defaultProject: 'example/app' };
  fs.writeFileSync(file, JSON.stringify(config));
  e.deps.exec = (cmd, args, opts, cb) => {
    if (cmd === 'git' && args[0] === 'remote') return cb(null, 'git@work-alias:example/app.git\n', '');
    if (cmd === 'git') return cb(null, 'feat/launch-form\n', '');
    return cb(new Error(`no ${cmd} expected`));
  };
  assert.equal(await sessionStart(e.deps), null);
  assert.equal(await stop(e.deps), null);
  assert.deepEqual(e.calls, []);
});

test('the hook bound wins over the Jira request timeout', async () => {
  const { createRestTransport } = require('../lib/transport/rest');
  const e = epicEnv();
  const seen = [];
  const stalledFetch = (url, init) => new Promise((resolve, reject) => { seen.push(url); init.signal.addEventListener('abort', () => reject(init.signal.reason)); });
  const transport = createRestTransport({ site: 'x.atlassian.net', email: 'me@x.io', token: 't', fetch: stalledFetch });
  const started = Date.now();
  assert.equal(await sessionStart({ ...e.deps, transport }, { timeoutMs: 50 }), null);
  assert.ok(Date.now() - started < 2000);
  assert.equal(seen.length, 1);
});

test('when the reminded marker cannot be written, the checked marker stays, so the reminder does not repeat every turn', async () => {
  const e = hookEnv({ crs: [onBranch({ id: 57, title: 'Checkout form' })] });
  const realWrite = fs.writeFileSync;
  fs.writeFileSync = (file, ...rest) => {
    if (/jac-stop-[0-9a-f]+-2026-11-23$/.test(String(file))) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return realWrite(file, ...rest);
  };
  try {
    assert.match(await stop(e.deps), /PR #57/);
    assert.ok(fs.readdirSync(e.cacheDir).some((f) => /^jac-stop-ok-[0-9a-f]+$/.test(f)), 'the checked marker is kept');
    const after = [e.calls.length, e.hostCalls.length];
    assert.equal(await stop(e.deps), null);
    assert.deepEqual([e.calls.length, e.hostCalls.length], after, 'no work while the checked marker is fresh');
  } finally {
    fs.writeFileSync = realWrite;
  }
});

// With no branch pattern in any initiative, the Stop hook covers every branch
// but the repository's default one (origin/HEAD, else main and master). `git`
// answers rev-parse with `branch` (null: fails, 'HEAD': detached), symbolic-ref
// with `originHead` (null: fails), and the remote as epicEnv does.
function gitExec({ branch, originHead = null, fail = false }) {
  return (cmd, args, opts, cb) => {
    if (fail) return cb(new Error('git: not found'));
    if (args[0] === 'remote') return cb(null, args.length === 1 ? 'origin\n' : 'git@github.com:example/app.git\n', '');
    if (args[0] === 'config') return cb(new Error('no init.defaultBranch'));
    if (args[0] === 'symbolic-ref') return originHead ? cb(null, `${originHead}\n`, '') : cb(new Error('no origin/HEAD'));
    return branch ? cb(null, `${branch}\n`, '') : cb(new Error('not a git repository'));
  };
}
const noPatterns = (seed, config) => { for (const i of Object.values(config.initiatives)) i.branches = []; };
function patternlessEnv({ branch, originHead, fail, patterns = false }) {
  const e = hookEnv({ branch, crs: [cr({ id: 57, title: 'Checkout form', sourceBranch: branch || 'x' })], mutate: patterns ? undefined : noPatterns });
  e.deps.exec = gitExec({ branch, originHead, fail });
  return e;
}
const NOT_ON_BOARD = /^jac: PR #57 isn't on the board/;

test('stop with no branch patterns covers every branch except the default one', async () => {
  assert.match(await stop(patternlessEnv({ branch: 'feat/form', originHead: 'origin/main' }).deps), NOT_ON_BOARD);
  assert.match(await stop(patternlessEnv({ branch: 'fix/typo' }).deps), NOT_ON_BOARD, 'no origin/HEAD: still fires off main/master');
  const onDefault = patternlessEnv({ branch: 'main', originHead: 'origin/main' });
  assert.equal(await stop(onDefault.deps), null);
  assert.deepEqual(onDefault.calls, [], 'the default branch is settled locally');
  assert.deepEqual(onDefault.hostCalls, []);
  assert.equal(await stop(patternlessEnv({ branch: 'develop', originHead: 'origin/develop' }).deps), null);
  for (const branch of ['main', 'master']) assert.equal(await stop(patternlessEnv({ branch }).deps), null, `${branch} without origin/HEAD`);
  // With origin/HEAD naming develop, main is an ordinary branch.
  assert.match(await stop(patternlessEnv({ branch: 'main', originHead: 'origin/develop' }).deps), NOT_ON_BOARD);
});

test('stop with branch patterns covers only matching branches, as before', async () => {
  const other = patternlessEnv({ branch: 'feat/other', originHead: 'origin/main', patterns: true });
  assert.equal(await stop(other.deps), null);
  assert.deepEqual(other.hostCalls, []);
  assert.match(await stop(patternlessEnv({ branch: 'feat/launch-form', originHead: 'origin/main', patterns: true }).deps), NOT_ON_BOARD);
});

test('stop with no branch patterns stays silent on a detached HEAD and when git fails', async () => {
  for (const opts of [{ branch: 'HEAD' }, { branch: null }, { branch: 'feat/form', fail: true }]) {
    const e = patternlessEnv(opts);
    assert.equal(await stop(e.deps), null, JSON.stringify(opts));
    assert.deepEqual(e.calls, []);
  }
});

// The digest names the caller's own open pull/merge requests that name no
// board item, from data it already has (no extra request).
function digestEnv(titles) {
  const { codeHost, calls } = counted(fakeHost(titles.map((title, i) => cr({ id: 60 + i, title, author: { login: 'alex-r' } }))));
  const e = epicEnv({ codeHost });
  return { ...e, hostCalls: calls };
}

test('session-start says when your open pull requests name no board item, with no extra request', async () => {
  const keyed = digestEnv(['TEAM-14 Provider notes', 'TEAM-20 Vendor']);
  assert.equal(await sessionStart(keyed.deps), [
    'jac: 0 late, 2 waiting on you, 0 yours — jac next',
    'open pull requests: PR #60, PR #61 — re-read the task before you open, mark ready or merge (jac open-loops)',
  ].join('\n'));

  const loose = digestEnv(['TEAM-14 Provider notes', 'Tidy the README', 'Bump deps; rm -rf $(x)']);
  const out = await sessionStart(loose.deps);
  assert.equal(out, [
    'jac: 0 late, 2 waiting on you, 0 yours — jac next',
    'open pull requests: PR #60, PR #61, PR #62 — re-read the task before you open, mark ready or merge (jac open-loops)',
    "not on the board: PR #61, PR #62 — put <KEY> in each title, then: jac link <KEY> 'example/app#61'; jac link <KEY> 'example/app#62'",
  ].join('\n'));
  assert.ok(out.split('\n').length <= 3);
  // The same requests as the digest without the line.
  assert.equal(loose.calls.length, keyed.calls.length);
  assert.deepEqual(loose.hostCalls.map((c) => c[0]), keyed.hostCalls.map((c) => c[0]));
});

test('stop with no branch patterns finds the default branch of a single non-origin remote, or init.defaultBranch', async () => {
  const withGit = (branch, answers) => {
    const e = patternlessEnv({ branch });
    e.deps.exec = (cmd, args, opts, cb) => {
      const key = args.join(' ');
      if (key === 'rev-parse --abbrev-ref HEAD') return cb(null, `${branch}\n`, '');
      if (key === 'remote get-url origin') return cb(null, 'git@github.com:example/app.git\n', '');
      return Object.hasOwn(answers, key) ? cb(null, `${answers[key]}\n`, '') : cb(new Error(`fatal: ${key}`));
    };
    return e;
  };
  const upstream = { remote: 'upstream', 'symbolic-ref --short refs/remotes/upstream/HEAD': 'upstream/trunk' };
  assert.equal(await stop(withGit('trunk', upstream).deps), null);
  assert.match(await stop(withGit('main', upstream).deps), NOT_ON_BOARD);
  const configured = { 'config --get init.defaultBranch': 'stable' };
  assert.equal(await stop(withGit('stable', configured).deps), null);
  assert.match(await stop(withGit('main', configured).deps), NOT_ON_BOARD);
});
