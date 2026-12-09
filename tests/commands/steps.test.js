'use strict';
// lib/commands/steps.js finishSteps: what a partway failure prints.
const test = require('node:test');
const assert = require('node:assert/strict');
const { finishSteps } = require('../../lib/commands/steps');

function fakeCtx() {
  const lines = [];
  return { lines, out: (line) => lines.push(line) };
}

test('finishSteps prints each distinct to-finish line once, in order, and a todo may be decided at failure time', async () => {
  const ctx = fakeCtx();
  let firstDone = false;
  const steps = [
    { todo: 'jac block TEAM-10 --on TEAM-13', run: async () => { firstDone = true; return 'linked TEAM-13 blocks TEAM-10'; } },
    { todo: 'jac block TEAM-10 --on TEAM-13', run: async () => { throw new Error('socket hang up'); } },
    { todo: 'jac block TEAM-10 --on TEAM-13', run: async () => 'never' },
    { todo: () => (firstDone ? 'jac comment TEAM-10 --text x' : 'jac block TEAM-10 --on TEAM-13'), run: async () => 'never' },
    { todo: 'jac block TEAM-10 --on TEAM-13', run: async () => 'never' },
  ];
  await assert.rejects(finishSteps(ctx, [], steps), /stopped partway: socket hang up/);
  assert.deepEqual(ctx.lines, [
    'written: linked TEAM-13 blocks TEAM-10',
    'to finish: jac block TEAM-10 --on TEAM-13',
    'to finish: jac comment TEAM-10 --text x',
  ]);
});

test('finishSteps with nothing written says so', async () => {
  const ctx = fakeCtx();
  await assert.rejects(finishSteps(ctx, [], [{ todo: 'a', run: async () => { throw new Error('no'); } }, { todo: 'a', run: async () => 'x' }]));
  assert.deepEqual(ctx.lines, ['written: nothing', 'to finish: a']);
});

const { RefusalError } = require('../../lib/errors');

test('finishSteps rethrows a refusal of the first write as is, printing nothing', async () => {
  const ctx = fakeCtx();
  const refusal = new RefusalError('this jac is 0.1.0; this repository needs 99.0.0 or newer', { override: 'allow-stale' });
  let ran = false;
  await assert.rejects(
    finishSteps(ctx, [], [{ todo: 'a', run: async () => { throw refusal; } }, { todo: 'b', run: async () => { ran = true; return 'x'; } }]),
    (e) => e === refusal,
  );
  assert.deepEqual(ctx.lines, []);
  assert.equal(ran, false);
});

test('finishSteps still reports a refusal after a write as a partial write', async () => {
  const ctx = fakeCtx();
  const refusal = new RefusalError('refused later', { override: 'allow-stale' });
  await assert.rejects(
    finishSteps(ctx, [], [{ todo: 'a', run: async () => 'wrote a' }, { todo: 'b', run: async () => { throw refusal; } }]),
    (e) => !(e instanceof RefusalError) && /stopped partway: refused later/.test(e.message),
  );
  assert.deepEqual(ctx.lines, ['written: wrote a', 'to finish: b']);
});

test('finishSteps reports a refusal as partial when the caller already wrote something', async () => {
  const ctx = fakeCtx();
  await assert.rejects(
    finishSteps(ctx, ['created TEAM-30'], [{ todo: 'a', run: async () => { throw new RefusalError('no'); } }]),
    /stopped partway: no/,
  );
  assert.deepEqual(ctx.lines, ['written: created TEAM-30', 'to finish: a']);
});
