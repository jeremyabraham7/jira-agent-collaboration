'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertMayRewrite, assertTopLevelAllowed } = require('../lib/guards');
const { RefusalError } = require('../lib/errors');
const { boardConfig } = require('./helpers');

const ctxOf = (flags = {}) => ({ config: boardConfig(), me: { accountId: 'acc-alex', displayName: 'Alex Rivera' }, flags });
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
  const focus = { key: 'TEAM-3', issueType: 'Task', items: [] };
  const epic = { key: 'TEAM-1', issueType: 'Epic' };
  const item = { key: 'TEAM-7', issueType: 'Sub-task' };
  for (const issue of [focus, epic]) {
    assert.throws(() => assertTopLevelAllowed(issue, ctxOf()), (e) => e instanceof RefusalError && e.override === 'allow-top-level');
    assert.doesNotThrow(() => assertTopLevelAllowed(issue, ctxOf({ 'allow-top-level': true })));
  }
  assert.doesNotThrow(() => assertTopLevelAllowed(item, ctxOf()));
});
