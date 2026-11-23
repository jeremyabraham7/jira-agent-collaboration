'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { run } = require('../../lib/cli/main');
const { adfToText } = require('../../lib/adf');
const { JacError } = require('../../lib/errors');
const { boardEnv } = require('../helpers');
const { closeItem } = require('../../lib/commands/done');
const { createContext } = require('../../lib/cli/context');

async function jac(argv, opts) {
  const env = boardEnv(opts);
  const code = await run(argv, env.deps);
  return { code, env, ...env.io.text() };
}
const writes = (env) => env.calls.filter((c) => c.method !== 'GET' && !c.path.endsWith('/search/jql'));
const commentTexts = (env, key) => env.state.issueByKey(key).comments.map((c) => adfToText(c.body));
// This board's Sub-task workflow only closes from In Progress; open it up from To Do.
const closableFromTodo = (seed) => {
  seed.workflows['Sub-task']['To Do'].push({ id: '31', name: 'Done', to: 'Done' });
};

test('done comments the note and closes the item', async () => {
  // TEAM-12 (the open Review of TEAM-11) is done, so rule 3 lets TEAM-11 close.
  const reviewed = (seed) => { seed.issues.find((i) => i.key === 'TEAM-12').status = 'Done'; };
  const r = await jac(['done', 'TEAM-11', '--note', 'merged #41'], { mutate: reviewed });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^done TEAM-11\b/);
  assert.equal(r.env.state.issueByKey('TEAM-11').status, 'Done');
  assert.deepEqual(commentTexts(r.env, 'TEAM-11'), ['merged #41']);
});

test('done reports a half-done close when the transition fails after the note posted', async () => {
  const env = boardEnv({ mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-12').status = 'Done'; } });
  const real = env.deps.transport;
  env.deps.transport = {
    request(method, route, opts) {
      if (method === 'POST' && route.endsWith('/transitions')) return Promise.reject(new JacError('Field resolution is required.'));
      return real.request(method, route, opts);
    },
  };
  const code = await run(['done', 'TEAM-11', '--note', 'merged #41'], env.deps);
  const { stdout, stderr } = env.io.text();
  assert.equal(code, 1);
  assert.match(stdout, /^written: commented on TEAM-11$/m);
  assert.match(stdout, /^to finish: move TEAM-11 to Done in Jira/m);
  assert.match(stderr, /stopped partway: Field resolution is required/);
});

test('done refuses decide items and focuses', async () => {
  for (const [key, pattern] of [['TEAM-7', /use decide/], ['TEAM-8', /use decide/], ['TEAM-3', /focus/], ['TEAM-1', /Epic|initiative/]]) {
    const r = await jac(['done', key, '--note', 'x'], { mutate: closableFromTodo });
    assert.equal(r.code, 1, `${key}: ${r.stderr}`);
    assert.match(r.stderr, pattern);
    assert.equal(writes(r.env).length, 0);
  }
});

test('done needs --note', async () => {
  const r = await jac(['done', 'TEAM-11']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--note/);
});

test('closeItem writes nothing when the transition is unavailable', async () => {
  // TEAM-9 is To Do; this workflow has no direct To Do -> Done.
  const r = await jac(['done', 'TEAM-9', '--note', 'x']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"close" is not available on TEAM-9 from "To Do"/);
  assert.equal(writes(r.env).length, 0);
  assert.deepEqual(commentTexts(r.env, 'TEAM-9'), []);
});

test('closeItem takes the action and level from its options', async () => {
  const env = boardEnv();
  const ctx = await createContext(env.deps, {});
  const item = (await ctx.snapshot()).byKey['TEAM-11'];
  await assert.rejects(closeItem(ctx, item, { note: 'x', action: 'no-such-action' }), JacError);
  assert.equal(writes(env).length, 0);
  await closeItem(ctx, item, { note: 'shipped' });
  assert.equal(env.state.issueByKey('TEAM-11').status, 'Done');
});

test('decide records "Decided by" and lists who is not on record', async () => {
  const r = await jac(['decide', 'TEAM-7', '--by', 'alex', '--answer', 'Use the hosted checkout'], {
    mutate: (seed) => {
      closableFromTodo(seed);
      seed.issues.find((i) => i.key === 'TEAM-7').comments = [{ author: 'acc-sam', body: 'I would take option A', created: '2026-11-22T10:00:00.000Z' }];
    },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'decided TEAM-7 — not on record: Pat Quinn\n');
  assert.equal(r.env.state.issueByKey('TEAM-7').status, 'Done');
  assert.deepEqual(commentTexts(r.env, 'TEAM-7').slice(-1), ['Decided by Alex Rivera, 2026-11-23: Use the hosted checkout']);
});

test('decide counts the decider as on record and prints nothing extra when all are', async () => {
  const r = await jac(['decide', 'TEAM-8', '--by', 'alex', '--answer', 'Go'], { mutate: closableFromTodo });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'decided TEAM-8\n');
});

test('decide only takes Decide / Work through items and needs --by and --answer', async () => {
  const need = await jac(['decide', 'TEAM-10', '--by', 'alex', '--answer', 'x'], { mutate: closableFromTodo });
  assert.equal(need.code, 1);
  assert.match(need.stderr, /only for those/);
  const missing = await jac(['decide', 'TEAM-7', '--answer', 'x']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--by/);
  assert.equal(writes(need.env).length + writes(missing.env).length, 0);
});
