'use strict';
// jac agents-snippet: static Markdown for a repository's AGENTS.md or
// CLAUDE.md. It reads no config, sends no request and writes no file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { epicEnv } = require('../helpers');

const EXPECTED = [
  '## Jira board (jac)',
  '',
  'This repository coordinates its work on a Jira board with jac.',
  '',
  '- Run `jac next` at the start of a session.',
  '- The jira-board skill (from the jira-agent-collaboration plugin) is the reference for jac\'s commands; do not copy command documentation into this file.',
  '- Put the item\'s key (for example TEAM-123) in every pull/merge request title.',
  '- Team rules: <list the few rules that must hold in every session here, or link your conventions document>',
  '',
].join('\n');

const listing = (dir) => fs.readdirSync(dir).sort();

test('agents-snippet prints the same static block, with no request and no file written', async () => {
  const env = epicEnv();
  const files = listing(env.cwd);
  const cache = listing(env.cacheDir);
  const r = await env.jac(['agents-snippet']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, EXPECTED);
  assert.equal(r.stderr, '');
  assert.equal(env.calls.length, 0);
  assert.deepEqual(listing(env.cwd), files);
  assert.deepEqual(listing(env.cacheDir), cache);
  assert.equal((await env.jac(['agents-snippet'])).stdout, EXPECTED, 'stable');
});

test('agents-snippet carries no value from the config, however hostile', async () => {
  const hostile = '$(rm -rf ~)`id`; | **bold** [x](javascript:alert(1)) <script>';
  const env = epicEnv({
    mutate: (seed, config) => {
      config.project = { key: 'EVIL', id: '666' };
      config.site = 'evil.atlassian.net';
      config.people.alex.name = hostile;
      config.initiatives = { [hostile]: { epics: ['EVIL-1'], branches: ['$(whoami)*'] } };
      config.scope = { label: 'evil-label' };
    },
  });
  const r = await env.jac(['agents-snippet']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, EXPECTED);
  for (const value of ['EVIL', 'evil', '$(', '`id`', '<script>', 'javascript:', '**bold**']) assert.ok(!r.stdout.includes(value), value);
});

test('agents-snippet works with no .jira-agent.json at all', async () => {
  const env = epicEnv();
  fs.rmSync(`${env.cwd}/.jira-agent.json`);
  const r = await env.jac(['agents-snippet']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, EXPECTED);
});

test('agents-snippet --help offers no global flag (none of them does anything there)', async () => {
  const env = epicEnv();
  const r = await env.jac(['agents-snippet', '--help']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Usage: jac agents-snippet$/m);
  assert.doesNotMatch(r.stdout, /--fresh|--dry-run|Global flags:/);
  assert.match(r.stdout, /^No global flags apply\.$/m);
});
