'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { releaseNotes } = require('../scripts/release-notes');

const LOG = [
  '# Changelog', '', 'Intro text.', '',
  '## 0.3.0 - 2027-01-02', '', '### Added', '', '- three', '',
  '## 0.2.0 - 2026-12-09', '', '### Added', '', '- two', '',
  '## 0.1.0 - 2026-11-01', '', 'Initial version.', '',
].join('\n');

test('returns the body of the requested section, without its heading', () => {
  assert.equal(releaseNotes(LOG, '0.2.0'), '### Added\n\n- two');
});

test('does not bleed into the next section or the one before', () => {
  const body = releaseNotes(LOG, '0.3.0');
  assert.ok(body.includes('- three'));
  assert.ok(!body.includes('two') && !body.includes('Initial'));
});

test('the last section in the file runs to the end', () => {
  assert.equal(releaseNotes(LOG, '0.1.0'), 'Initial version.');
});

test('a missing version throws a clear error', () => {
  assert.throws(() => releaseNotes(LOG, '9.9.9'), /no "## 9\.9\.9" section/);
});

test('a version is matched exactly, not as a prefix', () => {
  assert.throws(() => releaseNotes(LOG, '0.2'), /no "## 0\.2" section/);
});

test('an empty section is an error', () => {
  assert.throws(() => releaseNotes('## 1.0.0 - 2027-01-01\n\n## 0.9.0 - 2026-01-01\nx\n', '1.0.0'), /empty/);
});

test('the CLI prints the section and exits non-zero when it is missing', () => {
  const script = path.join(__dirname, '..', 'scripts', 'release-notes.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jac-rn-'));
  fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), LOG);
  const ok = spawnSync(process.execPath, [script, '0.2.0'], { cwd: dir, encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, '### Added\n\n- two\n');
  const bad = spawnSync(process.execPath, [script, '9.9.9'], { cwd: dir, encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /no "## 9\.9\.9" section/);
  const none = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' });
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /usage/);
});
