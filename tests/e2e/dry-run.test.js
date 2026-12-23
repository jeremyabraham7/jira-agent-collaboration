'use strict';
// Under --dry-run no write reaches the transport; reads (GET and the search
// POSTs) still do. Every writing command has its entries in the table in
// ./write-entries.js (add x3 kinds, start and start --resume, done, decide,
// assign, comment, note, attach, release, link plain / --hand-to / --part /
// --for verify / --notify / --hold, block, unblock, drift --fix,
// sync-reviews --apply, split plain / --in-order / --retitle); a new writing
// command adds its own there.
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
    for (const pattern of entry.reject || []) assert.doesNotMatch(stdout, pattern);
    // One closing line, printed once by the dispatcher, last.
    assert.equal((stdout.match(/^dry run: nothing was written$/mg) || []).length, 1, stdout);
    assert.match(stdout, /\ndry run: nothing was written\n$/);
  });

  test(`no dry-run closing line without --dry-run: ${argv.filter((a) => !a.startsWith('--')).slice(0, 3).join(' ')}`, async () => {
    const env = epicEnv({ mutate: entry.mutate, codeHost: entry.codeHost });
    if (entry.before) await entry.before(env);
    const { code, stdout, stderr } = await env.jac(argv);
    assert.equal(code, 0, stderr);
    assert.doesNotMatch(`${stdout}${stderr}`, /dry run: nothing was written|DRY RUN/);
  });
}

test('a read command under --dry-run prints no closing line', async () => {
  for (const argv of [['next'], ['focus', 'TEAM-1'], ['drift']]) {
    const env = epicEnv();
    const { code, stdout, stderr } = await env.jac([...argv, '--dry-run']);
    assert.equal(code, 0, stderr);
    assert.doesNotMatch(`${stdout}${stderr}`, /dry run: nothing was written/);
  }
});

test('under --json the dry run goes to stderr and stdout stays one JSON document', async () => {
  const entry = ENTRIES.find(({ argv }) => argv[0] === 'drift');
  const env = epicEnv({ mutate: entry.mutate, codeHost: entry.codeHost });
  const { code, stdout, stderr } = await env.jac([...entry.argv, '--json', '--dry-run']);
  assert.equal(code, 0, stderr);
  assert.doesNotThrow(() => JSON.parse(stdout), stdout);
  assert.match(stderr, /DRY RUN DELETE/);
  assert.match(stderr, /^dry run: nothing was written$/m);
});

test('the table covers every writing command and link form', () => {
  const REQUIRED = [
    ['add', 'work'], ['add', 'need'], ['add', 'decision'], ['start'], ['done'], ['decide'], ['assign'], ['comment'], ['note'],
    ['attach'], ['release'], ['link'], ['link', '--hand-to'], ['link', '--part'], ['start', '--resume'], ['link', '--for verify'], ['link', '--notify'], ['link', '--hold'],
    ['block'], ['unblock'], ['drift', '--fix'], ['sync-reviews', '--apply'],
    ['split'], ['split', '--in-order'], ['split', '--retitle'],
  ];
  for (const [command, ...parts] of REQUIRED) {
    const hit = ENTRIES.some(({ argv }) => argv[0] === command && parts.every((p) => ` ${argv.join(' ')} `.includes(` ${p} `)));
    assert.ok(hit, `no dry-run entry for ${[command, ...parts].join(' ')}`);
  }
  // A plain link: no hand-off, notify or hold.
  assert.ok(ENTRIES.some(({ argv }) => argv[0] === 'link' && argv.length === 3), 'no plain link entry');
});
