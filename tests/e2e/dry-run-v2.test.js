'use strict';
// Review Focus 4 on the Epic board: under --dry-run no write reaches the
// transport; reads (GET and the search POSTs) still do. Each ported command adds
// its entries to the table in ./write-entries.js (the old dry-run.test.js went
// with drift, its last command).
const test = require('node:test');
const assert = require('node:assert/strict');
const { epicEnv } = require('../helpers');
const { ENTRIES, READ_POSTS } = require('./write-entries');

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
    for (const pattern of entry.expect || []) assert.match(stdout, pattern);
  });
}
