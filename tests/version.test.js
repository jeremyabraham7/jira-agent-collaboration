'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { compareVersions, toolVersion, staleness } = require('../lib/version');
const { ConfigError } = require('../lib/errors');
const pkg = require('../package.json');

test('compareVersions orders dotted numbers', () => {
  assert.equal(compareVersions('0.2.0', '0.10.0'), -1);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1);
  assert.equal(compareVersions('2', '1.99.99'), 1);
  assert.equal(compareVersions('0.1.0', '0.1.0'), 0);
});

test('compareVersions rejects pre-release or other non-numeric text with a ConfigError naming the key', () => {
  for (const bad of ['1.2.0-beta', 'v1.2.0', '1..2', '', '1.x', ' 1.0', '1.0.']) {
    assert.throws(() => compareVersions('1.0.0', bad), (e) => e instanceof ConfigError && /tool\.minVersion/.test(e.message), bad);
  }
});

test('toolVersion is the version in package.json', () => {
  assert.equal(toolVersion(), pkg.version);
});

test('staleness: no tool.minVersion means no guard', () => {
  assert.deepEqual(staleness({}), { stale: false, have: pkg.version, want: null });
  assert.deepEqual(staleness({ tool: { minVersion: null } }), { stale: false, have: pkg.version, want: null });
});

test('staleness compares the installed version with tool.minVersion', () => {
  assert.deepEqual(staleness({ tool: { minVersion: '99.0.0' } }), { stale: true, have: pkg.version, want: '99.0.0' });
  assert.deepEqual(staleness({ tool: { minVersion: pkg.version } }), { stale: false, have: pkg.version, want: pkg.version });
  assert.equal(staleness({ tool: { minVersion: '0.0.1' } }).stale, false);
});

test('staleness: a malformed tool.minVersion is a ConfigError, not a silent pass', () => {
  for (const bad of [1, true, '', '1.0-rc1', { v: 1 }]) {
    assert.throws(() => staleness({ tool: { minVersion: bad } }), (e) => e instanceof ConfigError && /tool\.minVersion/.test(e.message), String(bad));
  }
});

test('staleness: a malformed installed version is reported as the installed version, not as tool.minVersion', () => {
  assert.throws(
    () => staleness({ tool: { minVersion: '1.0.0' } }, '0.2.0-beta'),
    (e) => /installed jac version/.test(e.message) && /package\.json/.test(e.message) && !/tool\.minVersion/.test(e.message) && /0\.2\.0-beta/.test(e.message),
  );
  assert.deepEqual(staleness({ tool: { minVersion: '1.0.0' } }, '0.9.0'), { stale: true, have: '0.9.0', want: '1.0.0' });
});

test('stale refusal from the guard is marked stale', async () => {
  const { epicEnv } = require('./helpers');
  const { createContext } = require('../lib/cli/context');
  const { RefusalError } = require('../lib/errors');
  const env = epicEnv({ mutate: (seed, config) => { config.tool = { minVersion: '99.0.0' }; } });
  const ctx = await createContext(env.deps, {});
  await assert.rejects(ctx.jira.addComment('TEAM-10', 'x'), (e) => e instanceof RefusalError && e.stale === true && e.override === 'allow-stale');
});
