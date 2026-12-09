'use strict';
// Claude Code puts a plugin's bin/ folder on PATH by file name, so `jac` must
// exist there as its own file. It must behave exactly like bin/jac.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const bin = path.join(__dirname, '..', 'bin');
const run = (file, args) => spawnSync(process.execPath, [path.join(bin, file), ...args], {
  encoding: 'utf8', env: { ...process.env, JAC_CACHE_DIR: fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'jac-shim-')) },
});

test('bin/jac exists, is executable and has a node shebang', () => {
  const file = path.join(bin, 'jac');
  assert.ok(fs.existsSync(file), 'bin/jac is missing');
  assert.ok(fs.statSync(file).mode & 0o111, 'bin/jac is not executable');
  assert.match(fs.readFileSync(file, 'utf8'), /^#!\/usr\/bin\/env node\n/);
});

test('bin/jac --help matches bin/jac.js --help', () => {
  const a = run('jac', ['--help']);
  const b = run('jac.js', ['--help']);
  assert.equal(a.status, b.status);
  assert.equal(a.stdout, b.stdout);
  assert.equal(a.stderr, b.stderr);
  assert.match(a.stdout + a.stderr, /jac/);
});

test('a refusal exits with the same non-zero code through bin/jac', () => {
  const a = run('jac', ['no-such-command']);
  const b = run('jac.js', ['no-such-command']);
  assert.notEqual(a.status, 0);
  assert.equal(a.status, b.status);
  assert.equal(a.stderr, b.stderr);
});
