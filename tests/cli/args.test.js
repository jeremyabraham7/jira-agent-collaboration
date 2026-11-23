'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs } = require('../../lib/cli/args');

test('parseArgs splits command, sub, positionals and flags', () => {
  assert.deepEqual(
    parseArgs(['link-pr', 'TEAM-1', '--pr', '12', '--hand-to', 'sam', '--dry-run']),
    { command: 'link-pr', sub: null, positionals: ['TEAM-1'], flags: { pr: '12', 'hand-to': 'sam', 'dry-run': true } });
  assert.equal(parseArgs(['workflow', 'discover']).sub, 'discover');
  assert.equal(parseArgs(['users', 'find', 'sam']).sub, 'find');
  assert.deepEqual(parseArgs(['users', 'find', 'sam']).positionals, ['sam']);
  assert.equal(parseArgs(['focus', 'discover']).sub, null);
});

test('parseArgs handles --x=y, repeated flags and comma lists', () => {
  const a = parseArgs(['add', 'TEAM-2', '--name=Hello world', '--due', 'a', '--due', 'b', '--with', 'a,b']);
  assert.equal(a.flags.name, 'Hello world');
  assert.equal(a.flags.due, 'b');
  assert.equal(a.flags.with, 'a,b');
});

test('parseArgs treats a trailing flag as boolean and handles no command', () => {
  assert.deepEqual(parseArgs(['--help']), { command: null, sub: null, positionals: [], flags: { help: true } });
  assert.deepEqual(parseArgs([]), { command: null, sub: null, positionals: [], flags: {} });
  assert.equal(parseArgs(['next', '--json']).flags.json, true);
});

test('parseArgs keeps values that start with a single dash', () => {
  assert.equal(parseArgs(['add', '--name', '-x']).flags.name, '-x');
});
