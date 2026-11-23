'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeJira } = require('../../lib/transport/fake');
const { JiraError } = require('../../lib/errors');
const { loadFixture } = require('../helpers');

const API = '/rest/api/3';
const adf = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

function make(mutate) {
  const seed = loadFixture('basic-project');
  if (mutate) mutate(seed);
  const fake = createFakeJira(seed);
  const req = (method, path, opts) => fake.transport.request(method, `${API}${path}`, opts);
  return { ...fake, req };
}

async function search(req, jql, extra = {}) {
  const res = await req('POST', '/search/jql', { body: { jql, fields: ['summary'], maxResults: 100, ...extra } });
  return res.issues.map((i) => i.key);
}

async function rejects(promise, status, pattern) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof JiraError, `expected JiraError, got ${err && err.constructor.name}: ${err && err.message}`);
    assert.equal(err.status, status);
    if (pattern) assert.match(err.message + JSON.stringify(err.errors), pattern);
    return true;
  });
}

test('search paginates with nextPageToken', async () => {
  const { req } = make((seed) => {
    for (let n = 6; n <= 125; n += 1) {
      seed.issues.push({ key: `TEAM-${n}`, type: 'Task', summary: `Bulk ${n}`, status: 'To Do' });
    }
  });
  const seen = [];
  let token;
  let pages = 0;
  do {
    const res = await req('POST', '/search/jql', { body: { jql: 'project = TEAM', fields: ['summary'], nextPageToken: token } });
    pages += 1;
    seen.push(...res.issues.map((i) => i.key));
    token = res.nextPageToken;
    if (pages === 3) assert.equal(token, undefined);
  } while (token);
  assert.equal(pages, 3);
  assert.equal(new Set(seen).size, 125);
});

test('search returns only id without fields', async () => {
  const { req } = make();
  const res = await req('POST', '/search/jql', { body: { jql: 'project = TEAM' } });
  assert.equal(res.issues.length, 5);
  for (const issue of res.issues) assert.deepEqual(Object.keys(issue), ['id']);
  const some = await req('POST', '/search/jql', { body: { jql: 'key = TEAM-2', fields: ['summary', 'status'] } });
  assert.deepEqual(Object.keys(some.issues[0].fields).sort(), ['status', 'summary']);
});

test('jql: parent in (…) AND statusCategory != Done', async () => {
  const { req } = make();
  assert.deepEqual(await search(req, 'parent in (TEAM-1, TEAM-2) AND statusCategory != Done'), ['TEAM-2', 'TEAM-3']);
  assert.deepEqual(await search(req, 'parent in (TEAM-1,TEAM-2) AND statusCategory = "Done"'), ['TEAM-4']);
});

test('jql: updated >= "-7d" uses seed.now', async () => {
  const { req } = make();
  // now = 2026-11-23T12:00Z, so the cutoff is 2026-11-16T12:00Z.
  assert.deepEqual(await search(req, 'project = TEAM AND updated >= "-7d"'), ['TEAM-1', 'TEAM-2']);
  assert.deepEqual(await search(req, 'updated < "-7d" AND created >= 2026-11-04'), ['TEAM-4', 'TEAM-5']);
});

test('jql: unsupported syntax throws a plain Error naming the token', async () => {
  const { req } = make();
  await assert.rejects(req('POST', '/search/jql', { body: { jql: 'summary ~ "importer"' } }), (err) => {
    assert.ok(!(err instanceof JiraError));
    assert.match(err.message, /summary|~/);
    return true;
  });
  await assert.rejects(req('POST', '/search/jql', { body: { jql: 'status was Done' } }), /was/);
  await assert.rejects(req('POST', '/search/jql', { body: { jql: 'assignee = membersOf("x")' } }), /membersof/i);
  await assert.rejects(req('POST', '/search/jql', { body: { jql: 'NOT project = TEAM' } }), /not/i);
});

test('jql: operators, fields and ordering', async () => {
  const { req } = make();
  assert.deepEqual(await search(req, 'assignee = currentUser()'), ['TEAM-1']);
  assert.deepEqual(await search(req, 'assignee is EMPTY'), ['TEAM-3', 'TEAM-5']);
  assert.deepEqual(await search(req, 'assignee is not EMPTY AND assignee != currentUser()'), ['TEAM-2', 'TEAM-4']);
  assert.deepEqual(await search(req, 'watcher = currentUser()'), ['TEAM-2']);
  assert.deepEqual(await search(req, 'labels = backend'), ['TEAM-2', 'TEAM-4']);
  assert.deepEqual(await search(req, 'labels is EMPTY'), ['TEAM-1', 'TEAM-3']);
  assert.deepEqual(await search(req, 'labels not in (backend)'), ['TEAM-1', 'TEAM-3', 'TEAM-5']);
  assert.deepEqual(await search(req, 'issuetype in ("Sub-task", Bug)'), ['TEAM-4', 'TEAM-5']);
  assert.deepEqual(await search(req, 'hierarchyLevel = 1'), ['TEAM-1']);
  assert.deepEqual(await search(req, 'hierarchyLevel < 0'), ['TEAM-4']);
  assert.deepEqual(await search(req, 'duedate < 2026-11-25'), ['TEAM-5']);
  assert.deepEqual(await search(req, 'parent is EMPTY AND reporter = acc-sam'), ['TEAM-5']);
  assert.deepEqual(await search(req, 'key in (TEAM-3, TEAM-1) ORDER BY key DESC'), ['TEAM-3', 'TEAM-1']);
  assert.deepEqual(await search(req, '(assignee = acc-sam OR labels = urgent) AND status != Done'), ['TEAM-2', 'TEAM-5']);
  assert.deepEqual(await search(req, 'project = TEAM ORDER BY updated DESC'), ['TEAM-2', 'TEAM-1', 'TEAM-5', 'TEAM-4', 'TEAM-3']);
});

test('jql: an unbounded query is a 400', async () => {
  const { req } = make();
  await rejects(req('POST', '/search/jql', { body: { jql: 'order by key desc' } }), 400, /bound/i);
});

test('transition not available from current status → 400', async () => {
  const { req } = make();
  await rejects(req('POST', '/issue/TEAM-3/transitions', { body: { transition: { id: '31' } } }), 400);
  const before = await req('GET', '/issue/TEAM-3');
  assert.equal(before.fields.status.name, 'To Do');
  const list = await req('GET', '/issue/TEAM-3/transitions');
  assert.deepEqual(list.transitions.map((t) => [t.id, t.name, t.to.name]), [['11', 'Start', 'In Progress']]);
  assert.equal(await req('POST', '/issue/TEAM-3/transitions', { body: { transition: { id: '11' } } }), null);
  const after = await req('GET', '/issue/TEAM-3');
  assert.equal(after.fields.status.name, 'In Progress');
  assert.equal(after.fields.status.statusCategory.key, 'indeterminate');
});

test('transition can set a known resolution and rejects an unknown one', async () => {
  const { req } = make();
  await rejects(req('POST', '/issue/TEAM-2/transitions', { body: { transition: { id: '31' }, fields: { resolution: { name: 'Nope' } } } }), 400);
  await req('POST', '/issue/TEAM-2/transitions', { body: { transition: { id: '31' }, fields: { resolution: { name: 'Done' } } } });
  const issue = await req('GET', '/issue/TEAM-2');
  assert.equal(issue.fields.status.name, 'Done');
  assert.equal(issue.fields.resolution.name, 'Done');
});

test('POST /issueLink stores outward blocks inward and returns null', async () => {
  const { req, calls } = make();
  const res = await req('POST', '/issueLink', {
    body: { type: { name: 'Blocks' }, outwardIssue: { key: 'TEAM-5' }, inwardIssue: { key: 'TEAM-3' } },
  });
  assert.equal(res, null);
  const from = await req('GET', '/issue/TEAM-5', { query: { fields: 'issuelinks' } });
  const to = await req('GET', '/issue/TEAM-3', { query: { fields: 'issuelinks' } });
  assert.deepEqual(Object.keys(from.fields), ['issuelinks']);
  const fromLink = from.fields.issuelinks[0];
  assert.equal(fromLink.type.name, 'Blocks');
  assert.equal(fromLink.outwardIssue.key, 'TEAM-3');
  assert.equal(fromLink.inwardIssue, undefined);
  assert.equal(fromLink.outwardIssue.fields.summary, 'Write the docs');
  assert.ok(fromLink.outwardIssue.fields.status.name);
  const toLink = to.fields.issuelinks.find((l) => l.inwardIssue && l.inwardIssue.key === 'TEAM-5');
  assert.ok(toLink);
  assert.equal(toLink.id, fromLink.id);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
});

test('reverseLinks seed option swaps stored direction; DELETE removes a link', async () => {
  const { req } = make((seed) => { seed.reverseLinks = true; });
  await req('POST', '/issueLink', { body: { type: { name: 'Blocks' }, outwardIssue: { key: 'TEAM-5' }, inwardIssue: { key: 'TEAM-3' } } });
  const five = await req('GET', '/issue/TEAM-5', { query: { fields: 'issuelinks' } });
  assert.equal(five.fields.issuelinks[0].inwardIssue.key, 'TEAM-3');
  await req('DELETE', `/issueLink/${five.fields.issuelinks[0].id}`);
  const after = await req('GET', '/issue/TEAM-5', { query: { fields: 'issuelinks' } });
  assert.deepEqual(after.fields.issuelinks, []);
  await rejects(req('DELETE', '/issueLink/99999'), 404);
});

test('seed links render on both issues and link types list', async () => {
  const { req } = make();
  const two = await req('GET', '/issue/TEAM-2');
  const three = await req('GET', '/issue/TEAM-3');
  assert.equal(two.fields.issuelinks.length, 1);
  assert.equal(two.fields.issuelinks[0].outwardIssue.key, 'TEAM-3');
  assert.equal(three.fields.issuelinks.length, 1);
  assert.equal(three.fields.issuelinks[0].inwardIssue.key, 'TEAM-2');
  const types = await req('GET', '/issueLinkType');
  assert.deepEqual(types.issueLinkTypes.map((t) => t.name), ['Blocks', 'Relates']);
});

test('watchers POST takes a raw JSON string', async () => {
  const { req } = make();
  assert.equal(await req('POST', '/issue/TEAM-3/watchers', { rawJsonString: JSON.stringify('acc-sam') }), null);
  let list = await req('GET', '/issue/TEAM-3/watchers');
  assert.deepEqual(list.watchers.map((w) => w.accountId), ['acc-sam']);
  await req('POST', '/issue/TEAM-3/watchers', {});
  list = await req('GET', '/issue/TEAM-3/watchers');
  assert.deepEqual(list.watchers.map((w) => w.accountId), ['acc-sam', 'acc-alex']);
  await rejects(req('POST', '/issue/TEAM-3/watchers', { body: { accountId: 'acc-sam' } }), 400);
  await rejects(req('DELETE', '/issue/TEAM-3/watchers'), 400);
  await req('DELETE', '/issue/TEAM-3/watchers', { query: { accountId: 'acc-sam' } });
  list = await req('GET', '/issue/TEAM-3/watchers');
  assert.deepEqual(list.watchers.map((w) => w.accountId), ['acc-alex']);
});

test('comment edit by non-author → 400; add returns the comment in ADF', async () => {
  const { req } = make();
  const existing = await req('GET', '/issue/TEAM-2/comment');
  assert.equal(existing.total, 1);
  assert.equal(existing.comments[0].body.type, 'doc');
  assert.equal(existing.comments[0].author.accountId, 'acc-sam');
  await rejects(req('PUT', `/issue/TEAM-2/comment/${existing.comments[0].id}`, { body: { body: adf('edited') } }), 400);
  const added = await req('POST', '/issue/TEAM-2/comment', { body: { body: adf('mine') } });
  assert.equal(added.author.accountId, 'acc-alex');
  const edited = await req('PUT', `/issue/TEAM-2/comment/${added.id}`, { body: { body: adf('mine, edited') } });
  assert.equal(edited.body.content[0].content[0].text, 'mine, edited');
  await rejects(req('POST', '/issue/TEAM-2/comment', { body: { body: 'plain string' } }), 400);
  await rejects(req('GET', '/issue/TEAM-2/comment', { query: { orderBy: 'bogus' } }), 400);
  const newest = await req('GET', '/issue/TEAM-2/comment', { query: { orderBy: '-created' } });
  assert.equal(newest.comments[0].id, added.id);
});

test('create sub-task requires parent and returns {id,key,self}', async () => {
  const { req } = make();
  const fields = { project: { key: 'TEAM' }, issuetype: { id: '10004' }, summary: 'Sub work' };
  await rejects(req('POST', '/issue', { body: { fields } }), 400, /parent/);
  const created = await req('POST', '/issue', { body: { fields: { ...fields, parent: { key: 'TEAM-3' }, description: adf('hi'), labels: ['x'] } } });
  assert.deepEqual(Object.keys(created).sort(), ['id', 'key', 'self']);
  assert.equal(created.key, 'TEAM-6');
  const issue = await req('GET', `/issue/${created.key}`);
  assert.equal(issue.fields.parent.key, 'TEAM-3');
  assert.equal(issue.fields.issuetype.subtask, true);
  assert.equal(issue.fields.reporter.accountId, 'acc-alex');
  assert.equal(issue.fields.status.name, 'To Do');
  assert.deepEqual(issue.fields.labels, ['x']);
});

test('create rejects bad input the way Jira does', async () => {
  const { req } = make();
  const base = { project: { key: 'TEAM' }, issuetype: { name: 'Task' }, summary: 'ok' };
  await rejects(req('POST', '/issue', { body: { fields: { ...base, summary: '' } } }), 400);
  await rejects(req('POST', '/issue', { body: { fields: { ...base, description: 'plain text' } } }), 400);
  await rejects(req('POST', '/issue', { body: { fields: { ...base, labels: ['has space'] } } }), 400);
  await rejects(req('POST', '/issue', { body: { fields: { ...base, duedate: '11/30/2026' } } }), 400);
  await rejects(req('POST', '/issue', { body: { fields: { ...base, bogus: 1 } } }), 400, /bogus/);
  await rejects(req('POST', '/issue', { body: { fields: { ...base, parent: { key: 'TEAM-4' } } } }), 400);
  await rejects(req('POST', '/issue', { body: { fields: { ...base, issuetype: { name: 'Nope' } } } }), 400);
  // A sub-task's parent must be exactly one level up (a standard issue, not an Epic).
  await rejects(req('POST', '/issue', { body: { fields: { ...base, issuetype: { name: 'Sub-task' }, parent: { key: 'TEAM-1' } } } }), 400, /hierarchy/);
});

test('edit issue: fields, labels add/remove, flagged, parent none, returnIssue', async () => {
  const { req } = make();
  assert.equal(await req('PUT', '/issue/TEAM-2', { body: { fields: { summary: 'Renamed', duedate: '2026-12-01', description: adf('d') } } }), null);
  await req('PUT', '/issue/TEAM-2', { body: { update: { labels: [{ add: 'new' }, { remove: 'backend' }] } } });
  await req('PUT', '/issue/TEAM-2', { body: { fields: { customfield_10021: [{ value: 'Impediment' }] } } });
  let issue = await req('GET', '/issue/TEAM-2');
  assert.equal(issue.fields.summary, 'Renamed');
  assert.equal(issue.fields.duedate, '2026-12-01');
  assert.deepEqual(issue.fields.labels, ['new']);
  assert.deepEqual(issue.fields.customfield_10021.map((f) => f.value), ['Impediment']);
  assert.equal(issue.fields.updated, '2026-11-23T12:00:00.000Z');
  await req('PUT', '/issue/TEAM-2', { body: { fields: { customfield_10021: null } } });
  issue = await req('PUT', '/issue/TEAM-2', { query: { returnIssue: 'true' }, body: { update: { parent: [{ set: { none: true } }] } } });
  assert.equal(issue.fields.customfield_10021, null);
  assert.equal(issue.fields.parent, undefined);
  await rejects(req('PUT', '/issue/TEAM-2', { body: { fields: { summary: 'x' }, update: { summary: [{ set: 'y' }] } } }), 400);
  await rejects(req('PUT', '/issue/TEAM-2', { body: { fields: { issuetype: { name: 'Bug' } } } }), 400);
  await rejects(req('PUT', '/issue/TEAM-99', { body: { fields: { summary: 'x' } } }), 404);
});

test('GET issue honors fields and renders v3 shapes', async () => {
  const { req } = make();
  const issue = await req('GET', '/issue/TEAM-2');
  assert.equal(issue.key, 'TEAM-2');
  assert.deepEqual(issue.fields.issuetype, { id: '10002', name: 'Task', subtask: false, hierarchyLevel: 0 });
  assert.equal(issue.fields.parent.key, 'TEAM-1');
  assert.deepEqual([issue.fields.assignee.accountId, issue.fields.assignee.displayName], ['acc-sam', 'Sam Okafor']);
  assert.equal(issue.fields.description.type, 'doc');
  assert.equal(issue.fields.customfield_10021, null);
  assert.equal(issue.fields.duedate, '2026-11-30');
  const only = await req('GET', '/issue/TEAM-2', { query: { fields: 'summary,labels' } });
  assert.deepEqual(Object.keys(only.fields).sort(), ['labels', 'summary']);
  await rejects(req('GET', '/issue/TEAM-404'), 404);
});

test('assignee, attachments, resolutions, users and project metadata', async () => {
  const { req } = make();
  assert.equal(await req('PUT', '/issue/TEAM-3/assignee', { body: { accountId: 'acc-sam' } }), null);
  assert.equal((await req('GET', '/issue/TEAM-3')).fields.assignee.accountId, 'acc-sam');
  await req('PUT', '/issue/TEAM-3/assignee', { body: { accountId: null } });
  assert.equal((await req('GET', '/issue/TEAM-3')).fields.assignee, null);
  await rejects(req('PUT', '/issue/TEAM-3/assignee', { body: { accountId: 'nobody' } }), 400);

  const form = new FormData();
  form.append('file', new Blob(['hello'], { type: 'text/plain' }), 'notes.txt');
  const atts = await req('POST', '/issue/TEAM-3/attachments', { form });
  assert.equal(atts.length, 1);
  assert.deepEqual([atts[0].filename, atts[0].size, atts[0].mimeType], ['notes.txt', 5, 'text/plain']);
  assert.equal((await req('GET', '/issue/TEAM-3')).fields.attachment.length, 1);

  const res = await req('GET', '/resolution/search');
  assert.ok(res.values.some((r) => r.name === 'Done'));
  assert.equal((await req('GET', '/myself')).accountId, 'acc-alex');
  const users = await req('GET', '/user/search', { query: { query: 'sam' } });
  assert.deepEqual(users.map((u) => u.accountId), ['acc-sam']);
  const project = await req('GET', '/project/TEAM');
  assert.equal(project.style, 'next-gen');
  assert.equal(project.issueTypes.length, 4);
  await rejects(req('GET', '/project/team'), 404);
  const statuses = await req('GET', '/project/TEAM/statuses');
  assert.deepEqual(statuses.map((s) => s.name), ['Epic', 'Task', 'Bug', 'Sub-task']);
  assert.equal(statuses[0].statuses[0].statusCategory.key, 'new');
  const meta = await req('GET', '/issue/createmeta/TEAM/issuetypes/10002');
  assert.ok(meta.fields.some((f) => f.fieldId === 'customfield_10021'));
  assert.ok(meta.fields.find((f) => f.fieldId === 'summary').required);
  const edit = await req('GET', '/issue/TEAM-2/editmeta');
  assert.ok(edit.fields.summary);
});

test('calls records every request, reads included', async () => {
  const { req, calls } = make();
  await req('GET', '/myself');
  await req('POST', '/issue/TEAM-3/comment', { body: { body: adf('x') } });
  await req('POST', '/issue/TEAM-3/watchers', { rawJsonString: '"acc-sam"' });
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [
    ['GET', `${API}/myself`],
    ['POST', `${API}/issue/TEAM-3/comment`],
    ['POST', `${API}/issue/TEAM-3/watchers`],
  ]);
  assert.equal(calls[2].body, 'acc-sam');
});

test('responses are copies: mutating one does not change state', async () => {
  const { req } = make();
  const issue = await req('GET', '/issue/TEAM-2');
  issue.fields.summary = 'hacked';
  assert.equal((await req('GET', '/issue/TEAM-2')).fields.summary, 'Build the importer');
});

test('unimplemented endpoint is a plain Error naming it', async () => {
  const { req } = make();
  await assert.rejects(req('GET', '/nothing/here'), (err) => !(err instanceof JiraError) && /nothing\/here/.test(err.message));
});

test('jql: issueLinkType matches issues carrying a link of that type', async () => {
  const { req } = make();
  assert.deepEqual(await search(req, 'project = TEAM AND issueLinkType = "Blocks"'), ['TEAM-2', 'TEAM-3']);
  assert.deepEqual(await search(req, 'project = TEAM AND issueLinkType = "Relates"'), []);
});
