'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { KINDS, PREFIX, kindOf, nameOf, labelFor } = require('../../lib/model/kinds');

const config = { labels: { kindPrefix: 'kind-' } };

test('kindOf trusts prefix, then label, else other', () => {
  assert.equal(kindOf({ summary: 'Decide: pick a logo', labels: [] }, config), 'decide');
  assert.equal(kindOf({ summary: 'need: the API key', labels: [] }, config), 'need');
  assert.equal(kindOf({ summary: 'Work through: the plan' }, config), 'work-through');
  assert.equal(kindOf({ summary: 'Waiting on: vendor', labels: [] }, config), 'waiting-on');
  // prefix beats a conflicting label
  assert.equal(kindOf({ summary: 'Dev: build it', labels: ['kind-review'] }, config), 'dev');
  assert.equal(kindOf({ summary: 'Untitled chore', labels: ['kind-deploy'] }, config), 'deploy');
  assert.equal(kindOf({ summary: 'Untitled chore', labels: ['bug'] }, config), 'other');
  assert.equal(kindOf({ summary: 'Untitled chore' }, config), 'other');
  assert.equal(kindOf({ summary: undefined, labels: null }, config), 'other');
});

test('nameOf strips the kind prefix and labelFor builds the label', () => {
  assert.equal(nameOf('Review: PR 12'), 'PR 12');
  assert.equal(nameOf('review:   PR 12'), 'PR 12');
  assert.equal(nameOf('Plain summary'), 'Plain summary');
  assert.equal(labelFor('dev', config), 'kind-dev');
  assert.equal(KINDS.length, 7);
  assert.equal(PREFIX['work-through'], 'Work through: ');
});
