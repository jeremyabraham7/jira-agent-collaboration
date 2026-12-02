'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { boardEnv, tmpDir } = require('./helpers');
const { sessionStart } = require('./../hooks/session-start');
const { stop } = require('./../hooks/stop');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);
const comment = (key, body) => (seed) => {
  issue(seed, key).comments.push({ author: 'acc-sam', body, created: '2026-11-22T10:00:00.000Z' });
};

// A board env whose fake execFile answers git (the branch) and gh (auth, and
// `pr list --head` from `prs`).
function hookEnv({ branch = 'feat/launch-checkout', prs = [], ghCalls, ...opts } = {}) {
  const e = boardEnv({ branch, ...opts });
  const git = e.deps.exec;
  e.deps.exec = (cmd, args, o, cb) => {
    if (cmd === 'gh') {
      if (ghCalls) ghCalls.push(args);
      return cb(null, args[0] === 'auth' ? 'ok' : JSON.stringify(prs), '');
    }
    return git(cmd, args, o, cb);
  };
  return e;
}

const quiet = (deps) => ({ ...deps, env: { ...deps.env, JAC_QUIET: '1' } });
const down = { request: async () => { throw new Error('network down'); } };

test('session-start prints one line from next --json', async () => {
  const e = hookEnv({ mutate: (seed) => { issue(seed, 'TEAM-13').duedate = '2026-11-20'; } });
  const line = await sessionStart(e.deps);
  // alex: 5 assigned (TEAM-13 overdue), 2 reviews, nothing blocking others
  assert.equal(line, 'jac: 5 items on you (1 overdue), 2 reviews waiting, 0 blocking others — run: jac next --for me');
});

test('session-start is silent without config, with JAC_QUIET, when all zero, and on errors', async () => {
  const e = hookEnv();
  assert.equal(await sessionStart({ ...e.deps, cwd: tmpDir('jac-noconfig-') }), null);
  assert.equal(await sessionStart(quiet(e.deps)), null);
  assert.equal(e.calls.length, 0, 'JAC_QUIET makes no requests');
  assert.equal(await sessionStart({ ...e.deps, transport: down }), null);
  const empty = hookEnv({ mutate: (seed) => { for (const i of seed.issues) i.assignee = null; } });
  assert.equal(await sessionStart(empty.deps), null);
});

test('session-start gives up after the timeout and stays silent', async () => {
  const e = hookEnv();
  const hang = { request: () => new Promise(() => {}) };
  const started = Date.now();
  assert.equal(await sessionStart({ ...e.deps, transport: hang }, { timeoutMs: 50 }), null);
  assert.ok(Date.now() - started < 2000);
});

const pr = { number: 57, title: 'Checkout form', url: 'https://github.com/example/app/pull/57' };

test('stop reminds once per branch per day for a PR not on the board', async () => {
  const ghCalls = [];
  const e = hookEnv({ prs: [pr], ghCalls });
  assert.equal(await stop(e.deps), "jac: PR #57 isn't on the board — jac link-pr <focus> --pr 57 --item <key> --hand-to <person>");
  assert.deepEqual(ghCalls.find((a) => a[0] === 'pr'),
    ['pr', 'list', '--repo', 'example/app', '--head', 'feat/launch-checkout', '--state', 'open', '--json', 'number,title,url']);
  assert.equal(await stop(e.deps), null, 'a second stop the same day is silent');
  assert.ok(fs.readdirSync(e.cacheDir).some((f) => /^jac-stop-[0-9a-f]+-2026-11-23$/.test(f)));
  const tomorrow = { ...e.deps, env: { ...e.deps.env, JAC_TODAY: '2026-11-24' } };
  assert.match(await stop(tomorrow), /PR #57/);
});

test('stop is silent when the PR is on the board (comment or description, number or URL)', async () => {
  const cases = [
    comment('TEAM-11', 'PR #57 is up'),
    comment('TEAM-12', `see ${pr.url}`),
    (seed) => { issue(seed, 'TEAM-3').description = 'Tracked in PR #57'; },
  ];
  for (const mutate of cases) {
    assert.equal(await stop(hookEnv({ prs: [pr], mutate }).deps), null);
  }
});

test('stop finds a PR mentioned only in a focus comment', async () => {
  const e = hookEnv({ prs: [pr], mutate: comment('TEAM-3', 'Linked PR #57 to the focus') });
  assert.equal(await stop(e.deps), null);
});

test('stop skips all network work while the on-board check is fresh', async () => {
  const ghCalls = [];
  const e = hookEnv({ prs: [pr], ghCalls, mutate: comment('TEAM-11', 'PR #57 is up') });
  assert.equal(await stop(e.deps), null);
  const requests = e.calls.length;
  const gh = ghCalls.length;
  assert.ok(requests > 0 && gh > 0);
  assert.equal(await stop(e.deps), null);
  assert.equal(e.calls.length, requests, 'no Jira requests on the second stop');
  assert.equal(ghCalls.length, gh, 'no gh calls on the second stop');
});

test('stop survives one failed comment read', async () => {
  const e = hookEnv({ prs: [pr], mutate: comment('TEAM-12', 'PR #57 is up') });
  const real = e.deps.transport.request;
  e.deps.transport = { ...e.deps.transport, request: (req) => (/TEAM-11\/comment/.test(JSON.stringify(req)) ? Promise.reject(new Error('boom')) : real(req)) };
  assert.equal(await stop(e.deps), null);
});

test('stop does not mistake PR #57 for PR #5', async () => {
  const five = { number: 5, title: 't', url: 'https://github.com/example/app/pull/5' };
  const e = hookEnv({ prs: [five], mutate: comment('TEAM-11', 'PR #57 is up') });
  assert.match(await stop(e.deps), /^jac: PR #5 /);
});

test('stop is silent for an unmapped branch, no PR, no git branch, no config, JAC_QUIET and errors', async () => {
  assert.equal(await stop(hookEnv({ branch: 'main', prs: [pr] }).deps), null);
  assert.equal(await stop(hookEnv({ prs: [] }).deps), null);
  assert.equal(await stop(hookEnv({ branch: null, prs: [pr] }).deps), null);
  const e = hookEnv({ prs: [pr] });
  assert.equal(await stop({ ...e.deps, cwd: tmpDir('jac-noconfig-') }), null);
  assert.equal(await stop(quiet(e.deps)), null);
  assert.equal(await stop({ ...e.deps, transport: down }), null);
  const ghDown = hookEnv({ prs: [pr] });
  const git = ghDown.deps.exec;
  ghDown.deps.exec = (cmd, args, o, cb) => (cmd === 'gh' ? cb(Object.assign(new Error('x'), { code: 'ENOENT' })) : git(cmd, args, o, cb));
  assert.equal(await stop(ghDown.deps), null);
});

test('stop does no network work on a branch that maps to no initiative', async () => {
  const ghCalls = [];
  const e = hookEnv({ branch: 'main', prs: [pr], ghCalls });
  assert.equal(await stop(e.deps), null);
  assert.deepEqual(e.calls, [], 'no Jira requests');
  assert.deepEqual(ghCalls, [], 'no gh calls');
});

test('stop with no open PR marks the branch checked, so the next turns skip gh', async () => {
  const ghCalls = [];
  const e = hookEnv({ prs: [], ghCalls });
  assert.equal(await stop(e.deps), null);
  const gh = ghCalls.length;
  assert.ok(gh > 0);
  assert.equal(await stop(e.deps), null);
  assert.equal(ghCalls.length, gh, 'no gh calls on the second stop');
});

test('the Stop hook prints its reminder as a systemMessage JSON object (shown to the user)', () => {
  const { hookOutput } = require('./../hooks/common');
  assert.equal(hookOutput('jac: PR #5 isn\'t on the board', { json: true }), '{"systemMessage":"jac: PR #5 isn\'t on the board"}\n');
  assert.equal(hookOutput('3 items due', {}), '3 items due\n');
  assert.equal(hookOutput(null, { json: true }), '');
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
