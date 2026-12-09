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
  byKeys: [['TEAM-1', 'TEAM-3']],
  focusesOutside: ['TEAM', ['TEAM-1'], ['Task', 'Bug']],
  withLinkType: ['TEAM', 'Blocks'],
  openOfTypes: ['TEAM', ['10002', '10003']],
  itemsUnder: [['TEAM-1'], ['10002', '10003']],
  stepsUnder: [['TEAM-10', 'TEAM-11']],
  withLabel: ['TEAM', 'jac-need'],
  devPanelProbe: ['TEAM'],
  epicsOutside: ['TEAM', '10001', ['TEAM-1', 'TEAM-2']],
};
// The fake refuses development[...]: the probe exists to ask a real site.
const NOT_IN_FAKE = new Set(['devPanelProbe']);

test('every jql builder output is accepted by the fake parser', async () => {
  assert.deepEqual(Object.keys(jql).sort(), Object.keys(SAMPLES).sort(), 'add a sample for each new builder');
  const { transport } = createFakeJira(loadFixture('basic-project'));
  for (const [name, args] of Object.entries(SAMPLES)) {
    if (NOT_IN_FAKE.has(name)) continue;
    const query = jql[name](...args);
    const res = await transport.request('POST', '/rest/api/3/search/jql', { body: { jql: query, maxResults: 100 } });
    assert.ok(Array.isArray(res.issues), `${name}: ${query}`);
  }
});

test('jql builders quote values and bound every query', () => {
  assert.equal(jql.byKeys(['TEAM-1', 'TEAM-3']), 'key in ("TEAM-1", "TEAM-3")');
  assert.equal(jql.childrenOf(['TEAM-1']), 'parent in ("TEAM-1")');
  assert.equal(jql.assignedOpen('TEAM', 'acc-alex'), 'project = "TEAM" AND assignee = "acc-alex" AND statusCategory != "Done"');
  assert.equal(jql.epicChildren(['TEAM-1'], ['Task', 'Sub task']), 'parent in ("TEAM-1") AND type in ("Task", "Sub task")');
  assert.doesNotMatch(Object.values(SAMPLES).map((args, i) => jql[Object.keys(SAMPLES)[i]](...args)).join('\n'), /hierarchyLevel/i);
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

test('type-id builders emit unquoted numbers and reject anything else', () => {
  assert.equal(jql.itemsUnder(['TEAM-1'], ['10002', 10003]), 'parent in ("TEAM-1") AND type in (10002, 10003)');
  assert.equal(jql.stepsUnder(['TEAM-10', 'TEAM-11']), 'parent in ("TEAM-10", "TEAM-11")');
  assert.equal(jql.withLabel('TEAM', 'jac-need'), 'project = "TEAM" AND labels = "jac-need"');
  assert.equal(jql.devPanelProbe('TEAM'), 'project = "TEAM" AND development[pullrequests].all > 0');
  assert.equal(jql.epicsOutside('TEAM', '10001', ['TEAM-1']), 'project = "TEAM" AND type = 10001 AND key not in ("TEAM-1")');
  assert.equal(jql.epicsOutside('TEAM', '10001', []), 'project = "TEAM" AND type = 10001');
  assert.throws(() => jql.itemsUnder(['TEAM-1'], ['10002 OR 1=1']), /type id/);
  assert.throws(() => jql.epicsOutside('TEAM', '10001) OR (1=1', ['TEAM-1']), /type id/);
  assert.throws(() => jql.itemsUnder(['TEAM-1'], []), /type id/);
  assert.equal(jql.openOfTypes('TEAM', ['10004']), 'project = "TEAM" AND type in (10004) AND statusCategory != "Done"');
  assert.throws(() => jql.openOfTypes('TEAM', ['Sub-task']), /type id/);
});

test('type-id builders run against the epic board in the fake', async () => {
  const { transport } = createFakeJira(loadFixture('epic-board'));
  const keys = async (q) => (await transport.request('POST', '/rest/api/3/search/jql', { body: { jql: q, maxResults: 100, fields: ['summary'] } })).issues.map((i) => i.key);
  assert.ok((await keys(jql.itemsUnder(['TEAM-1'], ['10002']))).includes('TEAM-10'));
  assert.equal((await keys(jql.itemsUnder(['TEAM-1'], ['10002']))).includes('TEAM-12'), false, 'TEAM-12 is a Task');
  assert.deepEqual(await keys(jql.withLabel('TEAM', 'jac-need')), ['TEAM-13']);
  assert.deepEqual(await keys(jql.openOfTypes('TEAM', ['10004'])), ['TEAM-18', 'TEAM-19']);
  assert.equal((await keys(jql.epicsOutside('TEAM', '10001', ['TEAM-1', 'TEAM-2']))).join(), 'TEAM-3');
});
