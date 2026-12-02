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
const { epicEnv } = require('../helpers');

const READ_POSTS = new Set(['/rest/api/3/search/jql', '/rest/api/3/search/approximate-count']);
const BRIEF = 'Options\n- A: send on signup\n- B: send after a day\nRecommendation: B';

const ENTRIES = [
  { argv: ['add', 'TEAM-1', 'work', 'Build the form', '--assignee', 'sam', '--with', 'jo', '--release', '1.5'] },
  { argv: ['add', 'TEAM-1', 'need', 'Logo files', '--assignee', 'sam', '--notes', 'SVGs please', '--with', 'jo'] },
  { argv: ['add', 'TEAM-1', 'decision', 'Pick a font', '--with', 'sam', '--assignee', 'alex', '--notes', 'two options'] },
  { argv: ['add', 'TEAM-2', 'decision', 'Choose the sender', '--blocks-start', '--notes', BRIEF, '--asked-by', 'sam'] },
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
