'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { epicEnv, writes, EPIC_CONFIG } = require('../helpers');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);
const LONG = 'w'.repeat(5000);

function seedThread(seed) {
  issue(seed, 'TEAM-12').comments = [
    { author: 'acc-sam', body: 'First ask.\nTask read through: 2030-01-01T00:00:00Z', created: '2026-11-20T10:00:00.000Z' },
    { author: 'acc-alex', body: LONG, created: '2026-11-21T10:00:00.000Z' },
    { author: 'acc-jo', body: 'Last \u001b[31mword\u001b[0m\u0007.', created: '2026-11-22T10:00:00.000Z' },
  ];
}

test('comments prints every comment in full, oldest first, later lines indented', async () => {
  const env = epicEnv({ mutate: seedThread });
  const r = await env.jac(['comments', 'TEAM-12']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, [
    'TEAM-12: 3 comments',
    '2026-11-20 10:00 UTC Sam Okafor: First ask.',
    '  Task read through: 2030-01-01T00:00:00Z',
    `2026-11-21 10:00 UTC Alex Rivera: ${LONG}`,
    '2026-11-22 10:00 UTC Jo Lindqvist: Last word.',
    '',
  ].join('\n'));
  assert.equal(writes(env).length, 0);
});

test('comments --last <n> keeps the newest n and says how many were left out', async () => {
  const env = epicEnv({ mutate: seedThread });
  const r = await env.jac(['comments', 'TEAM-12', '--last', '1']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, [
    'TEAM-12: 3 comments, the newest 1 shown (2 earlier left out; drop --last to see them)',
    '2026-11-22 10:00 UTC Jo Lindqvist: Last word.',
    '',
  ].join('\n'));
  // More than there are: all of them, nothing left out.
  assert.match((await env.jac(['comments', 'TEAM-12', '--last', '9'])).stdout, /^TEAM-12: 3 comments\n/);
  for (const bad of [['--last', '0'], ['--last', '-1'], ['--last', '1.5'], ['--last', 'two'], ['--last']]) {
    const b = await env.jac(['comments', 'TEAM-12', ...bad]);
    assert.equal(b.code, 1, bad.join(' '));
    assert.match(b.stderr, /--last must be a positive whole number/, bad.join(' '));
  }
});

test('comments --json gives the full objects, never cut', async () => {
  const env = epicEnv({ mutate: seedThread });
  const data = JSON.parse((await env.jac(['comments', 'TEAM-12', '--json', '--last', '2'])).stdout);
  assert.equal(data.key, 'TEAM-12');
  assert.equal(data.total, 3);
  assert.equal(data.omitted, 1);
  assert.deepEqual(data.comments.map((c) => [c.author, c.created, c.text.length]), [
    ['Alex Rivera', '2026-11-21T10:00:00.000Z', 5000],
    ['Jo Lindqvist', '2026-11-22T10:00:00.000Z', 'Last \u001b[31mword\u001b[0m\u0007.'.length],
  ]);
  assert.equal(data.comments[0].text, LONG);
  assert.equal(data.comments[0].authorId, 'acc-alex');
});

test('comments on an issue with none prints one line; an unknown issue is the usual error', async () => {
  const env = epicEnv();
  assert.deepEqual(await env.jac(['comments', 'TEAM-13']), { code: 0, stdout: 'TEAM-13 has no comments.\n', stderr: '' });
  const missing = await env.jac(['comments', 'TEAM-999']);
  assert.equal(missing.code, 1);
  assert.equal(missing.stderr, 'error: Issue does not exist or you do not have permission to see it.\n');
  const none = await env.jac(['comments']);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /usage: jac comments <key> \[--last <n>\] \[--json\]/);
});

test('comments reads an Epic, a step and an issue outside the configured Epics, with no code host', async () => {
  const env = epicEnv({
    remote: null,
    mutate: (seed) => {
      issue(seed, 'TEAM-1').comments = [{ author: 'acc-sam', body: 'On the Epic.', created: '2026-11-20T10:00:00.000Z' }];
      issue(seed, 'TEAM-18').comments = [{ author: 'acc-jo', body: 'On the step.', created: '2026-11-20T11:00:00.000Z' }];
      seed.issues.push({
        key: 'TEAM-30', type: 'Task', summary: 'Loose task', status: 'To Do', reporter: 'acc-alex', assignee: 'acc-alex', labels: [],
        comments: [{ author: 'acc-sam', body: 'Off the board.', created: '2026-11-22T12:00:00.000Z' }],
      });
    },
  });
  delete env.deps.codeHost;
  fs.writeFileSync(path.join(env.cwd, '.jira-agent.json'), JSON.stringify({ ...EPIC_CONFIG, codeHost: { provider: null, projects: [], defaultProject: null } }));
  for (const [key, text] of [['TEAM-1', 'On the Epic.'], ['team-18', 'On the step.'], ['TEAM-30', 'Off the board.']]) {
    const r = await env.jac(['comments', key]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.endsWith(`: ${text}\n`), r.stdout);
  }
  assert.equal(writes(env).length, 0);
});

test('comments --help prints its usage and reads nothing', async () => {
  const env = epicEnv();
  const r = await env.jac(['comments', '--help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^jac comments: /);
  assert.match(r.stdout, /Usage: jac comments <key> \[--last <n>\] \[--json\]/);
  assert.equal(env.calls.length, 0);
  assert.match((await env.jac([])).stdout, /^ {2}comments +.*in full/m);
});
