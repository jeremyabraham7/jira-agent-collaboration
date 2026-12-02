'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createFakeJira } = require('../../lib/transport/fake');
const { createJira } = require('../../lib/jira/api');
const { loadFixture, tmpDir, epicConfig } = require('../helpers');

const config = {
  site: 'fake.atlassian.net',
  project: { key: 'TEAM', id: '10000' },
  issueTypeIds: { Epic: '10001', Task: '10002', Bug: '10003', 'Sub-task': '10004' },
  people: { sam: { accountId: 'acc-sam', name: 'Sam Okafor', github: 'sam' } },
  links: { review: 'Relates', blocks: 'Blocks' },
  github: { repos: [], defaultRepo: 'example/app' },
};

function make({ seed: mutate, cfg, warn } = {}) {
  const seed = loadFixture('basic-project');
  if (mutate) mutate(seed);
  const fake = createFakeJira(seed);
  const warnings = [];
  const jira = createJira(fake.transport, cfg || config, { warn: warn || ((m) => warnings.push(m)) });
  return { ...fake, jira, warnings };
}

const lastCall = (calls) => calls[calls.length - 1];

test('search returns all pages', async () => {
  const { jira, calls } = make({
    seed: (seed) => {
      for (let n = 6; n <= 230; n += 1) seed.issues.push({ key: `TEAM-${n}`, type: 'Task', summary: `Bulk ${n}`, status: 'To Do' });
    },
  });
  const issues = await jira.search('project = "TEAM"', ['summary']);
  assert.equal(issues.length, 230);
  assert.equal(new Set(issues.map((i) => i.key)).size, 230);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].body.maxResults, 100);
  assert.equal(calls[1].body.nextPageToken, '100');
});

test('search with a limit sends one page of that size', async () => {
  const { jira, calls } = make({
    seed: (seed) => {
      for (let n = 6; n <= 30; n += 1) seed.issues.push({ key: `TEAM-${n}`, type: 'Task', summary: `Bulk ${n}`, status: 'To Do' });
    },
  });
  const issues = await jira.search('project = "TEAM"', ['summary'], { limit: 1 });
  assert.equal(issues.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.maxResults, 1);
});

test('getIssue passes fields and expand', async () => {
  const { jira, calls } = make();
  const issue = await jira.getIssue('TEAM-2', { fields: ['summary', 'labels'], expand: 'names' });
  assert.deepEqual(Object.keys(issue.fields).sort(), ['labels', 'summary']);
  assert.deepEqual(lastCall(calls).query, { fields: 'summary,labels', expand: 'names' });
});

test('createIssue builds a sub-task payload with ids and ADF', async () => {
  const { jira, calls } = make();
  const made = await jira.createIssue({
    typeName: 'Sub-task', parentKey: 'TEAM-3', summary: 'Do it', descriptionMd: 'Ask @sam about PR #7',
    assigneeId: 'acc-sam', labels: ['kind-review'], due: '2026-12-01',
  });
  assert.equal(made.key, 'TEAM-6');
  const { fields } = lastCall(calls).body;
  assert.equal(fields.issuetype.id, '10004');
  assert.deepEqual(fields.project, { id: '10000' });
  assert.deepEqual(fields.parent, { key: 'TEAM-3' });
  assert.equal(fields.duedate, '2026-12-01');
  assert.deepEqual(fields.labels, ['kind-review']);
  assert.deepEqual(fields.assignee, { accountId: 'acc-sam' });
  assert.equal(fields.description.type, 'doc');
  const json = JSON.stringify(fields.description);
  assert.match(json, /"mention"/);
  assert.match(json, /example\/app\/pull\/7/);
});

test('createIssue uses Task id 10002 and omits description when Markdown is blank', async () => {
  const { jira, calls } = make();
  await jira.createIssue({ typeName: 'Task', parentKey: 'TEAM-1', summary: 'Plain', descriptionMd: '  \n ', extraFields: { customfield_10021: [{ value: 'Impediment' }] } });
  const { fields } = lastCall(calls).body;
  assert.equal(fields.issuetype.id, '10002');
  assert.equal('description' in fields, false);
  assert.equal('parent' in fields, true);
  assert.equal('duedate' in fields, false);
  assert.deepEqual(fields.customfield_10021, [{ value: 'Impediment' }]);
  await assert.rejects(jira.createIssue({ typeName: 'Nope', summary: 'x' }), /Nope/);
});

test('editIssue sends fields and update as given', async () => {
  const { jira, calls } = make();
  await jira.editIssue('TEAM-2', { fields: { summary: 'Renamed' }, update: { labels: [{ add: 'x' }] } });
  assert.deepEqual(lastCall(calls).body, { fields: { summary: 'Renamed' }, update: { labels: [{ add: 'x' }] } });
  assert.equal(lastCall(calls).method, 'PUT');
});

test('transitions: list and do, with a comment', async () => {
  const { jira, calls } = make();
  const list = await jira.getTransitions('TEAM-2');
  assert.deepEqual(list.map((t) => t.id), ['21', '31', '12']);
  await jira.doTransition('TEAM-2', '21', { commentMd: 'Ready for review' });
  assert.equal(lastCall(calls).body.transition.id, '21');
  assert.equal(lastCall(calls).body.update.comment[0].add.body.type, 'doc');
  assert.equal((await jira.getIssue('TEAM-2', { fields: ['status'] })).fields.status.name, 'In Review');
  await jira.doTransition('TEAM-2', '23');
  assert.equal('update' in lastCall(calls).body, false);
});

test('comments: add, list as plain text oldest first, update', async () => {
  const { jira } = make();
  const { id } = await jira.addComment('TEAM-2', 'Second **bold** note');
  assert.ok(id);
  const list = await jira.listComments('TEAM-2');
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((c) => c.text), ['Started on this.', 'Second bold note']);
  assert.deepEqual(Object.keys(list[0]).sort(), ['authorId', 'authorName', 'body', 'created', 'id', 'text']);
  assert.equal(list[0].authorId, 'acc-sam');
  assert.equal(list[0].authorName, 'Sam Okafor');
  assert.equal(list[1].body.type, 'doc');
  await jira.putComment('TEAM-2', id, jira.toAdf('Edited'));
  assert.equal((await jira.listComments('TEAM-2'))[1].text, 'Edited');
});

test('description: read raw ADF and put an edited document back', async () => {
  const { jira } = make();
  const doc = jira.toAdf('Body with **bold**');
  await jira.putDescription('TEAM-2', doc);
  assert.deepEqual(await jira.getDescription('TEAM-2'), doc);
});

test('listComments follows pages', async () => {
  const { jira, calls } = make({
    seed: (seed) => {
      const issue = seed.issues.find((i) => i.key === 'TEAM-5');
      for (let n = 0; n < 130; n += 1) issue.comments.push({ author: 'acc-sam', body: `c${n}`, created: '2026-11-10T09:00:00.000Z' });
    },
  });
  const list = await jira.listComments('TEAM-5');
  assert.equal(list.length, 130);
  assert.equal(list[129].text, 'c129');
  assert.equal(calls.length, 2);
});

test('linkIssues sends outward=from, inward=to', async () => {
  const { jira, calls } = make();
  await jira.linkIssues('Blocks', 'TEAM-5', 'TEAM-3');
  const post = calls.find((c) => c.method === 'POST');
  assert.deepEqual(post.body, { type: { name: 'Blocks' }, outwardIssue: { key: 'TEAM-5' }, inwardIssue: { key: 'TEAM-3' } });
  const five = await jira.getIssue('TEAM-5', { fields: ['issuelinks'] });
  assert.equal(five.fields.issuelinks[0].outwardIssue.key, 'TEAM-3');
  assert.equal(jira.linkDirectionSwapped, false);
});

test('linkIssues repairs a reversed link and warns once', async () => {
  const { jira, warnings, calls } = make({ seed: (seed) => { seed.reverseLinks = true; } });
  await jira.linkIssues('Blocks', 'TEAM-5', 'TEAM-3');
  assert.equal(jira.linkDirectionSwapped, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /links\.swapDirection: true/);
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1);
  const five = await jira.getIssue('TEAM-5', { fields: ['issuelinks'] });
  assert.equal(five.fields.issuelinks.length, 1);
  assert.equal(five.fields.issuelinks[0].outwardIssue.key, 'TEAM-3');
  // Once learned, the next link goes out swapped from the start: no repair, no second warning.
  const before = calls.filter((c) => c.method === 'DELETE').length;
  await jira.linkIssues('Blocks', 'TEAM-5', 'TEAM-2');
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, before);
  assert.equal(warnings.length, 1);
  const again = await jira.getIssue('TEAM-5', { fields: ['issuelinks'] });
  assert.equal(again.fields.issuelinks.filter((l) => l.outwardIssue).length, 2);
});

test('links.swapDirection sends swapped and does not warn', async () => {
  const { jira, warnings, calls } = make({
    seed: (seed) => { seed.reverseLinks = true; },
    cfg: { ...config, links: { ...config.links, swapDirection: true } },
  });
  await jira.linkIssues('Blocks', 'TEAM-5', 'TEAM-3');
  const post = calls.find((c) => c.method === 'POST');
  assert.equal(post.body.outwardIssue.key, 'TEAM-3');
  assert.equal(post.body.inwardIssue.key, 'TEAM-5');
  assert.equal(warnings.length, 0);
  assert.equal(calls.some((c) => c.method === 'DELETE'), false);
  const five = await jira.getIssue('TEAM-5', { fields: ['issuelinks'] });
  assert.equal(five.fields.issuelinks[0].outwardIssue.key, 'TEAM-3');
});

test('unlink, linkTypes, watchers, assign, myself, users', async () => {
  const { jira, calls } = make();
  const types = await jira.linkTypes();
  assert.deepEqual(types.map((t) => t.name), ['Blocks', 'Relates']);
  const links = (await jira.getIssue('TEAM-2', { fields: ['issuelinks'] })).fields.issuelinks;
  await jira.unlink(links[0].id);
  assert.deepEqual((await jira.getIssue('TEAM-2', { fields: ['issuelinks'] })).fields.issuelinks, []);

  await jira.addWatcher('TEAM-3', 'acc-sam');
  assert.equal(calls.find((c) => c.method === 'POST' && c.path.endsWith('/watchers')).body, 'acc-sam');
  assert.ok((await jira.listWatchers('TEAM-3')).includes('acc-sam'));

  await jira.assign('TEAM-3', 'acc-sam');
  assert.equal((await jira.getIssue('TEAM-3', { fields: ['assignee'] })).fields.assignee.accountId, 'acc-sam');
  await jira.assign('TEAM-3', null);
  assert.equal((await jira.getIssue('TEAM-3', { fields: ['assignee'] })).fields.assignee, null);
  assert.deepEqual(lastCall(calls.filter((c) => c.method === 'PUT')).body, { accountId: null });

  assert.equal((await jira.myself()).accountId, 'acc-alex');
  assert.deepEqual((await jira.findUsers('sam')).map((u) => u.accountId), ['acc-sam']);
});

test('project, statuses, createmeta, editmeta, resolutions', async () => {
  const { jira } = make();
  assert.equal((await jira.project('TEAM')).style, 'next-gen');
  assert.equal((await jira.projectStatuses('TEAM')).length, 4);
  const ids = await jira.createmeta('TEAM', '10002');
  assert.ok(ids.includes('summary') && ids.includes('customfield_10021'));
  assert.ok((await jira.editmeta('TEAM-2')).fields.summary);
  assert.ok((await jira.resolutions()).some((r) => r.name === 'Done'));
});

test('attach uploads a file as multipart', async () => {
  const { jira, calls } = make();
  const dir = tmpDir();
  const file = path.join(dir, 'notes.txt');
  fs.writeFileSync(file, 'hello');
  const made = await jira.attach('TEAM-3', file);
  assert.equal(made[0].filename, 'notes.txt');
  assert.equal(made[0].size, 5);
  assert.equal(lastCall(calls).path, '/rest/api/3/issue/TEAM-3/attachments');
});

test('getTransitions with fields expands the transition screens; without, it does not', async () => {
  const fake = createFakeJira(loadFixture('epic-board'));
  const jira = createJira(fake.transport, epicConfig());
  const plain = await jira.getTransitions('TEAM-10');
  assert.equal(lastCall(fake.calls).query.expand, undefined);
  assert.equal(plain.every((t) => !('fields' in t)), true);
  const full = await jira.getTransitions('TEAM-10', { withFields: true });
  assert.equal(lastCall(fake.calls).query.expand, 'transitions.fields');
  const done = full.find((t) => t.id === '31');
  assert.equal(done.name, 'Done');
  assert.equal(done.to.id, '10103');
  assert.equal(done.to.statusCategory.key, 'done');
  assert.equal(done.fields.resolution.required, true);
  assert.deepEqual(full.find((t) => t.id === '21').fields, {});
});

test('doTransition sends fields beside the transition and comment in one request', async () => {
  const fake = createFakeJira(loadFixture('epic-board'));
  const jira = createJira(fake.transport, epicConfig());
  const before = fake.calls.length;
  await jira.doTransition('TEAM-10', '31', { commentMd: 'Shipped.', fields: { resolution: { id: '10000' } } });
  assert.equal(fake.calls.length - before, 1);
  const body = lastCall(fake.calls).body;
  assert.deepEqual(body.transition, { id: '31' });
  assert.deepEqual(body.fields, { resolution: { id: '10000' } });
  assert.equal(body.update.comment[0].add.body.type, 'doc');
  await jira.doTransition('TEAM-11', '23', { fields: {} });
  assert.equal('fields' in lastCall(fake.calls).body, false);
});
