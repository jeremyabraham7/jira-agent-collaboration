'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertMayRewrite, assertTopLevelAllowed } = require('../lib/guards');
const { RefusalError } = require('../lib/errors');
const { epicConfig } = require('./helpers');

const ctxOf = (flags = {}) => ({ config: epicConfig(), me: { accountId: 'acc-alex', displayName: 'Alex Rivera' }, flags });
const person = (accountId) => ({ accountId, displayName: accountId });

test('assertMayRewrite refuses another person\'s item unless --allow-others-item', () => {
  const theirs = { key: 'TEAM-8', assignee: person('acc-sam'), reporter: person('acc-jo') };
  assert.throws(() => assertMayRewrite(theirs, ctxOf()), (e) => e instanceof RefusalError && e.override === 'allow-others-item' && /TEAM-8/.test(e.message));
  assert.doesNotThrow(() => assertMayRewrite(theirs, ctxOf({ 'allow-others-item': true })));
  // mine as assignee, as reporter, or not owned by someone else on both counts: allowed
  assert.doesNotThrow(() => assertMayRewrite({ key: 'TEAM-1', assignee: person('acc-alex'), reporter: person('acc-sam') }, ctxOf()));
  assert.doesNotThrow(() => assertMayRewrite({ key: 'TEAM-1', assignee: person('acc-sam'), reporter: person('acc-alex') }, ctxOf()));
  assert.doesNotThrow(() => assertMayRewrite({ key: 'TEAM-1', assignee: null, reporter: person('acc-sam') }, ctxOf()));
});

test('assertTopLevelAllowed refuses editing a focus or Epic unless --allow-top-level', () => {
  const focus = { key: 'TEAM-3', typeId: '10001', issueType: 'Epic', items: [] };
  const epic = { key: 'TEAM-1', typeId: '10001', issueType: 'Epic' };
  const item = { key: 'TEAM-18', typeId: '10004', issueType: 'Sub-task' };
  for (const issue of [focus, epic]) {
    assert.throws(() => assertTopLevelAllowed(issue, ctxOf()), (e) => e instanceof RefusalError && e.override === 'allow-top-level');
    assert.doesNotThrow(() => assertTopLevelAllowed(issue, ctxOf({ 'allow-top-level': true })));
  }
  assert.doesNotThrow(() => assertTopLevelAllowed(item, ctxOf()));
  assert.doesNotThrow(() => assertTopLevelAllowed({ key: 'TEAM-12', typeId: '10003', issueType: 'Task' }, ctxOf()));
});

test('isTopLevel reads a board issue by type id only: an Epic is top level, nothing is by name', async () => {
  const { isTopLevel } = require('../lib/guards');
  const { epicConfig } = require('./helpers');
  const config = epicConfig();
  assert.equal(isTopLevel({ key: 'TEAM-1', typeId: '10001', issueType: 'Epic' }, config), true);
  assert.equal(isTopLevel({ key: 'TEAM-1', typeId: 10001, issueType: 'Renamed' }, config), true);
  assert.equal(isTopLevel({ key: 'TEAM-12', typeId: '10003', issueType: 'Task' }, config), false);
  assert.equal(isTopLevel({ key: 'TEAM-18', typeId: '10004', issueType: 'Sub-task' }, config), false);
  // A board Focus carries items.
  assert.equal(isTopLevel({ key: 'TEAM-2', typeId: '10001', items: [] }, config), true);
  // No types.focus configured: no type name decides, and nothing throws.
  const untyped = epicConfig({ types: { focus: null, work: [], task: null, decision: null, step: null } });
  assert.equal(isTopLevel({ key: 'TEAM-1', typeId: '10001', issueType: 'Epic' }, untyped), false);
  assert.equal(isTopLevel({ key: 'TEAM-1', issueType: 'Epic' }, { ...untyped, types: undefined }), false);
  assert.equal(isTopLevel({ key: 'TEAM-2', typeId: '10001', items: [] }, untyped), true);
});
