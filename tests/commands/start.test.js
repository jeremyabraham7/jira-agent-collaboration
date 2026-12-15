'use strict';
// jac start <key> on the Epic board (tests/fixtures/epic-board.json): me is
// acc-alex. TEAM-13 (need, To Do, Sam), TEAM-15 (Bug, To Do, unassigned),
// TEAM-19 (Sub-task, To Do, Sam), TEAM-10 (In Progress), TEAM-11 (In Review),
// TEAM-16 (Done), TEAM-22 (Parked: developing by category, not the start
// status). Work and step start both go to In Progress (10101), transition 11
// on the work types.
const test = require('node:test');
const assert = require('node:assert/strict');
const { epicEnv, writes, failOnce, cr, fakeHost } = require('../helpers');
const { JacError } = require('../../lib/errors');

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

// ---- --resume: back from review after an earlier request merged -------------

const setStatus = (key, status) => (seed) => { seed.issues.find((i) => i.key === key).status = status; };

test('start --resume moves an item in review back to the start status, with no comment', async () => {
  const env = epicEnv();
  const r = await env.jac(['start', 'TEAM-11', '--resume']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-11/transitions']);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  assert.equal(env.state.issueByKey('TEAM-11').comments.length, 0);
  assert.match(r.stdout, /^resumed TEAM-11 \(In Progress\)$/m);
  assert.match(r.stdout, /^TEAM-11 stays assigned to Sam Okafor$/m);
});

test('start --resume takes an unassigned item, as plain start does', async () => {
  const env = epicEnv({ mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-11').assignee = null; } });
  const r = await env.jac(['start', 'TEAM-11', '--resume']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-11/transitions', 'PUT /issue/TEAM-11/assignee']);
  assert.match(r.stdout, /^assigned TEAM-11 to Alex Rivera \(it was unassigned\)$/m);
});

test('plain start on an item in review still writes nothing, exits 0, and names --resume', async () => {
  const env = epicEnv();
  const r = await env.jac(['start', 'TEAM-11']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stdout, /^TEAM-11 is already past start \(In Review, stage in-review\)$/m);
  assert.match(r.stdout, /^to continue work on it after an earlier request merged: jac start TEAM-11 --resume$/m);
  // A verifying item is past start too, with no --resume line.
  const verifying = epicEnv({ mutate: setStatus('TEAM-11', 'Verifying') });
  const v = await verifying.jac(['start', 'TEAM-11']);
  assert.equal(v.code, 0, v.stderr);
  assert.doesNotMatch(v.stdout, /--resume/);
});

test('start --resume on an item already in the start status is "already started"', async () => {
  const env = epicEnv();
  const r = await env.jac(['start', 'TEAM-10', '--resume']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^TEAM-10 is already started \(In Progress\)$/m);
  assert.equal(writes(env).length, 0);
});

test('start --resume is refused on a closed issue, a step, an Epic, a verifying item, and an item not in review', async () => {
  const cases = [
    [{}, 'TEAM-16', /^error: TEAM-16 is closed \(Done\); start is for open work$/m],
    [{}, 'TEAM-19', /^error: TEAM-19 is a step: --resume moves a work item back from review$/m],
    [{}, 'TEAM-1', /TEAM-1 is an Epic.*never moves an Epic/],
    [{ mutate: setStatus('TEAM-11', 'Verifying') }, 'TEAM-11', /^error: TEAM-11 is Verifying \(stage verifying\): --resume moves a work item back from review$/m],
    [{}, 'TEAM-15', /^error: TEAM-15 is To Do \(stage backlog\): --resume moves a work item back from review$/m],
    [{}, 'TEAM-22', /^error: TEAM-22 is Parked \(stage developing\): --resume moves a work item back from review$/m],
  ];
  for (const [opts, key, said] of cases) {
    const env = epicEnv(opts);
    const r = await env.jac(['start', key, '--resume']);
    assert.equal(r.code, 1, key);
    assert.match(r.stderr, said, key);
    assert.equal(writes(env).length, 0, key);
  }
  const plain = epicEnv();
  const backlog = await plain.jac(['start', 'TEAM-15', '--resume']);
  assert.match(backlog.stderr, /^hint: to start it: jac start TEAM-15$/m);
});

test('start --resume takes no value', async () => {
  const env = epicEnv();
  const r = await env.jac(['start', 'TEAM-11', '--resume=yes']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--resume takes no value/);
  assert.equal(writes(env).length, 0);
});

test('start --resume warns about open requests naming the item, and still moves', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 45, title: 'TEAM-11 address autocomplete, part 2' }), cr({ id: 46, title: 'TEAM-11 docs' })]) });
  const r = await env.jac(['start', 'TEAM-11', '--resume']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /^warning: TEAM-11 has 2 open pull requests naming it \(PR #45, PR #46\); resuming anyway$/m);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
});

test('start --resume is not blocked by a code host that cannot be read', async () => {
  const env = epicEnv({ codeHost: fakeHost([], { unavailable: 'gh is not installed' }) });
  const r = await env.jac(['start', 'TEAM-11', '--resume']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  assert.match(r.stderr, /could not check for open pull requests naming TEAM-11/);
});

test('start --resume refuses an item outside scope unless --allow-outside', async () => {
  const outside = (seed, config) => { config.initiatives = { Launch: { epics: ['TEAM-2'], branches: [] }, Platform: config.initiatives.Platform }; };
  const env = epicEnv({ mutate: outside });
  const r = await env.jac(['start', 'TEAM-11', '--resume']);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /--allow-outside/);
  assert.equal(writes(env).length, 0);
});

test('start --resume under --dry-run --json sends nothing and prints the write on stderr', async () => {
  const env = epicEnv();
  const r = await env.jac(['start', 'TEAM-11', '--resume', '--dry-run', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stderr, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-11\/transitions/);
  assert.match(r.stderr, /^dry run: nothing was written$/m);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Review');
});

test('start --resume says when only some projects could be read, naming the open requests it saw', async () => {
  const codeHost = fakeHost([cr({ id: 45, title: 'TEAM-11 part 2' })]);
  const inner = codeHost.listOpen;
  codeHost.listOpen = async (p, o) => {
    if (p === 'other/lib') throw new JacError('pull requests in other/lib could not be read: HTTP 404');
    return inner(p, o);
  };
  const env = epicEnv({ codeHost, mutate: (seed, config) => { config.codeHost.projects = ['example/app', 'other/lib']; } });
  const r = await env.jac(['start', 'TEAM-11', '--resume']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  assert.match(r.stderr, /TEAM-11 has 1 open pull request naming it \(PR #45\)/);
  assert.match(r.stderr, /could not check every project for open pull requests naming TEAM-11 \(.*other\/lib.*HTTP 404.*\)/);
});
