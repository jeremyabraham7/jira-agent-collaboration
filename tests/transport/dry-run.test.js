'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withDryRun, isReadRequest } = require('../../lib/transport/dry-run');

function setup() {
  const calls = [];
  const printed = [];
  const inner = { request: async (...args) => { calls.push(args); return 'real'; } };
  return { calls, printed, t: withDryRun(inner, { print: (s) => printed.push(s) }) };
}

test('isReadRequest classifies reads and writes', () => {
  assert.equal(isReadRequest('GET', '/rest/api/3/issue/A-1'), true);
  assert.equal(isReadRequest('POST', '/rest/api/3/search/jql'), true);
  assert.equal(isReadRequest('post', '/rest/api/3/search/approximate-count?x=1'), true);
  assert.equal(isReadRequest('POST', '/rest/api/3/issue'), false);
  assert.equal(isReadRequest('PUT', '/rest/api/3/search/jql'), false);
  assert.equal(isReadRequest('DELETE', '/rest/api/3/issue/A-1'), false);
});

test('dry-run passes GET and POST /search/jql through', async () => {
  const { calls, printed, t } = setup();
  assert.equal(await t.request('GET', '/rest/api/3/myself'), 'real');
  assert.equal(await t.request('POST', '/rest/api/3/search/jql', { body: { jql: 'x' } }), 'real');
  assert.equal(calls.length, 2);
  assert.deepEqual(printed, []);
});

test('dry-run blocks POST /issue and returns a stub key', async () => {
  const { calls, printed, t } = setup();
  const a = await t.request('POST', '/rest/api/3/issue', { body: { fields: { summary: 's' } } });
  const b = await t.request('POST', '/rest/api/3/issue', { body: {} });
  assert.deepEqual(a, { id: 'dry-run', key: 'DRY-RUN-1' });
  assert.equal(b.key, 'DRY-RUN-2');
  assert.equal(calls.length, 0);
  assert.equal(printed[0], 'DRY RUN POST /rest/api/3/issue');
  assert.equal(printed[1], JSON.stringify({ fields: { summary: 's' } }, null, 2));
});

test('dry-run returns { id } for comments', async () => {
  const { calls, t } = setup();
  assert.deepEqual(await t.request('POST', '/rest/api/3/issue/A-1/comment', { body: {} }), { id: 'dry-run' });
  assert.equal(calls.length, 0);
});

test('dry-run blocks PUT, DELETE and attachments', async () => {
  const { calls, printed, t } = setup();
  assert.equal(await t.request('PUT', '/rest/api/3/issue/A-1', { body: { a: 1 } }), null);
  assert.equal(await t.request('DELETE', '/rest/api/3/issue/A-1/watchers?accountId=z'), null);
  const form = new FormData();
  form.append('file', new Blob(['x']), 'report.pdf');
  assert.equal(await t.request('POST', '/rest/api/3/issue/A-1/attachments', { form }), null);
  assert.equal(await t.request('POST', '/rest/api/3/issue/A-1/watchers', { rawJsonString: '"acc-1"' }), null);
  assert.equal(calls.length, 0);
  assert.ok(printed.includes('DRY RUN PUT /rest/api/3/issue/A-1'));
  assert.ok(printed.includes('<multipart: report.pdf>'));
  assert.ok(printed.includes('"acc-1"'));
  assert.ok(printed.some((l) => l.startsWith('DRY RUN DELETE')));
});

test('dry-run prints remote-link writes and lets the list through', async () => {
  const { calls, printed, t } = setup();
  assert.equal(await t.request('GET', '/rest/api/3/issue/TEAM-1/remotelink'), 'real');
  await t.request('POST', '/rest/api/3/issue/TEAM-1/remotelink', { body: { globalId: 'g', object: { url: 'u', title: 't' } } });
  await t.request('PUT', '/rest/api/3/issue/TEAM-1/remotelink/5', { body: { object: { url: 'u', title: 't2' } } });
  await t.request('DELETE', '/rest/api/3/issue/TEAM-1/remotelink/5');
  assert.equal(calls.length, 1);
  assert.deepEqual(printed.filter((l) => l.startsWith('DRY RUN')), [
    'DRY RUN POST /rest/api/3/issue/TEAM-1/remotelink',
    'DRY RUN PUT /rest/api/3/issue/TEAM-1/remotelink/5',
    'DRY RUN DELETE /rest/api/3/issue/TEAM-1/remotelink/5',
  ]);
});
