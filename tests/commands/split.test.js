'use strict';
// split on the Epic board (tests/fixtures/epic-board.json): TEAM-10 (Story, In
// Progress, Sam, step TEAM-19) and TEAM-12 (Task, In Progress, Sam, release
// 1.4) under TEAM-1 (due 2026-12-04). The caller is Alex. The next key is
// TEAM-23. `splitLink` adds the site's "Issue split" link type and configures
// it as links.split.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  epicEnv, writes, commentTexts, descriptionText, created, failOnce,
} = require('../helpers');
const { splitEntries, splitCommentText } = require('../../lib/commands/split-comment');
const { handBackUrls, handOffKind } = require('../../lib/commands/review-comments');

const SPLIT_TYPE = { id: '10002', name: 'Issue split', inward: 'split from', outward: 'split to' };
const splitLink = (seed, config) => {
  seed.linkTypes.push(SPLIT_TYPE);
  config.links.split = { id: '10002', name: 'Issue split' };
};
const rec = (env, key) => env.state.issueByKey(key);
const linksFrom = (env, key, typeId) => env.state.links.filter((l) => l.from === key && l.typeId === typeId).map((l) => l.to);
const toFinish = (stdout) => stdout.split('\n').filter((l) => l.startsWith('to finish: ')).map((l) => l.slice('to finish: '.length));
// The argv a POSIX shell makes of a printed `jac ...` line (single quotes and '\'' only).
function argvOf(line) {
  const words = [];
  let word = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === ' ') {
      if (word !== null) words.push(word);
      word = null;
    } else if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      word = (word || '') + line.slice(i + 1, end);
      i = end;
    } else if (ch === '\\') {
      word = (word || '') + line[i + 1];
      i += 1;
    } else word = (word || '') + ch;
  }
  if (word !== null) words.push(word);
  assert.equal(words.shift(), 'jac');
  return words;
}
const mentionsIn = (doc) => JSON.stringify(doc).match(/"type":"mention"[^}]*"id":"([^"]+)"/g) || [];

test('split creates sibling items under the Epic, links each "split to" from the original and comments once', async () => {
  const env = epicEnv({ mutate: splitLink });
  const before = { ...rec(env, 'TEAM-10'), description: JSON.stringify(rec(env, 'TEAM-10').description) };
  const r = await env.jac(['split', 'TEAM-10', 'Wallet buttons', 'Saved cards']);
  assert.equal(r.code, 0, r.stderr);
  for (const [key, summary] of [['TEAM-23', 'Wallet buttons'], ['TEAM-24', 'Saved cards']]) {
    const made = rec(env, key);
    assert.equal(made.summary, summary);
    assert.equal(made.parent, 'TEAM-1');
    assert.equal(env.state.typeOf(made).name, 'Story');
    assert.equal(made.assignee, 'acc-sam');
    assert.equal(made.duedate, '2026-12-04');
    assert.deepEqual(made.labels, []);
    assert.equal(descriptionText(env, key), 'Split from TEAM-10 (Build the payment form).');
  }
  assert.deepEqual(linksFrom(env, 'TEAM-10', '10002'), ['TEAM-23', 'TEAM-24']);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Split into TEAM-23 (Wallet buttons) and TEAM-24 (Saved cards).']);
  assert.deepEqual(mentionsIn(rec(env, 'TEAM-10').comments[0].body), []);
  // The original keeps its status, summary, assignee, description and step.
  const after = rec(env, 'TEAM-10');
  assert.deepEqual([after.status, after.summary, after.assignee, JSON.stringify(after.description)],
    [before.status, before.summary, before.assignee, before.description]);
  assert.equal(rec(env, 'TEAM-19').parent, 'TEAM-10');
  assert.equal(r.stdout, [
    'TEAM-10 split into:',
    '  TEAM-23 Work: Wallet buttons — Sam Okafor',
    '  TEAM-24 Work: Saved cards — Sam Okafor',
    '  due: 2026-12-04 (focus due date)',
    '  linked: TEAM-10 split to TEAM-23, TEAM-24',
    '',
  ].join('\n'));
  // No transition, no assignee change, no flag on anything.
  assert.ok(!writes(env).some((c) => /transitions|assignee|properties/.test(c.path)), JSON.stringify(writes(env).map((c) => c.path)));
});

test('split defaults to the original\'s type and unreleased releases; --type and --assignee override', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      seed.versions.push({ id: '10202', name: '1.3', released: true, releaseDate: '2026-11-01' });
      seed.issues.find((i) => i.key === 'TEAM-12').fixVersions = ['1.4', '1.3'];
    },
  });
  const r = await env.jac(['split', 'TEAM-12', 'Round per line']);
  assert.equal(r.code, 0, r.stderr);
  const made = created(env);
  assert.equal(made.type, 'Task');
  assert.deepEqual(made.fixVersions.map((v) => v.name), ['1.4']);
  assert.equal(made.assignee, 'acc-sam');

  const bug = await env.jac(['split', 'TEAM-12', 'Round the totals', '--type', 'bug', '--assignee', 'none']);
  assert.equal(bug.code, 0, bug.stderr);
  assert.equal(created(env).type, 'Bug');
  assert.equal(created(env).assignee, null);
  assert.match(bug.stdout, /TEAM-24 Work: Round the totals — unassigned/);
});

test('without links.split no link is made and the output says so once', async () => {
  const env = epicEnv();
  const r = await env.jac(['split', 'TEAM-10', 'Wallet buttons', 'Saved cards']);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!writes(env).some((c) => c.path.endsWith('/issueLink')));
  const said = r.stdout.split('\n').filter((l) => l.includes('links.split'));
  assert.deepEqual(said, ['no split link: links.split is not set (jac workflow discover finds a link type named "Issue split"); jac never creates a link type']);
});

test('--in-order records the sequence with Blocks links and flags nothing', async () => {
  const env = epicEnv({ mutate: splitLink });
  const r = await env.jac(['split', 'TEAM-10', 'Wallet buttons', 'Saved cards', '--in-order']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(linksFrom(env, 'TEAM-10', '10000'), ['TEAM-23']);
  assert.deepEqual(linksFrom(env, 'TEAM-23', '10000'), ['TEAM-24']);
  for (const key of ['TEAM-23', 'TEAM-24']) {
    assert.equal(rec(env, key).flagged, false);
    assert.deepEqual(commentTexts(env, key), []);
  }
  assert.deepEqual(commentTexts(env, 'TEAM-10'), [
    'Split into TEAM-23 (Wallet buttons) and TEAM-24 (Saved cards), to be done in that order after TEAM-10.',
  ]);
  assert.match(r.stdout, /^ {2}in order: TEAM-10, TEAM-23, TEAM-24 \(Blocks links; nothing is flagged\)$/m);
  // next and focus show the later pieces as waiting on the earlier ones.
  const focus = await env.jac(['focus', 'TEAM-1']);
  assert.equal(focus.code, 0, focus.stderr);
  assert.match(focus.stdout, /TEAM-24 Work Saved cards — Sam Okafor.*⛔ TEAM-23/);
});

test('a different assignee is mentioned once; the original\'s own assignee and nobody are not', async () => {
  const env = epicEnv();
  assert.equal((await env.jac(['split', 'TEAM-10', 'Wallet buttons', '--assignee', 'jo'])).code, 0);
  const [comment] = rec(env, 'TEAM-10').comments;
  assert.equal(commentTexts(env, 'TEAM-10')[0], 'Split into TEAM-23 (Wallet buttons). Assigned to @Jo Lindqvist.');
  assert.equal(mentionsIn(comment.body).length, 1);
  assert.match(mentionsIn(comment.body)[0], /acc-jo/);
  assert.equal(rec(env, 'TEAM-23').assignee, 'acc-jo');

  for (const argv of [['--assignee', 'sam'], ['--assignee', 'none'], []]) {
    const e = epicEnv();
    assert.equal((await e.jac(['split', 'TEAM-10', 'Saved cards', ...argv])).code, 0);
    assert.deepEqual(mentionsIn(rec(e, 'TEAM-10').comments[0].body), [], argv.join(' '));
  }
});

test('--retitle renames only the original, and the comment says what it is now', async () => {
  const env = epicEnv();
  const r = await env.jac(['split', 'TEAM-10', 'Wallet buttons', '--retitle', 'Card form']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(rec(env, 'TEAM-10').summary, 'Card form');
  assert.equal(descriptionText(env, 'TEAM-23'), 'Split from TEAM-10 (Build the payment form).');
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Split into TEAM-23 (Wallet buttons). TEAM-10 is now "Card form".']);
  assert.match(r.stdout, /^ {2}TEAM-10 is now "Card form"$/m);
  const edits = writes(env).filter((c) => c.method === 'PUT' && c.path === '/rest/api/3/issue/TEAM-10');
  assert.deepEqual(edits.map((c) => c.body), [{ fields: { summary: 'Card form' } }]);
});

test('--retitle is refused before any write when the summary is not on the edit screen', async () => {
  const env = epicEnv({ mutate: (seed) => { seed.createmetaFields.Story = seed.createmetaFields.Story.filter((f) => f !== 'summary'); } });
  const r = await env.jac(['split', 'TEAM-10', 'Wallet buttons', '--retitle', 'Card form']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Summary \(summary\) is not on the edit screen of TEAM-10/);
  assert.deepEqual(writes(env), []);
});

test('--notes follow the split line; summaries and notes never become mentions or links', async () => {
  const env = epicEnv();
  const r = await env.jac(['split', 'TEAM-10', '@sam [wallet](https://evil.example) **now**', '--notes', 'Ask @jo first.\n\nThen **ship**.']);
  assert.equal(r.code, 0, r.stderr);
  const made = rec(env, 'TEAM-23');
  assert.equal(made.summary, '@sam [wallet](https://evil.example) **now**');
  assert.equal(descriptionText(env, 'TEAM-23'), 'Split from TEAM-10 (Build the payment form).\n\nAsk @jo first.\n\nThen ship.');
  assert.deepEqual(mentionsIn(made.description), []);
  const [comment] = rec(env, 'TEAM-10').comments;
  assert.deepEqual(mentionsIn(comment.body), []);
  assert.doesNotMatch(JSON.stringify(comment.body), /"link"|"strong"/);
  assert.equal(commentTexts(env, 'TEAM-10')[0], 'Split into TEAM-23 (@sam [wallet][https://evil.example] **now**).');
});

test('split refuses, before any write, what it cannot split', async () => {
  const cases = [
    [['TEAM-1', 'A'], 1, /TEAM-1 is an Epic: .*a person turns a story into an Epic in Jira; jac never creates or moves one/],
    [['TEAM-13', 'A'], 1, /TEAM-13 is a need/],
    [['TEAM-14', 'A'], 1, /TEAM-14 is a decision/],
    [['TEAM-19', 'A'], 1, /TEAM-19 is a step/],
    [['TEAM-18', 'A'], 1, /TEAM-18 is a step/],
    [['TEAM-16', 'A'], 1, /TEAM-16 is closed \(Done\)/],
    [['TEAM-10'], 1, /usage: jac split/],
    [['TEAM-10', '  '], 1, /summary 1 is empty/],
    [['TEAM-10', 'Wallet  buttons', 'wallet buttons'], 1, /"wallet buttons" is given twice/],
    [['TEAM-10', 'build the  PAYMENT form'], 1, /is TEAM-10's own summary/],
    [['TEAM-10', ...Array.from({ length: 11 }, (_, i) => `Piece ${i}`)], 1, /at most 10 pieces/],
    [['TEAM-10', 'x'.repeat(256)], 1, /summary 1 is 256 characters; Jira allows 255/],
    [['TEAM-10', 'Wallet buttons', '--retitle', 'wallet buttons'], 1, /--retitle "wallet buttons" is also a new summary/],
    [['TEAM-10', 'Wallet buttons', '--notes'], 1, /--notes needs/],
    [['TEAM-10', 'Wallet buttons', '--type', 'Chore'], 1, /unknown --type "Chore"/],
    [['TEAM-10', 'Wallet buttons', '--in-order'], 1, /links\.blocks\.id is not set/],
  ];
  for (const [argv, code, re] of cases) {
    const env = epicEnv({ mutate: argv.includes('--in-order') ? (seed, config) => { config.links.blocks = { name: 'Blocks' }; } : undefined });
    const r = await env.jac(['split', ...argv]);
    assert.equal(r.code, code, `${argv.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, re, argv.join(' '));
    assert.deepEqual(writes(env), [], argv.join(' '));
  }
});

test('an item outside scope is refused without --allow-outside and split under its own Epic with it', async () => {
  const outside = (seed, config) => { delete config.initiatives.Platform; };
  const env = epicEnv({ mutate: outside });
  const r = await env.jac(['split', 'TEAM-22', 'Rebuild nightly']);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /refused: TEAM-22 is outside this board's scope.*\(override: --allow-outside\)/);
  assert.deepEqual(writes(env), []);
  const ok = await env.jac(['split', 'TEAM-22', 'Rebuild nightly', '--allow-outside']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(created(env).parent, 'TEAM-3');
  assert.equal(created(env).type, 'Task');
});

test('a re-run creates nothing: an open sibling with the same summary is named; --force creates anyway', async () => {
  const env = epicEnv();
  assert.equal((await env.jac(['split', 'TEAM-10', 'Wallet buttons'])).code, 0);
  const n = writes(env).length;
  const again = await env.jac(['split', 'TEAM-10', '  wallet BUTTONS ']);
  assert.equal(again.code, 3);
  assert.match(again.stderr, /refused: TEAM-23 \(Wallet buttons\) is already under TEAM-1.*\(override: --force\)/);
  assert.equal(writes(env).length, n);
  const forced = await env.jac(['split', 'TEAM-10', 'Wallet buttons', '--force']);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(created(env).key, 'TEAM-24');
});

test('a split comment naming a closed item with the same summary is enough to refuse', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      seed.issues.find((i) => i.key === 'TEAM-10').comments = [
        { author: 'acc-sam', body: 'Split into TEAM-16 (Cart summary).', created: '2026-11-20T10:00:00.000Z' },
      ];
    },
  });
  const r = await env.jac(['split', 'TEAM-10', 'Cart summary']);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /refused: TEAM-16 \(Cart summary\) was already split from TEAM-10/);
  assert.deepEqual(writes(env), []);
});

test('a split that stops partway prints written and one shell-quoted re-run line that finishes it once', async () => {
  const env = epicEnv({ mutate: splitLink });
  let posts = 0;
  failOnce(env, (method, p) => method === 'POST' && p === '/rest/api/3/issue' && (posts += 1) === 2);
  const argv = ['split', 'TEAM-10', 'Wallet buttons', "Sam's saved cards", '--in-order', '--notes', 'see $total'];
  const broken = await env.jac(argv);
  assert.equal(broken.code, 1);
  assert.match(broken.stdout, /^written: created TEAM-23 Wallet buttons; linked TEAM-10 split to TEAM-23; linked TEAM-10 blocks TEAM-23$/m);
  const rerun = "jac split TEAM-10 'Sam'\\''s saved cards' --made TEAM-23 --in-order --notes 'see $total'";
  assert.deepEqual(toFinish(broken.stdout), [rerun]);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), []);

  // The same command again is refused (TEAM-23 exists); the printed line finishes it.
  assert.equal((await env.jac(argv)).code, 3);
  const again = await env.jac(argvOf(rerun));
  assert.equal(again.code, 0, again.stderr);
  assert.equal(rec(env, 'TEAM-24').summary, "Sam's saved cards");
  assert.equal(env.state.created.length, 2);
  assert.deepEqual(linksFrom(env, 'TEAM-10', '10002'), ['TEAM-23', 'TEAM-24']);
  assert.deepEqual(linksFrom(env, 'TEAM-23', '10000'), ['TEAM-24']);
  assert.deepEqual(linksFrom(env, 'TEAM-10', '10000'), ['TEAM-23']);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), [
    "Split into TEAM-23 (Wallet buttons) and TEAM-24 (Sam's saved cards), to be done in that order after TEAM-10.",
  ]);
  // Once more: everything is there, nothing is written.
  const n = writes(env).length;
  const third = await env.jac(['split', 'TEAM-10', '--made', 'TEAM-23,TEAM-24', '--in-order']);
  assert.equal(third.code, 0, third.stderr);
  assert.equal(writes(env).length, n);
  assert.match(third.stdout, /comment already posted on TEAM-10/);
});

test('a failed comment is finished by a re-run that only posts it', async () => {
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-10/comment'));
  const broken = await env.jac(['split', 'TEAM-10', 'Wallet buttons', 'Saved cards', '--retitle', 'Card form']);
  assert.equal(broken.code, 1);
  const [line] = toFinish(broken.stdout);
  assert.equal(line, "jac split TEAM-10 --made TEAM-23,TEAM-24 --retitle 'Card form'");
  const again = await env.jac(argvOf(line));
  assert.equal(again.code, 0, again.stderr);
  assert.equal(env.state.created.length, 2);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Split into TEAM-23 (Wallet buttons) and TEAM-24 (Saved cards). TEAM-10 is now "Card form".']);
});

test('--made takes only items this split created under the same Epic', async () => {
  const env = epicEnv();
  const r = await env.jac(['split', 'TEAM-10', 'Wallet buttons', '--made', 'TEAM-17']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--made TEAM-17: its description does not begin "Split from TEAM-10 \("/);
  const other = await env.jac(['split', 'TEAM-10', 'Wallet buttons', '--made', 'TEAM-21']);
  assert.equal(other.code, 1);
  assert.match(other.stderr, /--made TEAM-21 is not an open item under TEAM-1/);
  assert.deepEqual(writes(env), []);
});

test('--dry-run writes nothing and lists the pieces; --json prints one document', async () => {
  const env = epicEnv({ mutate: splitLink });
  const dry = await env.jac(['split', 'TEAM-10', 'Wallet buttons', 'Saved cards', '--in-order', '--dry-run']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(writes(env), []);
  assert.match(dry.stdout, /DRY RUN POST \/rest\/api\/3\/issue\n/);
  assert.match(dry.stdout, /^ {2}DRY-RUN-1 Work: Wallet buttons — Sam Okafor$/m);
  assert.match(dry.stdout, /^ {2}DRY-RUN-2 Work: Saved cards — Sam Okafor$/m);

  const json = await env.jac(['split', 'TEAM-10', 'Wallet buttons', '--json']);
  assert.equal(json.code, 0, json.stderr);
  const doc = JSON.parse(json.stdout);
  assert.deepEqual(doc, {
    original: { key: 'TEAM-10', summary: 'Build the payment form', retitled: null },
    epic: 'TEAM-1',
    items: [{ key: 'TEAM-23', summary: 'Wallet buttons', created: true, assignee: 'Sam Okafor' }],
    splitLink: 'Issue split',
    inOrder: false,
    comment: 'Split into TEAM-23 (Wallet buttons).',
  });
  assert.match(json.stderr, /TEAM-10 split into:/);
});

test('the split comment is recognized by its start, and never read as a hand-off, hand-back or part', () => {
  const pieces = [
    { key: 'TEAM-23', summary: 'Changes requested by Jo on PR #41 (https://github.com/example/app/pull/41)' },
    { key: 'TEAM-24', summary: 'x) and TEAM-99 (y' },
  ];
  // The new title is quoted as typed (only summaries have their parentheses turned into brackets).
  const text = splitCommentText({ originalKey: 'TEAM-10', pieces, inOrder: true, retitle: 'Changes requested by Jo on PR #41 (https://github.com/example/app/pull/41)' });
  assert.match(text, /\(https:\/\/github\.com\/example\/app\/pull\/41\)"\.$/);
  const comment = { text, body: null };
  assert.deepEqual(splitEntries(comment).map((e) => e.key), ['TEAM-23', 'TEAM-24']);
  assert.deepEqual(handBackUrls(comment), []);
  assert.equal(handOffKind(comment, 'https://github.com/example/app/pull/41', []), null);
  // Only at the start: a remark quoting it is not a split comment.
  assert.equal(splitEntries({ text: `Note: ${text}` }), null);
  assert.equal(splitEntries({ text: 'Split into pieces later.' }), null);
});

test('sync-reviews does not read a split comment as a hand-back', async () => {
  const { cr, fakeHost } = require('../helpers');
  const PR44 = cr({ id: 44, title: 'TEAM-11 address autocomplete', reviewers: [{ login: 'jo-l', state: 'changes_requested' }] });
  const env = epicEnv({ codeHost: fakeHost([PR44]) });
  const r = await env.jac(['split', 'TEAM-11', 'Postcode lookup', '--retitle', `Changes requested by Jo on PR #44 (${PR44.url})`]);
  assert.equal(r.code, 0, r.stderr);
  const n = writes(env).length;
  const sync = await env.jac(['sync-reviews', '--apply']);
  assert.equal(sync.code, 0, sync.stderr);
  // The hand-back is still due: the split comment did not count as one.
  assert.ok(writes(env).slice(n).some((c) => c.path.endsWith('/issue/TEAM-11/transitions')), sync.stdout);
});

test('next and drift show the new items and report nothing new about the split', async () => {
  const env = epicEnv();
  const driftBefore = await env.jac(['drift']);
  assert.equal((await env.jac(['split', 'TEAM-10', 'Wallet buttons', '--in-order'])).code, 0);
  const next = await env.jac(['next', '--for', 'sam']);
  assert.equal(next.code, 0, next.stderr);
  assert.match(next.stdout, /TEAM-23 Work Wallet buttons/);
  const drift = await env.jac(['drift']);
  assert.equal(drift.code, driftBefore.code);
  assert.equal(drift.stdout.replace(/TEAM-23[^\n]*\n/g, ''), driftBefore.stdout);
});

test('with nothing left to create, --type, --notes and --force are refused, and the re-run line leaves them out', async () => {
  for (const extra of [['--type', 'bug'], ['--notes', 'x'], ['--force']]) {
    const env = epicEnv();
    const r = await env.jac(['split', 'TEAM-10', '--made', 'TEAM-23', ...extra]);
    assert.equal(r.code, 1, extra.join(' '));
    assert.match(r.stderr, new RegExp(`${extra[0]} goes with a summary to create`), extra.join(' '));
    assert.deepEqual(writes(env), []);
  }
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-10/comment'));
  const broken = await env.jac(['split', 'TEAM-10', 'Wallet buttons', '--type', 'bug', '--notes', 'n', '--force', '--assignee', 'jo']);
  assert.equal(broken.code, 1);
  const [line] = toFinish(broken.stdout);
  assert.equal(line, 'jac split TEAM-10 --made TEAM-23 --assignee jo');
  const again = await env.jac(argvOf(line));
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Split into TEAM-23 (Wallet buttons). Assigned to @Jo Lindqvist.']);
});

// ---- fix round 1 -------------------------------------------------------------

const madeDesc = (key, desc) => (seed) => { seed.issues.find((i) => i.key === key).description = desc; };

test('--made refuses an item outside scope unless --allow-outside, writing nothing', async () => {
  const base = { type: 'Task', status: 'To Do', reporter: 'acc-alex', created: '2026-11-02T10:00:00.000Z', updated: '2026-11-20T10:00:00.000Z', assignee: 'acc-pat' };
  const mutate = (seed, config) => {
    delete config.initiatives.Platform;
    config.scope = { label: 'team-a' };
    seed.issues.find((i) => i.key === 'TEAM-22').labels = ['team-a'];
    seed.issues.push({ ...base, key: 'TEAM-31', summary: 'Other team thing', parent: 'TEAM-3', labels: [], description: 'Split from TEAM-22 (whatever)' });
  };
  const env = epicEnv({ mutate });
  const r = await env.jac(['split', 'TEAM-22', 'Mine', '--made', 'TEAM-31', '--in-order']);
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /refused: TEAM-31 is outside this board's scope.*\(override: --allow-outside\)/);
  assert.deepEqual(writes(env), []);
  const ok = await env.jac(['split', 'TEAM-22', 'Mine', '--made', 'TEAM-31', '--in-order', '--allow-outside']);
  assert.equal(ok.code, 0, ok.stderr);
});

test('--made refuses a need, a closed item and an item under another Epic', async () => {
  const cases = [
    ['TEAM-13', madeDesc('TEAM-13', 'Split from TEAM-10 (x)'), /--made TEAM-13 is a need, not a work item/],
    ['TEAM-16', madeDesc('TEAM-16', 'Split from TEAM-10 (x)'), /--made TEAM-16 is not an open item under TEAM-1/],
    ['TEAM-21', madeDesc('TEAM-21', 'Split from TEAM-10 (x)'), /--made TEAM-21 is not an open item under TEAM-1/],
  ];
  for (const [key, mutate, re] of cases) {
    const env = epicEnv({ mutate });
    const r = await env.jac(['split', 'TEAM-10', '--made', key]);
    assert.equal(r.code, 1, key);
    assert.match(r.stderr, re, key);
    assert.deepEqual(writes(env), [], key);
  }
});

test('--made refuses an item an earlier, completed split already named', async () => {
  const env = epicEnv();
  assert.equal((await env.jac(['split', 'TEAM-10', 'Wallet buttons'])).code, 0);
  const n = writes(env).length;
  const r = await env.jac(['split', 'TEAM-10', 'New piece', '--made', 'TEAM-23']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--made TEAM-23 belongs to an earlier split of TEAM-10, which recorded TEAM-23; new pieces need a split of their own/);
  assert.equal(writes(env).length, n);
  assert.equal(commentTexts(env, 'TEAM-10').length, 1);
});

test('a re-run does not rename the original again: a later rename by a person stays', async () => {
  const env = epicEnv();
  assert.equal((await env.jac(['split', 'TEAM-10', 'Wallet buttons', '--retitle', 'Card form'])).code, 0);
  env.state.issueByKey('TEAM-10').summary = 'Card form (web)';
  const n = writes(env).length;
  const again = await env.jac(['split', 'TEAM-10', '--made', 'TEAM-23', '--retitle', 'Card form']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(env.state.issueByKey('TEAM-10').summary, 'Card form (web)');
  assert.equal(writes(env).length, n);
});

test('the caller is never mentioned, even when the new items go to them', async () => {
  const env = epicEnv();
  assert.equal((await env.jac(['split', 'TEAM-10', 'Wallet buttons', '--assignee', 'me'])).code, 0);
  assert.equal(rec(env, 'TEAM-23').assignee, 'acc-alex');
  assert.deepEqual(mentionsIn(rec(env, 'TEAM-10').comments[0].body), []);
  assert.equal(commentTexts(env, 'TEAM-10')[0], 'Split into TEAM-23 (Wallet buttons).');
});

test('releases are left off, with a warning, when Fix versions is not on the create screen', async () => {
  const env = epicEnv({ mutate: (seed) => { seed.createmetaFields.Task = seed.createmetaFields.Task.filter((f) => f !== 'fixVersions'); } });
  const r = await env.jac(['split', 'TEAM-12', 'Round per line']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(created(env).fixVersions, []);
  assert.match(r.stderr, /^warning: left 1\.4 off the new items: Fix versions \(fixVersions\) is not on the create screen for Task$/m);
});

test('a links.split id the site does not have is refused before any write; false never links', async () => {
  const env = epicEnv({ mutate: (seed, config) => { config.links.split = { id: '10999', name: 'Issue split' }; } });
  const r = await env.jac(['split', 'TEAM-10', 'Wallet buttons']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /links\.split 10999 is not a link type on this site/);
  assert.deepEqual(writes(env), []);

  const off = epicEnv({ mutate: (seed, config) => { splitLink(seed, config); config.links.split = false; } });
  const o = await off.jac(['split', 'TEAM-10', 'Wallet buttons']);
  assert.equal(o.code, 0, o.stderr);
  assert.ok(!writes(off).some((c) => c.path.endsWith('/issueLink')));
  assert.match(o.stdout, /^no split link: links\.split is false \(split never links\)$/m);
});

test('a create whose outcome is unknown says to check Jira and how to re-run either way', async () => {
  const env = epicEnv();
  const inner = env.deps.transport;
  let posts = 0;
  env.deps.transport = {
    request: async (method, p, opts) => {
      if (method === 'POST' && p === '/rest/api/3/issue' && (posts += 1) === 2) {
        const err = new Error('timed out'); err.outcomeUnknown = true; throw err;
      }
      return inner.request(method, p, opts);
    },
  };
  const r = await env.jac(['split', 'TEAM-10', 'Wallet buttons', 'Saved cards', 'Gift cards']);
  assert.equal(r.code, 1);
  assert.deepEqual(toFinish(r.stdout), [
    'check Jira for "Saved cards" under TEAM-1: if it was created, run jac split TEAM-10 \'Gift cards\' --made \'TEAM-23,<its key>\';'
      + ' if not, run jac split TEAM-10 \'Saved cards\' \'Gift cards\' --made TEAM-23',
  ]);
});

// ---- fix round 2: a re-run against a finished split only repairs what its comment records ----

async function finished(extra = [], mutate = splitLink) {
  const env = epicEnv({ mutate });
  const r = await env.jac(['split', 'TEAM-10', 'Wallet buttons', 'Saved cards', ...extra]);
  assert.equal(r.code, 0, r.stderr);
  return env;
}
const refusedNoWrite = async (env, argv, re) => {
  const n = writes(env).length;
  const r = await env.jac(['split', 'TEAM-10', ...argv]);
  assert.equal(r.code, 1, `${argv.join(' ')}: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, re, argv.join(' '));
  assert.equal(writes(env).length, n, argv.join(' '));
  assert.equal(commentTexts(env, 'TEAM-10').length, 1);
};

test('a re-run naming only part of a finished split is refused, saying what it recorded', async () => {
  const env = await finished();
  await refusedNoWrite(env, ['--made', 'TEAM-24'], /the earlier split of TEAM-10 recorded TEAM-23, TEAM-24 \(not in order, no rename\); --made must name exactly those, in that order/);
});

test('a re-run naming a finished split in another order is refused', async () => {
  const env = await finished();
  await refusedNoWrite(env, ['--made', 'TEAM-24,TEAM-23'], /recorded TEAM-23, TEAM-24 .*in that order/);
});

test('--in-order on a re-run of a split not recorded in order is refused', async () => {
  const env = await finished();
  await refusedNoWrite(env, ['--made', 'TEAM-23,TEAM-24', '--in-order'], /--in-order: the earlier split of TEAM-10 was not recorded in order/);
});

test('--retitle on a re-run must equal the title the split recorded', async () => {
  const plain = await finished();
  await refusedNoWrite(plain, ['--made', 'TEAM-23,TEAM-24', '--retitle', 'X'], /--retitle: the earlier split of TEAM-10 recorded no rename/);
  const renamed = await finished(['--retitle', 'Card form']);
  await refusedNoWrite(renamed, ['--made', 'TEAM-23,TEAM-24', '--retitle', 'Other'], /--retitle: the earlier split of TEAM-10 recorded "Card form"/);
});

test('new summaries and --assignee on a re-run of a finished split are refused', async () => {
  const env = await finished();
  await refusedNoWrite(env, ['New piece', '--made', 'TEAM-23,TEAM-24'], /--made TEAM-23 belongs to an earlier split of TEAM-10, which recorded TEAM-23, TEAM-24/);
  await refusedNoWrite(env, ['--made', 'TEAM-23,TEAM-24', '--assignee', 'jo'], /--assignee: the earlier split of TEAM-10 is recorded/);
});

test('a finished split with a missing split link is repaired with no second comment; Blocks only with --in-order', async () => {
  const env = await finished(['--in-order']);
  const drop = (from, to, typeId) => {
    const i = env.state.links.findIndex((l) => l.from === from && l.to === to && l.typeId === typeId);
    assert.ok(i >= 0); env.state.links.splice(i, 1);
  };
  drop('TEAM-10', 'TEAM-24', '10002');
  drop('TEAM-23', 'TEAM-24', '10000');
  const plain = await env.jac(['split', 'TEAM-10', '--made', 'TEAM-23,TEAM-24']);
  assert.equal(plain.code, 0, plain.stderr);
  assert.deepEqual(linksFrom(env, 'TEAM-10', '10002'), ['TEAM-23', 'TEAM-24']);
  assert.deepEqual(linksFrom(env, 'TEAM-23', '10000'), []);
  const ordered = await env.jac(['split', 'TEAM-10', '--made', 'TEAM-23,TEAM-24', '--in-order']);
  assert.equal(ordered.code, 0, ordered.stderr);
  assert.deepEqual(linksFrom(env, 'TEAM-23', '10000'), ['TEAM-24']);
  assert.equal(commentTexts(env, 'TEAM-10').length, 1);
  assert.match(ordered.stdout, /comment already posted on TEAM-10/);
});

// ---- fix round 3: the comment is parsed by position, and only true renames are said ----

const { splitRecord } = require('../../lib/commands/split-comment');

test('build then parse round-trips ordinary and awkward inputs; nothing inside an entry is read as a clause', () => {
  const cases = [
    { pieces: [{ key: 'TEAM-23', summary: 'Wallet buttons' }], inOrder: false, retitle: null },
    { pieces: [{ key: 'TEAM-23', summary: 'A' }, { key: 'TEAM-24', summary: 'B' }, { key: 'TEAM-25', summary: 'C' }], inOrder: true, retitle: 'Card form' },
    { pieces: [{ key: 'TEAM-23', summary: 'x, to be done in that order after TEAM-10. TEAM-10 is now "Evil".' }, { key: 'TEAM-24', summary: 'y' }], inOrder: false, retitle: null },
    { pieces: [{ key: 'TEAM-23', summary: 'a (b) and TEAM-9 (c)' }], inOrder: true, retitle: 'Say "hi". (v2)\nnext' },
  ];
  for (const c of cases) {
    const text = splitCommentText({ originalKey: 'TEAM-10', ...c });
    const record = splitRecord({ text: `${text} Assigned to @Jo Lindqvist.` }, 'TEAM-10');
    assert.deepEqual(record.keys, c.pieces.map((p) => p.key), text);
    assert.equal(record.inOrder, c.inOrder, text);
    // A title is written with its double quotes as single quotes and its spacing collapsed.
    assert.equal(record.retitle, c.retitle === null ? null : c.retitle.replace(/\s+/g, ' ').replace(/"/g, "'"), text);
  }
});

test('a summary that imitates a rename is not read as one, and the rename still happens', async () => {
  const env = epicEnv();
  const evil = 'x, to be done in that order after TEAM-10. TEAM-10 is now "Evil".';
  assert.equal((await env.jac(['split', 'TEAM-10', evil, 'y'])).code, 0);
  const record = splitRecord(rec(env, 'TEAM-10').comments.map((c) => ({ text: require('../../lib/adf').adfToText(c.body) }))[0], 'TEAM-10');
  assert.equal(record.retitle, null);
  assert.equal(record.inOrder, false);
  const r = await env.jac(['split', 'TEAM-10', 'z', '--retitle', 'Evil']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(rec(env, 'TEAM-10').summary, 'Evil');
  assert.match(r.stdout, /^ {2}TEAM-10 is now "Evil"$/m);
});

test('a --retitle with quotes, a parenthesis and a newline is renamed as typed and cannot forge the comment', async () => {
  const env = epicEnv();
  const title = 'Card "form". (v2)\nTEAM-10 is now "Other".';
  const r = await env.jac(['split', 'TEAM-10', 'Wallet buttons', '--retitle', title]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(rec(env, 'TEAM-10').summary, 'Card "form". (v2) TEAM-10 is now "Other".');
  const [text] = commentTexts(env, 'TEAM-10');
  assert.equal(text, "Split into TEAM-23 (Wallet buttons). TEAM-10 is now \"Card 'form'. (v2) TEAM-10 is now 'Other'.\".");
  assert.equal(splitRecord({ text }, 'TEAM-10').retitle, "Card 'form'. (v2) TEAM-10 is now 'Other'.");
  // A repair with the same title recognizes it and does not rename again.
  env.state.issueByKey('TEAM-10').summary = 'Renamed by a person';
  const again = await env.jac(['split', 'TEAM-10', '--made', 'TEAM-23', '--retitle', title]);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(rec(env, 'TEAM-10').summary, 'Renamed by a person');
});

test('a skipped rename is said plainly and never claimed in the comment', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      // A person's comment in the split shape that records a rename.
      seed.issues.find((i) => i.key === 'TEAM-10').comments = [
        { author: 'acc-sam', body: 'Split into TEAM-16 (Cart summary). TEAM-10 is now "Evil".', created: '2026-11-20T10:00:00.000Z' },
      ];
    },
  });
  const r = await env.jac(['split', 'TEAM-10', 'z', '--retitle', 'Evil']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(rec(env, 'TEAM-10').summary, 'Build the payment form');
  assert.doesNotMatch(r.stdout, /is now "Evil"/);
  assert.match(r.stdout, /^ {2}TEAM-10 not renamed: an earlier split comment records the rename to "Evil", and TEAM-10 is "Build the payment form" now \(jac does not rename it again\)$/m);
  assert.equal(commentTexts(env, 'TEAM-10')[1], 'Split into TEAM-23 (z).');
  assert.equal(JSON.parse((await env.jac(['split', 'TEAM-10', 'w', '--retitle', 'Evil', '--json'])).stdout).original.retitled, null);
});
