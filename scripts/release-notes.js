#!/usr/bin/env node
'use strict';
// Print one version's section body from CHANGELOG.md (the GitHub Release notes).
// usage: node scripts/release-notes.js <version> [changelog path]
// The changelog defaults to CHANGELOG.md in the current directory.
const fs = require('node:fs');
const path = require('node:path');

function releaseNotes(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const heading = (l) => /^## /.test(l);
  const start = lines.findIndex((l) => heading(l) && (l.slice(3).trim().split(/\s+/)[0] === version));
  if (start === -1) throw new Error(`CHANGELOG.md has no "## ${version}" section`);
  let end = lines.findIndex((l, i) => i > start && heading(l));
  if (end === -1) end = lines.length;
  const body = lines.slice(start + 1, end).join('\n').trim();
  if (!body) throw new Error(`the "## ${version}" section in CHANGELOG.md is empty`);
  return body;
}

module.exports = { releaseNotes };

if (require.main === module) {
  const [version, file] = process.argv.slice(2);
  if (!version) {
    process.stderr.write('usage: node scripts/release-notes.js <version> [changelog]\n');
    process.exit(2);
  }
  try {
    process.stdout.write(`${releaseNotes(fs.readFileSync(path.resolve(file || 'CHANGELOG.md'), 'utf8'), version)}\n`);
  } catch (e) {
    process.stderr.write(`error: ${e.message}\n`);
    process.exit(1);
  }
}
