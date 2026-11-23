'use strict';
// Review Focus 4: under --dry-run no write reaches the transport; searches still do.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('../../lib/cli/main');
const { boardEnv, tmpDir } = require('../helpers');
const { fakeGh } = require('../commands/pr-helpers');

const READ_POSTS = new Set(['/rest/api/3/search/jql', '/rest/api/3/search/approximate-count']);

const file = path.join(tmpDir('jac-e2e-'), 'findings.md');
fs.writeFileSync(file, '# findings');

const COMMANDS = [
  ['add', 'TEAM-3', '--kind', 'decide', '--name', 'Pick a font', '--with', 'sam', '--assignee', 'alex', '--notes', 'two options'],
  ['add', 'TEAM-3', '--kind', 'need', '--name', 'Logo files', '--assignee', 'sam', '--notes', 'SVGs please'],
  ['done', 'TEAM-15', '--note', 'merged'],
  ['done', 'TEAM-12', '--note', 'looks good', '--approved'],
  ['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11', '--hand-to', 'jo'],
  ['decide', 'TEAM-7', '--by', 'alex', '--answer', 'Use the hosted checkout'],
  ['assign', 'TEAM-9', '--to', 'sam'],
  ['assign', 'TEAM-9', '--to', 'none'],
  ['comment', 'TEAM-7', '--text', 'a comment'],
  ['note', 'TEAM-3', '--text', 'an update'],
  ['note', 'TEAM-4', '--text', 'first update'],
  ['attach', 'TEAM-7', file, '--summary', 'what I found'],
  ['drift', '--fix'],
  ['sync-status'],
  ['block', 'TEAM-9', '--on', 'TEAM-10'],
  ['block', 'TEAM-9', '--on-pr', '57'],
  ['unblock', 'TEAM-15', '--from', 'TEAM-16'],
  ['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11', '--self-review', '--note', 'small fix'],
];

for (const argv of COMMANDS) {
  test(`dry-run sends no write: ${argv.slice(0, 2).join(' ')}${argv[0] === 'add' ? ` ${argv[4]}` : ''}`, async () => {
    const env = boardEnv({
      mutate: (seed) => {
        seed.workflows['Sub-task']['To Do'].push({ id: '31', name: 'Done', to: 'Done' });
        // drift --fix: TEAM-10 carries a stale jac flag. sync-status: TEAM-4 (To Do) has an open Dev item.
        seed.issues.find((i) => i.key === 'TEAM-10').comments.push({ author: 'acc-alex', body: 'Flagged by jac: blocked by TEAM-16', created: '2026-11-19T10:00:00.000Z' });
      },
    });
    env.deps.gh = fakeGh();
    const code = await run([...argv, '--dry-run'], env.deps);
    const { stdout, stderr } = env.io.text();
    assert.equal(code, 0, stderr);
    for (const c of env.calls) {
      const ok = c.method === 'GET' || (c.method === 'POST' && READ_POSTS.has(c.path));
      assert.ok(ok, `${argv[0]} leaked ${c.method} ${c.path}`);
    }
    assert.match(stdout, /DRY RUN (POST|PUT|DELETE)/);
  });
}
