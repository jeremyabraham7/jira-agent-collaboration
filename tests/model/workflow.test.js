'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { stageOf, pickTransition, resolveAction } = require('../../lib/model/workflow');

const config = {
  stages: { backlog: ['To Do'], developing: ['In Progress'], 'in-review': ['In Review'], testing: [], done: ['Done'] },
  actions: { item: { start: 'In Progress', approve: 'Approve', close: 'Shipped', 'submit-review': null }, focus: {} },
};
const transitions = [
  { id: '11', name: 'Start', to: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
  { id: '21', name: 'Approve', to: { name: 'Done', statusCategory: { key: 'done' } } },
];

test('stageOf maps status names case-insensitively, else null', () => {
  assert.equal(stageOf('in progress', config), 'developing');
  assert.equal(stageOf('Done', config), 'done');
  assert.equal(stageOf('Mystery', config), null);
  assert.equal(stageOf(undefined, config), null);
});

test('pickTransition by name, then by target status', () => {
  assert.equal(pickTransition(transitions, 'approve').id, '21');
  assert.equal(pickTransition(transitions, 'In Progress').id, '11');
  assert.equal(pickTransition(transitions, 'Nope'), null);
  assert.equal(pickTransition(transitions, null), null);
});

test('resolveAction reports available transitions when missing', async () => {
  const jira = {
    getTransitions: async () => transitions,
    getIssue: async () => ({ fields: { status: { name: 'To Do' } } }),
  };
  const ok = await resolveAction(jira, 'TEAM-1', 'item', 'start', config);
  assert.equal(ok.transition.id, '11');
  assert.equal(ok.error, undefined);

  const bad = await resolveAction(jira, 'TEAM-1', 'item', 'close', config);
  assert.equal(bad.transition, null);
  assert.equal(bad.error, '"close" is not available on TEAM-1 from "To Do" (available: Start, Approve)');

  const unset = await resolveAction(jira, 'TEAM-1', 'item', 'submit-review', config);
  assert.equal(unset.transition, null);
  assert.equal(unset.error, 'actions.item.submit-review is not set in .jira-agent.json');
});

test('resolveAction still reports without getIssue', async () => {
  const jira = { getTransitions: async () => [] };
  const r = await resolveAction(jira, 'TEAM-2', 'item', 'start', config);
  assert.equal(r.error, '"start" is not available on TEAM-2 from "unknown" (available: none)');
});
