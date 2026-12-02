'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { kindOf, createSpec, kindClause, KIND_LABEL } = require('../../lib/model/types');
const { JacError } = require('../../lib/errors');
const { createFakeJira } = require('../../lib/transport/fake');
const { createJira } = require('../../lib/jira/api');
const { epicConfig, EPIC_CONFIG, loadFixture } = require('../helpers');

test('kindOf follows type then label', () => {
  const c = epicConfig();
  assert.equal(kindOf({ typeId: '10002', labels: [] }, c), 'work');
  assert.equal(kindOf({ typeId: '10003', labels: ['jac-need'] }, c), 'need');
  assert.equal(kindOf({ typeId: '10003', labels: ['jac-decision'] }, c), 'decision');
  assert.equal(kindOf({ typeId: '10004', isSubtask: true, labels: ['jac-verify'], parentIsItem: true }, c), 'verify');
  assert.equal(kindOf({ typeId: '10004', isSubtask: true, labels: [], parentIsItem: true }, c), 'step');
  assert.equal(kindOf({ typeId: '19999', labels: [] }, c), 'other');
});

test('kindOf never throws on an issue the config does not know', () => {
  const c = epicConfig();
  assert.equal(kindOf({ typeId: '19999' }, c), 'other');
  assert.equal(kindOf({}, c), 'other');
  assert.equal(kindOf({ typeId: null, labels: null }, c), 'other');
  // A sub-task whose parent is not an item, without the verify label.
  assert.equal(kindOf({ typeId: '10004', isSubtask: true, labels: [], parentIsItem: false }, c), 'other');
  // A config with no types at all.
  assert.equal(kindOf({ typeId: '10002', labels: ['jac-need'] }, {}), 'need');
  assert.equal(kindOf({ typeId: '10002', labels: [] }, {}), 'other');
});

test('kindOf ignores the summary entirely', () => {
  const c = epicConfig();
  assert.equal(kindOf({ typeId: '10002', labels: [], summary: 'Need: logo files' }, c), 'work');
  assert.equal(kindOf({ typeId: '19999', labels: [], summary: 'Decide: pricing' }, c), 'other');
});

test('kindOf uses the configured label names', () => {
  const c = epicConfig({ labels: { need: 'ask', decision: 'call', verify: 'check' } });
  assert.equal(kindOf({ typeId: '10003', labels: ['ask'] }, c), 'need');
  assert.equal(kindOf({ typeId: '10003', labels: ['call'] }, c), 'decision');
  assert.equal(kindOf({ typeId: '10004', isSubtask: true, labels: ['check'], parentIsItem: true }, c), 'verify');
  assert.equal(kindOf({ typeId: '10003', labels: ['jac-need'] }, c), 'work');
});

test('a Decision issue type wins over the label fallback', () => {
  const c = epicConfig({ types: { ...EPIC_CONFIG.types, decision: { id: '10006', name: 'Decision' } } });
  assert.equal(kindOf({ typeId: '10006', labels: [] }, c), 'decision');
  assert.equal(kindOf({ typeId: '10006', labels: ['jac-need'] }, c), 'decision');
  assert.deepEqual(createSpec('decision', {}, c), { typeId: '10006', labels: [] });
});

test('createSpec for need and label-decision uses types.task plus the label', () => {
  assert.deepEqual(createSpec('need', {}, epicConfig()), { typeId: '10003', labels: ['jac-need'] });
  assert.deepEqual(createSpec('decision', {}, epicConfig()), { typeId: '10003', labels: ['jac-decision'] });
});

test('createSpec for work defaults to the first work type and accepts --type by name or id', () => {
  const c = epicConfig();
  assert.deepEqual(createSpec('work', {}, c), { typeId: '10002', labels: [] });
  assert.deepEqual(createSpec('work', { type: 'bug' }, c), { typeId: '10005', labels: [] });
  assert.deepEqual(createSpec('work', { type: '10003' }, c), { typeId: '10003', labels: [] });
});

test('createSpec for verify uses types.step plus the verify label', () => {
  assert.deepEqual(createSpec('verify', {}, epicConfig()), { typeId: '10004', labels: ['jac-verify'] });
});

test('createSpec rejects an unknown --type and lists the configured work types', () => {
  assert.throws(() => createSpec('work', { type: 'Chore' }, epicConfig()), /Story, Task, Bug/);
  assert.throws(() => createSpec('work', { type: 'Chore' }, epicConfig()), JacError);
});

test('createSpec names the missing types.* key', () => {
  const c = epicConfig({ types: { focus: null, work: [], task: null, decision: null, step: null } });
  assert.throws(() => createSpec('work', {}, c), (e) => e instanceof JacError && /types\.work/.test(e.message));
  assert.throws(() => createSpec('need', {}, c), (e) => e instanceof JacError && /types\.task/.test(e.message));
  assert.throws(() => createSpec('decision', {}, c), (e) => e instanceof JacError && /types\.task/.test(e.message));
  assert.throws(() => createSpec('verify', {}, c), (e) => e instanceof JacError && /types\.step/.test(e.message));
  assert.throws(() => createSpec('step', {}, epicConfig()), (e) => e instanceof JacError && /step/.test(e.message));
});

test('kindClause builds JQL from type ids and labels only', () => {
  const c = epicConfig();
  assert.equal(kindClause('work', c), 'type in (10002, 10003, 10005) AND (labels is EMPTY OR labels not in ("jac-need", "jac-decision"))');
  assert.equal(kindClause('need', c), 'labels = "jac-need"');
  assert.equal(kindClause('decision', c), 'labels = "jac-decision"');
  assert.equal(kindClause('verify', c), 'type = 10004 AND labels = "jac-verify"');
  const typed = epicConfig({ types: { ...EPIC_CONFIG.types, decision: { id: '10006', name: 'Decision' } } });
  assert.equal(kindClause('decision', typed), '(type = 10006 OR labels = "jac-decision")');
  assert.throws(() => kindClause('other', c), JacError);
  for (const kind of ['work', 'need', 'decision', 'verify']) {
    assert.doesNotMatch(kindClause(kind, c), /Story|Task|Bug|Sub-task/);
  }
});

test('kindClause selects the same issues kindOf names, on the Epic board', async () => {
  const fake = createFakeJira(loadFixture('epic-board'));
  const jira = createJira(fake.transport, epicConfig());
  const keysFor = async (kind) => (await jira.search(`project = "TEAM" AND ${kindClause(kind, epicConfig())}`, ['summary']))
    .map((i) => i.key).sort();
  assert.deepEqual(await keysFor('need'), ['TEAM-13']);
  assert.deepEqual(await keysFor('decision'), ['TEAM-14', 'TEAM-20']);
  assert.deepEqual(await keysFor('verify'), ['TEAM-18']);
  assert.deepEqual(await keysFor('work'), ['TEAM-10', 'TEAM-11', 'TEAM-12', 'TEAM-15', 'TEAM-16', 'TEAM-17', 'TEAM-21', 'TEAM-22']);
});

test('KIND_LABEL names every kind', () => {
  assert.deepEqual(KIND_LABEL, { work: 'Work', need: 'Need', decision: 'Decision', verify: 'Verify', step: 'Step', other: 'Other' });
});
