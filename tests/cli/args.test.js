'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs, BOOLEAN_FLAGS } = require('../../lib/cli/args');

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

test('repeated --field accumulates into an array; other flags still keep the last value', () => {
  const a = parseArgs(['add', 'TEAM-1', 'work', 'x', '--field', 'customfield_1=a', '--field=customfield_2={"id":"7"}', '--due', 'a', '--due', 'b']);
  assert.deepEqual(a.flags.field, ['customfield_1=a', 'customfield_2={"id":"7"}']);
  assert.equal(a.flags.due, 'b');
  assert.deepEqual(parseArgs(['add', '--field', 'customfield_1=a']).flags.field, ['customfield_1=a']);
  assert.deepEqual(parseArgs(['add', '--field']).flags.field, [true]);
  assert.equal(parseArgs(['add']).flags.field, undefined);
});

test('parseArgs treats a trailing flag as boolean and handles no command', () => {
  assert.deepEqual(parseArgs(['--help']), { command: null, sub: null, positionals: [], flags: { help: true } });
  assert.deepEqual(parseArgs([]), { command: null, sub: null, positionals: [], flags: {} });
  assert.equal(parseArgs(['next', '--json']).flags.json, true);
});

test('boolean flags never swallow the next positional', () => {
  for (const flag of ['dry-run', 'json', 'fresh', 'force', 'help', 'wont-do',
    'include-drafts', 'write', 'allow-top-level', 'allow-outside', 'fix', 'later', 'blocks-start']) {
    const a = parseArgs(['done', `--${flag}`, 'TEAM-1', '--note', 'ok']);
    assert.equal(a.flags[flag], true, flag);
    assert.deepEqual(a.positionals, ['TEAM-1'], flag);
    assert.equal(a.flags.note, 'ok');
  }
  assert.equal(parseArgs(['done', 'TEAM-1', '--dry-run']).flags['dry-run'], true);
  assert.equal(parseArgs(['done', 'TEAM-1', '--json']).flags.json, true);
  assert.equal(parseArgs(['done', '--dry-run=true', 'TEAM-1']).flags['dry-run'], 'true');
  assert.deepEqual(parseArgs(['done', '--dry-run=true', 'TEAM-1']).positionals, ['TEAM-1']);
  assert.ok(BOOLEAN_FLAGS.has('dry-run'));
  assert.equal(BOOLEAN_FLAGS.has('allow-others-item'), false, 'no command reads it');
  // --self-review takes the reason the change is low risk (link).
  assert.deepEqual(parseArgs(['link', 'TEAM-10', '--self-review', 'copy only']).flags, { 'self-review': 'copy only' });
  // --changes takes the text of what to change (done on a Verify step).
  assert.deepEqual(parseArgs(['done', 'TEAM-18', '--changes', 'rename it']).flags, { changes: 'rename it' });
  assert.ok(!BOOLEAN_FLAGS.has('approved'));
});

test('parseArgs keeps values that start with a single dash', () => {
  assert.equal(parseArgs(['add', '--name', '-x']).flags.name, '-x');
});
