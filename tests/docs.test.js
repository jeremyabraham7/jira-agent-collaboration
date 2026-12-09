'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { COMMANDS } = require('../lib/cli/main');
const { normalizeConfig } = require('../lib/config');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const DOCS = [
  'README.md',
  'skills/jira-board/SKILL.md',
  'skills/jira-board/REFERENCE.md',
  'config.example.json',
  'docs/superpowers/specs/2026-11-23-jira-agent-collaboration-design.md',
  'docs/superpowers/plans/2026-11-23-jira-agent-collaboration.md',
  'docs/superpowers/specs/2026-12-01-jira-native-reshape-design.md', 'docs/superpowers/plans/2026-12-01-jira-native-reshape.md',
];

test('docs contain no absolute home paths', () => {
  for (const rel of DOCS) {
    assert.doesNotMatch(read(rel), /(\/home\/|\/Users\/|C:\\Users\\)/, rel);
  }
});

test('SKILL.md is at most 180 lines', () => {
  const lines = read('skills/jira-board/SKILL.md').split('\n').length;
  assert.ok(lines <= 180, `SKILL.md has ${lines} lines`);
});

test('every command in the main dispatch is documented in REFERENCE.md', () => {
  const reference = read('skills/jira-board/REFERENCE.md');
  for (const name of Object.keys(COMMANDS)) {
    const heading = new RegExp(`^### [^\\n]*\\b${name}\\b`, 'm');
    assert.ok(heading.test(reference), `${name} has no heading in REFERENCE.md`);
  }
});

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// Every key path of a defaults object, down to the leaves. Maps whose keys are
// the user's own (statuses, initiatives, people, createDefaults) are empty
// objects in the defaults, so they count as one key.
function keyPaths(value, prefix = '') {
  return Object.entries(value).flatMap(([key, v]) => {
    const here = prefix ? `${prefix}.${key}` : key;
    return isPlainObject(v) && Object.keys(v).length ? [here, ...keyPaths(v, here)] : [here];
  });
}
const has = (object, dotted) => dotted.split('.').reduce((o, k) => (isPlainObject(o) && k in o ? o[k] : undefined), object) !== undefined;

test('config.example.json validates and sets every default key', () => {
  const example = JSON.parse(read('config.example.json'));
  assert.doesNotThrow(() => normalizeConfig(example));
  const missing = keyPaths(normalizeConfig({})).filter((p) => !has(example, p));
  assert.deepEqual(missing, []);
  assert.ok('swapDirection' in example.links);
  assert.equal('baseUrl' in example, false, 'baseUrl never goes in .jira-agent.json');
});

test('docs use the new vocabulary and none of the removed one', () => {
  for (const rel of ['README.md', 'skills/jira-board/SKILL.md', 'skills/jira-board/REFERENCE.md']) {
    assert.doesNotMatch(read(rel), /link-pr|sync-prs|sync-status|--on-pr|Waiting on PR:|Asked by .*,|kind-dev|github\.repos/, rel);
    assert.doesNotMatch(read(rel), /--kind |--name "|Full text: Task 26/, rel);
  }
  assert.match(read('skills/jira-board/SKILL.md'), /pull\/merge request/);
});

// The first column of the table in spec section 15, cell by cell.
function specAssumptions() {
  const spec = read('docs/superpowers/specs/2026-12-01-jira-native-reshape-design.md');
  const section = spec.slice(spec.indexOf('## 15.'), spec.indexOf('## 16.'));
  return section.split('\n')
    .filter((line) => line.startsWith('| ') && !line.startsWith('| Assumption |'))
    .map((line) => line.slice(2, line.indexOf(' |', 2)).trim());
}

test('the README lists every unverified assumption from the spec', () => {
  const readme = read('README.md');
  const start = readme.indexOf('## Not yet verified against a live site');
  assert.ok(start >= 0, 'README has a "Not yet verified against a live site" section');
  const next = readme.indexOf('\n## ', start + 1);
  const section = readme.slice(start, next === -1 ? undefined : next);
  const cells = specAssumptions();
  assert.equal(cells.length, 15, 'spec section 15 has 15 assumptions');
  for (const cell of cells) assert.ok(section.includes(cell), `missing: ${cell}`);
});

test('the README says jac has never run against a live site', () => {
  assert.match(read('README.md'), /never run against a live Jira/);
});

test('SKILL.md states each team rule', () => {
  const skill = read('skills/jira-board/SKILL.md');
  for (const phrase of ['assigned need', 'Placeholders:', 'plain flow terms', 'Re-read the task', 'who owns a branch', 'opening comes before polish']) {
    assert.ok(skill.includes(phrase), phrase);
  }
});

test('the README lists every comment jac posts', () => {
  const readme = read('README.md');
  const start = readme.indexOf('## Comments jac posts');
  assert.ok(start >= 0, 'README has a "Comments jac posts" section');
  const section = readme.slice(start, readme.indexOf('\n## ', start + 1));
  for (const text of ['please review', '--notify', 'Flagged by jac:', 'Self-reviewed', 'reviewed with', 'Decided by', 'Verified by', 'Changes requested by', 'Unblocked', 'Updates (', 'Attached', 'add --with']) {
    assert.ok(section.includes(text), text);
  }
});

test('the reshape plan and spec are marked implemented with the historical banner', () => {
  for (const rel of ['docs/superpowers/plans/2026-12-01-jira-native-reshape.md', 'docs/superpowers/specs/2026-12-01-jira-native-reshape-design.md']) {
    const text = read(rel);
    assert.match(text, /^---\nstatus: implemented\n/, rel);
    assert.match(text, /^implemented_by: feat\/initial-build$/m, rel);
    assert.ok(text.includes('Historical: shipped in feat/initial-build (draft pull request #1). The README and `skills/jira-board/REFERENCE.md` are the current reference.'), rel);
  }
  for (const rel of ['docs/superpowers/specs/2026-11-23-jira-agent-collaboration-design.md', 'docs/superpowers/plans/2026-11-23-jira-agent-collaboration.md']) {
    assert.match(read(rel), /^---\nstatus: superseded\n/, rel);
  }
});

test('help lists --allow-stale and every command help names the board cache', () => {
  const { helpText } = require('../lib/cli/main');
  const { commandHelp } = require('../lib/cli/help');
  assert.match(helpText(), /--allow-stale/);
  assert.match(commandHelp('comment', 'x'), /--allow-stale/);
  assert.doesNotMatch(commandHelp('next', 'x'), /--allow-stale/);
  for (const name of Object.keys(COMMANDS)) assert.doesNotMatch(commandHelp(name, 'x'), /snapshot/, name);
  assert.doesNotMatch(helpText(), /snapshot/);
});

test('the docs quote the old-config refusals as lib/config.js words them', () => {
  const reference = read('skills/jira-board/REFERENCE.md');
  const messageOf = (raw) => { try { normalizeConfig(raw); } catch (e) { return e.message; } return null; };
  const reinit = messageOf({ hierarchy: {} }).replace(/^hierarchy /, '<key> ');
  assert.ok(reference.includes(reinit), reinit);
  const rename = messageOf({ people: { alex: { accountId: 'a', github: 'x' } } }).replace('alex', '<alias>');
  assert.ok(reference.includes(rename), rename);
});

test('the docs explain unmapped statuses and the create-screen cache', () => {
  const readme = read('README.md');
  assert.match(readme, /### Statuses jac maps, and unmapped ones/);
  assert.match(readme, /createmeta\.json/);
  assert.match(read('skills/jira-board/REFERENCE.md'), /unmapped \(no stage written\)/);
});
