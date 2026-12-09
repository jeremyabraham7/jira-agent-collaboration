'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { epicEnv, cr, fakeHost, writes, commentTexts, failOnce } = require('../helpers');
const { createContext } = require('../../lib/cli/context');
const { driftReport, TITLES } = require('../../lib/commands/drift');
const { JacError } = require('../../lib/errors');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);
const keys = (group) => group.map((e) => e.key);
const JAC_FLAG = { 'jac.flag': { by: 'acc-alex', at: '2026-11-19T10:00:00.000Z' } };
const remoteLinksOf = (env, key) => env.state.issueByKey(key).remoteLinks;
const propertyOf = (env, key) => (env.state.issueByKey(key).properties || {})['jac.flag'];
const shortWrites = (env) => writes(env).map((c) => `${c.method} ${c.path.replace('/rest/api/3', '')}`);

async function report(env, options) {
  const ctx = await createContext(env.deps, {});
  return driftReport(ctx, options);
}

// Seeds an extra issue (TEAM-23 is the next free key).
const addIssue = (seed, fields) => seed.issues.push({
  type: 'Story', status: 'To Do', reporter: 'acc-alex', labels: [],
  created: '2026-11-02T10:00:00.000Z', updated: '2026-11-20T10:00:00.000Z', ...fields,
});

// TEAM-10 waits on example/app#<id> for each id (jac waits), flagged for them.
const waitLink = (id, title = 'API change') => ({
  globalId: `jac-wait:https://github.com/example/app/pull/${id}`,
  relationship: 'waits on',
  object: { url: `https://github.com/example/app/pull/${id}`, title: `PR #${id}: ${title}` },
});
const waitingOn = (ids, { jacFlag = true } = {}) => (seed) => {
  const ten = issue(seed, 'TEAM-10');
  ten.remoteLinks = ids.map((id) => waitLink(id));
  ten.flagged = true;
  if (jacFlag) ten.properties = { ...JAC_FLAG };
};

// ---- Jira groups -------------------------------------------------------------

test('late and undated come from standing (dates mode, then sprint mode)', async () => {
  const env = epicEnv();
  const { groups } = await report(env);
  assert.deepEqual(keys(groups.late), ['TEAM-13']);
  assert.deepEqual(keys(groups.undated), ['TEAM-10', 'TEAM-12', 'TEAM-21', 'TEAM-22']);
  assert.equal(groups.late[0].text, 'TEAM-13 Need Logo files — Sam Okafor · late: due 2026-11-20');
  assert.equal(writes(env).length, 0);

  // Sprint mode: TEAM-12's only sprint (7) has ended; work in no sprint is backlog, not undated.
  const sprint = epicEnv({ mutate: (seed, config) => { config.dating = { mode: 'sprint' }; } });
  const s = (await report(sprint)).groups;
  assert.deepEqual(keys(s.late), ['TEAM-12', 'TEAM-13']);
  assert.deepEqual(keys(s.undated), []);
});

test('flagged-stale: flagged with no open blocker and no wait, and whose flag it is', async () => {
  const handSet = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-13').status = 'Done'; } });
  const { groups } = await report(handSet);
  assert.deepEqual(keys(groups['flagged-stale']), ['TEAM-17']);
  assert.match(groups['flagged-stale'][0].text, /flagged, but nothing blocks it .*not set by jac/);

  const jacs = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-13').status = 'Done'; issue(seed, 'TEAM-17').properties = { ...JAC_FLAG }; } });
  const r = await jacs.jac(['drift', '--fix']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /TEAM-17 .*flagged, but nothing blocks it .*jac's flag/);
  // Not fixable: --fix leaves the flag.
  assert.equal(writes(jacs).length, 0);

  // An open blocker (TEAM-13 in the fixture) or a wait keeps a flag from being stale.
  assert.deepEqual(keys((await report(epicEnv())).groups['flagged-stale']), []);
  const waiting = epicEnv({ mutate: waitingOn([57]), codeHost: fakeHost([cr({ id: 57, title: 'API change' })]) });
  assert.deepEqual(keys((await report(waiting)).groups['flagged-stale']), []);
});

test('flag-orphan: a jac.flag mark on an unflagged issue is reported and --fix removes only the mark', async () => {
  const env = epicEnv({ mutate: (seed) => { const t = issue(seed, 'TEAM-17'); t.flagged = false; t.properties = { ...JAC_FLAG }; } });
  const { groups } = await report(env);
  assert.deepEqual(keys(groups['flag-orphan']), ['TEAM-17']);
  assert.equal(writes(env).length, 0);
  const r = await env.jac(['drift', '--fix']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(shortWrites(env), ['DELETE /issue/TEAM-17/properties/jac.flag']);
  assert.equal(propertyOf(env, 'TEAM-17'), undefined);
  assert.equal(env.state.issueByKey('TEAM-17').flagged, false);
  assert.match(r.stdout, /removed jac's flag mark from TEAM-17/);
  assert.deepEqual(keys((await report(env)).groups['flag-orphan']), []);
});

test('epic-mismatch: an Epic still in To Do with an item in progress', async () => {
  // TEAM-3 (To Do) already has TEAM-22 in Parked, an unmapped in-progress status (ruling 8).
  const plain = epicEnv();
  assert.deepEqual(keys((await report(plain)).groups['epic-mismatch']), ['TEAM-3']);

  const env = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-21').status = 'In Progress'; } });
  const { groups } = await report(env);
  assert.deepEqual(keys(groups['epic-mismatch']), ['TEAM-2', 'TEAM-3']);
  assert.equal(groups['epic-mismatch'][0].text,
    'TEAM-2 Onboarding emails: the Epic is To Do but TEAM-21 is In Progress; Sam Okafor (its assignee) or a Jira Automation rule should move it, jac does not');
  assert.equal(writes(env).length, 0);
});

test('epic-mismatch: an open Epic whose items are all closed, and a closed Epic with open items', async () => {
  const allDone = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-22').status = 'Done'; } });
  const g1 = (await report(allDone)).groups['epic-mismatch'];
  assert.deepEqual(keys(g1), ['TEAM-3']);
  assert.match(g1[0].text, /^TEAM-3 Search indexing: every item is done but the Epic is To Do; Sam Okafor \(its assignee\)/);

  const closed = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-1').status = 'Done'; } });
  const g2 = (await report(closed)).groups['epic-mismatch'];
  assert.deepEqual(keys(g2), ['TEAM-1', 'TEAM-3']);
  assert.match(g2[0].text, /^TEAM-1 Checkout redesign: the Epic is Done but 7 items are open \(TEAM-10, TEAM-11, TEAM-12, …\); Alex Rivera \(its assignee\)/);
  assert.equal(writes(closed).length, 0);

  // An Epic with no items is not a mismatch.
  const empty = epicEnv({ mutate: (seed) => { seed.issues = seed.issues.filter((i) => i.key !== 'TEAM-22'); } });
  assert.deepEqual(keys((await report(empty)).groups['epic-mismatch']), []);
});

// Two Epics no initiative lists: TEAM-23 open, TEAM-24 closed; and, with
// `on`, drift.unlistedEpics true.
const unlistedEpics = (on) => (seed, config) => {
  addIssue(seed, { key: 'TEAM-23', type: 'Epic', summary: 'Mobile app', assignee: 'acc-jo' });
  addIssue(seed, { key: 'TEAM-24', type: 'Epic', summary: 'Old migration', status: 'Done', resolution: 'Done' });
  if (on) config.drift = { unlistedEpics: true };
};
// The project-wide search for Epics no initiative lists (jql.epicsOutside).
const outsideSearches = (env) => env.calls.filter((c) => c.path.endsWith('/search/jql') && /AND type = 10001 AND key not in/.test(String(c.body && c.body.jql)));

test('outside: with drift.unlistedEpics, open Epics of the project that no initiative lists', async () => {
  const env = epicEnv({ mutate: unlistedEpics(true) });
  const { groups } = await report(env);
  assert.deepEqual(keys(groups.outside), ['TEAM-23']);
  assert.match(groups.outside[0].text, /^TEAM-23 Mobile app — Jo Lindqvist: in no initiative/);
  assert.equal(outsideSearches(env).length, 1);
  const r = await env.jac(['drift']);
  assert.match(r.stdout, /Epics outside every initiative/);
});

test('outside: off by default, drift neither searches the project for unlisted Epics nor prints the group', async () => {
  const env = epicEnv({ mutate: unlistedEpics(false) });
  const { groups } = await report(env);
  assert.equal('outside' in groups, false);
  const r = await env.jac(['drift']);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /Epics outside every initiative|TEAM-23/);
  const json = await env.jac(['drift', '--json']);
  assert.equal('outside' in JSON.parse(json.stdout).groups, false);
  assert.equal(outsideSearches(env).length, 0, env.calls.map((c) => String(c.body && c.body.jql)).join('\n'));
});

test('release-overdue names version 1.4 and its open item TEAM-12', async () => {
  const env = epicEnv();
  const { groups } = await report(env);
  assert.deepEqual(keys(groups['release-overdue']), ['1.4']);
  assert.deepEqual(groups['release-overdue'][0].items, ['TEAM-12']);
  assert.equal(groups['release-overdue'][0].text, '1.4: release date 2026-11-20 passed, not released, open: TEAM-12');

  const shipped = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-12').status = 'Done'; } });
  assert.deepEqual(keys((await report(shipped)).groups['release-overdue']), []);
  const released = epicEnv({ mutate: (seed) => { seed.versions.find((v) => v.name === '1.4').released = true; } });
  assert.deepEqual(keys((await report(released)).groups['release-overdue']), []);
});

// ---- waits -------------------------------------------------------------------

test('wait-over is fixable: --fix removes the wait and clears the jac flag', async () => {
  const codeHost = fakeHost([cr({ id: 57, title: 'API change', state: 'merged', mergedAt: '2026-11-22T10:00:00.000Z' })]);
  const env = epicEnv({ mutate: waitingOn([57]), codeHost });
  const { groups } = await report(env);
  assert.deepEqual(keys(groups['wait-over']), ['TEAM-10']);
  assert.equal(groups['wait-over'][0].text, 'TEAM-10 Build the payment form: waits on PR #57 API change, which is merged');
  assert.deepEqual(keys(groups['flagged-stale']), []);
  assert.equal(writes(env).length, 0);

  const r = await env.jac(['drift', '--fix']);
  assert.equal(r.code, 0, r.stderr);
  const linkId = 10001; // the fake numbers remote links from 10001
  assert.deepEqual(shortWrites(env), [
    `DELETE /issue/TEAM-10/remotelink/${linkId}`, 'DELETE /issue/TEAM-10/properties/jac.flag', 'PUT /issue/TEAM-10',
  ]);
  assert.deepEqual(remoteLinksOf(env, 'TEAM-10'), []);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, false);
  assert.equal(propertyOf(env, 'TEAM-10'), undefined);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), [], 'spec section 14: no comment');
  assert.match(r.stdout, /TEAM-10 is no longer waiting on PR #57: API change/);
  assert.match(r.stdout, /cleared the flag on TEAM-10/);

  // Converged: nothing left to report or fix.
  const again = await report(env);
  assert.deepEqual(keys(again.groups['wait-over']), []);
  assert.deepEqual(keys(again.groups['flagged-stale']), []);
});

test('wait-over: a closed change request counts; another open wait keeps the flag; a flag not set by jac stays', async () => {
  const host = () => fakeHost([
    cr({ id: 57, title: 'API change', state: 'closed', closedAt: '2026-11-21T10:00:00.000Z' }),
    cr({ id: 58, title: 'Schema change' }),
  ]);
  const both = epicEnv({ mutate: waitingOn([57, 58]), codeHost: host() });
  const g = (await report(both)).groups['wait-over'];
  assert.deepEqual(keys(g), ['TEAM-10']);
  assert.equal(g[0].text, 'TEAM-10 Build the payment form: waits on PR #57 API change, which is closed');
  const r = await both.jac(['drift', '--fix']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(shortWrites(both), ['DELETE /issue/TEAM-10/remotelink/10001']);
  assert.equal(both.state.issueByKey('TEAM-10').flagged, true);

  const notJacs = epicEnv({ mutate: waitingOn([57], { jacFlag: false }), codeHost: host() });
  const r2 = await notJacs.jac(['drift', '--fix']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.deepEqual(shortWrites(notJacs), ['DELETE /issue/TEAM-10/remotelink/10001']);
  assert.match(r2.stdout, /TEAM-10 stays flagged: the flag was not set by jac/);
});

test('drift --fix stopped partway says what was written and what is left, and a re-run converges', async () => {
  const codeHost = fakeHost([cr({ id: 57, title: 'API change', state: 'merged' })]);
  const env = epicEnv({ mutate: waitingOn([57]), codeHost });
  failOnce(env, (method, p) => method === 'DELETE' && p.endsWith('/remotelink/10001'));
  const r = await env.jac(['drift', '--fix']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: nothing$/m);
  assert.match(r.stdout, /^to finish: jac drift --fix$/m);
  assert.match(r.stdout, /^to finish: clear Flagged on TEAM-10 in Jira$/m);
  assert.match(r.stderr, /stopped partway: socket hang up/);
  assert.equal(writes(env).length, 0);

  const again = await env.jac(['drift', '--fix']);
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(remoteLinksOf(env, 'TEAM-10'), []);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, false);
});

test('drift --fix --dry-run sends nothing', async () => {
  const codeHost = fakeHost([cr({ id: 57, title: 'API change', state: 'merged' })]);
  const env = epicEnv({ mutate: waitingOn([57]), codeHost });
  const r = await env.jac(['drift', '--fix', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /DRY RUN DELETE \/rest\/api\/3\/issue\/TEAM-10\/remotelink\/10001/);
  assert.equal(writes(env).length, 0);
  assert.equal(remoteLinksOf(env, 'TEAM-10').length, 1);
});

// ---- change requests -----------------------------------------------------------

test('cr-not-on-board lists open change requests that name no item on the board', async () => {
  const codeHost = fakeHost([
    cr({ id: 40, title: 'Refactor logging', sourceBranch: 'chore/logging', author: { login: 'jo-l' } }),
    cr({ id: 41, title: 'TEAM-99 something else' }),
    cr({ id: 42, title: 'TEAM-1 epic-wide cleanup' }),
    cr({ id: 43, title: 'TEAM-10 build the form' }),
    cr({ id: 44, title: 'TEAM-16 cart follow-up' }),
  ]);
  const env = epicEnv({ codeHost });
  const { groups } = await report(env);
  assert.deepEqual(keys(groups['cr-not-on-board']), ['PR #40', 'PR #41', 'PR #42']);
  assert.equal(groups['cr-not-on-board'][0].text, 'PR #40 Refactor logging — jo-l: names no item on the board');
});

test('cr-ambiguous lists a change request naming two item keys and it appears in no other cr group', async () => {
  const codeHost = fakeHost([cr({
    id: 45, title: 'TEAM-10 and TEAM-12 shared rounding', mergeability: 'conflict', checks: 'failure', draft: true,
    updatedAt: '2026-11-02T10:00:00.000Z', approval: { approved: true, required: null, left: null },
  })]);
  const gets = [];
  const inner = codeHost.get;
  codeHost.get = async (...a) => { gets.push(a[1]); return inner(...a); };
  const { groups } = await report(epicEnv({ codeHost }));
  assert.deepEqual(keys(groups['cr-ambiguous']), ['PR #45']);
  assert.equal(groups['cr-ambiguous'][0].text, 'PR #45 TEAM-10 and TEAM-12 shared rounding — sam-o: names TEAM-10, TEAM-12; put one item key in the title');
  for (const id of Object.keys(groups).filter((g) => g.startsWith('cr-') && g !== 'cr-ambiguous')) {
    assert.deepEqual(groups[id], [], id);
  }
  assert.deepEqual(gets, [], 'not read in detail');
});

test('cr-approved-unmerged skips auto-merge and adds the tier note on gitlab without required approvals', async () => {
  const approved = { approved: true, required: null, left: null };
  const github = fakeHost([
    cr({ id: 50, title: 'TEAM-10 form', approval: approved }),
    cr({ id: 51, title: 'TEAM-12 tax', approval: approved, autoMerge: true }),
    cr({ id: 52, title: 'TEAM-21 email', approval: approved, draft: true }),
    cr({ id: 53, title: 'TEAM-22 index', approval: { approved: false, required: null, left: null } }),
  ]);
  const g = (await report(epicEnv({ codeHost: github }))).groups['cr-approved-unmerged'];
  assert.deepEqual(keys(g), ['PR #50']);
  assert.equal(g[0].text, 'PR #50 TEAM-10 form — sam-o: approved, not merged');

  const gl = (o) => cr({ provider: 'gitlab', host: 'gitlab.com', checks: 'success', mergeability: 'clean', ...o });
  const gitlab = fakeHost([
    gl({ id: 12, title: 'TEAM-10 form', approval: { approved: true, required: null, left: null } }),
    // No required approvals: "approved" also needs passing checks and a clean merge (ruling 11).
    gl({ id: 13, title: 'TEAM-12 tax', approval: { approved: true, required: 0, left: 0 }, checks: 'failure' }),
    gl({ id: 14, title: 'TEAM-21 email', approval: { approved: true, required: 1, left: 0 }, mergeability: 'blocked', mergeDetail: 'discussions_not_resolved' }),
    gl({ id: 15, title: 'TEAM-22 index', approval: { approved: true, required: null, left: null }, mergeability: 'blocked', mergeDetail: 'discussions_not_resolved' }),
  ], { provider: 'gitlab' });
  const l = (await report(epicEnv({ codeHost: gitlab }))).groups['cr-approved-unmerged'];
  assert.deepEqual(keys(l), ['MR !12', 'MR !14']);
  assert.equal(l[0].text, 'MR !12 TEAM-10 form — sam-o: approved, not merged (at least one approval; this project has no required approvals)');
  assert.equal(l[1].text, 'MR !14 TEAM-21 email — sam-o: approved, not merged · GitLab: discussions not resolved');
});

test('cr-conflict lists judged change requests with merge conflicts', async () => {
  const codeHost = fakeHost([
    cr({ id: 60, title: 'TEAM-10 form', mergeability: 'conflict' }),
    cr({ id: 61, title: 'TEAM-12 tax', mergeability: 'behind' }),
  ]);
  const g = (await report(epicEnv({ codeHost }))).groups['cr-conflict'];
  assert.deepEqual(keys(g), ['PR #60']);
  assert.equal(g[0].text, 'PR #60 TEAM-10 form — sam-o: merge conflict');
});

test('cr-checks-failing lists judged change requests whose checks fail', async () => {
  const codeHost = fakeHost([
    cr({ id: 62, title: 'TEAM-10 form', checks: 'failure' }),
    cr({ id: 63, title: 'TEAM-12 tax', checks: 'pending' }),
  ]);
  const g = (await report(epicEnv({ codeHost }))).groups['cr-checks-failing'];
  assert.deepEqual(keys(g), ['PR #62']);
  assert.equal(g[0].text, 'PR #62 TEAM-10 form — sam-o: checks failing');
});

test('cr-idle-draft lists drafts not updated for more than 5 working days', async () => {
  const codeHost = fakeHost([
    // 2026-11-13 (Fri) to 2026-11-23 (Mon): 6 working days.
    cr({ id: 64, title: 'TEAM-10 form', draft: true, updatedAt: '2026-11-13T10:00:00.000Z' }),
    // 2026-11-16 (Mon): 5 working days, not idle yet.
    cr({ id: 65, title: 'TEAM-12 tax', draft: true, updatedAt: '2026-11-16T10:00:00.000Z' }),
    cr({ id: 66, title: 'TEAM-21 email', updatedAt: '2026-11-02T10:00:00.000Z' }),
  ]);
  const g = (await report(epicEnv({ codeHost }))).groups['cr-idle-draft'];
  assert.deepEqual(keys(g), ['PR #64']);
  assert.equal(g[0].text, 'PR #64 TEAM-10 form — sam-o: draft, not updated since 2026-11-13');
});

test('cr-major-unreviewed uses lines on github and files on gitlab', async () => {
  const big = { files: 3, additions: 300, deletions: 150 };
  const github = fakeHost([
    cr({ id: 70, title: 'TEAM-10 form', size: big }),
    cr({ id: 71, title: 'TEAM-12 tax', size: big, reviewers: [{ login: 'jo-l', state: 'requested' }] }),
    cr({ id: 72, title: 'TEAM-21 email', size: { files: 2, additions: 10, deletions: 5 } }),
  ]);
  const g = (await report(epicEnv({ codeHost: github }))).groups['cr-major-unreviewed'];
  assert.deepEqual(keys(g), ['PR #70']);
  assert.equal(g[0].text, 'PR #70 TEAM-10 form — sam-o: looks major (450 lines), no reviewer');

  const gl = (o) => cr({ provider: 'gitlab', host: 'gitlab.com', ...o });
  const gitlab = fakeHost([
    gl({ id: 20, title: 'TEAM-10 form', size: big }),
    gl({ id: 21, title: 'TEAM-12 tax', size: { files: 25, additions: null, deletions: null } }),
  ], { provider: 'gitlab' });
  const options = [];
  const inner = gitlab.get;
  gitlab.get = async (p, id, o) => { options.push({ id, ...o }); return inner(p, id, o); };
  const l = (await report(epicEnv({ codeHost: gitlab }))).groups['cr-major-unreviewed'];
  assert.deepEqual(keys(l), ['MR !21'], 'file count only without --sizes');
  assert.equal(l[0].text, 'MR !21 TEAM-12 tax — sam-o: looks major (25 files), no reviewer');
  assert.ok(options.length === 2 && options.every((o) => o.detail === true && !o.lineCounts), JSON.stringify(options));

  options.length = 0;
  const sized = (await report(epicEnv({ codeHost: gitlab }), { sizes: true })).groups['cr-major-unreviewed'];
  assert.deepEqual(keys(sized), ['MR !20', 'MR !21']);
  assert.ok(options.length === 2 && options.every((o) => o.detail === true && o.lineCounts === true), JSON.stringify(options));

  // The command line flag reaches the report.
  options.length = 0;
  const viaCli = epicEnv({ codeHost: gitlab });
  const r = await viaCli.jac(['drift', '--sizes']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /MR !20 TEAM-10 form — sam-o: looks major \(450 lines\), no reviewer/);
});

test('cr-major-unreviewed: a changed path under codeHost.major.sensitivePaths; an approval counts as review', async () => {
  const small = { files: 1, additions: 2, deletions: 1 };
  const codeHost = fakeHost([
    cr({ id: 73, title: 'TEAM-10 form', size: small, paths: ['db/migrations/0042_add.sql'] }),
    cr({ id: 74, title: 'TEAM-12 tax', size: small, paths: ['lib/auth/session.js'] }),
    cr({ id: 75, title: 'TEAM-21 email', size: small, paths: ['README.md', 'lib/auth/deep/x.js'] }),
    cr({ id: 76, title: 'TEAM-22 index', size: small, paths: ['db/schema.sql'], approval: { approved: true, required: null, left: null } }),
  ]);
  const env = epicEnv({ codeHost, mutate: (seed, config) => { config.codeHost.major = { sensitivePaths: ['db/', 'lib/auth/*.js'] }; } });
  const g = (await report(env)).groups['cr-major-unreviewed'];
  assert.deepEqual(keys(g), ['PR #73', 'PR #74']);
  assert.equal(g[0].text, 'PR #73 TEAM-10 form — sam-o: looks major (touches db/migrations/0042_add.sql), no reviewer');
});

test('cr-merged-open-verify lists a merged change request whose item still has an open Verify step', async () => {
  const codeHost = fakeHost([
    cr({ id: 80, title: 'TEAM-11 address autocomplete', state: 'merged', mergedAt: '2026-11-21T10:00:00.000Z', updatedAt: '2026-11-21T10:00:00.000Z' }),
    cr({ id: 81, title: 'TEAM-10 form', state: 'merged', updatedAt: '2026-11-21T10:00:00.000Z' }),
    cr({ id: 82, title: 'TEAM-11 follow-up' }),
  ]);
  const env = epicEnv({ codeHost });
  const g = (await report(env)).groups['cr-merged-open-verify'];
  assert.deepEqual(keys(g), ['PR #80']);
  assert.equal(g[0].text, 'PR #80 TEAM-11 address autocomplete — sam-o: merged, but TEAM-11 still has the open Verify step TEAM-18 (Jo Lindqvist)');
  // Verify step closed: nothing to report.
  const closed = epicEnv({ codeHost, mutate: (seed) => { issue(seed, 'TEAM-18').status = 'Done'; } });
  assert.deepEqual(keys((await report(closed)).groups['cr-merged-open-verify']), []);
});

test('judged change requests are read in detail and the detail is what is judged', async () => {
  // The summary says nothing about conflicts; the detail read does.
  const summary = cr({ id: 90, title: 'TEAM-10 form' });
  const codeHost = fakeHost([summary]);
  codeHost.get = async () => ({ ...summary, mergeability: 'conflict' });
  const g = (await report(epicEnv({ codeHost }))).groups['cr-conflict'];
  assert.deepEqual(keys(g), ['PR #90']);
});

// ---- the code host unavailable (Review Focus 4) --------------------------------

test('an unavailable code host: every Jira group, one line, and --fix applies only what Jira alone decides', async () => {
  for (const codeHost of [fakeHost([], { unavailable: 'gh is not installed' }), fakeHost([], { hang: true })]) {
    const env = epicEnv({
      codeHost,
      mutate: (seed) => {
        waitingOn([57])(seed);
        const t = issue(seed, 'TEAM-17');
        t.flagged = false;
        t.properties = { ...JAC_FLAG };
      },
    });
    const r = await env.jac(['drift']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.match(/unavailable/g).length, 1, r.stdout);
    assert.match(r.stdout, /\npull requests unavailable: gh (is not installed|timed out)\n$/);
    assert.match(r.stdout, /^Late \(1\)$/m);
    assert.match(r.stdout, /^Releases past their date with open items \(1\)$/m);
    assert.doesNotMatch(r.stdout, /Waits on a/);

    const fix = await env.jac(['drift', '--fix']);
    assert.equal(fix.code, 0, fix.stderr);
    // The orphan mark goes; the wait on #57 stays: "could not read" is not "merged".
    assert.deepEqual(shortWrites(env), ['DELETE /issue/TEAM-17/properties/jac.flag']);
    assert.match(fix.stdout, /waits on pull requests were not checked/);
    assert.doesNotMatch(fix.stdout, /nothing for --fix to repair/);
    assert.equal(remoteLinksOf(env, 'TEAM-10').length, 1);
  }
});

test('a code host that fails after saying it is available is one line too, never "merged"', async () => {
  const codeHost = fakeHost([cr({ id: 57, title: 'API change', state: 'merged' })]);
  codeHost.get = async () => { throw Object.assign(new JacError('pull requests unavailable: gh timed out'), { code: 'ETIMEDOUT' }); };
  const env = epicEnv({ codeHost, mutate: waitingOn([57]) });
  const { groups, unavailable } = await report(env);
  assert.equal(unavailable, 'gh timed out');
  assert.equal(groups['wait-over'], undefined);
  const fix = await env.jac(['drift', '--fix']);
  assert.equal(fix.code, 0, fix.stderr);
  assert.equal(writes(env).length, 0);
  assert.equal(fix.stdout.match(/unavailable/g).length, 1);

  // Timing out on the merged list (or a detail read) is the same one line.
  const slowList = fakeHost([cr({ id: 41, title: 'TEAM-10 form', mergeability: 'conflict' })]);
  slowList.listUpdatedSince = async () => { throw Object.assign(new JacError('pull requests unavailable: gh timed out'), { code: 'ETIMEDOUT' }); };
  const r = await report(epicEnv({ codeHost: slowList }));
  assert.equal(r.unavailable, 'gh timed out');
  assert.equal(r.groups['cr-conflict'], undefined);
  const slowDetail = fakeHost([cr({ id: 41, title: 'TEAM-10 form', mergeability: 'conflict' })]);
  slowDetail.get = codeHost.get;
  assert.equal((await report(epicEnv({ codeHost: slowDetail }))).unavailable, 'gh timed out');
});

test('a read that fails for another reason is a warning; the rest of the report stands', async () => {
  const codeHost = fakeHost([cr({ id: 60, title: 'TEAM-10 form', mergeability: 'conflict' })]);
  codeHost.listUpdatedSince = async () => { throw new JacError('pull requests in example/app could not be read: HTTP 404'); };
  const env = epicEnv({ codeHost, mutate: waitingOn([99]) });
  const r = await env.jac(['drift']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^ {2}PR #60 TEAM-10 form — sam-o: merge conflict$/m);
  assert.doesNotMatch(r.stdout, /unavailable/);
  assert.match(r.stderr, /could not read merged pull requests in example\/app: .*HTTP 404/);
  assert.match(r.stderr, /could not check the wait "PR #99: API change" on TEAM-10: PR #99 not found/);
});

// ---- fix round 1 ----------------------------------------------------------------

test('--fix reads the board fresh: a flag set since the cached read is not disowned', async () => {
  const env = epicEnv({ mutate: (seed) => { const t = issue(seed, 'TEAM-17'); t.flagged = false; t.properties = { ...JAC_FLAG }; } });
  assert.equal((await env.jac(['drift'])).code, 0); // caches the board: TEAM-17 unflagged
  env.state.issueByKey('TEAM-17').flagged = true; // a teammate's `jac block` since
  const r = await env.jac(['drift', '--fix']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.equal(propertyOf(env, 'TEAM-17').by, 'acc-alex');
  // --dry-run reads fresh too: nothing to print.
  const dry = await env.jac(['drift', '--fix', '--dry-run']);
  assert.doesNotMatch(dry.stdout, /DRY RUN/);
});

test('--fix reads the board fresh: a blocker added since the cached read keeps the flag', async () => {
  const codeHost = fakeHost([cr({ id: 57, title: 'API change', state: 'merged' })]);
  const env = epicEnv({ mutate: waitingOn([57]), codeHost });
  assert.equal((await env.jac(['drift'])).code, 0);
  env.state.addLink(env.state.linkTypeByRef({ id: '10000' }), 'TEAM-13', 'TEAM-10'); // TEAM-13 (open) now blocks TEAM-10
  const r = await env.jac(['drift', '--fix']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(shortWrites(env), ['DELETE /issue/TEAM-10/remotelink/10001']);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, true);
  assert.equal(propertyOf(env, 'TEAM-10').by, 'acc-alex');
});

test('one project of several failing: the others\' groups stand, one line names it, --fix repairs only what it read', async () => {
  const other = (o) => cr({ project: 'other/lib', ...o });
  const codeHost = fakeHost([
    cr({ id: 60, title: 'TEAM-10 form', mergeability: 'conflict' }),
    cr({ id: 57, title: 'API change', state: 'merged' }),
    other({ id: 58, title: 'Lib change', state: 'merged' }),
  ]);
  const inner = codeHost.listOpen;
  codeHost.listOpen = async (p, o) => {
    if (p === 'other/lib') throw new JacError('pull requests in other/lib could not be read: HTTP 404');
    return inner(p, o);
  };
  const env = epicEnv({
    codeHost,
    mutate: (seed, config) => {
      config.codeHost.projects = ['example/app', 'other/lib'];
      waitingOn([57])(seed);
      const twelve = issue(seed, 'TEAM-12');
      twelve.remoteLinks = [{
        globalId: 'jac-wait:https://github.com/other/lib/pull/58', relationship: 'waits on',
        object: { url: 'https://github.com/other/lib/pull/58', title: 'PR other/lib#58: Lib change' },
      }];
      twelve.flagged = true;
      twelve.properties = { ...JAC_FLAG };
    },
  });
  const { groups, unavailable } = await report(env);
  assert.match(unavailable, /^other\/lib: .*HTTP 404/);
  assert.deepEqual(keys(groups['cr-conflict']), ['PR #60']);
  assert.deepEqual(keys(groups['wait-over']), ['TEAM-10']);
  const r = await env.jac(['drift', '--fix']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.match(/unavailable/g).length, 1);
  assert.match(r.stdout, /pull requests unavailable: other\/lib: /);
  assert.ok(shortWrites(env).every((w) => w.includes('TEAM-10')), shortWrites(env).join('\n'));
  assert.equal(remoteLinksOf(env, 'TEAM-12').length, 1);
  assert.equal(env.state.issueByKey('TEAM-12').flagged, true);
});

test('a detail read that fails for another reason: a warning, and the change request is judged nowhere', async () => {
  const codeHost = fakeHost([
    cr({ id: 50, title: 'TEAM-10 form', approval: { approved: true, required: null, left: null }, mergeability: 'conflict' }),
    cr({ id: 51, title: 'TEAM-12 tax', mergeability: 'conflict' }),
  ]);
  const inner = codeHost.get;
  codeHost.get = async (p, id, o) => {
    if (Number(id) === 50) throw new JacError('PR #50 could not be read: HTTP 502');
    return inner(p, id, o);
  };
  const env = epicEnv({ codeHost });
  const r = await env.jac(['drift', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.codeHostUnavailable, null);
  assert.deepEqual(keys(j.groups['cr-conflict']), ['PR #51']);
  assert.deepEqual(keys(j.groups['cr-approved-unmerged']), []);
  assert.match(r.stderr, /could not read PR #50 in detail: PR #50 could not be read: HTTP 502/);
});

test('--fix never changes an Epic: its finished wait and orphan mark are reported and left for a person', async () => {
  const codeHost = fakeHost([cr({ id: 57, title: 'API change', state: 'merged' })]);
  const env = epicEnv({
    codeHost,
    mutate: (seed) => {
      waitingOn([57])(seed);
      const one = issue(seed, 'TEAM-1');
      one.remoteLinks = [waitLink(57)];
      one.flagged = true;
      one.properties = { ...JAC_FLAG };
      issue(seed, 'TEAM-2').properties = { ...JAC_FLAG }; // unflagged Epic, blocked by TEAM-20
    },
  });
  const { groups } = await report(env);
  assert.deepEqual(keys(groups['wait-over']), ['TEAM-1', 'TEAM-10']);
  assert.match(groups['wait-over'][0].text, /left for a person: jac does not change an Epic/);
  assert.deepEqual(keys(groups['flag-orphan']), ['TEAM-2']);
  assert.match(groups['flag-orphan'][0].text, /left for a person: jac does not change an Epic/);
  const r = await env.jac(['drift', '--fix']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(remoteLinksOf(env, 'TEAM-10'), [], 'TEAM-10\'s wait is gone');
  assert.deepEqual(shortWrites(env).map((w) => w.replace(/remotelink\/\d+$/, 'remotelink/<id>')), [
    'DELETE /issue/TEAM-10/remotelink/<id>', 'DELETE /issue/TEAM-10/properties/jac.flag', 'PUT /issue/TEAM-10',
  ]);
  assert.equal(remoteLinksOf(env, 'TEAM-1').length, 1);
  assert.equal(env.state.issueByKey('TEAM-1').flagged, true);
  assert.equal(propertyOf(env, 'TEAM-2').by, 'acc-alex');
});

test('GitLab notes only the merge states spec section 9 names; drafts are not judged for conflicts or checks', async () => {
  const gl = (o) => cr({ provider: 'gitlab', host: 'gitlab.com', approval: { approved: true, required: 1, left: 0 }, ...o });
  const gitlab = fakeHost([
    gl({ id: 30, title: 'TEAM-10 form', mergeability: 'behind', mergeDetail: 'need_rebase' }),
    gl({ id: 31, title: 'TEAM-12 tax', mergeability: 'blocked', mergeDetail: 'some_new_state' }),
    gl({ id: 32, title: 'TEAM-21 email', mergeability: 'blocked', mergeDetail: 'jira_association_missing' }),
  ], { provider: 'gitlab' });
  const l = (await report(epicEnv({ codeHost: gitlab }))).groups['cr-approved-unmerged'];
  assert.deepEqual(l.map((e) => e.text), [
    'MR !30 TEAM-10 form — sam-o: approved, not merged · GitLab: needs a rebase',
    'MR !31 TEAM-12 tax — sam-o: approved, not merged',
    'MR !32 TEAM-21 email — sam-o: approved, not merged · GitLab: Jira association missing',
  ]);

  const drafts = fakeHost([cr({ id: 33, title: 'TEAM-10 form', draft: true, mergeability: 'conflict', checks: 'failure' })]);
  const g = (await report(epicEnv({ codeHost: drafts }))).groups;
  assert.deepEqual(keys(g['cr-conflict']), []);
  assert.deepEqual(keys(g['cr-checks-failing']), []);
});

test('waits are read a few at a time, not one by one', async () => {
  const codeHost = fakeHost([57, 58, 59].map((id) => cr({ id, title: 'API change' })));
  let inFlight = 0;
  let most = 0;
  const inner = codeHost.get;
  codeHost.get = async (...a) => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    await new Promise((r) => setImmediate(r));
    inFlight -= 1;
    return inner(...a);
  };
  await report(epicEnv({ codeHost, mutate: waitingOn([57, 58, 59]) }));
  assert.ok(most > 1, `at most ${most} at once`);
});

// ---- output --------------------------------------------------------------------

test('text output: a heading with a count per non-empty group, in order, with the provider\'s noun', async () => {
  const codeHost = fakeHost([cr({ id: 40, title: 'Refactor logging' })]);
  const env = epicEnv({ codeHost });
  const { stdout, code } = await env.jac(['drift']);
  assert.equal(code, 0);
  const headings = stdout.split('\n').filter((l) => l && !l.startsWith(' '));
  assert.deepEqual(headings, [
    'Late (1)', 'Open work with no due date (4)', 'Epic status disagrees with its items (1)',
    'Releases past their date with open items (1)', 'Pull requests that name no item on the board (1)',
  ]);
  assert.match(stdout, /^ {2}PR #40 Refactor logging — sam-o: names no item on the board$/m);
  assert.equal(TITLES['wait-over'], 'Waits on a {noun} that is merged or closed');
});

test('--json prints the groups with their entries and the unavailable reason', async () => {
  const env = epicEnv({ codeHost: fakeHost([], { unavailable: 'gh is not installed' }) });
  const r = await env.jac(['drift', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(keys(j.groups.late), ['TEAM-13']);
  assert.deepEqual(j.groups['release-overdue'][0], { key: '1.4', items: ['TEAM-12'], text: '1.4: release date 2026-11-20 passed, not released, open: TEAM-12' });
  assert.equal(j.codeHostUnavailable, 'gh is not installed');
  assert.equal(j.groups['cr-conflict'], undefined);
});

test('drift reads remote links and properties only for the issues that need them', async () => {
  const env = epicEnv();
  await report(env);
  const extra = env.calls.filter((c) => c.method === 'GET' && /\/(remotelink|properties)/.test(c.path)).map((c) => c.path.replace('/rest/api/3', ''));
  // TEAM-17 is flagged (its waits); TEAM-2 is unflagged but blocked (an orphan mark?).
  assert.deepEqual(extra.sort(), ['/issue/TEAM-17/remotelink', '/issue/TEAM-2/properties/jac.flag']);
});

test('sync-status is no longer a command', async () => {
  const env = epicEnv();
  const r = await env.jac(['sync-status']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown command "sync-status"/);
  assert.match(r.stderr, /jac drift/);
});
