'use strict';
// jac start <key> on the Epic board (tests/fixtures/epic-board.json): me is
// acc-alex. TEAM-13 (need, To Do, Sam), TEAM-15 (Bug, To Do, unassigned),
// TEAM-19 (Sub-task, To Do, Sam), TEAM-10 (In Progress), TEAM-11 (In Review),
// TEAM-16 (Done), TEAM-22 (Parked: developing by category, not the start
// status). Work and step start both go to In Progress (10101), transition 11
// on the work types.
const test = require('node:test');
const assert = require('node:assert/strict');
const { epicEnv, writes, failOnce } = require('../helpers');

const writeOrder = (env) => writes(env).map((c) => `${c.method} ${c.path.replace('/rest/api/3', '')}`);
const statusOf = (env, key) => env.state.statusByRef(env.state.issueByKey(key).status).name;

test('start moves an unassigned item to the start status and assigns it to me', async () => {
  const env = epicEnv();
  const r = await env.jac(['start', 'TEAM-15']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-15/transitions', 'PUT /issue/TEAM-15/assignee']);
  assert.equal(statusOf(env, 'TEAM-15'), 'In Progress');
  assert.equal(env.state.issueByKey('TEAM-15').assignee, 'acc-alex');
  assert.match(r.stdout, /^started TEAM-15 \(In Progress\)$/m);
  assert.match(r.stdout, /^assigned TEAM-15 to Alex Rivera \(it was unassigned\)$/m);
});

test('start leaves someone else\'s assignee alone and says who has it', async () => {
  const env = epicEnv();
  const r = await env.jac(['start', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-13/transitions']);
  assert.equal(env.state.issueByKey('TEAM-13').assignee, 'acc-sam');
  assert.match(r.stdout, /^started TEAM-13 \(In Progress\)$/m);
  assert.match(r.stdout, /^TEAM-13 stays assigned to Sam Okafor$/m);
});

test('start on my own item writes only the transition', async () => {
  const env = epicEnv({ mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-13').assignee = 'acc-alex'; } });
  const r = await env.jac(['start', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-13/transitions']);
  assert.doesNotMatch(r.stdout, /assigned|stays assigned/);
});

test('start on a sub-task uses actions.step.start', async () => {
  const env = epicEnv({ mutate: (seed, config) => { config.actions.work.start = '10104'; } });
  const r = await env.jac(['start', 'TEAM-19']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-19'), 'In Progress');
});

test('start from another developing status (Parked) still moves to the start status', async () => {
  const env = epicEnv();
  const r = await env.jac(['start', 'TEAM-22']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-22'), 'In Progress');
});

test('start on an issue already in the start status or past it writes nothing and exits 0', async () => {
  for (const [key, said] of [['TEAM-10', /^TEAM-10 is already started \(In Progress\)$/m], ['TEAM-11', /^TEAM-11 is already past start \(In Review, stage in-review\)$/m]]) {
    const env = epicEnv();
    const r = await env.jac(['start', key]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, said);
    assert.equal(writes(env).length, 0);
  }
});

test('start on an already started unassigned issue writes nothing and hints the assign', async () => {
  const env = epicEnv({ mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-10').assignee = null; } });
  const r = await env.jac(['start', 'TEAM-10']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stdout, /it is unassigned: jac assign TEAM-10 --to me/);
});

test('start refuses a closed issue, an Epic and a missing key', async () => {
  const env = epicEnv();
  const closed = await env.jac(['start', 'TEAM-16']);
  assert.equal(closed.code, 1);
  assert.match(closed.stderr, /^error: TEAM-16 is closed \(Done\); start is for open work$/m);
  const epic = await env.jac(['start', 'TEAM-1']);
  assert.equal(epic.code, 1);
  assert.match(epic.stderr, /TEAM-1 is an Epic.*never moves an Epic/);
  const none = await env.jac(['start']);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /usage: jac start <key>/);
  assert.equal(writes(env).length, 0);
});

test('start without actions.work.start fails and points at workflow discover', async () => {
  const env = epicEnv({ mutate: (seed, config) => { config.actions.work.start = null; } });
  const r = await env.jac(['start', 'TEAM-15']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /actions\.work\.start is not set/);
  assert.match(r.stderr, /^hint: .*jac workflow discover --write/m);
  assert.equal(writes(env).length, 0);
});

test('start reports a transition that went through when the assign fails', async () => {
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'PUT' && p.endsWith('/issue/TEAM-15/assignee'));
  const r = await env.jac(['start', 'TEAM-15']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: TEAM-15 → In Progress$/m);
  assert.match(r.stdout, /^to finish: jac assign TEAM-15 --to me$/m);
  assert.match(r.stderr, /stopped partway/);
  assert.equal(statusOf(env, 'TEAM-15'), 'In Progress');
});

test('start refuses an issue outside scope unless --allow-outside', async () => {
  const outside = (seed, config) => { config.initiatives = { Launch: { epics: ['TEAM-2'], branches: [] }, Platform: config.initiatives.Platform }; };
  const env = epicEnv({ mutate: outside });
  const r = await env.jac(['start', 'TEAM-15']);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /--allow-outside/);
  assert.equal(writes(env).length, 0);
});

test('start refuses a sub-task whose item is closed, dry run included', async () => {
  for (const dry of [[], ['--dry-run']]) {
    const env = epicEnv({ mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-10').status = 'Done'; } });
    const r = await env.jac(['start', 'TEAM-19', ...dry]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^error: TEAM-19 is a step of TEAM-10, which is closed; reopen TEAM-10 first$/m);
    assert.doesNotMatch(r.stdout, /DRY RUN|dry run:/);
    assert.equal(writes(env).length, 0);
  }
});

test('start without a path to the start status names the status and what to check', async () => {
  const env = epicEnv({ mutate: (seed) => { seed.workflows.Bug['To Do'] = seed.workflows.Bug['To Do'].filter((t) => t.to !== 'In Progress'); } });
  const r = await env.jac(['start', 'TEAM-15']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"start" is not available on TEAM-15/);
  assert.match(r.stderr, /^hint: the workflow has no transition from To Do to the start status; move TEAM-15 in Jira, or check actions\.work\.start in \.jira-agent\.json$/m);
  assert.equal(writes(env).length, 0);
});
