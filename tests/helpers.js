'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A pair of writable streams that record what was written.
function capture() {
  const out = [];
  const err = [];
  return {
    stdout: { write: (s) => { out.push(String(s)); return true; } },
    stderr: { write: (s) => { err.push(String(s)); return true; } },
    text: () => ({ stdout: out.join(''), stderr: err.join('') }),
  };
}

function tmpDir(prefix = 'jac-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// A deep copy of tests/fixtures/<name>.json, safe to mutate.
function loadFixture(name) {
  const file = path.join(__dirname, 'fixtures', `${name}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

module.exports = { capture, tmpDir, loadFixture };
