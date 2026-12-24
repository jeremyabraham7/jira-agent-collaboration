'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeJira } = require('../../lib/transport/fake');
const { JiraError } = require('../../lib/errors');
const { loadFixture, EPIC_CONFIG } = require('../helpers');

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

test('a transition moves the issue and drops update.comment, as Jira Cloud does on a transition with no screen', async () => {
  const { req } = make();
  const answer = await req('POST', '/issue/TEAM-3/transitions', {
    body: { transition: { id: '11' }, update: { comment: [{ add: { body: adf('please review') } }] } },
  });
  assert.equal(answer, null);
  assert.equal((await req('GET', '/issue/TEAM-3')).fields.status.name, 'In Progress');
  assert.deepEqual((await req('GET', '/issue/TEAM-3/comment')).comments, []);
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
  // A description matches its own side of the link, as on a real site: TEAM-2 blocks TEAM-3.
  // ("blocks" also equals the type name, case aside, so it matches both sides.)
  assert.deepEqual(await search(req, 'project = TEAM AND issueLinkType = "is blocked by"'), ['TEAM-3']);
  assert.deepEqual(await search(req, 'project = TEAM AND issueLinkType = "relates to"'), []);
});

// ---- the Epic board fixture (tests/fixtures/epic-board.json) ----------------

function epic(mutate) {
  const seed = loadFixture('epic-board');
  if (mutate) mutate(seed);
  const fake = createFakeJira(seed);
  return { ...fake, seed, t: fake.transport };
}

test('a remote link POST with an existing globalId updates in place', async () => {
  const { t } = epic();
  const a = await t.request('POST', '/rest/api/3/issue/TEAM-10/remotelink', { body: { globalId: 'g1', object: { url: 'https://x/1', title: 'one' } } });
  const b = await t.request('POST', '/rest/api/3/issue/TEAM-10/remotelink', { body: { globalId: 'g1', object: { url: 'https://x/1', title: 'two' } } });
  assert.equal(a.id, b.id);
  const list = await t.request('GET', '/rest/api/3/issue/TEAM-10/remotelink');
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].globalId, list[0].object.title, list[0].object.url], ['g1', 'two', 'https://x/1']);
});

test('remote links: a new globalId adds, PUT replaces by id, DELETE removes, and a link needs a url and title', async () => {
  const { t } = epic();
  const path = '/rest/api/3/issue/TEAM-10/remotelink';
  const one = await t.request('POST', path, { body: { globalId: 'g1', relationship: 'waits on', object: { url: 'https://x/1', title: 'one' } } });
  const two = await t.request('POST', path, { body: { globalId: 'g2', object: { url: 'https://x/2', title: 'two' } } });
  assert.notEqual(one.id, two.id);
  assert.match(one.self, new RegExp(`/issue/TEAM-10/remotelink/${one.id}$`));
  assert.equal(await t.request('PUT', `${path}/${two.id}`, { body: { globalId: 'g2', object: { url: 'https://x/2b', title: 'two b' } } }), null);
  let list = await t.request('GET', path);
  assert.deepEqual(list.map((l) => [l.id, l.globalId, l.relationship || null, l.object.url]), [
    [one.id, 'g1', 'waits on', 'https://x/1'],
    [two.id, 'g2', null, 'https://x/2b'],
  ]);
  assert.equal(await t.request('DELETE', `${path}/${one.id}`), null);
  list = await t.request('GET', path);
  assert.deepEqual(list.map((l) => l.globalId), ['g2']);
  await rejects(t.request('DELETE', `${path}/${one.id}`), 404);
  await rejects(t.request('POST', path, { body: { globalId: 'g3', object: { title: 'no url' } } }), 400, /url/);
  await rejects(t.request('POST', path, { body: { object: { url: 'https://x/4' } } }), 400, /title/);
  assert.deepEqual(await t.request('GET', '/rest/api/3/issue/TEAM-11/remotelink'), []);
});

test('remote links: GET returns every link; a globalId lookup is not modeled and is refused', async () => {
  const { t } = epic();
  const path = '/rest/api/3/issue/TEAM-10/remotelink';
  await t.request('POST', path, { body: { globalId: 'g1', object: { url: 'https://x/1', title: 'one' } } });
  await t.request('POST', path, { body: { globalId: 'g2', object: { url: 'https://x/2', title: 'two' } } });
  assert.deepEqual((await t.request('GET', path)).map((l) => l.globalId), ['g1', 'g2']);
  await rejects(t.request('GET', path, { query: { globalId: 'g1' } }), 400, /globalId/);
  await rejects(t.request('GET', `${path}?globalId=g2`), 400, /list and match/);
});

test('transitions expand screen fields and a required resolution is enforced', async () => {
  const { t } = epic();
  const { transitions } = await t.request('GET', '/rest/api/3/issue/TEAM-10/transitions', { query: { expand: 'transitions.fields' } });
  const done = transitions.find((x) => x.to.id === '10103');
  assert.equal(done.fields.resolution.required, true);
  assert.equal(done.to.statusCategory.key, 'done');
  await assert.rejects(t.request('POST', '/rest/api/3/issue/TEAM-10/transitions', { body: { transition: { id: done.id } } }), /Resolution is required/);
  assert.equal((await t.request('GET', '/rest/api/3/issue/TEAM-10')).fields.status.id, '10101');
  await t.request('POST', '/rest/api/3/issue/TEAM-10/transitions', { body: { transition: { id: done.id }, fields: { resolution: { id: '10001' } } } });
  const after = await t.request('GET', '/rest/api/3/issue/TEAM-10');
  assert.deepEqual([after.fields.status.id, after.fields.resolution.name], ['10103', "Won't Do"]);
});

test('without expand a transition has no fields; a step closes with no screen and gets a resolution set by Jira', async () => {
  const { t } = epic();
  const plain = await t.request('GET', '/rest/api/3/issue/TEAM-10/transitions');
  assert.ok(plain.transitions.length > 0);
  assert.ok(plain.transitions.every((x) => !Object.hasOwn(x, 'fields')));
  const { transitions } = await t.request('GET', '/rest/api/3/issue/TEAM-19/transitions', { query: { expand: 'transitions.fields' } });
  const close = transitions.find((x) => x.to.id === '10103');
  assert.deepEqual(close.fields, {});
  await rejects(t.request('POST', '/rest/api/3/issue/TEAM-19/transitions', { body: { transition: { id: close.id }, fields: { resolution: { id: '10000' } } } }), 400, /resolution/);
  await t.request('POST', '/rest/api/3/issue/TEAM-19/transitions', { body: { transition: { id: close.id } } });
  const after = await t.request('GET', '/rest/api/3/issue/TEAM-19');
  assert.deepEqual([after.fields.status.id, after.fields.resolution.name], ['10103', 'Done']);
});

test('the old fixture keeps its transitions: no screens, resolution optional', async () => {
  const { req } = make();
  const { transitions } = await req('GET', '/issue/TEAM-2/transitions', { query: { expand: 'transitions.fields' } });
  const done = transitions.find((x) => x.name === 'Done');
  assert.deepEqual(done.fields, {});
  await req('POST', '/issue/TEAM-2/transitions', { body: { transition: { id: done.id } } });
  const after = await req('GET', '/issue/TEAM-2');
  assert.deepEqual([after.fields.status.name, after.fields.resolution], ['Done', null]);
});

test('a seeded validator rejects the transition with its message', async () => {
  const { t, seed } = epic((s) => { s.validators = { 31: 'All checklist items must be complete.' }; });
  assert.ok(seed.validators);
  const { transitions } = await t.request('GET', '/rest/api/3/issue/TEAM-12/transitions', { query: { expand: 'transitions.fields' } });
  const done = transitions.find((x) => x.to.id === '10103');
  assert.equal(done.id, '31');
  await assert.rejects(
    t.request('POST', '/rest/api/3/issue/TEAM-12/transitions', { body: { transition: { id: '31' }, fields: { resolution: { id: '10000' } } } }),
    (err) => err instanceof JiraError && err.status === 400 && err.message === 'All checklist items must be complete.',
  );
  const after = await t.request('GET', '/rest/api/3/issue/TEAM-12');
  assert.deepEqual([after.fields.status.id, after.fields.resolution], ['10101', null]);
  // Other transitions are not affected.
  await t.request('POST', '/rest/api/3/issue/TEAM-12/transitions', { body: { transition: { id: '21' } } });
  assert.equal((await t.request('GET', '/rest/api/3/issue/TEAM-12')).fields.status.id, '10102');
});

test('createmeta reports required fields and POST /issue names a missing one', async () => {
  const { t } = epic((s) => {
    s.createmetaFields.Story.push(
      { fieldId: 'customfield_10050', name: 'Team', required: true, schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield', customId: 10050 } },
      { fieldId: 'customfield_10051', name: 'Area', required: true, schema: { type: 'string' } },
      { fieldId: 'customfield_10052', name: 'Size', required: true, hasDefaultValue: true, schema: { type: 'string' } },
    );
  });
  const meta = await t.request('GET', '/rest/api/3/issue/createmeta/TEAM/issuetypes/10002');
  const byId = Object.fromEntries(meta.fields.map((f) => [f.fieldId, f]));
  assert.deepEqual(
    ['fieldId', 'name', 'required', 'hasDefaultValue', 'schema'].map((k) => byId.customfield_10050[k]),
    ['customfield_10050', 'Team', true, false, { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield', customId: 10050 }],
  );
  assert.equal(byId.summary.required, true);
  assert.equal(byId.labels.required, false);
  assert.equal(byId.customfield_10020.name, 'Sprint');
  assert.equal(byId.customfield_10020.schema.custom, 'com.pyxis.greenhopper.jira:gh-sprint');
  for (const id of ['duedate', 'customfield_10015', 'labels', 'parent', 'reporter', 'assignee', 'fixVersions']) assert.ok(byId[id], `Story createmeta lists ${id}`);
  const base = { project: { key: 'TEAM' }, issuetype: { id: '10002' }, summary: 'Build the form', parent: { key: 'TEAM-1' } };
  await assert.rejects(t.request('POST', '/rest/api/3/issue', { body: { fields: base } }), (err) => {
    assert.ok(err instanceof JiraError);
    assert.equal(err.status, 400);
    assert.match(err.message, /customfield_10050: Team is required\./);
    assert.match(err.message, /customfield_10051: Area is required\./);
    assert.doesNotMatch(err.message, /customfield_10052/);
    assert.deepEqual(err.errors.map((e) => e.field).sort(), ['customfield_10050', 'customfield_10051']);
    return true;
  });
  // Strings in createmetaFields stay optional, as before.
  const task = await t.request('POST', '/rest/api/3/issue', { body: { fields: { ...base, issuetype: { id: '10003' } } } });
  assert.match(task.key, /^TEAM-\d+$/);
});

test('a custom field on the create screen is stored as sent; one off the screen is refused', async () => {
  const { t, state } = epic((s) => { s.createmetaFields.Story.push({ fieldId: 'customfield_10050', name: 'Team', required: true }); });
  const base = { project: { key: 'TEAM' }, issuetype: { id: '10002' }, summary: 'Build the form', parent: { key: 'TEAM-1' } };
  const made = await t.request('POST', '/rest/api/3/issue', { body: { fields: { ...base, customfield_10050: { id: '7' } } } });
  assert.deepEqual(state.issueByKey(made.key).custom.customfield_10050, { id: '7' });
  await assert.rejects(t.request('POST', '/rest/api/3/issue', { body: { fields: { ...base, customfield_10050: { id: '7' }, customfield_10099: 1 } } }),
    (err) => err instanceof JiraError && err.status === 400 && /customfield_10099/.test(err.message));
});

test('versions list for the project and fixVersions are set by id on create and edit', async () => {
  const { t } = epic();
  const versions = await t.request('GET', '/rest/api/3/project/TEAM/versions');
  assert.deepEqual(versions.map((v) => [v.name, v.released, v.releaseDate]), [['1.4', false, '2026-11-20'], ['1.5', false, '2026-12-10']]);
  const [v14, v15] = versions;
  assert.deepEqual((await t.request('GET', '/rest/api/3/issue/TEAM-12')).fields.fixVersions.map((v) => v.name), ['1.4']);
  const made = await t.request('POST', '/rest/api/3/issue', { body: { fields: { project: { key: 'TEAM' }, issuetype: { id: '10003' }, summary: 'Ship it', parent: { key: 'TEAM-1' }, fixVersions: [{ id: v15.id }] } } });
  assert.deepEqual((await t.request('GET', `/rest/api/3/issue/${made.key}`)).fields.fixVersions.map((v) => [v.id, v.name]), [[v15.id, '1.5']]);
  await t.request('PUT', '/rest/api/3/issue/TEAM-10', { body: { fields: { fixVersions: [{ id: v14.id }] } } });
  assert.deepEqual((await t.request('GET', '/rest/api/3/issue/TEAM-10')).fields.fixVersions.map((v) => v.name), ['1.4']);
  await rejects(t.request('PUT', '/rest/api/3/issue/TEAM-10', { body: { fields: { fixVersions: [{ id: '99999' }] } } }), 400, /fixVersions/);
  await rejects(t.request('GET', '/rest/api/3/project/NOPE/versions'), 404);
});

test('fixVersions take the update form: add keeps the others (once), remove drops one, set replaces', async () => {
  const { t } = epic();
  const names = async (key) => (await t.request('GET', `/rest/api/3/issue/${key}`)).fields.fixVersions.map((v) => v.name);
  const put = (key, ops) => t.request('PUT', `/rest/api/3/issue/${key}`, { body: { update: { fixVersions: ops } } });
  await put('TEAM-12', [{ add: { id: '10201' } }]);
  assert.deepEqual(await names('TEAM-12'), ['1.4', '1.5']);
  await put('TEAM-12', [{ add: { name: '1.5' } }]);
  assert.deepEqual(await names('TEAM-12'), ['1.4', '1.5']);
  await put('TEAM-12', [{ remove: { id: '10200' } }]);
  assert.deepEqual(await names('TEAM-12'), ['1.5']);
  await put('TEAM-12', [{ set: [{ id: '10200' }] }]);
  assert.deepEqual(await names('TEAM-12'), ['1.4']);
  await rejects(put('TEAM-12', [{ add: { id: '99999' } }]), 400, /fixVersions/);
});

test('the sprint field is stored per issue and returned as stored; it can be set by sprint id', async () => {
  const { t } = epic();
  const t12 = await t.request('GET', '/rest/api/3/issue/TEAM-12', { query: { fields: 'customfield_10020' } });
  assert.deepEqual(t12.fields.customfield_10020, [{ id: 7, name: 'Sprint 7', state: 'closed', endDate: '2026-11-20T17:00:00.000Z' }]);
  assert.equal((await t.request('GET', '/rest/api/3/issue/TEAM-21')).fields.customfield_10020, null);
  await t.request('PUT', '/rest/api/3/issue/TEAM-12', { body: { fields: { customfield_10020: 8 } } });
  const moved = await t.request('GET', '/rest/api/3/issue/TEAM-12');
  assert.deepEqual(moved.fields.customfield_10020.map((s) => [s.id, s.state]), [[7, 'closed'], [8, 'active']]);
  await rejects(t.request('PUT', '/rest/api/3/issue/TEAM-12', { body: { fields: { customfield_10020: 99 } } }), 400, /customfield_10020/);
});

test('jql filters by type id, label, parent and fixVersion', async () => {
  const { t } = epic();
  const keys = async (jql) => (await t.request('POST', '/rest/api/3/search/jql', { body: { jql, fields: ['summary'], maxResults: 100 } })).issues.map((i) => i.key);
  assert.deepEqual(await keys('project = TEAM AND type in (10002, 10005) ORDER BY key'), ['TEAM-10', 'TEAM-11', 'TEAM-15', 'TEAM-16', 'TEAM-17', 'TEAM-21']);
  assert.deepEqual(await keys('project = TEAM AND labels = "jac-decision" ORDER BY key'), ['TEAM-14', 'TEAM-20']);
  assert.deepEqual(await keys('project = TEAM AND labels in ("jac-need", "jac-verify") ORDER BY key'), ['TEAM-13', 'TEAM-18']);
  assert.deepEqual(await keys('parent in (TEAM-10, TEAM-11) ORDER BY key'), ['TEAM-18', 'TEAM-19']);
  assert.deepEqual(await keys('parent in (TEAM-2, TEAM-3) AND type in (10002, 10003, 10005) ORDER BY key'), ['TEAM-20', 'TEAM-21', 'TEAM-22']);
  assert.deepEqual(await keys('project = TEAM AND fixVersion = "1.4"'), ['TEAM-12']);
  assert.deepEqual(await keys('project = TEAM AND fixVersion = "1.5"'), []);
});

test('the board endpoint and /field answer from the seed', async () => {
  const { t } = epic();
  const boards = await t.request('GET', '/rest/agile/1.0/board', { query: { projectKeyOrId: 'TEAM' } });
  assert.deepEqual(boards.values.map((b) => [b.id, b.name, b.type]), [[1, 'TEAM board', 'scrum']]);
  const kanban = epic((s) => { s.boards = [{ id: 2, name: 'Flow', type: 'kanban' }]; });
  assert.deepEqual((await kanban.t.request('GET', '/rest/agile/1.0/board?projectKeyOrId=TEAM')).values.map((b) => b.type), ['kanban']);
  await rejects(t.request('GET', '/rest/agile/1.0/board', { query: { projectKeyOrId: 'NOPE' } }), 400);
  const fields = await t.request('GET', '/rest/api/3/field');
  const byId = Object.fromEntries(fields.map((f) => [f.id, f]));
  assert.deepEqual(Object.keys(byId.customfield_10020).sort(), ['custom', 'id', 'name', 'schema']);
  assert.equal(byId.customfield_10020.schema.custom, 'com.pyxis.greenhopper.jira:gh-sprint');
  assert.equal(byId.customfield_10021.schema.custom, 'com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes');
  assert.equal(byId.customfield_10015.schema.custom, 'com.atlassian.jira.plugin.system.customfieldtypes:datepicker');
  assert.deepEqual([byId.duedate.custom, byId.customfield_10021.custom], [false, true]);
  // Other agile paths are still loud.
  await assert.rejects(t.request('GET', '/rest/agile/1.0/sprint/8'), (err) => !(err instanceof JiraError) && /sprint\/8/.test(err.message));
  await assert.rejects(t.request('GET', '/rest/other/1/thing'), (err) => !(err instanceof JiraError) && /unsupported path/.test(err.message));
});

test('epic-board loads and matches its _notes table', async () => {
  const { t, seed, state } = epic();
  const noted = Object.keys(seed._notes.issues);
  assert.deepEqual(noted, seed.issues.map((i) => i.key));
  assert.equal(seed.project.key, 'TEAM');
  assert.equal(state.me, 'acc-alex');
  assert.equal(seed.now, '2026-11-23T12:00:00.000Z');
  const get = (key) => t.request('GET', `/rest/api/3/issue/${key}`);
  const t12 = await get('TEAM-12');
  assert.match(seed._notes.issues['TEAM-12'], /Sprint 7/);
  assert.deepEqual(t12.fields.customfield_10020.map((s) => s.name), ['Sprint 7']);
  const t18 = await get('TEAM-18');
  assert.match(seed._notes.issues['TEAM-18'], /TEAM-11/);
  assert.deepEqual([t18.fields.parent.key, t18.fields.issuetype.id, t18.fields.labels, t18.fields.assignee.accountId, t18.fields.duedate],
    ['TEAM-11', '10004', ['jac-verify'], 'acc-jo', '2026-11-24']);
  const t22 = await get('TEAM-22');
  assert.match(seed._notes.issues['TEAM-22'], /10199/);
  assert.deepEqual([t22.fields.status.id, t22.fields.status.name, t22.fields.status.statusCategory.key], ['10199', 'Parked', 'indeterminate']);
  assert.equal((await get('TEAM-21')).fields.assignee.displayName, 'Pat Quinn');
  const t17 = await get('TEAM-17');
  assert.deepEqual(t17.fields.issuelinks.map((l) => [l.type.id, l.inwardIssue && l.inwardIssue.key]), [['10000', 'TEAM-13']]);
  assert.ok(t17.fields.customfield_10021);
  assert.equal((await get('TEAM-2')).fields.customfield_10015, '2026-11-27');
  assert.equal((await get('TEAM-16')).fields.resolution.name, 'Done');
  const watchers = await t.request('GET', '/rest/api/3/issue/TEAM-14/watchers');
  assert.deepEqual(watchers.watchers.map((w) => w.accountId), ['acc-sam', 'acc-pat']);
  // Every type carries a hierarchy level; every id the v2 config names exists.
  const project = await t.request('GET', '/rest/api/3/project/TEAM');
  assert.deepEqual(project.issueTypes.map((x) => [x.id, x.name, x.hierarchyLevel]),
    [['10001', 'Epic', 1], ['10002', 'Story', 0], ['10003', 'Task', 0], ['10005', 'Bug', 0], ['10004', 'Sub-task', -1]]);
  const statusIds = new Set(seed.statuses.map((s) => s.id));
  for (const id of Object.keys(EPIC_CONFIG.statuses)) assert.ok(statusIds.has(id), `status ${id}`);
  assert.ok(!Object.hasOwn(EPIC_CONFIG.statuses, '10199'));
});

test('issue properties: GET is 404 until PUT stores the value, a seeded one reads back, DELETE removes it', async () => {
  const { t } = epic((seed) => {
    seed.issues.find((i) => i.key === 'TEAM-17').properties = { 'jac.flag': { by: 'acc-alex', at: '2026-11-20T10:00:00.000Z' } };
  });
  const path = '/rest/api/3/issue/TEAM-10/properties/jac.flag';
  await assert.rejects(t.request('GET', path), (err) => err.status === 404);
  await t.request('PUT', path, { body: { by: 'acc-sam', at: '2026-11-23T12:00:00.000Z' } });
  assert.deepEqual(await t.request('GET', path), { key: 'jac.flag', value: { by: 'acc-sam', at: '2026-11-23T12:00:00.000Z' } });
  await t.request('DELETE', path);
  await assert.rejects(t.request('GET', path), (err) => err.status === 404);
  await assert.rejects(t.request('DELETE', path), (err) => err.status === 404);
  const seeded = await t.request('GET', '/rest/api/3/issue/TEAM-17/properties/jac.flag');
  assert.deepEqual(seeded.value, { by: 'acc-alex', at: '2026-11-20T10:00:00.000Z' });
  await assert.rejects(t.request('GET', '/rest/api/3/issue/TEAM-404/properties/jac.flag'), (err) => err.status === 404);
});

test('a custom field set through the screen renders back; a user picker renders as the user', async () => {
  const { t } = epic((s) => { s.createmetaFields.Story.push('customfield_10030'); });
  await t.request('PUT', '/rest/api/3/issue/TEAM-10', { body: { fields: { customfield_10030: { accountId: 'acc-jo' } } } });
  const { fields } = await t.request('GET', '/rest/api/3/issue/TEAM-10');
  assert.equal(fields.customfield_10030.accountId, 'acc-jo');
  assert.equal(fields.customfield_10030.displayName, 'Jo Lindqvist');
});

test('the changelog records each transition and pages with startAt/maxResults', async () => {
  const { req } = make();
  await req('POST', '/issue/TEAM-2/transitions', { body: { transition: { id: '21' } } });
  await req('POST', '/issue/TEAM-2/transitions', { body: { transition: { id: '23' } } });
  const first = await req('GET', '/issue/TEAM-2/changelog', { query: { startAt: 0, maxResults: 1 } });
  assert.equal(first.total, 2);
  assert.equal(first.isLast, false);
  assert.equal(first.values.length, 1);
  assert.deepEqual(first.values[0].items, [{
    field: 'status', fieldtype: 'jira', fieldId: 'status', from: '10101', fromString: 'In Progress', to: '10102', toString: 'In Review',
  }]);
  const second = await req('GET', '/issue/TEAM-2/changelog', { query: { startAt: 1, maxResults: 1 } });
  assert.equal(second.isLast, true);
  assert.equal(second.values[0].items[0].to, '10101');
});
