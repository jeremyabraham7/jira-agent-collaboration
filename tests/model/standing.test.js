'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { standing } = require('../../lib/model/standing');
const { loadBoard } = require('../../lib/model/board');
const { createContext } = require('../../lib/cli/context');
const { epicEnv, epicConfig, cr } = require('../helpers');

let board;
let env; // { board, config, today }: the standing() options, dates mode
let sprint; // the same in sprint mode

before(async () => {
  const fixture = epicEnv();
  board = await loadBoard(await createContext(fixture.deps, {}));
  env = { board, config: epicConfig(), today: '2026-11-23' };
  sprint = { ...env, config: epicConfig({ dating: { mode: 'sprint' } }) };
});

// A copy of a board issue with `changes` applied (the board itself stays shared).
const variant = (key, changes) => ({ ...board.byKey[key], ...changes });

test('in review is waiting on the verify step assignee, not late', () => {
  const s = standing(board.byKey['TEAM-11'], env);
  assert.equal(s.state, 'waiting');
  assert.deepEqual(s.waitingOn.map((p) => p.accountId), ['acc-jo']);
  assert.deepEqual(s.waitingOn, [{ accountId: 'acc-jo', displayName: 'Jo Lindqvist' }]);
  assert.equal(s.reason, 'in review');
  // A past due date does not make it late: waiting wins.
  assert.equal(standing(variant('TEAM-11', { due: '2026-11-02' }), sprint).state, 'waiting');
});

test('in review with no step waits on the requested reviewers of its change request', () => {
  const item = variant('TEAM-11', { steps: [] });
  const changeRequests = [cr({
    id: 12, title: 'TEAM-11 checkout copy', keys: ['TEAM-11'], state: 'open',
    reviewers: [{ login: 'alex-r', state: 'requested' }, { login: 'sam-o', state: 'approved' }],
  })];
  const s = standing(item, { ...env, changeRequests });
  assert.equal(s.state, 'waiting');
  assert.deepEqual(s.waitingOn.map((p) => p.accountId), ['acc-alex']);
  assert.deepEqual(s.waitingOn, [{ accountId: 'acc-alex', displayName: 'Alex Rivera' }]);
});

test('reviewers whose state was not read are never waited on: the reason says the state is unknown', () => {
  const item = variant('TEAM-11', { steps: [] });
  const unread = cr({
    provider: 'gitlab', host: 'gitlab.com', id: 12, title: 'TEAM-11 checkout copy', reviewerStatesRead: false,
    reviewers: [{ login: 'alex-r', state: 'requested' }, { login: 'jo-l', state: 'requested' }],
  });
  const s = standing(item, { ...env, changeRequests: [unread] });
  assert.deepEqual(s, { state: 'waiting', waitingOn: [], reason: 'in review (review state unknown: alex-r, jo-l)' });
  // A read change request beside it still names its requested reviewers.
  const read = cr({ id: 13, title: 'TEAM-11 more', reviewers: [{ login: 'sam-o', state: 'requested' }] });
  assert.deepEqual(standing(item, { ...env, changeRequests: [unread, read] }).waitingOn, [{ accountId: 'acc-sam', displayName: 'Sam Okafor' }]);
  // An unread change request with no reviewers says nothing.
  assert.equal(standing(item, { ...env, changeRequests: [{ ...unread, reviewers: [] }] }).reason, 'in review');
  // A Verify step or the reviewer field decides before any change request.
  assert.equal(standing(board.byKey['TEAM-11'], { ...env, changeRequests: [unread] }).reason, 'in review');
});

test('waiting sources: closed steps, the reviewer field, unknown logins, other change requests, none', () => {
  const closedStep = { ...board.byKey['TEAM-18'], open: false };
  const changeRequests = [
    cr({ id: 1, keys: ['TEAM-11'], state: 'open', reviewers: [{ login: 'outside-dev', state: 'requested' }, { login: 'jo-l', state: 'requested' }] }),
    cr({ id: 2, keys: ['TEAM-11'], state: 'merged', reviewers: [{ login: 'sam-o', state: 'requested' }] }),
    cr({ id: 3, keys: ['TEAM-10'], state: 'open', reviewers: [{ login: 'sam-o', state: 'requested' }] }),
    cr({ id: 4, keys: ['TEAM-11'], state: 'open', reviewers: [{ login: 'jo-l', state: 'requested' }] }),
  ];
  // A closed verify step is not waited on; the change request's requested reviewers are,
  // unknown logins as { login }, each person once, merged and unrelated requests ignored.
  assert.deepEqual(standing(variant('TEAM-11', { steps: [closedStep] }), { ...env, changeRequests }).waitingOn,
    [{ login: 'outside-dev' }, { accountId: 'acc-jo', displayName: 'Jo Lindqvist' }]);
  // The reviewer field comes after verify-step assignees and before the change request (ruling 17).
  const reviewer = { accountId: 'acc-pat', displayName: 'Pat Quinn' };
  assert.deepEqual(standing(variant('TEAM-11', { steps: [], reviewer }), { ...env, changeRequests }).waitingOn, [reviewer]);
  assert.deepEqual(standing(variant('TEAM-11', { reviewer }), env).waitingOn.map((p) => p.accountId), ['acc-jo']);
  // A verify step with no assignee falls through to the next source.
  const unassigned = { ...board.byKey['TEAM-18'], assignee: null };
  assert.deepEqual(standing(variant('TEAM-11', { steps: [unassigned], reviewer }), env).waitingOn, [reviewer]);
  // Nothing to wait on: waiting on no one, still not late.
  const none = standing(variant('TEAM-11', { steps: [] }), env);
  assert.deepEqual([none.state, none.waitingOn], ['waiting', []]);
  // Verifying is waiting too.
  const verifying = standing(variant('TEAM-10', { stage: 'verifying', due: '2026-11-02' }), env);
  assert.deepEqual([verifying.state, verifying.reason], ['waiting', 'verifying']);
});

test('sprint mode: work in an ended sprint is late; work in no sprint is backlog; work in the active sprint is on track', () => {
  const late = standing(board.byKey['TEAM-12'], sprint);
  assert.equal(late.state, 'late');
  assert.equal(late.reason, 'sprint Sprint 7 ended 2026-11-20');
  assert.deepEqual(late.waitingOn, []);
  assert.equal(standing(board.byKey['TEAM-21'], sprint).state, 'backlog');
  assert.equal(standing(board.byKey['TEAM-10'], sprint).state, 'on-track');
  assert.equal(standing(board.byKey['TEAM-10'], sprint).reason, 'in sprint Sprint 8');
  assert.equal(standing(board.byKey['TEAM-21'], sprint).reason, 'in no sprint');
  // A closed sprint is ended even before its end date; one ending today has not ended.
  const sprints = (list) => variant('TEAM-12', { sprints: list });
  assert.equal(standing(sprints([{ id: 9, name: 'Sprint 9', state: 'closed', endDate: '2026-12-01T17:00:00.000Z' }]), sprint).state, 'late');
  assert.equal(standing(sprints([{ id: 9, name: 'Sprint 9', state: 'active', endDate: '2026-11-23T17:00:00.000Z' }]), sprint).state, 'on-track');
  assert.equal(standing(sprints([{ id: 9, name: 'Sprint 9', state: 'future', endDate: null }]), sprint).state, 'on-track');
  assert.equal(standing(sprints([{ id: 9, name: 'Sprint 9', state: 'closed', endDate: null }]), sprint).reason, 'sprint Sprint 9 closed');
  // A future sprint has not ended, even past its planned end date.
  assert.equal(standing(sprints([{ id: 9, name: 'Sprint 9', state: 'future', endDate: '2026-11-20T17:00:00.000Z' }]), sprint).state, 'on-track');
  // Ended in several sprints: the reason names the one that ended last.
  const twice = standing(sprints([
    { id: 6, name: 'Sprint 6', state: 'closed', endDate: '2026-11-06T17:00:00.000Z' },
    { id: 7, name: 'Sprint 7', state: 'closed', endDate: '2026-11-20T17:00:00.000Z' },
  ]), sprint);
  assert.deepEqual([twice.state, twice.reason], ['late', 'sprint Sprint 7 ended 2026-11-20']);
  // A due date set on sprint-mode work still counts.
  const due = standing(variant('TEAM-10', { due: '2026-11-20' }), sprint);
  assert.deepEqual([due.state, due.reason], ['late', 'due 2026-11-20']);
});

test('dates mode: undated work is undated; a need past its due date is late in both modes', () => {
  assert.equal(standing(board.byKey['TEAM-10'], env).state, 'undated');
  const need = standing(board.byKey['TEAM-13'], env);
  assert.deepEqual([need.state, need.reason], ['late', 'due 2026-11-20']);
  assert.equal(standing(board.byKey['TEAM-13'], sprint).state, 'late');
  // Sprints do not matter in dates mode.
  assert.equal(standing(board.byKey['TEAM-12'], env).state, 'undated');
  assert.equal(standing(variant('TEAM-10', { due: '2026-11-23' }), env).state, 'on-track');
});

test('needs, decisions and verify steps without a due date are undated in both modes; dated ones are on track', () => {
  for (const options of [env, sprint]) {
    assert.equal(standing(variant('TEAM-13', { due: null }), options).state, 'undated');
    assert.equal(standing(variant('TEAM-14', { due: null }), options).state, 'undated');
    assert.equal(standing(variant('TEAM-18', { due: null }), options).state, 'undated');
    assert.equal(standing(board.byKey['TEAM-14'], options).state, 'on-track');
    assert.equal(standing(board.byKey['TEAM-18'], options).state, 'on-track');
  }
  // A plain step and an Epic are never undated.
  assert.equal(standing(board.byKey['TEAM-19'], env).state, 'on-track');
  assert.equal(standing(board.byKey['TEAM-3'], env).state, 'on-track');
});

test('a later-labeled unassigned item is backlog', () => {
  assert.equal(standing(board.byKey['TEAM-15'], env).state, 'backlog');
  assert.equal(standing(board.byKey['TEAM-15'], sprint).state, 'backlog');
  assert.equal(standing(variant('TEAM-15', { due: '2026-11-02' }), env).state, 'backlog');
  // Assigned, or already started, it is ordinary work again.
  assert.equal(standing(variant('TEAM-15', { assignee: { accountId: 'acc-sam', displayName: 'Sam Okafor' } }), env).state, 'undated');
  assert.equal(standing(variant('TEAM-15', { stage: 'developing', statusCategory: 'indeterminate' }), env).state, 'undated');
  // The label name comes from config.
  const renamed = { ...env, config: epicConfig({ labels: { later: 'someday' } }) };
  assert.equal(standing(board.byKey['TEAM-15'], renamed).state, 'undated');
  assert.equal(standing(variant('TEAM-15', { labels: ['someday'] }), renamed).state, 'backlog');
});

test('a closed issue is closed whatever else is true', () => {
  const s = standing(board.byKey['TEAM-16'], env);
  assert.deepEqual(s, { state: 'closed', waitingOn: [], reason: 'closed' });
  assert.equal(standing(variant('TEAM-15', { open: false }), env).state, 'closed');
  assert.equal(standing(variant('TEAM-13', { open: false }), env).state, 'closed');
});

test('sprint mode with no sprint field configured: no sprint lateness, but due dates, waiting and later still apply', () => {
  const config = epicConfig({ dating: { mode: 'sprint' }, fields: { flagged: 'customfield_10021', startDate: 'customfield_10015', reviewer: null } });
  assert.equal(config.fields.sprint ?? null, null);
  const noField = { ...env, config };
  const work = standing(variant('TEAM-10', { sprints: [] }), noField);
  assert.deepEqual([work.state, work.reason], ['on-track', 'sprint field not configured']);
  assert.equal(standing(variant('TEAM-12', { sprints: [] }), noField).state, 'on-track');
  const due = standing(variant('TEAM-10', { sprints: [], due: '2026-11-20' }), noField);
  assert.deepEqual([due.state, due.reason], ['late', 'due 2026-11-20']);
  assert.equal(standing(variant('TEAM-11', { sprints: [] }), noField).state, 'waiting');
  assert.equal(standing(variant('TEAM-15', { sprints: [] }), noField).state, 'backlog');
});

test('an open Blocks blocker makes an item waiting on the blocker\'s assignee, never late', () => {
  // TEAM-17 is blocked by TEAM-13 (open, Sam Okafor) and flagged.
  const s = standing(board.byKey['TEAM-17'], env);
  assert.deepEqual(s, { state: 'waiting', waitingOn: [{ accountId: 'acc-sam', displayName: 'Sam Okafor' }], reason: 'blocked by TEAM-13' });
  // Blocked and past due: waiting, not late; in sprint mode with no sprint too.
  assert.equal(standing(variant('TEAM-17', { due: '2026-11-02' }), env).state, 'waiting');
  assert.equal(standing(variant('TEAM-17', { flagged: false }), sprint).state, 'waiting');
  // An unassigned blocker: waiting on nobody, still named in the reason.
  const unassigned = { ...board, byKey: { ...board.byKey, 'TEAM-13': { ...board.byKey['TEAM-13'], assignee: null } } };
  assert.deepEqual(standing(variant('TEAM-17', { flagged: false }), { ...env, board: unassigned }),
    { state: 'waiting', waitingOn: [], reason: 'blocked by TEAM-13' });
});

test('a closed blocker does not make an item waiting', () => {
  const closed = { ...board, byKey: { ...board.byKey, 'TEAM-13': { ...board.byKey['TEAM-13'], open: false } } };
  const s = standing(variant('TEAM-17', { flagged: false }), { ...env, board: closed });
  assert.equal(s.state, 'undated');
  assert.equal(standing(variant('TEAM-17', { flagged: false, due: '2026-11-02' }), { ...env, board: closed }).state, 'late');
});

test('the Flagged field alone makes an item waiting, with no one named', () => {
  const s = standing(variant('TEAM-10', { flagged: true, due: '2026-11-02' }), env);
  assert.deepEqual(s, { state: 'waiting', waitingOn: [], reason: 'flagged' });
  // A closed issue stays closed, a later backlog item stays backlog.
  assert.equal(standing(variant('TEAM-16', { flagged: true }), env).state, 'closed');
  assert.equal(standing(variant('TEAM-15', { flagged: true }), env).state, 'backlog');
});

test('blocked and in review keeps the review wait', () => {
  const s = standing(variant('TEAM-17', { stage: 'in-review', steps: board.byKey['TEAM-11'].steps }), env);
  assert.deepEqual(s, { state: 'waiting', waitingOn: [{ accountId: 'acc-jo', displayName: 'Jo Lindqvist' }], reason: 'in review' });
});
