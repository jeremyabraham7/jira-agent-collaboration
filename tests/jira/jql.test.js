'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jql = require('../../lib/jira/jql');
const { createFakeJira } = require('../../lib/transport/fake');
const { loadFixture } = require('../helpers');

const SAMPLES = {
  childrenOf: [['TEAM-1', 'TEAM-2']],
  epicChildren: [['TEAM-1'], ['Task', 'Bug']],
  assignedOpen: ['TEAM', 'acc-alex'],
  watchedOrReportedOpen: ['TEAM', 'acc-alex'],
  openSubtasksUpdatedSince: ['TEAM', 7],
  byKeys: [['TEAM-1', 'TEAM-3']],
  blockedLinks: ['TEAM-2'],
  focusesOutside: ['TEAM', ['TEAM-1'], ['Task', 'Bug']],
  withLinkType: ['TEAM', 'Blocks'],
  openOfType: ['TEAM', 'Task', 'To Do'],
  inProject: ['TEAM'],
};

test('every jql builder output is accepted by the fake parser', async () => {
  assert.deepEqual(Object.keys(jql).sort(), Object.keys(SAMPLES).sort(), 'add a sample for each new builder');
  const { transport } = createFakeJira(loadFixture('basic-project'));
  for (const [name, args] of Object.entries(SAMPLES)) {
    const query = jql[name](...args);
    const res = await transport.request('POST', '/rest/api/3/search/jql', { body: { jql: query, maxResults: 100 } });
    assert.ok(Array.isArray(res.issues), `${name}: ${query}`);
  }
});

test('jql relative dates are quoted', () => {
  assert.ok(jql.openSubtasksUpdatedSince('TEAM', 7).includes('updated >= "-7d"'));
});

test('jql builders quote values and bound every query', () => {
  assert.equal(jql.byKeys(['TEAM-1', 'TEAM-3']), 'key in ("TEAM-1", "TEAM-3")');
  assert.equal(jql.childrenOf(['TEAM-1']), 'parent in ("TEAM-1")');
  assert.equal(jql.assignedOpen('TEAM', 'acc-alex'), 'project = "TEAM" AND assignee = "acc-alex" AND statusCategory != "Done"');
  assert.equal(jql.epicChildren(['TEAM-1'], ['Task', 'Sub task']), 'parent in ("TEAM-1") AND hierarchyLevel = 0');
  assert.equal(jql.assignedOpen('TEAM', 'a"b'), 'project = "TEAM" AND assignee = "a\\"b" AND statusCategory != "Done"');
});

test('jql results against the fake data', async () => {
  const { transport } = createFakeJira(loadFixture('basic-project'));
  const run = async (q) => (await transport.request('POST', '/rest/api/3/search/jql', { body: { jql: q, maxResults: 100 } })).issues.map((i) => i.id).length;
  assert.equal(await run(jql.childrenOf(['TEAM-1'])), 2);
  assert.equal(await run(jql.assignedOpen('TEAM', 'acc-sam')), 1);
  assert.equal(await run(jql.watchedOrReportedOpen('TEAM', 'acc-alex')), 3);
  assert.equal(await run(jql.focusesOutside('TEAM', ['TEAM-1'], ['Task', 'Bug'])), 1);
  assert.equal(await run(jql.withLinkType('TEAM', 'Blocks')), 2);
});
