'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeGh, board, commentTexts, issue, PR41 } = require('./pr-helpers');
const { driftReport } = require('../../lib/commands/drift');
const { createContext } = require('../../lib/cli/context');

const SUBTASK = { type: 'Sub-task', reporter: 'acc-alex', created: '2026-11-02T10:00:00.000Z', updated: '2026-11-20T10:00:00.000Z', comments: [], links: [], watchers: [] };

// The base board plus one trigger per drift group (see the comments).
function mutate(seed) {
  issue(seed, 'TEAM-9').duedate = '2026-11-20'; // overdue
  // TEAM-20 (Work through, no due, no With:) is undated and without With: as shipped.
  issue(seed, 'TEAM-8').comments.push({ author: 'acc-sam', body: 'Decided by Sam: ship it', created: '2026-11-22T10:00:00.000Z' });
  seed.issues.push({ ...SUBTASK, key: 'TEAM-27', summary: 'Need: Legal review of terms', labels: ['kind-need'], status: 'To Do', parent: 'TEAM-3', assignee: 'acc-sam', created: '2026-11-22T10:00:00.000Z', duedate: '2026-12-30' }); // far out
  seed.issues.push({ key: 'TEAM-28', type: 'Task', summary: 'Stray task', status: 'To Do', reporter: 'acc-alex', labels: [], created: '2026-11-02T10:00:00.000Z', updated: '2026-11-20T10:00:00.000Z', comments: [], links: [], watchers: [] });
  issue(seed, 'TEAM-10').comments.push({ author: 'acc-alex', body: 'Flagged by jac: blocked by TEAM-16', created: '2026-11-19T10:00:00.000Z' }); // stale flag
  issue(seed, 'TEAM-16').duedate = '2026-12-05'; // TEAM-15 (due 11-28) is due before its blocker
  issue(seed, 'TEAM-14').links.push({ type: 'Blocks', inward: 'TEAM-17' }); // blocker done, no ping
  issue(seed, 'TEAM-13').links.push({ type: 'Blocks', inward: 'TEAM-17' });
  issue(seed, 'TEAM-13').comments.push({ author: 'acc-alex', body: 'Unblocked: TEAM-17 (Dev: x) is done.', created: '2026-11-21T10:00:00.000Z' }); // pinged
}

const prs = [
  { ...PR41, repo: 'example/app' },
  { number: 99, title: 'Unrelated cleanup', url: 'https://github.com/example/app/pull/99', author: { login: 'sam-o' }, state: 'OPEN', headRefName: 'chore/x', body: '' },
  { number: 50, title: 'Old', url: 'https://github.com/example/app/pull/50', author: { login: 'sam-o' }, state: 'MERGED', mergedAt: '2026-10-01T10:00:00Z', headRefName: 'old', body: '' },
  { number: 60, title: 'Fresh merge', url: 'https://github.com/example/app/pull/60', author: { login: 'jo-l' }, state: 'MERGED', mergedAt: '2026-11-20T10:00:00Z', headRefName: 'fresh', body: '' },
  { number: 57, title: 'Named in TEAM-23 only', url: 'https://github.com/example/app/pull/57', author: { login: 'sam-o' }, state: 'OPEN', headRefName: 'p', body: '' },
];

const report = async (env) => {
  const ctx = await createContext(env.deps, {});
  return driftReport(ctx);
};
const keysOf = (lines) => lines.map((l) => l.split(' ')[0]).sort();

test('drift reports each group from the team-board fixture', async () => {
  const env = board({ gh: fakeGh({ list: prs }), mutate });
  const g = await report(env);
  assert.deepEqual(keysOf(g.overdue), ['TEAM-9']);
  assert.ok(keysOf(g.undated).includes('TEAM-20') && !keysOf(g.undated).includes('TEAM-9'));
  assert.deepEqual(keysOf(g['no-with']), ['TEAM-20']);
  assert.deepEqual(keysOf(g['decided-open']), ['TEAM-8']);
  assert.deepEqual(keysOf(g['far-out']), ['TEAM-27']);
  // #41 names TEAM-11, #57 is in TEAM-23's description, #50 merged too long ago; #60 and #99 match nothing.
  assert.deepEqual(g['prs-not-on-board'].map((l) => l.split(' ')[0]), ['example/app#99', 'example/app#60']);
  assert.deepEqual(g['developing-no-pr'], []);
  assert.deepEqual(keysOf(g['outside-epics']), ['TEAM-28']);
  assert.deepEqual(keysOf(g['stale-flags']), ['TEAM-10']);
  assert.deepEqual(keysOf(g['due-before-blocker']), ['TEAM-15']);
  assert.deepEqual(keysOf(g['never-pinged']), ['TEAM-14']);
  assert.deepEqual(keysOf(g['column-mismatch']), ['TEAM-4', 'TEAM-5']);
});

test('drift reports a focus in developing that no open PR names', async () => {
  const env = board({ gh: fakeGh({ list: [] }), mutate });
  const g = await report(env);
  assert.deepEqual(keysOf(g['developing-no-pr']), ['TEAM-3']);
});

test('drift skips PR checks with a warning when gh is unavailable', async () => {
  const env = board({ gh: fakeGh({ prs: null }), mutate });
  const r = await env.jac(['drift', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /PR checks skipped/);
  const g = JSON.parse(r.stdout);
  assert.deepEqual(g['prs-not-on-board'], []);
  assert.deepEqual(g['developing-no-pr'], []);
});

test('drift prints groups with counts, or says there is none', async () => {
  const env = board({ gh: fakeGh({ list: prs }), mutate });
  const r = await env.jac(['drift']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Overdue \(1\)\n {2}TEAM-9 /m);
  assert.match(r.stdout, /^Unblocked but never pinged \(1\)/m);
  const clean = board({ gh: fakeGh({ list: [] }), mutate: (seed) => { seed.issues = seed.issues.filter((i) => i.key === 'TEAM-1' || i.key === 'TEAM-2'); } });
  assert.equal((await clean.jac(['drift'])).stdout, 'No drift.\n');
});

test('a later edit or comment on a closed blocker does not make an earlier ping look stale', async () => {
  const touched = (seed) => {
    mutate(seed);
    // TEAM-17 closed 11-19 (before the 11-21 ping on TEAM-13) but was edited on 11-22.
    Object.assign(issue(seed, 'TEAM-17'), { updated: '2026-11-22T10:00:00.000Z', statuscategorychangedate: '2026-11-19T10:00:00.000Z' });
  };
  const g = await report(board({ gh: fakeGh({ list: prs }), mutate: touched }));
  assert.deepEqual(keysOf(g['never-pinged']), ['TEAM-14']);
});

test('items whose due date lives in a Due: line are dated like any other', async () => {
  const dueLine = (seed) => {
    mutate(seed);
    Object.assign(issue(seed, 'TEAM-20'), { description: 'Due: 2026-11-20\n\nTalk it through.' });
  };
  const g = await report(board({ gh: fakeGh({ list: prs }), mutate: dueLine }));
  assert.ok(!keysOf(g.undated).includes('TEAM-20'));
  assert.ok(keysOf(g.overdue).includes('TEAM-20'));
});

test('drift only reads; drift --fix pings missed unblocks and clears stale flags', async () => {
  const env = board({ gh: fakeGh({ list: prs }), mutate });
  const plain = await env.jac(['drift']);
  assert.equal(plain.code, 0, plain.stderr);
  assert.ok(!env.calls.some((c) => c.method !== 'GET' && !c.path.endsWith('/search/jql')), 'plain drift must not write');

  const r = await env.jac(['drift', '--fix']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-14'), ['Unblocked: TEAM-17 (Dev: Spike the payment sandbox) is done.']);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, false);
  assert.deepEqual(commentTexts(env, 'TEAM-10').slice(-1), ['Flag cleared by jac']);
  assert.deepEqual(commentTexts(env, 'TEAM-13'), ['Unblocked: TEAM-17 (Dev: x) is done.']);
  assert.match(r.stdout, /unblocked: pinged TEAM-14/);
  assert.match(r.stdout, /cleared stale flag on TEAM-10/);

  // A second run finds nothing left to fix.
  const again = await env.jac(['drift', '--fix']);
  assert.doesNotMatch(again.stdout, /never pinged|Flagged by jac|cleared stale/);
  assert.equal(commentTexts(env, 'TEAM-14').length, 1);
});

test('drift --json --fix keeps stdout valid JSON and reports the fixes on stderr', async () => {
  const env = board({ gh: fakeGh({ list: prs }), mutate });
  const r = await env.jac(['drift', '--json', '--fix']);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(JSON.parse(r.stdout)['never-pinged']);
  assert.match(r.stderr, /unblocked: pinged TEAM-14/);
  assert.match(r.stderr, /cleared stale flag on TEAM-10/);
});

test('drift --fix leaves a flag a person set by hand', async () => {
  const env = board({ gh: fakeGh({ list: prs }), mutate: (seed) => { mutate(seed); issue(seed, 'TEAM-9').flagged = true; } });
  const r = await env.jac(['drift', '--fix']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-9').flagged, true);
  assert.ok(!commentTexts(env, 'TEAM-9').some((t) => t.startsWith('Flag cleared by jac')));
  assert.doesNotMatch(r.stdout, /TEAM-9.*flagged, but nothing/);
});

test('drift --fix --dry-run applies neither the flag clear nor the ping', async () => {
  const env = board({ gh: fakeGh({ list: prs }), mutate });
  const r = await env.jac(['drift', '--fix', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, true);
  assert.deepEqual(commentTexts(env, 'TEAM-14'), []);
  assert.match(r.stdout, /DRY RUN PUT .*TEAM-10/);
  assert.match(r.stdout, /DRY RUN POST .*TEAM-14\/comment/);
  assert.ok(!env.calls.some((c) => c.method !== 'GET' && !c.path.endsWith('/search/jql')));
});

test('drift keeps open PRs that have been quiet, and skips PR groups when gh fails mid-run', async () => {
  const seen = [];
  const quiet = { number: 70, title: 'TEAM-3 quiet work', url: 'https://github.com/example/app/pull/70', author: { login: 'sam-o' }, headRefName: 'q', body: '' };
  const { createGithub } = require('../../lib/github');
  const gh = createGithub({
    exec: async (cmd, args) => {
      seen.push(args);
      if (args[0] === 'auth') return 'ok';
      return JSON.stringify(args.includes('--search') ? [] : [quiet]); // the recent search misses it
    },
  });
  const g = await report(board({ gh, mutate }));
  assert.deepEqual(g['developing-no-pr'], []);
  assert.ok(seen.some((a) => a.includes('open')) && seen.some((a) => a.includes('--search')));

  const broken = createGithub({ exec: async (cmd, args) => (args[0] === 'auth' ? 'ok' : 'not json') });
  const env = board({ gh: broken, mutate });
  const r = await env.jac(['drift', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /could not read PRs/);
  assert.deepEqual(JSON.parse(r.stdout)['developing-no-pr'], []);

  const full = createGithub({ exec: async (cmd, args) => (args[0] === 'auth' ? 'ok' : JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ number: 200 + i, title: 'x', state: 'OPEN' })))) });
  const warned = await board({ gh: full, mutate }).jac(['drift', '--json']);
  assert.match(warned.stderr, /may be truncated/);
});
