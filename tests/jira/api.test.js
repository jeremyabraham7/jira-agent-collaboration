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
  people: { sam: { accountId: 'acc-sam', name: 'Sam Okafor', login: 'sam' } },
  links: { blocks: 'Blocks' },
};
// lib/cli/context.js builds this from the code host; here `PR #n` links to example/app.
const linkRef = (t) => (/^PR #\d+$/.test(t) ? `https://github.com/example/app/pull/${t.slice(4)}` : null);

function make({ seed: mutate, cfg, warn } = {}) {
  const seed = loadFixture('basic-project');
  if (mutate) mutate(seed);
  const fake = createFakeJira(seed);
  const warnings = [];
  const jira = createJira(fake.transport, cfg || config, { warn: warn || ((m) => warnings.push(m)), linkRef });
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
    typeId: '10004', parentKey: 'TEAM-3', summary: 'Do it', descriptionMd: 'Ask @sam about PR #7',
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
  await jira.createIssue({ typeId: '10002', parentKey: 'TEAM-1', summary: 'Plain', descriptionMd: '  \n ', extraFields: { customfield_10021: [{ value: 'Impediment' }] } });
  const { fields } = lastCall(calls).body;
  assert.equal(fields.issuetype.id, '10002');
  assert.equal('description' in fields, false);
  assert.equal('parent' in fields, true);
  assert.equal('duedate' in fields, false);
  assert.deepEqual(fields.customfield_10021, [{ value: 'Impediment' }]);
});

test('editIssue sends fields and update as given', async () => {
  const { jira, calls } = make();
  await jira.editIssue('TEAM-2', { fields: { summary: 'Renamed' }, update: { labels: [{ add: 'x' }] } });
  assert.deepEqual(lastCall(calls).body, { fields: { summary: 'Renamed' }, update: { labels: [{ add: 'x' }] } });
  assert.equal(lastCall(calls).method, 'PUT');
});

test('transitions: list and do; doTransition takes no comment', async () => {
  const { jira, calls } = make();
  const list = await jira.getTransitions('TEAM-2');
  assert.deepEqual(list.map((t) => t.id), ['21', '31', '12']);
  // A comment is refused before anything is sent: Jira drops update.comment
  // on a transition without a screen, so jac posts it with addComment.
  const sent = calls.length;
  assert.throws(() => jira.doTransition('TEAM-2', '21', { commentMd: 'Ready for review' }), /doTransition takes only \{ fields \}.*addComment/);
  assert.equal(calls.length, sent);
  await jira.doTransition('TEAM-2', '21');
  assert.deepEqual(lastCall(calls).body, { transition: { id: '21' } });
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

test('listComments reads every comment when the site pages smaller than asked, with or without a total', async () => {
  for (const withTotal of [true, false]) {
    const seed = loadFixture('basic-project');
    const issue = seed.issues.find((i) => i.key === 'TEAM-5');
    for (let n = 0; n < 260; n += 1) issue.comments.push({ author: 'acc-sam', body: `c${n}`, created: '2026-11-10T09:00:00.000Z' });
    const fake = createFakeJira(seed);
    // A site that caps maxResults at 50 whatever is asked.
    const capped = {
      request: async (method, p, opts = {}) => {
        const query = opts.query && opts.query.maxResults ? { ...opts.query, maxResults: Math.min(50, opts.query.maxResults) } : opts.query;
        const page = await fake.transport.request(method, p, { ...opts, query });
        if (!withTotal && page && page.comments) delete page.total;
        return page;
      },
    };
    const list = await createJira(capped, config).listComments('TEAM-5');
    assert.equal(list.length, 260, `withTotal ${withTotal}`);
    assert.deepEqual(list.map((c) => c.text), Array.from({ length: 260 }, (_, n) => `c${n}`));
  }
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
  const meta = await jira.createMeta('10002');
  assert.ok(meta.some((f) => f.fieldId === 'summary' && f.required === true));
  assert.ok(meta.some((f) => f.fieldId === 'customfield_10021'));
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

test('doTransition sends fields beside the transition, and never an update', async () => {
  const fake = createFakeJira(loadFixture('epic-board'));
  const jira = createJira(fake.transport, epicConfig());
  const before = fake.calls.length;
  await jira.doTransition('TEAM-10', '31', { fields: { resolution: { id: '10000' } } });
  assert.equal(fake.calls.length - before, 1);
  const body = lastCall(fake.calls).body;
  assert.deepEqual(body, { transition: { id: '31' }, fields: { resolution: { id: '10000' } } });
  assert.throws(() => jira.doTransition('TEAM-11', '23', { comment: 'x' }), /doTransition takes only/);
  await jira.doTransition('TEAM-11', '23', { fields: {} });
  assert.equal('fields' in lastCall(fake.calls).body, false);
});

// ---- Task 9: remote links, versions, boards, fields, create metadata ----------

const PR = 'https://github.com/example/app/pull/41';
const epicJira = (options) => {
  const fake = createFakeJira(loadFixture('epic-board'));
  return { ...fake, jira: createJira(fake.transport, epicConfig(), options) };
};

test('upsertRemoteLink creates once and updates after', async () => {
  const { jira, calls } = epicJira();
  const a = await jira.upsertRemoteLink('TEAM-10', { globalId: PR, url: PR, title: 'PR #41: form', relationship: 'change request' });
  const b = await jira.upsertRemoteLink('TEAM-10', { globalId: PR, url: PR, title: 'PR #41: form v2', relationship: 'change request' });
  assert.deepEqual([a.created, b.created], [true, false]);
  assert.equal(a.id, b.id);
  const links = await jira.listRemoteLinks('TEAM-10');
  assert.equal(links.length, 1);
  assert.deepEqual(links[0], { id: a.id, globalId: PR, url: PR, title: 'PR #41: form v2', relationship: 'change request' });
  const writes = calls.filter((c) => c.path.endsWith('/remotelink') || /remotelink\/\d+$/.test(c.path)).filter((c) => c.method !== 'GET');
  assert.deepEqual(writes.map((c) => c.method), ['POST', 'PUT']);
  assert.equal(writes[0].body.application.name, 'jac');
  assert.equal(writes[0].body.globalId, PR);
  assert.equal(writes[1].path, `/rest/api/3/issue/TEAM-10/remotelink/${a.id}`);
});

test('upsertRemoteLink never sends a globalId query and keeps other links', async () => {
  const { jira, calls } = epicJira();
  await jira.upsertRemoteLink('TEAM-10', { globalId: 'other', url: 'https://github.com/example/app/pull/7', title: 'PR #7', relationship: 'change request' });
  const made = await jira.upsertRemoteLink('TEAM-10', { globalId: PR, url: PR, title: 'PR #41', relationship: 'change request' });
  assert.equal(made.created, true);
  assert.equal((await jira.listRemoteLinks('TEAM-10')).length, 2);
  assert.equal(calls.every((c) => !(c.query && c.query.globalId)), true);
});

test('deleteRemoteLink removes one link by id', async () => {
  const { jira } = epicJira();
  const a = await jira.upsertRemoteLink('TEAM-10', { globalId: PR, url: PR, title: 'PR #41', relationship: 'change request' });
  await jira.deleteRemoteLink('TEAM-10', a.id);
  assert.deepEqual(await jira.listRemoteLinks('TEAM-10'), []);
});

test('versions lists a project\'s versions with their release state', async () => {
  const { jira } = epicJira();
  const versions = await jira.versions('TEAM');
  assert.deepEqual(versions.map((v) => [v.id, v.name, v.released, v.releaseDate]), [
    ['10200', '1.4', false, '2026-11-20'],
    ['10201', '1.5', false, '2026-12-10'],
  ]);
});

test('boards calls the agile path', async () => {
  const { jira, calls } = epicJira();
  assert.deepEqual(await jira.boards('TEAM'), [{ id: 1, name: 'TEAM board', type: 'scrum' }]);
  const call = lastCall(calls);
  assert.equal(call.path, '/rest/agile/1.0/board');
  assert.equal(call.query.projectKeyOrId, 'TEAM');
});

test('fieldCatalog returns id, name, custom and schema', async () => {
  const { jira } = epicJira();
  const catalog = await jira.fieldCatalog();
  const sprint = catalog.find((f) => f.id === 'customfield_10020');
  assert.equal(sprint.custom, true);
  assert.equal(sprint.schema.custom, 'com.pyxis.greenhopper.jira:gh-sprint');
  assert.ok(catalog.some((f) => f.id === 'summary' && f.custom === false));
});

test('createMeta maps fields and is fetched once per type within 24 hours', async () => {
  const cacheDir = tmpDir('jac-cache-');
  const t0 = new Date('2026-11-23T12:00:00.000Z');
  const metaCalls = (calls) => calls.filter((c) => /createmeta/.test(c.path)).length;
  const first = epicJira({ cacheDir, now: t0 });
  const meta = await first.jira.createMeta('10004');
  assert.deepEqual(meta.find((f) => f.fieldId === 'parent'), { fieldId: 'parent', name: meta.find((f) => f.fieldId === 'parent').name, required: true, hasDefaultValue: false });
  assert.equal(meta.find((f) => f.fieldId === 'summary').required, true);
  assert.equal(metaCalls(first.calls), 1);
  await first.jira.createMeta('10004');
  assert.equal(metaCalls(first.calls), 1, 'same instance reuses the cache');

  const second = epicJira({ cacheDir, now: new Date(t0.getTime() + 23 * 3600e3) });
  assert.deepEqual(await second.jira.createMeta('10004'), meta);
  assert.equal(metaCalls(second.calls), 0, 'a second jira instance reads the cache file');

  const other = await second.jira.createMeta('10002');
  assert.ok(other.length > 0);
  assert.equal(metaCalls(second.calls), 1, 'another type id is its own entry');

  const later = epicJira({ cacheDir, now: new Date(t0.getTime() + 25 * 3600e3) });
  await later.jira.createMeta('10004');
  assert.equal(metaCalls(later.calls), 1, 'refetched after 24 hours');

  const file = path.join(cacheDir, 'jac-fake.atlassian.net-TEAM-createmeta.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('createMeta without a cacheDir always asks Jira', async () => {
  const { jira, calls } = epicJira();
  await jira.createMeta('10004');
  await jira.createMeta('10004');
  assert.equal(calls.filter((c) => /createmeta/.test(c.path)).length, 2);
});

test('createIssue sets reporter, start date, fix versions and a type id', async () => {
  const { jira, calls } = epicJira();
  const made = await jira.createIssue({
    typeId: '10002', parentKey: 'TEAM-1', summary: 'Wire the form', descriptionMd: 'Body.',
    assigneeId: 'acc-sam', reporterId: 'acc-alex', labels: ['jac-x'], due: '2026-12-01', start: '2026-11-24',
    fixVersionIds: ['10200'], extraFields: { customfield_10021: [{ value: 'Impediment' }] },
  });
  const post = calls.find((c) => c.method === 'POST' && c.path === '/rest/api/3/issue');
  assert.equal(post.body.fields.issuetype.id, '10002');
  assert.deepEqual(post.body.fields.reporter, { accountId: 'acc-alex' });
  assert.equal(post.body.fields.customfield_10015, '2026-11-24');
  assert.deepEqual(post.body.fields.fixVersions, [{ id: '10200' }]);
  assert.equal(post.body.fields.duedate, '2026-12-01');
  assert.deepEqual(post.body.fields.customfield_10021, [{ value: 'Impediment' }]);
  const stored = (await jira.getIssue(made.key, { fields: ['reporter', 'fixVersions'] })).fields;
  assert.equal(stored.reporter.accountId, 'acc-alex');
  assert.deepEqual(stored.fixVersions.map((v) => v.name), ['1.4']);
});

test('addFixVersion adds one version with the update form, keeping the others', async () => {
  const { jira, calls } = epicJira();
  assert.equal(jira.setFixVersions, undefined, 'no call replaces fix versions');
  await jira.addFixVersion('TEAM-12', '10201');
  const put = calls.find((c) => c.method === 'PUT' && c.path === '/rest/api/3/issue/TEAM-12');
  assert.deepEqual(put.body, { update: { fixVersions: [{ add: { id: '10201' } }] } });
  const stored = (await jira.getIssue('TEAM-12', { fields: ['fixVersions'] })).fields;
  assert.deepEqual(stored.fixVersions.map((v) => v.name), ['1.4', '1.5']);
});

test('createIssue without a type id is refused before any request', async () => {
  const { jira, calls } = make();
  await assert.rejects(() => jira.createIssue({ typeName: 'Task', summary: 'By name' }), /no issue type id/);
  assert.equal(calls.length, 0);
});

test('linkIssues takes a link type id and prefers it in the POST body', async () => {
  const { jira, calls } = epicJira();
  await jira.linkIssues({ id: '10000', name: 'Blocks' }, 'TEAM-10', 'TEAM-11');
  const post = calls.find((c) => c.method === 'POST' && c.path === '/rest/api/3/issueLink');
  assert.deepEqual(post.body.type, { id: '10000' });
  const links = (await jira.getIssue('TEAM-10', { fields: ['issuelinks'] })).fields.issuelinks;
  assert.ok(links.some((l) => l.outwardIssue && l.outwardIssue.key === 'TEAM-11'));
});

test('linkIssues with verify: false posts the link and reads nothing back', async () => {
  const { jira, calls } = epicJira();
  await jira.linkIssues({ id: '10000', name: 'Blocks' }, 'TEAM-14', 'TEAM-1', { verify: false });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['POST /rest/api/3/issueLink']);
});

test('linkIssues with a name string still posts the name', async () => {
  const { jira, calls } = epicJira();
  await jira.linkIssues('Blocks', 'TEAM-10', 'TEAM-11');
  assert.deepEqual(calls.find((c) => c.path === '/rest/api/3/issueLink').body.type, { name: 'Blocks' });
});

test('statusHistory reads the issue changelog by status id, following pages', async () => {
  const { jira, calls } = make({
    seed: (seed) => {
      const issue = seed.issues.find((i) => i.key === 'TEAM-5');
      issue.changelog = [];
      for (let n = 0; n < 120; n += 1) {
        issue.changelog.push({ from: n % 2 ? 'In Progress' : 'To Do', to: n % 2 ? 'To Do' : 'In Progress', created: '2026-11-10T09:00:00.000Z' });
      }
    },
  });
  const history = await jira.statusHistory('TEAM-5');
  assert.equal(history.length, 120);
  assert.deepEqual(history[0], { at: '2026-11-10T09:00:00.000Z', fromId: '10100', fromName: 'To Do', toId: '10101', toName: 'In Progress' });
  const reads = calls.filter((c) => c.path.endsWith('/issue/TEAM-5/changelog'));
  assert.equal(reads.length, 2);
  assert.equal(reads[1].query.startAt, 100);

  // A transition is recorded and read back.
  await jira.doTransition('TEAM-2', '21');
  const two = await jira.statusHistory('TEAM-2');
  assert.deepEqual(two.map((h) => [h.fromId, h.toId]), [['10101', '10102']]);
});
