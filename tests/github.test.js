'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGithub, prKeys } = require('../lib/github');

test('github.prKeys finds keys in title, branch and body', () => {
  const pr = { title: 'TEAM-12: wire webhook', headRefName: 'feat/team-15-retry', body: 'Closes TEAM-12 and refs TEAM-9.\nNot XTEAM-3 or OTHER-4.' };
  assert.deepEqual(prKeys(pr, 'TEAM'), ['TEAM-12', 'TEAM-15', 'TEAM-9']);
  assert.deepEqual(prKeys({ title: 'no keys', headRefName: null, body: null }, 'TEAM'), []);
});

test('github lists and views PRs with the documented gh arguments', async () => {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'auth') return 'Logged in';
    return args[1] === 'list' ? '[{"number":41}]' : '{"number":41,"state":"MERGED"}';
  };
  const gh = createGithub({ exec });
  assert.equal(await gh.available(), true);
  assert.deepEqual(await gh.listOpenPrs('example/app'), [{ number: 41 }]);
  assert.deepEqual(await gh.viewPr('example/app', 41), { number: 41, state: 'MERGED' });
  assert.deepEqual(calls, [
    ['gh', 'auth', 'status'],
    ['gh', 'pr', 'list', '--repo', 'example/app', '--state', 'open', '--json', 'number,title,url,author,headRefName,isDraft,reviewRequests,body', '--limit', '100'],
    ['gh', 'pr', 'view', '41', '--repo', 'example/app', '--json', 'number,title,url,author,state,isDraft,mergedAt,body,headRefName'],
  ]);
});

test('github is unavailable when gh is missing or unauthenticated, checked once', async () => {
  let n = 0;
  const missing = createGithub({ exec: async () => { n += 1; throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }); } });
  assert.equal(await missing.available(), false);
  assert.equal(await missing.available(), false);
  assert.equal(n, 1);
  assert.match(missing.unavailableReason, /gh is not installed/);

  const loggedOut = createGithub({ exec: async () => { throw new Error('You are not logged into any GitHub hosts.'); } });
  assert.equal(await loggedOut.available(), false);
  assert.match(loggedOut.unavailableReason, /not authenticated/);
  await assert.rejects(() => loggedOut.listOpenPrs('example/app'), /GitHub unavailable/);
});

test('github.listRecentPrs searches all states updated since N days before now', async () => {
  const calls = [];
  const gh = createGithub({ exec: async (cmd, args) => { calls.push(args); return args[0] === 'auth' ? 'ok' : '[{"number":9}]'; } });
  assert.deepEqual(await gh.listRecentPrs('example/app', 14, new Date('2026-11-23T12:00:00Z')), [{ number: 9 }]);
  assert.deepEqual(calls[1], ['pr', 'list', '--repo', 'example/app', '--state', 'all', '--search', 'updated:>=2026-11-09',
    '--json', 'number,title,url,author,headRefName,body,state,mergedAt', '--limit', '100']);
});
