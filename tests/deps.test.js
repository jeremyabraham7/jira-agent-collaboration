'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { boardEnv, boardConfig } = require('./helpers');
const { createContext } = require('../lib/cli/context');
const { openBlockers, blocking, isFlaggedByJac, setFlag } = require('../lib/deps');

const config = boardConfig();
const comment = (text, created) => ({ text, created });

test('openBlockers lists inward Blocks links whose other side is open', async () => {
  const env = boardEnv({
    mutate: (seed) => {
      const t15 = seed.issues.find((i) => i.key === 'TEAM-15');
      t15.links.push({ type: 'Blocks', inward: 'TEAM-17' }); // TEAM-17 is Done
      t15.links.push({ type: 'Relates', inward: 'TEAM-10' }); // not a Blocks link
    },
  });
  const ctx = await createContext(env.deps, {});
  const snap = await ctx.snapshot();
  assert.deepEqual(openBlockers(snap.byKey['TEAM-15'], snap, ctx.config).map((l) => l.key), ['TEAM-16']);
  assert.deepEqual(openBlockers(snap.byKey['TEAM-16'], snap, ctx.config), []);
});

test('blocking lists the items an item blocks (outward Blocks links)', async () => {
  const env = boardEnv();
  const ctx = await createContext(env.deps, {});
  const snap = await ctx.snapshot();
  assert.deepEqual(blocking(snap.byKey['TEAM-16'], ctx.config).map((l) => l.key), ['TEAM-15']);
  assert.deepEqual(blocking(snap.byKey['TEAM-15'], ctx.config), []);
});

test('isFlaggedByJac reads the latest of the flag and clear comments', () => {
  assert.equal(isFlaggedByJac([]), false);
  assert.equal(isFlaggedByJac([comment('Flagged by jac: blocked by TEAM-16', '2026-11-20T10:00:00.000Z')]), true);
  assert.equal(isFlaggedByJac([
    comment('Flagged by jac: blocked by TEAM-16', '2026-11-20T10:00:00.000Z'),
    comment('Flag cleared by jac', '2026-11-21T10:00:00.000Z'),
  ]), false);
  assert.equal(isFlaggedByJac([
    comment('Flagged by jac: blocked by TEAM-16', '2026-11-22T10:00:00.000Z'),
    comment('Flag cleared by jac', '2026-11-21T10:00:00.000Z'),
  ]), true);
  assert.equal(isFlaggedByJac([comment('someone flagged this by hand', '2026-11-20T10:00:00.000Z')]), false);
});

test('setFlag writes the Impediment value and comments; off writes null', async () => {
  const env = boardEnv();
  const ctx = await createContext(env.deps, {});
  assert.equal(await setFlag(ctx, 'TEAM-15', true, 'TEAM-16'), true);
  assert.equal(env.state.issueByKey('TEAM-15').flagged, true);
  assert.equal(await setFlag(ctx, 'TEAM-15', false), true);
  assert.equal(env.state.issueByKey('TEAM-15').flagged, false);
  const puts = env.calls.filter((c) => c.method === 'PUT' && c.path.endsWith('/issue/TEAM-15'));
  assert.deepEqual(puts.map((c) => c.body.fields[config.fields.flagged]), [[{ value: 'Impediment' }], null]);
});

test('openBlockers and blocking read a Board, matching the Blocks link by id when the link carries one', async () => {
  const { epicEnv } = require('./helpers');
  const env = epicEnv();
  const ctx = await createContext(env.deps, {});
  const board = await ctx.board();
  assert.deepEqual(openBlockers(board.byKey['TEAM-17'], board, ctx.config).map((l) => l.key), ['TEAM-13']);
  assert.deepEqual(blocking(board.byKey['TEAM-13'], ctx.config).map((l) => l.key), ['TEAM-17']);
  assert.deepEqual(openBlockers(board.byKey['TEAM-2'], board, ctx.config).map((l) => l.key), ['TEAM-20']);

  // The board knows TEAM-13 is closed: no longer an open blocker.
  const closed = { ...board, byKey: { ...board.byKey, 'TEAM-13': { ...board.byKey['TEAM-13'], open: false } } };
  assert.deepEqual(openBlockers(board.byKey['TEAM-17'], closed, ctx.config), []);

  // By id: a renamed link type still matches; a name match with another id does not.
  const renamed = { ...ctx.config, links: { ...ctx.config.links, blocks: { id: '10000', name: 'Depends' } } };
  assert.deepEqual(openBlockers(board.byKey['TEAM-17'], board, renamed).map((l) => l.key), ['TEAM-13']);
  assert.deepEqual(blocking(board.byKey['TEAM-13'], renamed).map((l) => l.key), ['TEAM-17']);
  const otherId = { ...ctx.config, links: { ...ctx.config.links, blocks: { id: '10001', name: 'Blocks' } } };
  assert.deepEqual(openBlockers(board.byKey['TEAM-17'], board, otherId), []);
  assert.deepEqual(blocking(board.byKey['TEAM-13'], otherId), []);
  // No id configured: the name decides.
  const byName = { ...ctx.config, links: { ...ctx.config.links, blocks: { id: null, name: 'Blocks' } } };
  assert.deepEqual(blocking(board.byKey['TEAM-13'], byName).map((l) => l.key), ['TEAM-17']);
});
