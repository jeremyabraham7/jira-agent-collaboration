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
