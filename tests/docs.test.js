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

test('config.example.json sets every default key the code reads', () => {
  const example = JSON.parse(read('config.example.json'));
  const defaults = normalizeConfig({});
  const missing = Object.keys(defaults).filter((k) => !(k in example));
  assert.deepEqual(missing, []);
  assert.ok('swapDirection' in example.links);
});
