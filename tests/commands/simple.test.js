'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('../../lib/cli/main');
const { adfToText } = require('../../lib/adf');
const { JiraError } = require('../../lib/errors');
const { boardEnv, tmpDir } = require('../helpers');

async function jacIn(env, argv) {
  const before = env.io.text();
  const code = await run(argv, env.deps);
  const after = env.io.text();
  return { code, stdout: after.stdout.slice(before.stdout.length), stderr: after.stderr.slice(before.stderr.length) };
}
async function jac(argv, opts) {
  const env = boardEnv(opts);
  return { env, ...(await jacIn(env, argv)) };
}
const commentTexts = (env, key) => env.state.issueByKey(key).comments.map((c) => adfToText(c.body));

test('assign sets, clears and resolves me', async () => {
  const env = boardEnv();
  assert.equal((await jacIn(env, ['assign', 'TEAM-9', '--to', 'sam'])).code, 0);
  assert.equal(env.state.issueByKey('TEAM-9').assignee, 'acc-sam');
  const none = await jacIn(env, ['assign', 'TEAM-9', '--to', 'none']);
  assert.equal(none.stdout, 'unassigned TEAM-9\n');
  assert.equal(env.state.issueByKey('TEAM-9').assignee, null);
  const me = await jacIn(env, ['assign', 'TEAM-9', '--to', 'me']);
  assert.equal(me.stdout, 'assigned TEAM-9 to Alex Rivera\n');
  assert.equal(env.state.issueByKey('TEAM-9').assignee, 'acc-alex');
  const bad = await jacIn(env, ['assign', 'TEAM-9', '--to', 'nobody']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /unknown person/);
});

test('comment posts, allows a focus, and nudges long and duplicate text to stderr', async () => {
  const env = boardEnv();
  const ok = await jacIn(env, ['comment', 'TEAM-3', '--text', 'short and fine']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stderr, '');
  assert.equal(commentTexts(env, 'TEAM-3').pop(), 'short and fine');

  const long = 'x'.repeat(750);
  const first = await jacIn(env, ['comment', 'TEAM-7', '--text', long]);
  assert.match(first.stderr, /long comment \(750 chars\)/);
  const second = await jacIn(env, ['comment', 'TEAM-8', '--text', long]);
  assert.match(second.stderr, /same text posted on TEAM-7/);
  assert.equal(second.stdout, 'commented TEAM-8\n');
});

test('comment under --dry-run leaves the duplicate store alone', async () => {
  const env = boardEnv();
  const text = 'y'.repeat(100);
  await jacIn(env, ['comment', 'TEAM-7', '--text', text, '--dry-run']);
  const real = await jacIn(env, ['comment', 'TEAM-8', '--text', text]);
  assert.ok(!/same text posted/.test(real.stderr));
});

test('attach warns for repo files and non-markdown, then comments', async () => {
  const repo = tmpDir('jac-gitroot-');
  const outside = tmpDir('jac-outside-');
  const inRepo = path.join(repo, 'report.txt');
  const md = path.join(outside, 'findings.md');
  fs.writeFileSync(inRepo, 'data');
  fs.writeFileSync(md, '# findings');

  const env = boardEnv();
  const baseExec = env.deps.exec;
  env.deps.exec = (cmd, args, opts, cb) => (args.includes('--show-toplevel') ? cb(null, `${repo}\n`, '') : baseExec(cmd, args, opts, cb));

  const clean = await jacIn(env, ['attach', 'TEAM-7', md, '--summary', 'what I found']);
  assert.equal(clean.code, 0, clean.stderr);
  assert.equal(clean.stderr, '');
  assert.equal(env.state.issueByKey('TEAM-7').attachments.length, 1);
  assert.equal(commentTexts(env, 'TEAM-7').pop(), '📎 Attached findings.md: what I found');

  const warned = await jacIn(env, ['attach', 'TEAM-7', inRepo, '--summary', 'raw data']);
  assert.equal(warned.code, 0, warned.stderr);
  assert.match(warned.stderr, /inside the git repo/);
  assert.match(warned.stderr, /not markdown/);

  const missing = await jacIn(env, ['attach', 'TEAM-7', path.join(outside, 'nope.md'), '--summary', 'x']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /no such file/);
});

test('attach skips the repo check when git cannot answer', async () => {
  const outside = tmpDir('jac-outside-');
  const md = path.join(outside, 'a.md');
  fs.writeFileSync(md, 'x');
  const r = await jac(['attach', 'TEAM-7', md, '--summary', 's']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '');
});

test('note appends to my Updates comment, creates it when missing, recovers from 400', async () => {
  const env = boardEnv();
  const appended = await jacIn(env, ['note', 'TEAM-3', '--text', 'Shipped the flag']);
  assert.equal(appended.code, 0, appended.stderr);
  const mine = commentTexts(env, 'TEAM-3').filter((t) => t.startsWith('Updates (Alex Rivera)'));
  assert.equal(mine.length, 1);
  assert.equal(mine[0], 'Updates (Alex Rivera)\n\n- 2026-11-20: Form wired to the sandbox\n- 2026-11-22: Tax rounding bug found\n- 2026-11-23: Shipped the flag');

  const created = await jacIn(env, ['note', 'TEAM-4', '--text', 'Kicked off']);
  assert.equal(created.code, 0, created.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-4'), ['Updates (Alex Rivera)\n\n- 2026-11-23: Kicked off']);

  const flaky = boardEnv();
  const real = flaky.deps.transport;
  flaky.deps.transport = {
    request(method, route, opts) {
      if (method === 'PUT' && /\/comment\//.test(route)) return Promise.reject(new JiraError(400, 'denied'));
      return real.request(method, route, opts);
    },
  };
  const recovered = await jacIn(flaky, ['note', 'TEAM-3', '--text', 'Second try']);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.match(recovered.stderr, /cannot edit your Updates comment \(Jira returned 400 — check "Edit own comments" permission\); posted a new one/);
  const all = commentTexts(flaky, 'TEAM-3');
  assert.equal(all.pop(), 'Updates (Alex Rivera)\n\n- 2026-11-23: Second try');
});

test('repeated notes never re-render earlier bullets (links and mentions stay as they were)', async () => {
  const env = boardEnv();
  for (const text of ['Opened PR #12 with @sam', 'Second', 'Third']) {
    const r = await jacIn(env, ['note', 'TEAM-4', '--text', text]);
    assert.equal(r.code, 0, r.stderr);
  }
  const [only] = env.state.issueByKey('TEAM-4').comments;
  const text = adfToText(only.body);
  assert.equal(text.split('https://github.com/example/app/pull/12').length - 1, 1, text);
  assert.equal(JSON.stringify(only.body).split('"type":"mention"').length - 1, 1);
  assert.match(text, /- 2026-11-23: Third$/);
});

test('note works on a focus only and needs --text', async () => {
  const item = await jac(['note', 'TEAM-7', '--text', 'x']);
  assert.equal(item.code, 1);
  assert.match(item.stderr, /not a focus/);
  const none = await jac(['note', 'TEAM-3']);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /--text/);
});
