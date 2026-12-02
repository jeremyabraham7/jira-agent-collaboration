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

test('setFlag comments the caller-supplied reason when it sets, and nothing when it clears', async () => {
  const { epicEnv, commentTexts, writes } = require('./helpers');
  const env = epicEnv();
  const ctx = await createContext(env.deps, {});
  assert.equal(await setFlag(ctx, 'TEAM-10', true, 'needs the API change'), true);
  assert.equal(await setFlag(ctx, 'TEAM-10', false), true);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Flagged by jac: needs the API change']);
  assert.deepEqual(writes(env).map((c) => `${c.method} ${c.path.replace('/rest/api/3', '')}`), [
    'PUT /issue/TEAM-10', 'POST /issue/TEAM-10/comment', 'PUT /issue/TEAM-10',
  ]);
});

test('waits are remote links with the jac-wait: globalId; other remote links are not waits', async () => {
  const { epicEnv } = require('./helpers');
  const { WAIT_PREFIX, waitGlobalId, listWaits, addWait, removeWait } = require('../lib/waits');
  const env = epicEnv({
    mutate: (seed) => {
      seed.issues.find((i) => i.key === 'TEAM-10').remoteLinks = [
        { globalId: 'other:1', relationship: 'mentioned in', object: { url: 'https://example.com/doc', title: 'Doc' } },
      ];
    },
  });
  const ctx = await createContext(env.deps, {});
  assert.equal(WAIT_PREFIX, 'jac-wait:');
  assert.equal(waitGlobalId('https://github.com/example/app/pull/57'), 'jac-wait:https://github.com/example/app/pull/57');
  assert.deepEqual(await listWaits(ctx, 'TEAM-10'), []);

  // A change request from the code host is titled `<label>: <title>`.
  const { cr } = require('./helpers');
  const made = await addWait(ctx, 'TEAM-10', cr({ id: 57, title: 'API change' }));
  assert.equal(made.created, true);
  // A plain { url, title } is stored as given.
  await addWait(ctx, 'TEAM-10', { url: 'https://github.com/example/app/pull/58', title: 'example/app#58' });
  const waits = await listWaits(ctx, 'TEAM-10');
  assert.deepEqual(waits.map((w) => [w.url, w.title]), [
    ['https://github.com/example/app/pull/57', 'PR #57: API change'],
    ['https://github.com/example/app/pull/58', 'example/app#58'],
  ]);
  const stored = env.state.issueByKey('TEAM-10').remoteLinks.find((l) => l.globalId === 'jac-wait:https://github.com/example/app/pull/57');
  assert.equal(stored.relationship, 'waits on');

  await removeWait(ctx, 'TEAM-10', waits[0].id);
  assert.deepEqual((await listWaits(ctx, 'TEAM-10')).map((w) => w.url), ['https://github.com/example/app/pull/58']);
  assert.equal(env.state.issueByKey('TEAM-10').remoteLinks.length, 2, 'the other remote link stays');
});

test('stillBlocked: an open Blocks link or a wait keeps an issue blocked; closed blockers and exceptions do not', async () => {
  const { epicEnv } = require('./helpers');
  const { stillBlocked } = require('../lib/deps');
  const env = epicEnv({
    mutate: (seed) => {
      seed.issues.find((i) => i.key === 'TEAM-12').remoteLinks = [
        { globalId: 'jac-wait:https://github.com/example/app/pull/57', relationship: 'waits on', object: { url: 'https://github.com/example/app/pull/57', title: 'PR #57' } },
      ];
      seed.issues.find((i) => i.key === 'TEAM-16').links = [{ type: 'Blocks', outward: 'TEAM-10' }];
    },
  });
  const ctx = await createContext(env.deps, {});
  const board = await ctx.board();
  assert.equal(await stillBlocked(ctx, board.byKey['TEAM-17'], board), true);
  assert.equal(await stillBlocked(ctx, board.byKey['TEAM-17'], board, { exceptKey: 'TEAM-13' }), false);
  assert.equal(await stillBlocked(ctx, board.byKey['TEAM-10'], board), false, 'TEAM-16 is closed');
  const t12 = board.byKey['TEAM-12'];
  assert.equal(await stillBlocked(ctx, t12, board), true);
  const [wait] = await require('../lib/waits').listWaits(ctx, 'TEAM-12');
  assert.equal(await stillBlocked(ctx, t12, board, { exceptWaitId: wait.id }), false);
});

test('jira issue properties: get is null when absent, set and delete round-trip', async () => {
  const { epicEnv } = require('./helpers');
  const env = epicEnv();
  const ctx = await createContext(env.deps, {});
  assert.equal(await ctx.jira.getIssueProperty('TEAM-10', 'jac.flag'), null);
  await ctx.jira.setIssueProperty('TEAM-10', 'jac.flag', { by: 'acc-alex', at: '2026-11-23T12:00:00.000Z' });
  assert.deepEqual(await ctx.jira.getIssueProperty('TEAM-10', 'jac.flag'), { by: 'acc-alex', at: '2026-11-23T12:00:00.000Z' });
  await ctx.jira.deleteIssueProperty('TEAM-10', 'jac.flag');
  assert.equal(await ctx.jira.getIssueProperty('TEAM-10', 'jac.flag'), null);
});

test('flag ownership is the jac.flag issue property: set with the flag, cleared only when jac\'s and unblocked', async () => {
  const { epicEnv, writes, commentTexts } = require('./helpers');
  const { flagSteps, flagClearPlan, jacOwnsFlag, FLAG_PROPERTY } = require('../lib/deps');
  const env = epicEnv();
  const ctx = await createContext(env.deps, {});
  assert.equal(FLAG_PROPERTY, 'jac.flag');
  for (const step of flagSteps(ctx, 'TEAM-10', 'blocked by TEAM-13')) await step.run();
  assert.deepEqual(writes(env).map((c) => `${c.method} ${c.path.replace('/rest/api/3', '')}`), [
    'PUT /issue/TEAM-10/properties/jac.flag', 'PUT /issue/TEAM-10', 'POST /issue/TEAM-10/comment',
  ]);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Flagged by jac: blocked by TEAM-13']);
  assert.equal(await jacOwnsFlag(ctx, 'TEAM-10'), true);
  assert.equal(await jacOwnsFlag(ctx, 'TEAM-17'), false);

  const board = await ctx.board({ fresh: true });
  // TEAM-17: flagged, not by jac, and its only blocker is being removed.
  const hand = await flagClearPlan(ctx, board.byKey['TEAM-17'], board, { exceptKey: 'TEAM-13' });
  assert.deepEqual(hand, { steps: [], note: 'TEAM-17 stays flagged: the flag was not set by jac' });
  // TEAM-10: jac's flag and nothing blocks it.
  const mine = await flagClearPlan(ctx, board.byKey['TEAM-10'], board, {});
  assert.equal(mine.note, null);
  assert.equal(mine.steps.length, 1);
  await mine.steps[0].run();
  assert.equal(env.state.issueByKey('TEAM-10').flagged, false);
  assert.equal(await jacOwnsFlag(ctx, 'TEAM-10'), false);
  assert.equal(commentTexts(env, 'TEAM-10').length, 1, 'clearing posts no comment');
  // Still blocked: no steps and no note.
  env.state.issueByKey('TEAM-17').properties = { 'jac.flag': { by: 'acc-alex', at: '2026-11-19T10:00:00.000Z' } };
  assert.deepEqual(await flagClearPlan(ctx, board.byKey['TEAM-17'], board, {}), { steps: [], note: null });
});

test('a wait globalId is lower-cased, so a case-variant URL names the same wait', () => {
  const { waitGlobalId } = require('../lib/waits');
  assert.equal(waitGlobalId('https://github.com/Example/App/pull/57'), 'jac-wait:https://github.com/example/app/pull/57');
  assert.equal(waitGlobalId('https://github.com/Example/App/pull/57'), waitGlobalId('https://github.com/example/app/pull/57'));
});
