'use strict';
// The test helpers that later tasks build on: epicEnv, cr, fakeHost, created,
// stepsOf and the write/comment readers.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { promisedExec } = require('../lib/exec');
const { emptyChangeRequest } = require('../lib/codehost/core');
const {
  epicEnv, cr, fakeHost, created, stepsOf, writes, commentTexts, descriptionText, failOnce, EPIC_CONFIG,
} = require('./helpers');

const adf = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

test('epicEnv writes EPIC_CONFIG through mutate(seed, config) and seeds the epic board', async () => {
  let seen = null;
  const env = epicEnv({
    mutate: (seed, config) => {
      seen = { seedHasEpic: seed.issues.some((i) => i.key === 'TEAM-1'), isCopy: config !== EPIC_CONFIG };
      config.dating = { mode: 'sprint' };
      seed.issues.find((i) => i.key === 'TEAM-10').summary = 'Changed by mutate';
    },
  });
  assert.deepEqual(seen, { seedHasEpic: true, isCopy: true });
  const written = JSON.parse(fs.readFileSync(path.join(env.cwd, '.jira-agent.json'), 'utf8'));
  assert.deepEqual(written.dating, { mode: 'sprint' });
  assert.deepEqual(written.types, EPIC_CONFIG.types);
  assert.equal(EPIC_CONFIG.dating, undefined);
  assert.equal(env.state.issueByKey('TEAM-10').summary, 'Changed by mutate');
  assert.equal(env.deps.env.JAC_TODAY, '2026-11-23');
  assert.equal(env.deps.env.JAC_NOW, '2026-11-23T12:00:00.000Z');
});

test('epicEnv answers the branch and the origin remote, and injects a fake code host', async () => {
  const env = epicEnv({ branch: 'feat/team-10-form' });
  const run = promisedExec(env.deps.exec, env.cwd);
  assert.equal((await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(), 'feat/team-10-form');
  assert.equal((await run('git', ['remote', 'get-url', 'origin'])).trim(), 'git@github.com:example/app.git');
  assert.equal(env.deps.codeHost.provider, 'github');
  assert.deepEqual(await env.deps.codeHost.listOpen('example/app'), []);
  assert.deepEqual(await env.deps.codeHost.whoami(), { login: 'alex-r' });

  const bare = epicEnv({ remote: null, codeHost: fakeHost([cr({ id: 7, title: 'TEAM-10 form' })]) });
  const bareRun = promisedExec(bare.deps.exec, bare.cwd);
  await assert.rejects(bareRun('git', ['rev-parse', '--abbrev-ref', 'HEAD']));
  await assert.rejects(bareRun('git', ['remote', 'get-url', 'origin']));
  assert.deepEqual((await bare.deps.codeHost.listOpen('example/app')).map((c) => c.id), [7]);
});

test('epicEnv.jac runs a command with fresh output streams per call', async () => {
  const env = epicEnv();
  const first = await env.jac(['users', 'find', 'sam']);
  assert.equal(first.code, 0);
  assert.match(first.stdout, /acc-sam {2}Sam Okafor/);
  const second = await env.jac(['users', 'find', 'pat']);
  assert.match(second.stdout, /acc-pat {2}Pat Quinn/);
  assert.doesNotMatch(second.stdout, /Sam Okafor/);
  const bad = await env.jac(['users']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /usage: jac users find/);
});

test('cr fills a GitHub change request and computes url and keys unless given', () => {
  const made = cr({ id: 41, title: 'TEAM-10 build the form', sourceBranch: 'feat/team-11-form' });
  assert.deepEqual(Object.keys(made).sort(), Object.keys(emptyChangeRequest()).sort());
  assert.deepEqual(
    [made.provider, made.host, made.project, made.state, made.author, made.updatedAt],
    ['github', 'github.com', 'example/app', 'open', { login: 'sam-o' }, '2026-11-23T09:00:00.000Z'],
  );
  assert.equal(made.url, 'https://github.com/example/app/pull/41');
  assert.deepEqual(made.keys, ['TEAM-10', 'TEAM-11']);
  const given = cr({ id: 5, title: 'TEAM-10', keys: ['TEAM-99'], url: 'https://example.test/5' });
  assert.deepEqual([given.keys, given.url], [['TEAM-99'], 'https://example.test/5']);
  const lab = cr({ provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app', id: 3, title: 'TEAM-12 fix' });
  assert.equal(lab.url, 'https://gitlab.example.com/group/sub/app/-/merge_requests/3');
});

test('fakeHost passes options through to the code-host fake', async () => {
  const host = fakeHost([], { provider: 'gitlab', project: 'group/sub/app', unavailable: 'glab is not installed' });
  assert.equal(host.provider, 'gitlab');
  assert.equal(await host.available(), false);
  assert.equal(host.unavailableReason, 'glab is not installed');
});

test('created returns the record the last POST /issue made, with the type name; null before any', async () => {
  const env = epicEnv();
  assert.equal(created(env), null);
  const t = env.deps.transport;
  await t.request('POST', '/rest/api/3/issue', { body: { fields: { project: { key: 'TEAM' }, issuetype: { id: '10002' }, summary: 'First', parent: { key: 'TEAM-1' } } } });
  await t.request('POST', '/rest/api/3/issue', {
    body: {
      fields: {
        project: { key: 'TEAM' }, issuetype: { id: '10003' }, summary: 'Logo files', parent: { key: 'TEAM-1' },
        labels: ['jac-need'], assignee: { accountId: 'acc-sam' }, duedate: '2026-11-24', description: adf('SVGs please'),
        customfield_10015: '2026-11-23', fixVersions: [{ id: '10201' }],
      },
    },
  });
  // A rejected create does not count.
  await assert.rejects(t.request('POST', '/rest/api/3/issue', { body: { fields: { project: { key: 'TEAM' }, issuetype: { id: '10003' }, summary: '' } } }));
  const made = created(env);
  assert.equal(made.key, 'TEAM-24');
  assert.deepEqual(
    [made.type, made.typeId, made.parent, made.summary, made.labels, made.assignee, made.reporter, made.duedate, made.start, made.status],
    ['Task', '10003', 'TEAM-1', 'Logo files', ['jac-need'], 'acc-sam', 'acc-alex', '2026-11-24', '2026-11-23', 'To Do'],
  );
  assert.deepEqual(made.fixVersions, [{ id: '10201', name: '1.5' }]);
  assert.deepEqual(made.description, adf('SVGs please'));
  made.labels.push('changed');
  assert.deepEqual(env.state.issueByKey('TEAM-24').labels, ['jac-need']);
  await t.request('POST', '/rest/api/3/issue', { body: { fields: { project: { key: 'TEAM' }, issuetype: { id: '10002' }, summary: 'Bare', parent: { key: 'TEAM-1' } } } });
  assert.deepEqual([created(env).duedate, created(env).start, created(env).assignee, created(env).labels], [null, null, null, []]);
});

test('stepsOf lists the sub-tasks of an item in key order', async () => {
  const env = epicEnv();
  assert.deepEqual(stepsOf(env, 'TEAM-11').map((s) => [s.key, s.type, s.labels, s.assignee]), [['TEAM-18', 'Sub-task', ['jac-verify'], 'acc-jo']]);
  assert.deepEqual(stepsOf(env, 'TEAM-10').map((s) => s.key), ['TEAM-19']);
  assert.deepEqual(stepsOf(env, 'TEAM-1'), []);
});

test('writes, commentTexts, descriptionText and failOnce read the epic env', async () => {
  const env = epicEnv();
  const t = () => env.deps.transport;
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/comment'));
  await assert.rejects(t().request('POST', '/rest/api/3/issue/TEAM-10/comment', { body: { body: adf('lost') } }), /socket hang up/);
  await t().request('POST', '/rest/api/3/issue/TEAM-10/comment', { body: { body: adf('kept') } });
  await t().request('GET', '/rest/api/3/issue/TEAM-10');
  await t().request('POST', '/rest/api/3/search/jql', { body: { jql: 'project = TEAM' } });
  assert.deepEqual(writes(env).map((c) => [c.method, c.path]), [['POST', '/rest/api/3/issue/TEAM-10/comment']]);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['kept']);
  assert.equal(descriptionText(env, 'TEAM-13'), 'Send the final logo files as SVG.');
});

test('epicEnv fails any transition request that carries update.comment', async () => {
  const env = epicEnv();
  await assert.rejects(
    env.deps.transport.request('POST', '/rest/api/3/issue/TEAM-10/transitions', {
      body: { transition: { id: '21' }, update: { comment: [{ add: { body: { type: 'doc', version: 1, content: [] } } }] } },
    }),
    /update\.comment sent on POST/,
  );
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Progress');
});
