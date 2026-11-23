'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
const { loadConfig, normalizeConfig, findConfigPath } = require('../lib/config');
const { ConfigError } = require('../lib/errors');

const RAW = { site: 'example.atlassian.net', project: { key: 'TEAM' }, initiatives: { checkout: { epic: 'TEAM-12' } } };

test('loadConfig walks up to .jira-agent.json and fills defaults', () => {
  const root = tmpDir();
  fs.writeFileSync(path.join(root, '.jira-agent.json'), JSON.stringify(RAW));
  const nested = path.join(root, 'a', 'b');
  fs.mkdirSync(nested, { recursive: true });
  const { config, path: p } = loadConfig({ cwd: nested });
  assert.equal(p, path.join(root, '.jira-agent.json'));
  assert.equal(findConfigPath(nested), p);
  assert.equal(config.labels.kindPrefix, 'kind-');
  assert.equal(config.nudges.commentChars, 700);
  assert.equal(config.cacheMinutes, 5);
  assert.deepEqual(config.hierarchy.focus, ['Story', 'Task']);
  assert.deepEqual(config.initiatives.checkout, { epic: 'TEAM-12', branches: [] });
  assert.deepEqual(config.decideByWeekdays, [2, 4]);
});

test('loadConfig throws ConfigError naming the file when JSON is invalid', () => {
  const root = tmpDir();
  const file = path.join(root, '.jira-agent.json');
  fs.writeFileSync(file, '{ nope');
  assert.throws(() => loadConfig({ cwd: root }), (e) => e instanceof ConfigError && e.message.includes(file));
});

test('loadConfig throws ConfigError with hint "run jac init" when no file is found', () => {
  const root = tmpDir();
  assert.throws(() => loadConfig({ cwd: root }), (e) => e instanceof ConfigError && /run jac init/.test(e.hint));
});

test('normalizeConfig rejects an initiative without an epic key', () => {
  assert.throws(() => normalizeConfig({ initiatives: { checkout: { branches: [] } } }),
    (e) => e instanceof ConfigError && /checkout/.test(e.message));
});

test('normalizeConfig keeps user overrides and merges nested defaults', () => {
  const c = normalizeConfig({ ...RAW, nudges: { commentChars: 10 }, labels: { kindPrefix: 'k-' } });
  assert.equal(c.nudges.commentChars, 10);
  assert.equal(c.nudges.descriptionChars, 1500);
  assert.equal(c.labels.kindPrefix, 'k-');
  assert.equal(c.project.key, 'TEAM');
  assert.deepEqual(c.stages.done, []);
});

test('config.example.json normalizes without error', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.example.json'), 'utf8'));
  assert.equal(normalizeConfig(raw).initiatives.checkout.epic, 'TEAM-12');
});

test('normalizeConfig does not share state between calls', () => {
  const a = normalizeConfig(RAW);
  a.holidays.push('2026-12-25');
  assert.deepEqual(normalizeConfig(RAW).holidays, []);
});
