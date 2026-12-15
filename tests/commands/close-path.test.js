'use strict';
// done on a need and decide on a decision when the workflow reaches Done only
// from In Review (tests/fixtures/epic-board.json, Task workflow narrowed):
// To Do -> Start -> In Progress -> Request review -> In Review -> Done.
// TEAM-13 (need, To Do, Sam) blocks TEAM-17 (flagged); TEAM-14 and TEAM-20 are
// decisions in To Do; TEAM-12 is a work item (Task, In Progress).
const test = require('node:test');
const assert = require('node:assert/strict');
const { adfToText } = require('../../lib/adf');
const { epicEnv, writes, commentTexts, failOnce } = require('../helpers');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);
const transitionPosts = (env, key) => writes(env).filter((c) => c.path.endsWith(`/issue/${key}/transitions`));
const statusOf = (env, key) => env.state.issueByKey(key).status;

const START = { id: '11', name: 'Start', to: 'In Progress' };
const REVIEW = { id: '21', name: 'Request review', to: 'In Review' };
const DONE = { id: '31', name: 'Done', to: 'Done' };
const BACK = { id: '23', name: 'Back to work', to: 'In Progress' };
const VERIFY = { id: '24', name: 'Verify', to: 'Verifying' };

// Done only from In Review (and Verifying), for Tasks.
function reviewOnly(seed, extra = {}) {
  seed.workflows.Task = {
    'To Do': [START],
    'In Progress': [REVIEW, VERIFY],
    'In Review': [VERIFY, BACK, DONE],
    Verifying: [BACK, DONE],
    Parked: [START],
    Done: [],
    ...extra,
  };
}

function restrictive({ status, mutate } = {}) {
  return epicEnv({
    mutate: (seed, config) => {
      reviewOnly(seed);
      if (status) for (const [key, s] of Object.entries(status)) issue(seed, key).status = s;
      if (mutate) mutate(seed, config);
    },
  });
}

test('done on a need in To Do goes by way of In Progress and In Review; the note and resolution ride only on the close', async () => {
  const env = restrictive();
  const r = await env.jac(['done', 'TEAM-13', '--note', 'Sent the copy']);
  assert.equal(r.code, 0, r.stderr);
  const posts = transitionPosts(env, 'TEAM-13');
  assert.deepEqual(posts.map((p) => p.body.transition.id), ['11', '21', '31']);
  for (const p of posts.slice(0, 2)) {
    assert.equal(p.body.update, undefined);
    assert.equal(p.body.fields, undefined);
  }
  assert.deepEqual(posts[2].body.fields, { resolution: { id: '10000' } });
  assert.equal(adfToText(posts[2].body.update.comment[0].add.body), 'Sent the copy');
  assert.equal(statusOf(env, 'TEAM-13'), 'Done');
  assert.equal(env.state.issueByKey('TEAM-13').assignee, 'acc-sam');
  assert.match(r.stdout, /^done TEAM-13 \(by way of In Progress, In Review\)$/m);
  // The unblock ping comes once, after the close.
  const order = writes(env).map((c) => c.path.replace('/rest/api/3', ''));
  const lastMove = order.lastIndexOf('/issue/TEAM-13/transitions');
  const pings = order.map((p, i) => [p, i]).filter(([p]) => p === '/issue/TEAM-17/comment');
  assert.equal(pings.length, 1);
  assert.ok(pings[0][1] > lastMove);
  assert.deepEqual(commentTexts(env, 'TEAM-13'), ['Sent the copy']);
});

test('done on a need in In Progress goes by way of In Review; in In Review it is one request as before', async () => {
  const mid = restrictive({ status: { 'TEAM-13': 'In Progress' } });
  const r = await mid.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(transitionPosts(mid, 'TEAM-13').map((p) => p.body.transition.id), ['21', '31']);
  assert.match(r.stdout, /^done TEAM-13 \(by way of In Review\)$/m);

  const last = restrictive({ status: { 'TEAM-13': 'In Review' } });
  const direct = await last.jac(['done', 'TEAM-13']);
  assert.equal(direct.code, 0, direct.stderr);
  assert.deepEqual(transitionPosts(last, 'TEAM-13').map((p) => p.body.transition.id), ['31']);
  assert.match(direct.stdout, /^done TEAM-13$/m);
});

test('a workflow with a direct close keeps one request and no path', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(transitionPosts(env, 'TEAM-13').map((p) => p.body.transition.id), ['31']);
  assert.match(r.stdout, /^done TEAM-13$/m);
});

test('decide on a decision in To Do goes by way of review; Decided by and --wont-do ride only on the close', async () => {
  const env = restrictive();
  const r = await env.jac(['decide', 'TEAM-14', '--by', 'sam', '--answer', 'Not this quarter', '--wont-do']);
  assert.equal(r.code, 0, r.stderr);
  const posts = transitionPosts(env, 'TEAM-14');
  assert.deepEqual(posts.map((p) => p.body.transition.id), ['11', '21', '31']);
  assert.equal(posts[0].body.update, undefined);
  assert.equal(posts[1].body.update, undefined);
  assert.deepEqual(posts[2].body.fields, { resolution: { id: '10001' } });
  assert.deepEqual(commentTexts(env, 'TEAM-14'), ['Decided by Sam Okafor: Not this quarter']);
  assert.match(r.stdout, /^decided TEAM-14 \(Won't Do; by way of In Progress, In Review\)$/m);

  const plain = restrictive({ status: { 'TEAM-20': 'In Progress' } });
  const p = await plain.jac(['decide', 'TEAM-20', '--by', 'sam', '--answer', 'Vendor A']);
  assert.equal(p.code, 0, p.stderr);
  assert.match(p.stdout, /^decided TEAM-20 \(Done; by way of In Review\)$/m);
});

test('a run that stops partway prints written and to finish, and the same command finishes the job', async () => {
  const env = restrictive();
  let posts = 0;
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-13/transitions') && (posts += 1) === 2);
  const r = await env.jac(['done', 'TEAM-13', '--note', 'Sent it']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: TEAM-13 → In Progress$/m);
  assert.match(r.stdout, /^to finish: jac done TEAM-13 --note 'Sent it'$/m);
  assert.match(r.stderr, /stopped partway/);
  assert.equal(statusOf(env, 'TEAM-13'), 'In Progress');
  assert.deepEqual(commentTexts(env, 'TEAM-13'), []);

  const again = await env.jac(['done', 'TEAM-13', '--note', 'Sent it']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^done TEAM-13 \(by way of In Review\)$/m);
  assert.equal(statusOf(env, 'TEAM-13'), 'Done');
  assert.deepEqual(commentTexts(env, 'TEAM-13'), ['Sent it']);
});

test('a decide that stops partway names the decide command to re-run', async () => {
  const env = restrictive();
  let posts = 0;
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-14/transitions') && (posts += 1) === 3);
  const r = await env.jac(['decide', 'TEAM-14', '--by', 'sam', '--answer', 'Option B']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: TEAM-14 → In Progress; TEAM-14 → In Review$/m);
  assert.match(r.stdout, /^to finish: jac decide TEAM-14 --by sam --answer 'Option B'$/m);
  assert.deepEqual(commentTexts(env, 'TEAM-14'), []);
});

test('no path to Done before any write: refused with the status, what is available and what to fix', async () => {
  const env = restrictive({
    mutate: (seed) => { reviewOnly(seed, { 'To Do': [{ id: '51', name: 'Park', to: 'Parked' }] }); },
  });
  const r = await env.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"close" is not available on TEAM-13 from To Do \(available: Park -> Parked\), and no configured move leads on/);
  assert.match(r.stderr, /hint: .*actions\.work\.submit-review.*actions\.work\.start.*move it in Jira/);
  assert.deepEqual(writes(env), []);
});

test('a work item that cannot close from its status is refused with a hint, never passed through review', async () => {
  const env = restrictive();
  const r = await env.jac(['done', 'TEAM-12']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"close" is not available on TEAM-12/);
  assert.match(r.stderr, /hint: the workflow has no transition from In Progress to Done; hand it to review with jac link TEAM-12 --hand-to <person>, or move it in Jira/);
  assert.deepEqual(writes(env), []);
});

test('unset actions, a missing resolution and a validator fail as before, before any write', async () => {
  const unset = restrictive({ mutate: (seed, config) => { delete config.actions.work.close; } });
  const a = await unset.jac(['done', 'TEAM-13']);
  assert.equal(a.code, 1);
  assert.match(a.stderr, /actions\.work\.close is not set/);
  assert.deepEqual(writes(unset), []);

  const validator = restrictive({ mutate: (seed) => { seed.validators = { 11: 'Only the reporter may start this.' }; } });
  const b = await validator.jac(['done', 'TEAM-13']);
  assert.equal(b.code, 1);
  assert.match(b.stderr, /Jira refused "Start" on TEAM-13: Only the reporter may start this\. Nothing else was written\./);
  assert.equal(statusOf(validator, 'TEAM-13'), 'To Do');
});

test('a dry run shows the first move, says the next depend on the workflow, and writes nothing', async () => {
  const env = restrictive();
  const r = await env.jac(['done', 'TEAM-13', '--note', 'x', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-13\/transitions/);
  assert.match(r.stdout, /"id": "11"/);
  assert.doesNotMatch(r.stdout, /"id": "21"|"id": "31"/);
  assert.match(r.stdout, /TEAM-13 cannot close from To Do: first to In Progress; the moves after that depend on the workflow \(read again after each move\)/);
  assert.match(r.stdout, /dry run: nothing was written/);
  assert.deepEqual(writes(env), []);
  assert.equal(statusOf(env, 'TEAM-13'), 'To Do');
});

test('the stale-copy guard refuses the first move and lets --allow-stale through every move', async () => {
  const stale = restrictive({ mutate: (seed, config) => { config.tool = { minVersion: '99.0.0' }; } });
  const r = await stale.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 3);
  assert.deepEqual(writes(stale), []);
  const allowed = await stale.jac(['done', 'TEAM-13', '--allow-stale']);
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.equal(statusOf(stale, 'TEAM-13'), 'Done');
});

test('a need left In Review by a partial run: next and sync-reviews --apply write nothing; next says it waits in review', async () => {
  const env = restrictive();
  let posts = 0;
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-13/transitions') && (posts += 1) === 3);
  assert.equal((await env.jac(['done', 'TEAM-13'])).code, 1);
  assert.equal(statusOf(env, 'TEAM-13'), 'In Review');
  const before = writes(env).length;
  const next = await env.jac(['next', '--for', 'sam']);
  assert.match(next.stdout, /TEAM-13 Need Logo files — Sam Okafor · waiting: in review/);
  const sync = await env.jac(['sync-reviews', '--apply']);
  assert.equal(sync.code, 0, sync.stderr);
  assert.equal(writes(env).length, before);
});
