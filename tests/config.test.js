'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
const { loadConfig, normalizeConfig, findConfigPath, blocksName } = require('../lib/config');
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
  assert.deepEqual(config.initiatives.checkout, { epic: 'TEAM-12', epics: ['TEAM-12'], branches: [] });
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
  assert.throws(() => normalizeConfig({ initiatives: { checkout: { epics: [] } } }),
    (e) => e instanceof ConfigError && /checkout/.test(e.message));
  assert.throws(() => normalizeConfig({ initiatives: { checkout: { epics: ['TEAM-1', ''] } } }),
    (e) => e instanceof ConfigError && /checkout/.test(e.message));
});

test('v2 defaults are present and old keys still load', () => {
  const c = normalizeConfig({ initiatives: { Launch: { epic: 'TEAM-1' } } });
  assert.deepEqual(c.initiatives.Launch.epics, ['TEAM-1']);
  assert.equal(c.initiatives.Launch.epic, 'TEAM-1');
  assert.equal(c.dating.mode, 'dates'); assert.equal(c.labels.need, 'jac-need');
  assert.deepEqual(c.links.blocks, { id: null, name: 'Blocks' });
  assert.equal('baseUrl' in c, false);
  assert.deepEqual(c.types, { focus: null, work: [], task: null, decision: null, step: null });
  assert.deepEqual(c.statuses, {});
  assert.deepEqual(c.actions.work, { start: null, 'submit-review': null, 'submit-verify': null, 'request-changes': null, close: null });
  assert.deepEqual(c.actions.step, { start: null, close: null });
  assert.equal(c.actions.item.approve, null);
  assert.deepEqual(c.actions.focus, { start: null, close: null, 'submit-review': null });
  assert.deepEqual(c.resolutions, { done: null, wontDo: null });
  assert.deepEqual(c.labels, { kindPrefix: 'kind-', need: 'jac-need', decision: 'jac-decision', verify: 'jac-verify', later: 'later' });
  assert.deepEqual(c.fields, { startDate: null, flagged: null, sprint: null, reviewer: null });
  assert.deepEqual(c.verify, { mode: 'subtask' });
  assert.deepEqual(c.codeHost, { provider: null, host: null, projects: [], defaultProject: null, devPanel: false,
    major: { lines: 400, files: 20, sensitivePaths: [] } });
  assert.deepEqual(c.createDefaults, {});
  assert.deepEqual(c.tool, { minVersion: null });
  assert.deepEqual(c.github, { repos: [], defaultRepo: null });
  assert.equal(c.links.review, 'Relates');
});

test('initiatives accept epics (new) and keep epic as the first key', () => {
  const c = normalizeConfig({ initiatives: { Launch: { epics: ['TEAM-1', 'TEAM-2'], branches: ['feat/launch-*'] } } });
  assert.deepEqual(c.initiatives.Launch, { epics: ['TEAM-1', 'TEAM-2'], epic: 'TEAM-1', branches: ['feat/launch-*'] });
});

test('links.blocks accepts a string or { id, name }, and blocksName reads either', () => {
  assert.deepEqual(normalizeConfig({ links: { blocks: 'Blocks' } }).links.blocks, { id: null, name: 'Blocks' });
  const c = normalizeConfig({ links: { blocks: { id: '10000', name: 'Blocks' } } });
  assert.deepEqual(c.links.blocks, { id: '10000', name: 'Blocks' });
  assert.equal(blocksName(c), 'Blocks');
  assert.equal(blocksName(normalizeConfig({ links: { blocks: 'Depends' } })), 'Depends');
  // an un-normalized config (tests and embedders build these by hand)
  assert.equal(blocksName({ links: { blocks: 'Blocks' } }), 'Blocks');
  // an id alone keeps the default name
  assert.deepEqual(normalizeConfig({ links: { blocks: { id: 10000 } } }).links.blocks, { id: '10000', name: 'Blocks' });
  for (const blocks of [5, '', { id: '10000', name: 7 }]) {
    assert.throws(() => normalizeConfig({ links: { blocks } }),
      (e) => e instanceof ConfigError && /links\.blocks/.test(e.message), JSON.stringify(blocks));
  }
});

test('an invalid dating.mode, verify.mode, codeHost.provider or stage is a ConfigError naming the key', () => {
  assert.throws(() => normalizeConfig({ dating: { mode: 'weekly' } }), /dating\.mode/);
  assert.throws(() => normalizeConfig({ dating: { mode: 'weekly' } }), ConfigError);
  assert.throws(() => normalizeConfig({ verify: { mode: 'review' } }), (e) => e instanceof ConfigError && /verify\.mode/.test(e.message));
  assert.throws(() => normalizeConfig({ codeHost: { provider: 'other' } }), (e) => e instanceof ConfigError && /codeHost\.provider/.test(e.message));
  assert.throws(() => normalizeConfig({ statuses: { 10100: { name: 'To Do', category: 'new', stage: 'testing' } } }),
    (e) => e instanceof ConfigError && /statuses\.10100\.stage/.test(e.message));
  // the valid values load
  for (const mode of ['sprint', 'dates']) assert.equal(normalizeConfig({ dating: { mode } }).dating.mode, mode);
  for (const mode of ['subtask', 'status']) assert.equal(normalizeConfig({ verify: { mode } }).verify.mode, mode);
  for (const provider of [null, 'github', 'gitlab']) assert.equal(normalizeConfig({ codeHost: { provider } }).codeHost.provider, provider);
  for (const stage of ['backlog', 'developing', 'in-review', 'verifying', 'done']) {
    assert.equal(normalizeConfig({ statuses: { 1: { name: 'S', category: 'new', stage } } }).statuses[1].stage, stage);
  }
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
  const c = normalizeConfig(raw);
  assert.equal(c.initiatives.checkout.epic, 'TEAM-12');
  assert.deepEqual(c.initiatives.checkout.epics, ['TEAM-12']);
  assert.equal(c.codeHost.defaultProject, 'example/app');
});

test('the EPIC_CONFIG test helper normalizes, and epicConfig overlays shallowly on a copy', () => {
  const { EPIC_CONFIG, epicConfig } = require('./helpers');
  const c = epicConfig();
  assert.deepEqual(c.initiatives.Launch.epics, ['TEAM-1', 'TEAM-2']);
  assert.equal(c.initiatives.Platform.epic, 'TEAM-3');
  assert.deepEqual(c.links.blocks, { id: '10000', name: 'Blocks' });
  assert.equal(c.people.alex.login, 'alex-r');
  const over = epicConfig({ codeHost: { provider: 'gitlab' } });
  assert.equal(over.codeHost.provider, 'gitlab');
  assert.deepEqual(over.codeHost.projects, []);
  c.types.work.push({ id: '9', name: 'x' });
  assert.equal(EPIC_CONFIG.types.work.length, 3);
  assert.equal(epicConfig().types.work.length, 3);
});

test('normalizeConfig does not share state between calls', () => {
  const a = normalizeConfig(RAW);
  a.holidays.push('2026-12-25');
  assert.deepEqual(normalizeConfig(RAW).holidays, []);
});

test('a baseUrl in the repo config is rejected without echoing its value', () => {
  assert.throws(() => normalizeConfig({ baseUrl: 'https://evil.example.com' }),
    (e) => e instanceof ConfigError && /baseUrl/.test(e.message) && /JIRA_BASE_URL/.test(e.hint) && !/evil/.test(e.message + e.hint));
});
