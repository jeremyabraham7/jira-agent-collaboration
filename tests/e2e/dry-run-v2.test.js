'use strict';
// Review Focus 4 on the Epic board: under --dry-run no write reaches the
// transport; reads (GET and the search POSTs) still do. Each ported command adds
// its entries here (and removes them from dry-run.test.js).
//
// An entry is { argv, mutate?, codeHost?, before? }: `mutate(seed, config)` and
// `codeHost` go to epicEnv, and `before(env)` runs (and may write) before the
// dry run, for entries that need a seeded wait or similar state.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { epicEnv, tmpDir } = require('../helpers');

const READ_POSTS = new Set(['/rest/api/3/search/jql', '/rest/api/3/search/approximate-count']);
const file = path.join(tmpDir('jac-e2e-'), 'findings.md');
fs.writeFileSync(file, '# findings');
const withUpdates = (seed) => {
  seed.issues.find((i) => i.key === 'TEAM-1').comments = [
    { author: 'acc-alex', body: 'Updates (Alex Rivera)\n\n- 2026-11-20: Form wired', created: '2026-11-20T10:00:00.000Z' },
  ];
};
// done TEAM-13 unblocks TEAM-17, whose flag jac set: the ping and the flag clear stay dry too.
const flaggedByJac = (seed) => {
  seed.issues.find((i) => i.key === 'TEAM-17').comments = [
    { author: 'acc-alex', body: 'Flagged by jac: blocked by TEAM-13', created: '2026-11-19T10:00:00.000Z' },
  ];
};
const BRIEF = 'Options\n- A: send on signup\n- B: send after a day\nRecommendation: B';

const ENTRIES = [
  { argv: ['add', 'TEAM-1', 'work', 'Build the form', '--assignee', 'sam', '--with', 'jo', '--release', '1.5'] },
  { argv: ['add', 'TEAM-1', 'need', 'Logo files', '--assignee', 'sam', '--notes', 'SVGs please', '--with', 'jo'] },
  { argv: ['add', 'TEAM-1', 'decision', 'Pick a font', '--with', 'sam', '--assignee', 'alex', '--notes', 'two options'] },
  { argv: ['add', 'TEAM-2', 'decision', 'Choose the sender', '--blocks-start', '--notes', BRIEF, '--asked-by', 'sam'] },
  { argv: ['assign', 'TEAM-15', '--to', 'sam'] },
  { argv: ['assign', 'TEAM-10', '--to', 'none'] },
  { argv: ['comment', 'TEAM-10', '--text', 'a comment'] },
  { argv: ['note', 'TEAM-1', '--text', 'an update'], mutate: withUpdates },
  { argv: ['note', 'TEAM-2', '--text', 'first update'] },
  { argv: ['attach', 'TEAM-10', file, '--summary', 'what I found'] },
  { argv: ['release', '1.5', 'TEAM-10', 'TEAM-13'] },
  { argv: ['done', 'TEAM-12', '--note', 'merged'] },
  { argv: ['done', 'TEAM-10', '--force'] },
  { argv: ['done', 'TEAM-13'], mutate: flaggedByJac },
  { argv: ['done', 'TEAM-18', '--note', 'checked'] },
  { argv: ['done', 'TEAM-18', '--changes', 'rename the field'] },
  { argv: ['decide', 'TEAM-14', '--by', 'alex', '--answer', 'Use the hosted checkout'] },
  { argv: ['decide', 'TEAM-20', '--by', 'alex', '--answer', 'Not needed', '--wont-do'] },
];

for (const entry of ENTRIES) {
  const { argv } = entry;
  test(`dry-run sends no write: ${argv.filter((a) => !a.startsWith('--')).slice(0, 3).join(' ')}`, async () => {
    const env = epicEnv({ mutate: entry.mutate, codeHost: entry.codeHost });
    if (entry.before) await entry.before(env);
    const seen = env.calls.length;
    const { code, stdout, stderr } = await env.jac([...argv, '--dry-run']);
    assert.equal(code, 0, stderr);
    for (const c of env.calls.slice(seen)) {
      const ok = c.method === 'GET' || (c.method === 'POST' && READ_POSTS.has(c.path));
      assert.ok(ok, `${argv[0]} leaked ${c.method} ${c.path}`);
    }
    assert.match(stdout, /DRY RUN (POST|PUT|DELETE)/);
  });
}
