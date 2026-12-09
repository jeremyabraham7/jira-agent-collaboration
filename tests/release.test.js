'use strict';
// Release hygiene: package.json is the single source of truth for the version.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
const { version } = readJson('package.json');

test('the version is plain MAJOR.MINOR.PATCH', () => {
  assert.match(version, /^\d+\.\d+\.\d+$/);
});

test('every other stated version equals package.json', () => {
  assert.equal(readJson('.claude-plugin/plugin.json').version, version);
});

test('the marketplace entry states no version: plugin.json is the plugin\'s version', () => {
  const market = readJson('.claude-plugin/marketplace.json');
  for (const p of market.plugins) {
    assert.ok(!('version' in p),
      `marketplace entry ${p.name} has a "version"; remove it. plugin.json is the plugin's version (it wins over the entry, and setting both lets them drift)`);
  }
});

test('CHANGELOG.md has a "## X.Y.Z - YYYY-MM-DD" section for the current version', () => {
  const log = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  const re = new RegExp(`^## ${version.replace(/\./g, '\\.')} - \\d{4}-\\d{2}-\\d{2}\\s*$`, 'm');
  assert.match(log, re, `CHANGELOG.md needs a "## ${version} - YYYY-MM-DD" section`);
});
