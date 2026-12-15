'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JiraError } = require('../../lib/errors');
const { epicEnv, tmpDir, writes, commentTexts, failOnce } = require('../helpers');

// Epic fixture: TEAM-1 and TEAM-2 are Launch Epics, TEAM-3 is Platform; TEAM-10..17
// are items under TEAM-1, TEAM-18 (Verify) and TEAM-19 (step) are sub-tasks.
// Versions: 1.4 (10200) and 1.5 (10201), both unreleased. TEAM-12 is in 1.4.
const UPDATES = 'Updates (Alex Rivera)\n\n- 2026-11-20: Form wired to the sandbox\n- 2026-11-22: Tax rounding bug found';
const withUpdates = (seed) => {
  seed.issues.find((i) => i.key === 'TEAM-1').comments = [
    { author: 'acc-sam', body: 'Updates (Sam Okafor)\n\n- 2026-11-21: Not mine to edit', created: '2026-11-21T10:00:00.000Z' },
    { author: 'acc-alex', body: UPDATES, created: '2026-11-20T10:00:00.000Z' },
  ];
};
const versionsOf = (env, key) => env.state.issueByKey(key).fixVersions.map((id) => env.state.versionByRef({ id }).name);
const writeLines = (env) => writes(env).map((c) => `${c.method} ${c.path}`);

test('assign sets, clears and resolves me on board keys', async () => {
  const env = epicEnv();
  const sam = await env.jac(['assign', 'TEAM-15', '--to', 'sam']);
  assert.equal(sam.code, 0, sam.stderr);
  assert.equal(sam.stdout, 'assigned TEAM-15 to Sam Okafor\n');
  assert.equal(env.state.issueByKey('TEAM-15').assignee, 'acc-sam');

  const none = await env.jac(['assign', 'TEAM-15', '--to', 'none']);
  assert.equal(none.stdout, 'unassigned TEAM-15\n');
  assert.equal(env.state.issueByKey('TEAM-15').assignee, null);

  const me = await env.jac(['assign', 'team-19', '--to', 'me']);
  assert.equal(me.stdout, 'assigned TEAM-19 to Alex Rivera\n');
  assert.equal(env.state.issueByKey('TEAM-19').assignee, 'acc-alex');

  const before = writes(env).length;
  const bad = await env.jac(['assign', 'TEAM-15', '--to', 'nobody']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /unknown person/);
  assert.equal(writes(env).length, before);
});

// An issue off the board is outside scope (lib/scope.js, tests/scope.test.js):
// reached with --allow-outside, or when it carries the configured scope label.
test('assign and comment reach an issue that is not on the board with --allow-outside or the scope label', async () => {
  const env = epicEnv({
    mutate: (seed) => seed.issues.push({ key: 'TEAM-30', type: 'Task', summary: 'Loose task', status: 'To Do', assignee: null, reporter: 'acc-alex', labels: [] }),
  });
  const refused = await env.jac(['assign', 'TEAM-30', '--to', 'jo']);
  assert.equal(refused.code, 3);
  assert.equal(writes(env).length, 0);
  const r = await env.jac(['assign', 'TEAM-30', '--to', 'jo', '--allow-outside']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-30').assignee, 'acc-jo');
  const c = await env.jac(['comment', 'TEAM-30', '--text', 'picked up', '--allow-outside']);
  assert.equal(c.code, 0, c.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-30'), ['picked up']);

  const labeled = epicEnv({
    mutate: (seed, config) => {
      config.scope = { label: 'team-a' };
      seed.issues.push({ key: 'TEAM-30', type: 'Task', summary: 'Loose task', status: 'To Do', assignee: null, reporter: 'acc-alex', labels: ['team-a'] });
    },
  });
  const l = await labeled.jac(['assign', 'TEAM-30', '--to', 'jo']);
  assert.equal(l.code, 0, l.stderr);
  assert.equal(labeled.state.issueByKey('TEAM-30').assignee, 'acc-jo');
});

test('comment posts on an Epic or an item, and nudges long and duplicate text to stderr', async () => {
  const env = epicEnv();
  const ok = await env.jac(['comment', 'TEAM-1', '--text', 'short and fine']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stdout, 'commented TEAM-1\n');
  assert.equal(ok.stderr, '');
  assert.deepEqual(commentTexts(env, 'TEAM-1'), ['short and fine']);

  const long = 'x'.repeat(750);
  const first = await env.jac(['comment', 'TEAM-10', '--text', long]);
  assert.match(first.stderr, /^advice: long comment \(750 chars\)/m);
  const second = await env.jac(['comment', 'TEAM-11', '--text', long]);
  assert.match(second.stderr, /^advice: same text posted on TEAM-10/m);
  assert.equal(second.stdout, 'commented TEAM-11\n');
  assert.deepEqual(writeLines(env), [
    'POST /rest/api/3/issue/TEAM-1/comment', 'POST /rest/api/3/issue/TEAM-10/comment', 'POST /rest/api/3/issue/TEAM-11/comment',
  ]);
});

test('comment under --dry-run posts nothing and leaves the duplicate store alone', async () => {
  const env = epicEnv();
  const text = 'y'.repeat(100);
  const dry = await env.jac(['comment', 'TEAM-10', '--text', text, '--dry-run']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-10\/comment/);
  assert.deepEqual(writes(env), []);
  const real = await env.jac(['comment', 'TEAM-11', '--text', text]);
  assert.equal(real.code, 0, real.stderr);
  assert.doesNotMatch(real.stderr, /same text posted/);
});

test('attach uploads, warns for repo files and non-markdown, then comments', async () => {
  const repo = tmpDir('jac-gitroot-');
  const outside = tmpDir('jac-outside-');
  const inRepo = path.join(repo, 'report.txt');
  const md = path.join(outside, 'findings.md');
  fs.writeFileSync(inRepo, 'data');
  fs.writeFileSync(md, '# findings');

  const env = epicEnv();
  const baseExec = env.deps.exec;
  env.deps.exec = (cmd, args, opts, cb) => (args.includes('--show-toplevel') ? cb(null, `${repo}\n`, '') : baseExec(cmd, args, opts, cb));

  const clean = await env.jac(['attach', 'TEAM-10', md, '--summary', 'what I found']);
  assert.equal(clean.code, 0, clean.stderr);
  assert.equal(clean.stdout, 'attached findings.md to TEAM-10\n');
  assert.equal(clean.stderr, '');
  assert.equal(env.state.issueByKey('TEAM-10').attachments.length, 1);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['📎 Attached findings.md: what I found']);

  const warned = await env.jac(['attach', 'TEAM-10', inRepo, '--summary', 'raw data']);
  assert.equal(warned.code, 0, warned.stderr);
  assert.match(warned.stderr, /report\.txt is inside the git repo/);
  assert.match(warned.stderr, /report\.txt is not markdown/);
  assert.equal(env.state.issueByKey('TEAM-10').attachments.length, 2);

  const before = writes(env).length;
  const missing = await env.jac(['attach', 'TEAM-10', path.join(outside, 'nope.md'), '--summary', 'x']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /no such file/);
  assert.equal(writes(env).length, before);
});

test('attach skips the repo check when git cannot answer', async () => {
  const outside = tmpDir('jac-outside-');
  const md = path.join(outside, 'a.md');
  fs.writeFileSync(md, 'x');
  const env = epicEnv();
  const r = await env.jac(['attach', 'TEAM-13', md, '--summary', 's']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(commentTexts(env, 'TEAM-13'), ['📎 Attached a.md: s']);
});

test('attach stopped after the upload says the file is attached and how to finish', async () => {
  const outside = tmpDir('jac-outside-');
  const md = path.join(outside, 'a.md');
  fs.writeFileSync(md, 'x');
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-13/comment'));
  const r = await env.jac(['attach', 'TEAM-13', md, '--summary', 'the "raw" `date` in $HOME, Sam\'s copy']);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, [
    'written: attached a.md to TEAM-13',
    `to finish: jac comment TEAM-13 --text '📎 Attached a.md: the "raw" \`date\` in $HOME, Sam'\\''s copy'`,
  ].join('\n') + '\n');
  assert.match(r.stderr, /stopped partway: socket hang up/);
  assert.equal(env.state.issueByKey('TEAM-13').attachments.length, 1);
  assert.deepEqual(commentTexts(env, 'TEAM-13'), []);
});

test('attach under --dry-run prints the writes and sends none', async () => {
  const outside = tmpDir('jac-outside-');
  const md = path.join(outside, 'a.md');
  fs.writeFileSync(md, 'x');
  const env = epicEnv();
  const r = await env.jac(['attach', 'TEAM-13', md, '--summary', 's', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-13\/attachments/);
  assert.match(r.stdout, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-13\/comment/);
  assert.match(r.stdout, /attached a\.md to TEAM-13\ndry run: nothing was written\n$/);
  assert.deepEqual(writes(env), []);
  assert.equal(env.state.issueByKey('TEAM-13').attachments.length, 0);
});

test('note appends to my Updates comment on an Epic, creates it when missing, recovers from 400', async () => {
  const env = epicEnv({ mutate: withUpdates });
  const appended = await env.jac(['note', 'TEAM-1', '--text', 'Shipped the flag']);
  assert.equal(appended.code, 0, appended.stderr);
  assert.equal(appended.stdout, 'noted TEAM-1\n');
  assert.deepEqual(commentTexts(env, 'TEAM-1'), [
    'Updates (Sam Okafor)\n\n- 2026-11-21: Not mine to edit',
    `${UPDATES}\n- 2026-11-23: Shipped the flag`,
  ]);
  assert.deepEqual(writeLines(env).map((l) => l.replace(/comment\/\d+$/, 'comment/<id>')), ['PUT /rest/api/3/issue/TEAM-1/comment/<id>']);

  const made = await env.jac(['note', 'TEAM-2', '--text', 'Kicked off']);
  assert.equal(made.code, 0, made.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-2'), ['Updates (Alex Rivera)\n\n- 2026-11-23: Kicked off']);

  const flaky = epicEnv({ mutate: withUpdates });
  const real = flaky.deps.transport;
  flaky.deps.transport = {
    request(method, route, opts) {
      if (method === 'PUT' && /\/comment\//.test(route)) return Promise.reject(new JiraError(400, 'denied'));
      return real.request(method, route, opts);
    },
  };
  const recovered = await flaky.jac(['note', 'TEAM-1', '--text', 'Second try']);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.match(recovered.stderr, /cannot edit your Updates comment \(Jira returned 400 — check "Edit own comments" permission\); posted a new one/);
  const all = commentTexts(flaky, 'TEAM-1');
  assert.equal(all.length, 3);
  assert.equal(all.pop(), 'Updates (Alex Rivera)\n\n- 2026-11-23: Second try');
});

test('repeated notes never re-render earlier bullets (links and mentions stay as they were)', async () => {
  const env = epicEnv();
  for (const text of ['Read [the spec](https://example.com/spec) with @sam', 'Second', 'Third']) {
    const r = await env.jac(['note', 'TEAM-2', '--text', text]);
    assert.equal(r.code, 0, r.stderr);
  }
  const [only, ...rest] = env.state.issueByKey('TEAM-2').comments;
  assert.equal(rest.length, 0);
  const json = JSON.stringify(only.body);
  assert.equal(json.split('https://example.com/spec').length - 1, 1, json);
  assert.equal(json.split('"type":"mention"').length - 1, 1, json);
  assert.match(commentTexts(env, 'TEAM-2')[0], /- 2026-11-23: Third$/);
});

test('note takes a focus by name within the branch initiative, and refuses items, steps and a missing --text', async () => {
  const env = epicEnv({ branch: 'feat/platform/search' });
  const byName = await env.jac(['note', 'index', '--text', 'Indexer spiked']);
  assert.equal(byName.code, 0, byName.stderr);
  assert.equal(byName.stdout, 'noted TEAM-3\n');

  const before = writes(env).length;
  const item = await env.jac(['note', 'TEAM-10', '--text', 'x']);
  assert.equal(item.code, 1);
  assert.match(item.stderr, /TEAM-10 is an item under TEAM-1, not a focus/);
  const step = await env.jac(['note', 'TEAM-19', '--text', 'x']);
  assert.equal(step.code, 1);
  assert.match(step.stderr, /TEAM-19 is a step under TEAM-10, not a focus/);
  const none = await env.jac(['note', 'TEAM-1']);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /--text is required/);
  assert.equal(writes(env).length, before);
});

test('release adds the version to each key, keeping its other versions, and refuses an Epic', async () => {
  const env = epicEnv();
  const r = await env.jac(['release', '1.5', 'TEAM-10', 'team-13', 'TEAM-14', 'TEAM-12']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, [
    'TEAM-10 release 1.5',
    'TEAM-13 release 1.5',
    'TEAM-14 release 1.5',
    'TEAM-12 release 1.5 (also in 1.4)',
  ].join('\n') + '\n');
  for (const key of ['TEAM-10', 'TEAM-13', 'TEAM-14']) assert.deepEqual(versionsOf(env, key), ['1.5'], key);
  assert.deepEqual(versionsOf(env, 'TEAM-12'), ['1.4', '1.5']);
  assert.deepEqual(writeLines(env), ['TEAM-10', 'TEAM-13', 'TEAM-14', 'TEAM-12'].map((k) => `PUT /rest/api/3/issue/${k}`));
  // The write adds the one fix version, by id; it never replaces the list.
  for (const call of writes(env)) assert.deepEqual(call.body, { update: { fixVersions: [{ add: { id: '10201' } }] } });

  // An Epic anywhere in the list stops the command before any write.
  const env2 = epicEnv();
  const epic = await env2.jac(['release', '1.5', 'TEAM-10', 'TEAM-1']);
  assert.equal(epic.code, 1);
  assert.match(epic.stderr, /TEAM-1 is an Epic \(a focus\); a release goes on its work items, not on the Epic/);
  assert.equal(epic.stdout, '');
  assert.deepEqual(writes(env2), []);
  assert.deepEqual(versionsOf(env2, 'TEAM-10'), []);
});

test('release refuses steps and Verify steps, and leaves an issue already in the release alone', async () => {
  const env = epicEnv();
  const step = await env.jac(['release', '1.5', 'TEAM-19']);
  assert.equal(step.code, 1);
  assert.match(step.stderr, /TEAM-19 is a step under TEAM-10; set the release on TEAM-10/);
  const verify = await env.jac(['release', '1.5', 'TEAM-18']);
  assert.equal(verify.code, 1);
  assert.match(verify.stderr, /TEAM-18 is a step under TEAM-11; set the release on TEAM-11/);
  assert.deepEqual(writes(env), []);

  const same = await env.jac(['release', '1.4', 'TEAM-12', 'TEAM-12', 'TEAM-15']);
  assert.equal(same.code, 0, same.stderr);
  assert.equal(same.stdout, 'TEAM-12 already in release 1.4\nTEAM-15 release 1.4\n');
  assert.deepEqual(writeLines(env), ['PUT /rest/api/3/issue/TEAM-15']);
});

test('release of an issue already in the version among others is a no-op success', async () => {
  const env = epicEnv({ mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-12').fixVersions = ['1.4', '1.5']; } });
  for (const name of ['1.5', '1.4']) {
    const r = await env.jac(['release', name, 'TEAM-12']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, `TEAM-12 already in release ${name}\n`);
  }
  assert.deepEqual(writes(env), []);
  assert.deepEqual(versionsOf(env, 'TEAM-12'), ['1.4', '1.5']);
});

test('release with an unknown name lists unreleased versions', async () => {
  const env = epicEnv({ mutate: (seed) => { seed.versions.find((v) => v.name === '1.4').released = true; } });
  const r = await env.jac(['release', '2.0', 'TEAM-10']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no release "2\.0" in TEAM \(unreleased: 1\.5\)/);
  assert.match(r.stderr, /create the version in Jira first/);
  assert.deepEqual(writes(env), []);

  const usage = await env.jac(['release', '1.5']);
  assert.equal(usage.code, 1);
  assert.match(usage.stderr, /usage: jac release <name> <key\.\.\.>/);
});

test('release stopped partway prints what was written and what is left', async () => {
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'PUT' && p.endsWith('/issue/TEAM-11'));
  const r = await env.jac(['release', '1.5', 'TEAM-10', 'TEAM-11', 'TEAM-13']);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, [
    'TEAM-10 release 1.5',
    'written: TEAM-10 release 1.5',
    'to finish: jac release 1.5 TEAM-11',
    'to finish: jac release 1.5 TEAM-13',
  ].join('\n') + '\n');
  assert.match(r.stderr, /stopped partway: socket hang up/);
  assert.deepEqual(versionsOf(env, 'TEAM-10'), ['1.5']);
  assert.deepEqual(versionsOf(env, 'TEAM-13'), []);
});

test('release under --dry-run prints the write and sends none', async () => {
  const env = epicEnv();
  const r = await env.jac(['release', '1.5', 'TEAM-10', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /DRY RUN PUT \/rest\/api\/3\/issue\/TEAM-10/);
  assert.deepEqual(writes(env), []);
  assert.deepEqual(versionsOf(env, 'TEAM-10'), []);
});

test('simple.js reads the board only', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../lib/commands/simple.js'), 'utf8');
  for (const banned of [/snapshot/, /\bfindIssue\b/, /model\/initiative/, /model\/meta/, /ctx\.gh\b/]) {
    assert.doesNotMatch(src, banned);
  }
  assert.match(src, /findBoardIssue/);
});

test('note on an item or step says note is for a focus and gives the comment command', async () => {
  const env = epicEnv();
  for (const key of ['TEAM-10', 'TEAM-19']) {
    const r = await env.jac(['note', key, '--text', "it's wired"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, new RegExp(`^error: ${key} is .*, not a focus$`, 'm'));
    assert.match(r.stderr, new RegExp(`^hint: note is for a focus \\(an Epic\\); to comment on an item or step use jac comment ${key} --text 'it'\\\\''s wired'$`, 'm'));
  }
  assert.deepEqual(writes(env), []);
});

test('comment and note take the text as a second argument', async () => {
  const env = epicEnv();
  const c = await env.jac(['comment', 'TEAM-10', 'looks good']);
  assert.equal(c.code, 0, c.stderr);
  assert.equal(c.stdout, 'commented TEAM-10\n');
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['looks good']);
  const n = await env.jac(['note', 'TEAM-2', 'first update']);
  assert.equal(n.code, 0, n.stderr);
  assert.match(commentTexts(env, 'TEAM-2').join('\n'), /- 2026-11-23: first update/);
});

test('comment and note refuse the text given twice, or split over several arguments', async () => {
  const env = epicEnv();
  for (const command of ['comment', 'note']) {
    const key = command === 'comment' ? 'TEAM-10' : 'TEAM-2';
    const both = await env.jac([command, key, 'one', '--text', 'two']);
    assert.equal(both.code, 1);
    // note's first argument may be words: with --text, extra arguments are an unquoted focus name.
    assert.match(both.stderr, command === 'comment'
      ? /^error: give the text once: as the second argument or as --text, not both$/m
      : /^error: the focus name is more than one argument$/m);
    const split = await env.jac([command, key, 'looks', 'good']);
    assert.equal(split.code, 1);
    assert.match(split.stderr, /^error: the text is more than one argument$/m);
    assert.match(split.stderr, /^hint: quote it: jac \w+ \S+ "…"$/m);
    const none = await env.jac([command, key]);
    assert.equal(none.code, 1);
    assert.match(none.stderr, new RegExp(`usage: jac ${command} <\\w+> \\("…" \\| --text "…"\\)`));
  }
  assert.deepEqual(writes(env), []);
});

test('note with --text and an unquoted focus name says to quote the name', async () => {
  const env = epicEnv();
  const r = await env.jac(['note', 'Checkout', 'redesign', '--text', 'x']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^error: the focus name is more than one argument$/m);
  assert.match(r.stderr, /^hint: quote it: jac note 'Checkout redesign' --text "…"$/m);
  assert.doesNotMatch(r.stderr, /give the text once/);
  // comment keeps the twice-given message: its key is one word.
  const c = await env.jac(['comment', 'TEAM-10', 'one', '--text', 'two']);
  assert.match(c.stderr, /give the text once/);
  assert.deepEqual(writes(env), []);
});

test('the note hint for an item caps the echoed text, still shell-quoted', async () => {
  const env = epicEnv();
  const long = `${'a'.repeat(70)} it's done`;
  const r = await env.jac(['note', 'TEAM-10', long]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, new RegExp(`^hint: .*jac comment TEAM-10 --text '${'a'.repeat(60)}…'$`, 'm'));
});

test('the note hint never splits a surrogate pair when it caps the text', async () => {
  const env = epicEnv();
  const r = await env.jac(['note', 'TEAM-10', `${'a'.repeat(59)}😀😀 more`]);
  assert.equal(r.code, 1);
  assert.ok(r.stderr.includes(`${'a'.repeat(59)}😀…`), r.stderr);
});
