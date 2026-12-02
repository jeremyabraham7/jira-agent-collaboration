'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
const { loadCredentials } = require('../lib/credentials');
const { JacError } = require('../lib/errors');

function homeWith(creds, mode = 0o600) {
  const home = tmpDir();
  const dir = path.join(home, '.config', 'jira-agent');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'credentials.json');
  fs.writeFileSync(file, JSON.stringify(creds));
  fs.chmodSync(file, mode);
  return home;
}
const FILE = { site: 'file.atlassian.net', email: 'file@example.com', token: 'file-token' };
const ENV = { JIRA_SITE: 'env.atlassian.net', JIRA_EMAIL: 'env@example.com', JIRA_API_TOKEN: 'env-token' };

test('loadCredentials prefers env over file', () => {
  const c = loadCredentials({ env: ENV, home: homeWith(FILE) });
  assert.deepEqual(c, { site: 'env.atlassian.net', email: 'env@example.com', token: 'env-token', source: 'env', warnings: [] });
});

test('loadCredentials reads the file when env is absent', () => {
  const c = loadCredentials({ env: {}, home: homeWith(FILE) });
  assert.equal(c.site, 'file.atlassian.net');
  assert.equal(c.source, 'file');
  assert.deepEqual(c.warnings, []);
});

test('loadCredentials warns when the credentials file is group/world readable', () => {
  const c = loadCredentials({ env: {}, home: homeWith(FILE, 0o644) });
  assert.match(c.warnings[0], /chmod 600/);
});

test('loadCredentials error never includes the token', () => {
  const secret = 'super-secret-token-value';
  assert.throws(
    () => loadCredentials({ env: { JIRA_SITE: 'x.atlassian.net', JIRA_API_TOKEN: secret }, home: tmpDir() }),
    (e) => e instanceof JacError && !e.message.includes(secret) && !String(e.hint).includes(secret) && /JIRA_EMAIL/.test(e.message));
});

test('loadCredentials errors on a file missing fields without leaking the token', () => {
  const home = homeWith({ site: 'a.atlassian.net', token: 'leaky-token' });
  assert.throws(() => loadCredentials({ env: {}, home }),
    (e) => e instanceof JacError && !e.message.includes('leaky-token') && /email/.test(e.message));
});

test('loadCredentials errors with a hint when nothing is configured', () => {
  assert.throws(() => loadCredentials({ env: {}, home: tmpDir() }),
    (e) => e instanceof JacError && /JIRA_API_TOKEN/.test(e.hint));
});

test('loadCredentials names the file when its JSON is invalid', () => {
  const home = tmpDir();
  fs.mkdirSync(path.join(home, '.config', 'jira-agent'), { recursive: true });
  const file = path.join(home, '.config', 'jira-agent', 'credentials.json');
  fs.writeFileSync(file, '{ nope', { mode: 0o600 });
  assert.throws(() => loadCredentials({ env: {}, home }), (e) => e.message.includes(file));
});

test('a command refuses credentials for another site than .jira-agent.json names, before any request', async () => {
  const { run } = require('../lib/cli/main');
  const { capture } = require('./helpers');
  const cwd = tmpDir();
  fs.writeFileSync(path.join(cwd, '.jira-agent.json'), JSON.stringify({ site: 'https://b.atlassian.net', project: { key: 'WEB', id: '1' } }));
  const io = capture();
  const fetched = [];
  const env = { JIRA_SITE: 'a.atlassian.net', JIRA_EMAIL: 'x@example.com', JIRA_API_TOKEN: 'leaky-token', JAC_CACHE_DIR: tmpDir() };
  const code = await run(['next'], { env, cwd, stdout: io.stdout, stderr: io.stderr, fetch: async (url) => { fetched.push(url); throw new Error('no network'); } });
  const { stderr } = io.text();
  assert.equal(code, 1);
  assert.match(stderr, /\.jira-agent\.json is for b\.atlassian\.net but your Jira credentials \(env\) are for a\.atlassian\.net/);
  assert.ok(!stderr.includes('leaky-token'));
  assert.deepEqual(fetched, []);

  const doctor = capture();
  assert.equal(await run(['doctor'], { env, cwd, stdout: doctor.stdout, stderr: doctor.stderr, fetch: async (url) => { fetched.push(url); throw new Error('no network'); } }), 1);
  assert.match(doctor.text().stdout, /^fail site: \.jira-agent\.json is for b\.atlassian\.net/m);
  assert.deepEqual(fetched, []);

  const same = capture();
  env.JIRA_SITE = 'https://B.atlassian.net/';
  await run(['next'], { env, cwd, stdout: same.stdout, stderr: same.stderr, fetch: async () => { throw new Error('no network'); } });
  assert.doesNotMatch(same.text().stderr, /is for/);
});

test('loadCredentials reads baseUrl from JIRA_BASE_URL or the file, and omits it otherwise', () => {
  const fromEnv = loadCredentials({ env: { ...ENV, JIRA_BASE_URL: 'https://api.atlassian.com/ex/jira/abc' }, home: tmpDir() });
  assert.equal(fromEnv.baseUrl, 'https://api.atlassian.com/ex/jira/abc');
  const fromFile = loadCredentials({ env: {}, home: homeWith({ ...FILE, baseUrl: 'https://api.atlassian.com/ex/jira/def' }) });
  assert.equal(fromFile.baseUrl, 'https://api.atlassian.com/ex/jira/def');
  assert.equal(loadCredentials({ env: ENV, home: tmpDir() }).baseUrl, undefined);
  assert.equal(loadCredentials({ env: {}, home: homeWith(FILE) }).baseUrl, undefined);
});
