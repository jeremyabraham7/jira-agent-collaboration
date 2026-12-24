'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { epicEnv, cr, fakeHost, writes, failOnce, commentTexts } = require('../helpers');
const { JacError } = require('../../lib/errors');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);
const statusOf = (env, key) => env.state.issueByKey(key).status;
const commentCount = (env) => [...env.state.issues.values()].reduce((n, r) => n + r.comments.length, 0);
const shortWrites = (env) => writes(env).map((c) => `${c.method} ${c.path.replace('/rest/api/3', '')}`);
const requested = (...logins) => logins.map((login) => ({ login, state: 'requested' }));

// PR #41 names TEAM-10 (In Progress) and asks jo-l for a review.
const pr41 = (o = {}) => cr({ id: 41, title: 'TEAM-10 build the form', reviewers: requested('jo-l'), ...o });

test('a change request naming two item keys is reported and never applied', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 9, title: 'TEAM-10 TEAM-12 shared fix', reviewers: requested('jo-l') })]) });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /PR #9 names TEAM-10 and TEAM-12/);
  assert.match(r.stdout, /placed nothing/);
  assert.match(r.stdout, /jac link TEAM-10 9 or jac link TEAM-12 9/);
  assert.equal(writes(env).length, 0);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Progress');
});

test('--apply moves a single-key item to In Review and posts nothing', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41()]) });
  const comments = commentCount(env);
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Review');
  assert.deepEqual(shortWrites(env), ['POST /issue/TEAM-10/transitions']);
  assert.equal(commentCount(env), comments, 'no comment');
  assert.equal(env.state.issueByKey('TEAM-10').assignee, 'acc-sam', 'the owner stays assignee');
  assert.match(r.stdout, /^PR #41: moved TEAM-10 to In Review; for the hand-off comment: jac link TEAM-10 41 --hand-to jo$/m);

  // Idempotent: right after a clean run, a second run writes nothing.
  const before = writes(env).length;
  const again = await env.jac(['sync-reviews', '--apply']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(writes(env).length, before);
  assert.doesNotMatch(again.stdout, /moved/);
  assert.match(again.stdout, /1 in step/);
});

test('the printed link command finishes the hand-off: one comment, no second move', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41()]) });
  const r = await env.jac(['sync-reviews', '--apply']);
  const printed = /for the hand-off comment: (jac link .*)$/m.exec(r.stdout)[1];
  const before = writes(env).length;
  const link = await env.jac(printed.split(' ').slice(1));
  assert.equal(link.code, 0, link.stderr);
  assert.deepEqual(shortWrites(env).slice(before).filter((w) => !w.includes('remotelink')), ['POST /issue/TEAM-10/comment']);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Review');
});

test('without --apply nothing is written; the line gives the link command and --apply is offered', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41()]) });
  const r = await env.jac(['sync-reviews']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Progress');
  assert.match(r.stdout, /^PR #41 needs a hand-off: TEAM-10 is In Progress and review is requested from jo-l; run: jac link TEAM-10 41 --hand-to jo$/m);
  assert.match(r.stdout, /jac sync-reviews --apply moves TEAM-10 to In Review \(no comment\)/);
});

test('drafts are skipped unless --include-drafts', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41({ draft: true })]) });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.doesNotMatch(r.stdout, /needs a hand-off/);
  assert.match(r.stdout, /skipped 1 draft \(use --include-drafts\): PR #41/);

  const included = await env.jac(['sync-reviews', '--apply', '--include-drafts']);
  assert.equal(included.code, 0, included.stderr);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Review');
  assert.doesNotMatch(included.stdout, /skipped 1 draft/);
});

test('each class: unplaced (no key, only an Epic, only a step), closed item, in step, no review requested', async () => {
  const codeHost = fakeHost([
    cr({ id: 1, title: 'Bump dependencies', reviewers: requested('jo-l') }),
    cr({ id: 2, title: 'TEAM-1 checkout polish', reviewers: requested('jo-l') }),
    cr({ id: 3, title: 'TEAM-18 verify fix', reviewers: requested('jo-l') }),
    cr({ id: 4, title: 'TEAM-16 cart follow-up', reviewers: requested('jo-l') }),
    cr({ id: 5, title: 'TEAM-11 address autocomplete', reviewers: requested('jo-l') }),
    cr({ id: 6, title: 'TEAM-12 tax rounding' }),
    // A reviewer who asked for changes is not a request: the item stays where the outcome put it.
    cr({ id: 7, title: 'TEAM-17 receipt branding', reviewers: [{ login: 'jo-l', state: 'changes_requested' }] }),
    // A key the board does not hold is not an item; TEAM-10 is the only item.
    cr({ id: 8, title: 'TEAM-10 form, see OTHER-3', sourceBranch: 'feat/team-999', reviewers: requested('jo-l') }),
  ]);
  const env = epicEnv({ codeHost });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  const out = r.stdout;
  assert.match(out, /^PR #1 names no item on the board \("Bump dependencies"\); put the item's key in the title, then run: jac link <item> 1$/m);
  assert.match(out, /^PR #2 names no item on the board \("TEAM-1 checkout polish"; TEAM-1 is an Epic\); put the item's key in the title, then run: jac link <item> 2$/m);
  assert.match(out, /^PR #3 names no item on the board \("TEAM-18 verify fix"; TEAM-18 is a step\);/m);
  assert.match(out, /^PR #4 names TEAM-16, which is closed: skipped$/m);
  assert.doesNotMatch(out, /PR #5 /);
  assert.doesNotMatch(out, /PR #6 /);
  assert.doesNotMatch(out, /PR #7 /);
  assert.match(out, /^PR #8: moved TEAM-10 to In Review;/m);
  assert.match(out, /^checked 8 pull requests: 1 moved, 3 unplaced, 1 closed item, 1 in step, 2 no review requested$/m);
  assert.deepEqual(shortWrites(env), ['POST /issue/TEAM-10/transitions']);
  assert.equal(statusOf(env, 'TEAM-17'), 'In Progress');
});

test('status mode: an item in Verifying is in step and nothing is written', async () => {
  const env = epicEnv({
    codeHost: fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete', reviewers: requested('jo-l') })]),
    mutate: (seed, config) => {
      config.verify = { mode: 'status' };
      config.fields.reviewer = 'customfield_10030';
      issue(seed, 'TEAM-11').status = 'Verifying';
    },
  });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stdout, /^checked 1 pull request: 1 in step$/m);
});

test('two change requests naming the same item move it once; an unknown reviewer gets a placeholder', async () => {
  const env = epicEnv({
    codeHost: fakeHost([
      pr41({ reviewers: requested('zed-q') }),
      cr({ id: 42, title: 'TEAM-10 form styles', reviewers: requested('jo-l', 'alex-r') }),
    ]),
  });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(shortWrites(env), ['POST /issue/TEAM-10/transitions']);
  assert.match(r.stdout, /^PR #41: moved TEAM-10 to In Review; for the hand-off comment: jac link TEAM-10 41 --hand-to <person> \(zed-q is not in people\)$/m);
  assert.match(r.stdout, /^PR #42: TEAM-10 moved to In Review above; for the hand-off comment: jac link TEAM-10 42 --hand-to jo; jac link TEAM-10 42 --hand-to alex$/m);
});

test('a change request in another project is named and linked by its short ref', async () => {
  const env = epicEnv({
    codeHost: fakeHost([cr({ project: 'other/lib', id: 41, title: 'TEAM-10 lib side', reviewers: requested('jo-l') })]),
    mutate: (seed, config) => { config.codeHost.projects = ['example/app', 'other/lib']; },
  });
  const r = await env.jac(['sync-reviews']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^PR other\/lib#41 needs a hand-off: .*run: jac link TEAM-10 'other\/lib#41' --hand-to jo$/m);
});

test('one item Jira will not move does not stop the others; the summary says what is left and a re-run converges', async () => {
  const env = epicEnv({
    codeHost: fakeHost([
      pr41(),
      // TEAM-21 is To Do: its workflow has no transition to In Review.
      cr({ id: 50, title: 'TEAM-21 welcome email', reviewers: requested('jo-l') }),
      cr({ id: 51, title: 'TEAM-12 tax rounding', reviewers: requested('jo-l') }),
    ]),
  });
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-12/transitions'));
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 1);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Review');
  assert.equal(statusOf(env, 'TEAM-12'), 'In Progress');
  assert.equal(statusOf(env, 'TEAM-21'), 'To Do');
  assert.match(r.stdout, /^PR #41: moved TEAM-10 to In Review;/m);
  assert.match(r.stdout, /^not moved: TEAM-21 \(PR #50\): "submit-review" is not available on TEAM-21/m);
  assert.match(r.stdout, /^not moved: TEAM-12 \(PR #51\): .*socket hang up/m);
  assert.match(r.stdout, /^written: moved TEAM-10 to In Review$/m);
  assert.match(r.stdout, /^to finish: jac sync-reviews --apply$/m);

  const again = await env.jac(['sync-reviews', '--apply']);
  assert.equal(statusOf(env, 'TEAM-12'), 'In Review');
  assert.match(again.stdout, /^PR #51: moved TEAM-12 to In Review;/m);
  assert.doesNotMatch(again.stdout, /TEAM-10 to In Review/);
});

test('--apply decides from a fresh board: an item moved since the cached read is not moved again', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41()]) });
  assert.equal((await env.jac(['sync-reviews'])).code, 0); // caches the board: TEAM-10 In Progress
  env.state.issueByKey('TEAM-10').status = 'In Review'; // a teammate's `jac link` since
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
});

test('--dry-run sends nothing', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41()]) });
  const r = await env.jac(['sync-reviews', '--apply', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-10\/transitions/);
  assert.equal(writes(env).length, 0);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Progress');
});

// ---- the code host unavailable --------------------------------------------------

test('an unavailable code host: exit 1, one line, nothing written', async () => {
  for (const codeHost of [fakeHost([pr41()], { unavailable: 'gh is not installed' }), fakeHost([pr41()], { hang: true })]) {
    const env = epicEnv({ codeHost });
    const r = await env.jac(['sync-reviews', '--apply']);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^error: pull requests unavailable: gh (is not installed|timed out); nothing was synced\n$/);
    assert.equal(writes(env).length, 0);
  }
});

test('one project of several failing: the readable one is synced, one line names the failed one', async () => {
  const codeHost = fakeHost([pr41(), cr({ project: 'other/lib', id: 7, title: 'TEAM-12 lib', reviewers: requested('jo-l') })]);
  const inner = codeHost.listOpen;
  codeHost.listOpen = async (p, o) => {
    if (p === 'other/lib') throw new JacError('pull requests in other/lib could not be read: HTTP 404');
    return inner(p, o);
  };
  const env = epicEnv({ codeHost, mutate: (seed, config) => { config.codeHost.projects = ['example/app', 'other/lib']; } });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(shortWrites(env), ['POST /issue/TEAM-10/transitions']);
  assert.equal(statusOf(env, 'TEAM-12'), 'In Progress');
  assert.equal(r.stdout.match(/unavailable/g).length, 1);
  assert.match(r.stdout, /^pull requests unavailable: other\/lib: .*HTTP 404$/m);

  // Every project failing (the host not gone) is the same as unavailable.
  const all = fakeHost([pr41()]);
  all.listOpen = async () => { throw new JacError('pull requests in example/app could not be read: HTTP 404'); };
  const none = epicEnv({ codeHost: all });
  const n = await none.jac(['sync-reviews', '--apply']);
  assert.equal(n.code, 1);
  assert.match(n.stderr, /HTTP 404; nothing was synced/);
  assert.equal(writes(none).length, 0);
});

// ---- GitLab: reviewer state is real only after a detail read ----------------------

const gl = (o) => cr({ provider: 'gitlab', host: 'gitlab.com', ...o });
function gitlabHost(list, detailOf) {
  const host = fakeHost(list, { provider: 'gitlab' });
  const inner = host.get;
  host.detailReads = [];
  host.get = async (p, id, o = {}) => {
    host.detailReads.push({ id, detail: Boolean(o.detail) });
    const found = await inner(p, id, o);
    return detailOf ? detailOf(found) : found;
  };
  return host;
}

test('gitlab: the detail read decides whether a review is requested', async () => {
  // The list says requested (always, on GitLab); the detail says jo-l approved.
  const approved = gitlabHost([gl({ id: 12, title: 'TEAM-10 form', reviewers: requested('jo-l') })],
    (c) => ({ ...c, reviewers: [{ login: 'jo-l', state: 'approved' }] }));
  const env = epicEnv({ codeHost: approved, remote: 'git@gitlab.com:example/app.git', mutate: (seed, config) => { config.codeHost.provider = 'gitlab'; } });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(approved.detailReads, [{ id: 12, detail: true }]);
  assert.equal(writes(env).length, 0);
  assert.match(r.stdout, /1 no review requested/);

  const pending = gitlabHost([gl({ id: 12, title: 'TEAM-10 form', reviewers: requested('jo-l') })]);
  const env2 = epicEnv({ codeHost: pending, remote: 'git@gitlab.com:example/app.git', mutate: (seed, config) => { config.codeHost.provider = 'gitlab'; } });
  const r2 = await env2.jac(['sync-reviews', '--apply']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.match(r2.stdout, /^MR !12: moved TEAM-10 to In Review; for the hand-off comment: jac link TEAM-10 12 --hand-to jo$/m);
});

test('gitlab: a detail read that fails is skipped with a warning; a host that goes away writes nothing', async () => {
  const list = [
    gl({ id: 12, title: 'TEAM-10 form', reviewers: requested('jo-l') }),
    gl({ id: 13, title: 'TEAM-12 tax', reviewers: requested('jo-l') }),
  ];
  const flaky = gitlabHost(list);
  const get = flaky.get;
  flaky.get = async (p, id, o) => {
    if (id === 13) throw new JacError('merge request !13 could not be read: HTTP 500');
    return get(p, id, o);
  };
  const env = epicEnv({ codeHost: flaky, remote: 'git@gitlab.com:example/app.git', mutate: (seed, config) => { config.codeHost.provider = 'gitlab'; } });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /could not read MR !13 in detail: .*HTTP 500; skipped/);
  assert.deepEqual(shortWrites(env), ['POST /issue/TEAM-10/transitions']);
  assert.equal(statusOf(env, 'TEAM-12'), 'In Progress');
  assert.match(r.stdout, /1 not read/);

  const gone = gitlabHost(list);
  const get2 = gone.get;
  gone.get = async (p, id, o) => {
    if (id === 13) throw Object.assign(new JacError('merge requests unavailable: glab timed out'), { code: 'ETIMEDOUT' });
    return get2(p, id, o);
  };
  const env2 = epicEnv({ codeHost: gone, remote: 'git@gitlab.com:example/app.git', mutate: (seed, config) => { config.codeHost.provider = 'gitlab'; } });
  const r2 = await env2.jac(['sync-reviews', '--apply']);
  assert.equal(r2.code, 1);
  assert.match(r2.stderr, /^error: merge requests unavailable: glab timed out; nothing was synced\n$/);
  assert.equal(writes(env2).length, 0);
});

test('github: no detail read is needed (the list carries review requests)', async () => {
  const host = fakeHost([pr41()]);
  const reads = [];
  const inner = host.get;
  host.get = async (...a) => { reads.push(a[1]); return inner(...a); };
  const env = epicEnv({ codeHost: host });
  assert.equal((await env.jac(['sync-reviews'])).code, 0);
  assert.deepEqual(reads, []);
});

// ---- fix round 1 ------------------------------------------------------------------

const changelogReads = (env, key) => env.calls.filter((c) => c.method === 'GET' && c.path.endsWith(`/issue/${key}/changelog`));
const statusMode = (seed, config) => {
  config.verify = { mode: 'status' };
  config.fields.reviewer = 'customfield_10030';
  seed.createmetaFields.Story.push('customfield_10030');
};
// PR #44 names TEAM-11: jo-l approved, alex-r is still requested (a second reviewer, a team, CODEOWNERS).
const pr44 = () => fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete', reviewers: [{ login: 'jo-l', state: 'approved' }, ...requested('alex-r')] })]);

test('a verifier\'s hand-back is not undone (status mode): the item left Verifying, so it is left for its owner', async () => {
  const env = epicEnv({ codeHost: pr44(), mutate: (seed, config) => { statusMode(seed, config); issue(seed, 'TEAM-11').status = 'Verifying'; } });
  const back = await env.jac(['done', 'TEAM-11', '--changes', 'the total is wrong']);
  assert.equal(back.code, 0, back.stderr);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  const before = writes(env).length;
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, before, 'nothing written');
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  assert.match(r.stdout, /^PR #44: TEAM-11 was handed back earlier \(it left Verifying\): left for its owner; to hand it over again: jac link TEAM-11 44 --hand-to alex$/m);
  assert.match(r.stdout, /1 handed back/);
});

test('a verifier\'s hand-back is not undone (step mode): the item left In Review, so it is left for its owner', async () => {
  const env = epicEnv({ codeHost: pr44() });
  const back = await env.jac(['done', 'TEAM-18', '--changes', 'rename the field']);
  assert.equal(back.code, 0, back.stderr);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  const before = writes(env).length;
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, before);
  assert.match(r.stdout, /^PR #44: TEAM-11 was handed back earlier \(it left In Review\): left for its owner;/m);
});

// The hand-back rule (final review A5): a move FROM an in-review or verifying
// status TO one that is not in-review, verifying or done. The to-side reads
// the configured stage, else the status category (new or indeterminate counts,
// done does not); a status the config does not know counts.
const reviewOn = (key) => fakeHost([cr({ id: 42, title: `${key} styles`, reviewers: requested('jo-l') })]);
const historyEnv = (changelog, mutateConfig = () => {}) => epicEnv({
  codeHost: reviewOn('TEAM-10'),
  mutate: (seed, config) => {
    issue(seed, 'TEAM-10').changelog = changelog.map(([from, to], i) => ({ from, to, created: `2026-11-1${i}T10:00:00.000Z` }));
    mutateConfig(config);
  },
});

test('a reopened item (In Review -> Done -> In Progress) was not handed back: it is placed again', async () => {
  const env = historyEnv([['In Progress', 'In Review'], ['In Review', 'Done'], ['Done', 'In Progress']]);
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /handed back/);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Review');
  // The same with Done mapped by category only.
  const byCategory = historyEnv([['In Review', 'Done'], ['Done', 'In Progress']], (config) => { delete config.statuses['10103'].stage; });
  assert.equal((await byCategory.jac(['sync-reviews', '--apply'])).code, 0);
  assert.equal(statusOf(byCategory, 'TEAM-10'), 'In Review');
});

test('a move from review to a status with no stage counts as handed back by its category, or when the config does not know it', async () => {
  // Parked (10199, indeterminate) with no stage in config.
  const noStage = historyEnv([['In Review', 'Parked'], ['Parked', 'In Progress']], (config) => { config.statuses['10199'] = { name: 'Parked', category: 'indeterminate' }; });
  const r = await noStage.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /TEAM-10 was handed back earlier \(it left In Review\)/);
  assert.equal(statusOf(noStage, 'TEAM-10'), 'In Progress');
  // Parked not in config at all: conservative, counts.
  const unknown = historyEnv([['In Review', 'Parked'], ['Parked', 'In Progress']]);
  assert.match((await unknown.jac(['sync-reviews', '--apply'])).stdout, /TEAM-10 was handed back earlier/);
  // Moving between review stages is not a hand-back.
  const between = historyEnv([['In Progress', 'In Review'], ['In Review', 'Verifying'], ['Verifying', 'Done'], ['Done', 'In Progress']]);
  assert.equal((await between.jac(['sync-reviews', '--apply'])).code, 0);
  assert.equal(statusOf(between, 'TEAM-10'), 'In Review');
});

test('an item never handed off is still moved; its history is read once', async () => {
  const env = epicEnv({
    codeHost: fakeHost([pr41(), cr({ id: 42, title: 'TEAM-10 styles', reviewers: requested('jo-l') })]),
    mutate: (seed) => { issue(seed, 'TEAM-10').changelog = [{ from: 'To Do', to: 'In Progress', created: '2026-11-18T10:00:00.000Z' }]; },
  });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Review');
  assert.equal(changelogReads(env, 'TEAM-10').length, 1);
  // Only candidates are read: TEAM-11 (in step) and the rest are not.
  assert.equal(env.calls.filter((c) => c.path.endsWith('/changelog')).length, 1);
});

test('a failed history read skips that item with a warning, never moves it', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41(), cr({ id: 51, title: 'TEAM-12 tax', reviewers: requested('jo-l') })]) });
  failOnce(env, (method, p) => method === 'GET' && p.endsWith('/issue/TEAM-10/changelog'));
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /could not read the status history of TEAM-10: socket hang up; skipped/);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Progress');
  assert.equal(statusOf(env, 'TEAM-12'), 'In Review');
  assert.match(r.stdout, /1 not read/);
});

test('an item in a status jac does not map, or flagged, is reported and not moved', async () => {
  const env = epicEnv({
    codeHost: fakeHost([
      cr({ id: 60, title: 'TEAM-22 index job', reviewers: requested('jo-l') }), // TEAM-22 is Parked (unmapped)
      cr({ id: 61, title: 'TEAM-17 receipt', reviewers: requested('jo-l') }), // TEAM-17 is flagged
    ]),
    mutate: (seed) => { issue(seed, 'TEAM-17').changelog = []; },
  });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stdout, /^PR #60: TEAM-22 is in Parked, a status jac does not map to a stage: not moved$/m);
  assert.match(r.stdout, /^PR #61: TEAM-17 is flagged \(blocked or held\): not moved$/m);
  assert.match(r.stdout, /1 unmapped status, 1 flagged/);
});

test('no code-host project: the unavailable line, not "checked 0"', async () => {
  const host = fakeHost([pr41()]);
  host.resolveProject = async () => { throw new Error('not a git repository'); }; // no origin remote
  const env = epicEnv({ remote: null, codeHost: host, mutate: (seed, config) => { config.codeHost.projects = []; delete config.codeHost.defaultProject; } });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^error: pull requests unavailable: no code-host project .*; nothing was synced\n$/);
  assert.doesNotMatch(r.stdout, /checked 0/);
});

test('gitlab: a change request merged or made a draft by the time of the detail read is not moved', async () => {
  for (const [change, why] of [[{ state: 'merged' }, /^MR !12 is merged now: skipped$/m], [{ draft: true }, /^MR !12 is a draft now: skipped \(use --include-drafts\)$/m]]) {
    const host = gitlabHost([gl({ id: 12, title: 'TEAM-10 form', reviewers: requested('jo-l') })], (c) => ({ ...c, ...change }));
    const env = epicEnv({ codeHost: host, remote: 'git@gitlab.com:example/app.git', mutate: (seed, config) => { config.codeHost.provider = 'gitlab'; } });
    const r = await env.jac(['sync-reviews', '--apply']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(writes(env).length, 0);
    assert.match(r.stdout, why);
  }
});

test('gitlab: reviewer states not read (the /reviewers call failed) means unread, never moved', async () => {
  const fake = fakeHost([gl({ id: 12, title: 'TEAM-10 form', reviewers: requested('jo-l') })], { provider: 'gitlab', reviewerStatesRead: false });
  const env = epicEnv({ codeHost: fake, remote: 'git@gitlab.com:example/app.git', mutate: (seed, config) => { config.codeHost.provider = 'gitlab'; } });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stderr, /could not read the reviewers' states of MR !12; skipped/);

  // The real adapter, with /reviewers failing.
  const { createGitlabHost } = require('../../lib/codehost/gitlab');
  const raw = {
    iid: 12, title: 'TEAM-10 form', description: '', author: { username: 'sam-o' }, source_branch: 'feat/x', target_branch: 'main',
    state: 'opened', draft: false, created_at: '2026-11-20T10:00:00.000Z', updated_at: '2026-11-23T09:00:00.000Z',
    labels: [], reviewers: [{ username: 'jo-l' }], detailed_merge_status: 'mergeable', changes_count: '1', head_pipeline: null,
  };
  const routes = {
    [`projects/example%2Fapp/merge_requests`]: JSON.stringify([raw]),
    [`projects/example%2Fapp/merge_requests/12`]: JSON.stringify(raw),
    [`projects/example%2Fapp/merge_requests/12/approvals`]: JSON.stringify({ approved: false, approvals_required: 0, approvals_left: 0, approved_by: [] }),
  };
  const exec = async (cmd, args) => {
    if (args[0] === 'auth') return '';
    const route = args[1].split('?')[0];
    if (!(route in routes)) throw Object.assign(new Error(`glab: 404 Not Found (${route})`), { code: 1 });
    return routes[route];
  };
  const real = createGitlabHost({ exec, host: 'gitlab.com', projectKey: 'TEAM' });
  const env2 = epicEnv({ codeHost: real, remote: 'git@gitlab.com:example/app.git', mutate: (seed, config) => { config.codeHost.provider = 'gitlab'; } });
  const r2 = await env2.jac(['sync-reviews', '--apply']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(writes(env2).length, 0);
  assert.match(r2.stderr, /could not read the reviewers' states of MR !12; skipped/);
  assert.equal(statusOf(env2, 'TEAM-10'), 'In Progress');
});

// ---- hand-back: changes requested on the code host ------------------------------
// TEAM-11 is In Review (Sam's), with the open Verify step TEAM-18. PR #44 names it.
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const changesBy = (...logins) => logins.map((login) => ({ login, state: 'changes_requested' }));
const pr44Changes = (o = {}) => cr({ id: 44, title: 'TEAM-11 address autocomplete', reviewers: changesBy('jo-l'), ...o });
// The name is a link, so the text read back shows the URL once.
const handBackText = /^@Sam Okafor Changes requested by Jo Lindqvist on PR #44 \(https:\/\/github\.com\/example\/app\/pull\/44\)$/;

test('without --apply an item in review whose pull request asks for changes needs a hand-back: the done command is printed', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44Changes()]) });
  const r = await env.jac(['sync-reviews']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stdout, /^PR #44 needs a hand-back: TEAM-11 is In Review and Jo Lindqvist requested changes; run: jac done TEAM-11 --changes 'see the review by Jo Lindqvist'$/m);
  assert.match(r.stdout, /^jac sync-reviews --apply moves TEAM-11 back to In Progress \(one comment each\)$/m);
  assert.match(r.stdout, /^checked 1 pull request: 1 to hand back$/m);
});

test('--apply hands back: the item moves with request-changes and one pointer comment mentions its owner', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44Changes()]) });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  assert.equal(env.state.issueByKey('TEAM-11').assignee, 'acc-sam', 'never reassigned');
  assert.equal(env.state.issueByKey('TEAM-18').status, 'To Do', 'the Verify step is left alone');
  // The move, then the comment as its own request, and no other write.
  assert.deepEqual(shortWrites(env), ['POST /issue/TEAM-11/transitions', 'POST /issue/TEAM-11/comment']);
  const [move, post] = writes(env);
  assert.deepEqual(move.body, { transition: { id: '23' } });
  assert.equal(env.state.issueByKey('TEAM-11').comments.length, 1);
  assert.match(commentTexts(env, 'TEAM-11')[0], handBackText);
  assert.match(JSON.stringify(post.body.body), /"type":"mention","attrs":\{"id":"acc-sam"/);
  assert.match(r.stdout, /^PR #44: moved TEAM-11 back to In Progress; told Sam Okafor that Jo Lindqvist requested changes$/m);
  assert.match(r.stdout, /^checked 1 pull request: 1 moved back$/m);

  // Idempotent: the item is no longer in review, so a second run writes nothing.
  const before = writes(env).length;
  const again = await env.jac(['sync-reviews', '--apply']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(writes(env).length, before);
  assert.equal(env.state.issueByKey('TEAM-11').comments.length, 1);
  assert.match(again.stdout, /1 no review requested/);
});

test('--apply hand-back: a comment that timed out may not have been posted, and says so', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44Changes()]) });
  const inner = env.deps.transport;
  env.deps.transport = {
    request: async (method, p, opts) => {
      if (method === 'POST' && p.endsWith('/issue/TEAM-11/comment')) {
        const err = new Error('timed out');
        err.outcomeUnknown = true;
        throw err;
      }
      return inner.request(method, p, opts);
    },
  };
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^PR #44: moved TEAM-11 back to In Progress; the comment for Sam Okafor may not have been posted \(timed out\): jac comment TEAM-11 /m);
  assert.match(r.stdout, /^outcome unknown: /m);
});

test('--apply hand-back: the move lands and the comment fails: said with the jac comment, exit 1; a later run neither moves nor counts it handed back', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44Changes()]) });
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-11/comment'));
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 1);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  assert.deepEqual(commentTexts(env, 'TEAM-11'), []);
  const command = "jac comment TEAM-11 --text '@sam Changes requested by Jo Lindqvist on [PR #44](https://github.com/example/app/pull/44)'";
  assert.match(r.stdout, new RegExp(`^PR #44: moved TEAM-11 back to In Progress; the comment for Sam Okafor was not posted \\(socket hang up\\): ${escape(command)}$`, 'm'));
  assert.match(r.stdout, /^written: moved TEAM-11 back to In Progress$/m);
  assert.deepEqual(r.stdout.split('\n').filter((l) => l.startsWith('to finish: ')), [`to finish: ${command}`]);

  // A later run: the item left review, so it is not moved again, and the
  // missing comment is not taken for a hand-back (it was never posted).
  const before = writes(env).length;
  const again = await env.jac(['sync-reviews', '--apply']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(writes(env).length, before);
  assert.doesNotMatch(again.stdout, /already handed back/);
  assert.deepEqual(commentTexts(env, 'TEAM-11'), []);

  // Posting the printed command records the hand-back.
  const argv = ['comment', 'TEAM-11', '--text', '@sam Changes requested by Jo Lindqvist on [PR #44](https://github.com/example/app/pull/44)'];
  assert.equal((await env.jac(argv)).code, 0);
  assert.match(commentTexts(env, 'TEAM-11')[0], handBackText);
});

test('an item moved back into review by hand while the same changes stand is not handed back twice', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44Changes()]) });
  assert.equal((await env.jac(['sync-reviews', '--apply'])).code, 0);
  // Sam drags it back to In Review without re-requesting the review.
  env.state.issueByKey('TEAM-11').status = 'In Review';
  const before = writes(env).length;
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, before, 'no move, no second comment');
  assert.equal(statusOf(env, 'TEAM-11'), 'In Review');
  assert.match(r.stdout, /^PR #44: TEAM-11 was already handed back for PR #44 and not handed over again since: not moved; to hand back by hand: jac done TEAM-11 --changes 'see the review by Jo Lindqvist'$/m);
  assert.match(r.stdout, /1 already handed back/);
});

test('after a hand-back, a re-requested review is handed over again with link, as documented', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44Changes()]) });
  assert.equal((await env.jac(['sync-reviews', '--apply'])).code, 0);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  // The author pushes fixes and re-requests jo-l: the code host says requested again.
  env.deps.codeHost = fakeHost([pr44Changes({ reviewers: requested('jo-l') })]);
  const before = writes(env).length;
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, before, 'a handed-back item is never re-placed by --apply');
  const printed = /to hand it over again: (jac link .*)$/m.exec(r.stdout)[1];
  assert.equal(printed, 'jac link TEAM-11 44 --hand-to jo');
  const link = await env.jac(printed.split(' ').slice(1));
  assert.equal(link.code, 0, link.stderr);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Review');
  const texts = commentTexts(env, 'TEAM-11');
  assert.equal(texts.length, 2);
  assert.match(texts[1], /^@Jo Lindqvist please review PR #44/);
});

test('approval writes nothing: an approved pull request with its item in review is in step', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete', reviewers: [{ login: 'jo-l', state: 'approved' }], approval: { approved: true, required: null, left: null } })]) });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Review');
  assert.match(r.stdout, /^checked 1 pull request: 1 in step$/m);
});

test('a reviewer who re-requested or approved after changes: only a standing changes-requested review hands back', async () => {
  // jo-l was re-requested (requested), kim approved: nobody's latest says changes.
  const env = epicEnv({ codeHost: fakeHost([pr44Changes({ reviewers: [...requested('jo-l'), { login: 'kim-d', state: 'approved' }] })]) });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stdout, /1 in step/);
  // Two reviewers asking for changes, one of them unknown to people: both named.
  const two = epicEnv({ codeHost: fakeHost([pr44Changes({ reviewers: [...changesBy('jo-l', 'kim-d'), { login: 'sam-o', state: 'approved' }] })]) });
  const t = await two.jac(['sync-reviews', '--apply']);
  assert.equal(t.code, 0, t.stderr);
  // kim-d is not a configured person: only the team reviewer is named.
  assert.match(commentTexts(two, 'TEAM-11')[0], /^@Sam Okafor Changes requested by Jo Lindqvist on PR #44 /);
});

test('a draft pull request never hands back, even with --include-drafts; a flagged item is reported, not moved', async () => {
  const draft = epicEnv({ codeHost: fakeHost([pr44Changes({ draft: true })]) });
  const d = await draft.jac(['sync-reviews', '--apply', '--include-drafts']);
  assert.equal(d.code, 0, d.stderr);
  assert.equal(writes(draft).length, 0);
  assert.doesNotMatch(d.stdout, /hand-back|moved back/);

  const flagged = epicEnv({ codeHost: fakeHost([pr44Changes()]), mutate: (seed) => { issue(seed, 'TEAM-11').flagged = true; } });
  const f = await flagged.jac(['sync-reviews', '--apply']);
  assert.equal(f.code, 0, f.stderr);
  assert.equal(writes(flagged).length, 0);
  assert.match(f.stdout, /^PR #44: TEAM-11 is flagged \(blocked or held\): not moved$/m);
});

test('two items named: reported, nothing handed back', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 9, title: 'TEAM-11 TEAM-12 shared fix', reviewers: changesBy('jo-l') })]) });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stdout, /PR #9 names TEAM-11 and TEAM-12/);
});

test('status mode: an item in Verifying is not handed back by a code review (only in-review is)', async () => {
  const env = epicEnv({
    codeHost: fakeHost([pr44Changes()]),
    mutate: (seed, config) => { statusMode(seed, config); issue(seed, 'TEAM-11').status = 'Verifying'; },
  });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stdout, /1 in step/);
});

test('gitlab: the detail read decides a hand-back; reviewer states not read never hand back; a merged MR is skipped', async () => {
  const gitlab = (seed, config) => { config.codeHost.provider = 'gitlab'; };
  const remote = 'git@gitlab.com:example/app.git';
  const listed = () => [gl({ id: 12, title: 'TEAM-11 address autocomplete', reviewers: requested('jo-l') })];
  const asked = gitlabHost(listed(), (c) => ({ ...c, reviewers: changesBy('jo-l') }));
  const env = epicEnv({ codeHost: asked, remote, mutate: gitlab });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(asked.detailReads, [{ id: 12, detail: true }]);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  assert.match(commentTexts(env, 'TEAM-11')[0], /^@Sam Okafor Changes requested by Jo Lindqvist on MR !12 /);

  const unread = fakeHost([gl({ id: 12, title: 'TEAM-11 address autocomplete', reviewers: changesBy('jo-l') })], { provider: 'gitlab', reviewerStatesRead: false });
  const env2 = epicEnv({ codeHost: unread, remote, mutate: gitlab });
  const r2 = await env2.jac(['sync-reviews', '--apply']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(writes(env2).length, 0);
  assert.match(r2.stderr, /could not read the reviewers' states of MR !12; skipped/);

  const merged = gitlabHost(listed(), (c) => ({ ...c, state: 'merged', reviewers: changesBy('jo-l') }));
  const env3 = epicEnv({ codeHost: merged, remote, mutate: gitlab });
  const r3 = await env3.jac(['sync-reviews', '--apply']);
  assert.equal(r3.code, 0, r3.stderr);
  assert.equal(writes(env3).length, 0);
  assert.match(r3.stdout, /^MR !12 is merged now: skipped$/m);
});

test('a hand-back and a hand-off in one run: every read first; one Jira refusal is reported, the other still moves, exit 1', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41(), pr44Changes()]) });
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-11/transitions'));
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 1);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Review');
  assert.equal(statusOf(env, 'TEAM-11'), 'In Review');
  assert.match(r.stdout, /^not moved: TEAM-11 \(PR #44\): .*socket hang up/m);
  assert.match(r.stdout, /^written: moved TEAM-10 to In Review$/m);
  assert.match(r.stdout, /^to finish: jac sync-reviews --apply$/m);
  // Every read (comments for the duplicate check, transitions) came before the first write.
  const isRead = (c) => c.method === 'GET' && /\/(comment|transitions|changelog)$/.test(c.path.split('?')[0]);
  const firstWrite = env.calls.findIndex((c) => c.method === 'POST' && c.path.endsWith('/transitions'));
  const lastRead = env.calls.map(isRead).lastIndexOf(true);
  assert.ok(firstWrite > 0 && lastRead >= 0, 'both reads and a write happened');
  assert.ok(lastRead < firstWrite, `read at ${lastRead} after the first write at ${firstWrite}`);
  // The re-run converges.
  const again = await env.jac(['sync-reviews', '--apply']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
});

// ---- fix round 1 -----------------------------------------------------------------

test('round two: after a hand-off with link, a new changes-requested review hands back again', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44Changes()]) });
  assert.equal((await env.jac(['sync-reviews', '--apply'])).code, 0);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  // The author re-requests jo-l and hands over again with link.
  env.deps.codeHost = fakeHost([pr44Changes({ reviewers: requested('jo-l') })]);
  assert.equal((await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo'])).code, 0);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Review');
  // jo-l asks for changes again.
  env.deps.codeHost = fakeHost([pr44Changes()]);
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  const texts = commentTexts(env, 'TEAM-11');
  assert.equal(texts.length, 3);
  assert.match(texts[2], handBackText);
  assert.match(r.stdout, /1 moved back/);
});

test('drag-back: another lead running --apply does not post a second hand-back', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44Changes()]) });
  assert.equal((await env.jac(['sync-reviews', '--apply'])).code, 0);
  env.state.issueByKey('TEAM-11').status = 'In Review';
  env.state.me = 'acc-sam'; // a different person runs it now
  const before = writes(env).length;
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, before);
  assert.match(r.stdout, /1 already handed back/);
});

test('the hand-back is matched by the change request URL, not its display name', async () => {
  // A hand-back posted from a checkout whose home is example/web names PR example/app#44.
  const seeded = (seed) => {
    issue(seed, 'TEAM-11').comments = [{ author: 'acc-jo', body: '@sam Changes requested by Jo Lindqvist on PR example/app#44 (https://github.com/example/app/pull/44)', created: '2026-11-22T10:00:00.000Z' }];
  };
  const env = epicEnv({ codeHost: fakeHost([pr44Changes()]), mutate: seeded });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stdout, /1 already handed back/);

  // From a checkout whose home project is example/web, a hand-back naming PR #44 still matches.
  const web = epicEnv({
    remote: 'git@github.com:example/web.git',
    codeHost: fakeHost([pr44Changes()], { project: 'example/web' }),
    mutate: (seed, config) => {
      config.codeHost.projects = ['example/app', 'example/web'];
      issue(seed, 'TEAM-11').comments = [{ author: 'acc-jo', body: '@sam Changes requested by Jo Lindqvist on PR #44 (https://github.com/example/app/pull/44)', created: '2026-11-22T10:00:00.000Z' }];
    },
  });
  const w = await web.jac(['sync-reviews', '--apply']);
  assert.equal(w.code, 0, w.stderr);
  assert.equal(writes(web).length, 0);
  assert.match(w.stdout, /PR example\/app#44: TEAM-11 was already handed back/);

  // Another pull request's URL (pull/4 is a prefix of pull/44) does not count.
  const other = epicEnv({
    codeHost: fakeHost([pr44Changes()]),
    mutate: (seed) => { issue(seed, 'TEAM-11').comments = [{ author: 'acc-jo', body: 'Changes requested by Jo Lindqvist on PR #4 (https://github.com/example/app/pull/4)', created: '2026-11-22T10:00:00.000Z' }]; },
  });
  assert.equal((await other.jac(['sync-reviews', '--apply'])).code, 0);
  assert.equal(statusOf(other, 'TEAM-11'), 'In Progress');
});

test('changes requested only by a login not in people is reported with the done command, never moved', async () => {
  const bot = epicEnv({ codeHost: fakeHost([pr44Changes({ reviewers: changesBy('lint-bot') })]) });
  const r = await bot.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(bot).length, 0);
  assert.equal(statusOf(bot, 'TEAM-11'), 'In Review');
  assert.match(r.stdout, /^PR #44 needs a hand-back: TEAM-11 is In Review and lint-bot \(not in people\) requested changes; not moved automatically \(only a configured person's review hands back\); run: jac done TEAM-11 --changes 'see the review by lint-bot'$/m);
  assert.match(r.stdout, /1 to hand back by hand/);

  // A configured reviewer still pending and a bot asking for changes: not moved.
  const pending = epicEnv({ codeHost: fakeHost([pr44Changes({ reviewers: [...requested('jo-l'), ...changesBy('lint-bot')] })]) });
  const p = await pending.jac(['sync-reviews', '--apply']);
  assert.equal(p.code, 0, p.stderr);
  assert.equal(writes(pending).length, 0);

  // A configured reviewer asking for changes while another configured one approved: moved.
  const team = epicEnv({ codeHost: fakeHost([pr44Changes({ reviewers: [...changesBy('jo-l'), { login: 'alex-r', state: 'approved' }] })]) });
  const t = await team.jac(['sync-reviews', '--apply']);
  assert.equal(t.code, 0, t.stderr);
  assert.equal(statusOf(team, 'TEAM-11'), 'In Progress');
});

test('an unassigned item is handed back with no mention, and the output says so', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44Changes()]), mutate: (seed) => { delete issue(seed, 'TEAM-11').assignee; } });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['Changes requested by Jo Lindqvist on PR #44 (https://github.com/example/app/pull/44)']);
  assert.match(r.stdout, /^PR #44: moved TEAM-11 back to In Progress; Jo Lindqvist requested changes \(no owner to mention\)$/m);
});

// ---- items with several requests: link --part and start --resume ----------------

const URL41 = 'https://github.com/example/app/pull/41';
const PART_NOTE = 'One part of the item: its status stays as it is.';
// A hand-off as link posts it and listComments reads it back (the name a link).
const handOff = (n, title, { part = false } = {}) => {
  const url = `https://github.com/example/app/pull/${n}`;
  return `@Jo Lindqvist please review PR #${n} (${url}): ${title} (${url})${part ? `. ${PART_NOTE}` : ''}`;
};
const seedComments = (key, ...texts) => (seed) => {
  issue(seed, key).comments = texts.map(([author, body], i) => ({ author, body, created: `2026-11-2${i}T10:00:00.000Z` }));
};
const commentReads = (env, key) => env.calls.filter((c) => c.method === 'GET' && c.path.split('?')[0].endsWith(`/issue/${key}/comment`));

test('a request handed over with link --part is reported as a part under review and never moved', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41()]) });
  assert.equal((await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--part'])).code, 0);
  const before = writes(env).length;
  const dry = await env.jac(['sync-reviews']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /^PR #41: one part of TEAM-10 under review \(handed over with --part\); it does not move TEAM-10$/m);
  assert.doesNotMatch(dry.stdout, /needs a hand-off|--apply moves/);
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, before, 'nothing written');
  assert.equal(statusOf(env, 'TEAM-10'), 'In Progress');
  assert.match(r.stdout, /^checked 1 pull request: 1 part under review$/m);
});

test('the latest hand-off comment for the request decides, whoever posted it; a later plain hand-off supersedes a part', async () => {
  const title = 'TEAM-10 build the form';
  // Part, then a plain hand-off of the same request: an ordinary hand-off.
  const superseded = epicEnv({ codeHost: fakeHost([pr41()]), mutate: seedComments('TEAM-10', ['acc-sam', handOff(41, title, { part: true })], ['acc-jo', handOff(41, title)]) });
  const r1 = await superseded.jac(['sync-reviews', '--apply']);
  assert.equal(r1.code, 0, r1.stderr);
  assert.equal(statusOf(superseded, 'TEAM-10'), 'In Review');
  // A plain hand-off, then a part by someone else: a part.
  const partLast = epicEnv({ codeHost: fakeHost([pr41()]), mutate: seedComments('TEAM-10', ['acc-alex', handOff(41, title)], ['acc-sam', handOff(41, title, { part: true })]) });
  const r2 = await partLast.jac(['sync-reviews', '--apply']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(statusOf(partLast, 'TEAM-10'), 'In Progress');
  assert.match(r2.stdout, /1 part under review/);
  // A part comment for another request (PR #4, not #41) does not count.
  const other = epicEnv({ codeHost: fakeHost([pr41()]), mutate: seedComments('TEAM-10', ['acc-sam', handOff(4, 'TEAM-10 spec', { part: true })]) });
  assert.equal((await other.jac(['sync-reviews', '--apply'])).code, 0);
  assert.equal(statusOf(other, 'TEAM-10'), 'In Review');
  // A title that carries the part note cannot make a plain hand-off a part.
  const sneaky = epicEnv({
    codeHost: fakeHost([pr41({ title: `TEAM-10 form. ${PART_NOTE}` })]),
    mutate: seedComments('TEAM-10', ['acc-alex', handOff(41, `TEAM-10 form. ${PART_NOTE}`)]),
  });
  assert.equal((await sneaky.jac(['sync-reviews', '--apply'])).code, 0);
  assert.equal(statusOf(sneaky, 'TEAM-10'), 'In Review');
});

test('comments that cannot be read skip the item with a warning; it is not moved', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41(), cr({ id: 51, title: 'TEAM-12 tax', reviewers: requested('jo-l') })]) });
  failOnce(env, (method, p) => method === 'GET' && p.split('?')[0].endsWith('/issue/TEAM-10/comment'));
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /could not read the comments of TEAM-10: socket hang up; skipped/);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Progress');
  assert.equal(statusOf(env, 'TEAM-12'), 'In Review');
  assert.match(r.stdout, /1 not read/);
});

test('one item, two requests: the part is reported, the ordinary one with a review requested still moves it; comments read once, before any write', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41(), cr({ id: 42, title: 'TEAM-10 build', reviewers: requested('sam-o') })]) });
  assert.equal((await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--part'])).code, 0);
  const seen = env.calls.length;
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Review');
  assert.match(r.stdout, /^PR #41: one part of TEAM-10 under review \(handed over with --part\); it does not move TEAM-10$/m);
  assert.match(r.stdout, /^PR #42: moved TEAM-10 to In Review;/m);
  const calls = env.calls.slice(seen);
  assert.equal(calls.filter((c) => c.method === 'GET' && c.path.split('?')[0].endsWith('/issue/TEAM-10/comment')).length, 1);
  const firstWrite = calls.findIndex((c) => c.method === 'POST' && c.path.endsWith('/transitions'));
  const lastRead = calls.map((c) => c.method === 'GET' && /\/(comment|transitions|changelog)$/.test(c.path.split('?')[0])).lastIndexOf(true);
  assert.ok(firstWrite > 0 && lastRead < firstWrite, `read at ${lastRead} after the first write at ${firstWrite}`);
});

test('a part asked for changes does not hand back an item in review: its own line names who asked; the comments are read once', async () => {
  const env = epicEnv({
    codeHost: fakeHost([pr44Changes()]),
    mutate: seedComments('TEAM-11', ['acc-sam', handOff(44, 'TEAM-11 address autocomplete', { part: true })]),
  });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Review');
  assert.match(r.stdout, /^PR #44: Jo Lindqvist requested changes on one part of TEAM-11 \(handed over with --part\); TEAM-11 stays in review: the owner works on PR #44 without moving it$/m);
  assert.match(r.stdout, /^checked 1 pull request: 1 part with changes requested$/m);
  assert.equal(commentReads(env, 'TEAM-11').length, 1);
  // Changes asked only by a login not in people: the same line, never `to hand back by hand`.
  const bot = epicEnv({
    codeHost: fakeHost([pr44Changes({ reviewers: changesBy('lint-bot') })]),
    mutate: seedComments('TEAM-11', ['acc-sam', handOff(44, 'TEAM-11 address autocomplete', { part: true })]),
  });
  const b = await bot.jac(['sync-reviews', '--apply']);
  assert.equal(b.code, 0, b.stderr);
  assert.equal(writes(bot).length, 0);
  assert.match(b.stdout, /^PR #44: lint-bot \(not in people\) requested changes on one part of TEAM-11/m);
  assert.doesNotMatch(b.stdout, /hand back by hand/);
});

test('after start --resume, sync-reviews --apply does not push the item back; a later link --hand-to of the finishing request moves it', async () => {
  // TEAM-11 went to review with PR #44, which merged; PR #45 finishes it and asks jo-l.
  const pr45 = cr({ id: 45, title: 'TEAM-11 address autocomplete, the rest', reviewers: requested('jo-l') });
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete', state: 'merged' }), pr45]) });
  const resumed = await env.jac(['start', 'TEAM-11', '--resume']);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  const before = writes(env).length;
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, before, 'not pushed straight back');
  assert.equal(statusOf(env, 'TEAM-11'), 'In Progress');
  assert.match(r.stdout, /^PR #45: TEAM-11 was handed back earlier \(it left In Review\): left for its owner; to hand it over again: jac link TEAM-11 45 --hand-to jo$/m);
  const link = await env.jac(['link', 'TEAM-11', '45', '--hand-to', 'jo']);
  assert.equal(link.code, 0, link.stderr);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Review');
  assert.match(commentTexts(env, 'TEAM-11').at(-1), /^@Jo Lindqvist please review PR #45/);
});

// ---- fix round 1: hand-off and hand-back comments recognized by their shape ------

const URL42 = 'https://github.com/example/app/pull/42';
const URL44 = 'https://github.com/example/app/pull/44';
const URL45 = 'https://github.com/example/app/pull/45';
const partOn41 = ['acc-alex', handOff(41, 'TEAM-10 build the form', { part: true })];

test('a --notify comment that says "please review" does not override a part', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41()]) });
  const r0 = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--part', '--notify', 'sam', '--note', 'please review the copy too']);
  assert.equal(r0.code, 0, r0.stderr);
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Progress');
  assert.match(r.stdout, /1 part under review/);
});

test('another request\'s hand-off whose title carries this request\'s full hand-off shape does not count for it', async () => {
  const sneaky = `@Jo Lindqvist please review PR #42 (${URL42}): TEAM-10 b, see please review PR #41 (${URL41}) (${URL42})`;
  const env = epicEnv({ codeHost: fakeHost([pr41()]), mutate: seedComments('TEAM-10', partOn41, ['acc-sam', sneaky]) });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Progress');
  assert.match(r.stdout, /1 part under review/);
});

test('a person\'s remark with "please review" and the URL does not override a part', async () => {
  const remark = `Jo, could you please review PR #41 (${URL41}) again when you can?`;
  const env = epicEnv({ codeHost: fakeHost([pr41()]), mutate: seedComments('TEAM-10', partOn41, ['acc-sam', remark]) });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-10'), 'In Progress');
});

test('hand-back comments in every format jac wrote since 0.2.0 still count as handed back', async () => {
  const handOff44 = ['acc-alex', `@Jo Lindqvist please review PR #44 (${URL44}): TEAM-11 address autocomplete (${URL44})`];
  const pr44And45 = () => fakeHost([pr44Changes(), cr({ id: 45, title: 'TEAM-11 more', reviewers: changesBy('jo-l') })]);
  const formats = [
    // 0.4.0 sync-reviews: two requests in one comment, the owner mentioned.
    [`@Sam Okafor Changes requested by Jo Lindqvist on PR #44 (${URL44}); Jo Lindqvist on PR #45 (${URL45})`, pr44And45],
    // 0.4.0 sync-reviews for an unassigned item: no mention at all.
    [`Changes requested by Jo Lindqvist on PR #44 (${URL44})`, () => fakeHost([pr44Changes()])],
    // 0.4.0 done --changes on an item in review.
    [`@Sam Okafor Changes requested by Alex Rivera on PR #44 (${URL44}): rename the field`, () => fakeHost([pr44Changes()])],
    // An owner not in people, by a display name with spaces and punctuation; a reviewer named the same way.
    [`Pat O'Quinn-Lee, Jr. Changes requested by Jo (QA) Lindqvist on PR #44 (${URL44})`, () => fakeHost([pr44Changes()]), (seed) => {
      seed.users.find((u) => u.accountId === 'acc-pat').displayName = "Pat O'Quinn-Lee, Jr.";
      issue(seed, 'TEAM-11').assignee = 'acc-pat';
    }],
  ];
  for (const [back, host, extra] of formats) {
    const env = epicEnv({
      codeHost: host(),
      mutate: (seed) => { seedComments('TEAM-11', handOff44, ['acc-jo', back])(seed); if (extra) extra(seed); },
    });
    const r = await env.jac(['sync-reviews', '--apply']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(writes(env).length, 0, back);
    assert.equal(statusOf(env, 'TEAM-11'), 'In Review', back);
    assert.match(r.stdout, /already handed back/, back);
    if (host === pr44And45) assert.match(r.stdout, /2 already handed back/);
  }
});

test('a hand-back is recognized whatever comes before "Changes requested by" on its first line, unless a link does', async () => {
  const handOff44 = ['acc-alex', `@Jo Lindqvist please review PR #44 (${URL44}): TEAM-11 address autocomplete (${URL44})`];
  // Accepting too much costs no move (the printed command), never a repeated one.
  const remark = ['acc-sam', `Heads up: Changes requested by Jo Lindqvist on PR #44 (${URL44}) is what the bot will say`];
  const env = epicEnv({ codeHost: fakeHost([pr44Changes()]), mutate: seedComments('TEAM-11', handOff44, remark) });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statusOf(env, 'TEAM-11'), 'In Review');
  assert.match(r.stdout, /1 already handed back/);
  // A link before the phrase (a hand-off whose title carries it) is not a hand-back.
  const titled = ['acc-alex', `@Jo Lindqvist please review PR #44 (${URL44}): TEAM-11 Changes requested by Jo on PR #44 (${URL44}) (${URL44})`];
  const env2 = epicEnv({ codeHost: fakeHost([pr44Changes()]), mutate: seedComments('TEAM-11', titled) });
  const r2 = await env2.jac(['sync-reviews', '--apply']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(statusOf(env2, 'TEAM-11'), 'In Progress');
  assert.match(r2.stdout, /1 moved back/);
});

test('two parts on one item are counted in the plural', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr41(), cr({ id: 42, title: 'TEAM-10 styles', reviewers: requested('jo-l') })]) });
  assert.equal((await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--part'])).code, 0);
  assert.equal((await env.jac(['link', 'TEAM-10', '42', '--hand-to', 'jo', '--part'])).code, 0);
  const r = await env.jac(['sync-reviews']);
  assert.match(r.stdout, /^checked 2 pull requests: 2 parts under review$/m);
});

// ---- fix round 2: hand-backs independent of names; hand-offs need `): ` -------

test('a hand-back to an owner not in people who was renamed or reassigned since, or by a reviewer whose name has a ";", is not repeated', async () => {
  const handOff44 = ['acc-alex', `@Jo Lindqvist please review PR #44 (${URL44}): TEAM-11 address autocomplete (${URL44})`];
  const backs = [
    // Pat's display name was "Pat Q" then; Pat is the owner now as "Pat Quinn".
    [`Pat Q Changes requested by Jo Lindqvist on PR #44 (${URL44})`, (seed) => { issue(seed, 'TEAM-11').assignee = 'acc-pat'; }],
    // Kim owned it then (not in people); Sam owns it now.
    [`Kim Doe Changes requested by Jo Lindqvist on PR #44 (${URL44})`, () => {}],
    // A reviewer whose display name has a semicolon, two requests in one comment.
    [`@Sam Okafor Changes requested by Jo; QA on PR #45 (${URL45}); Lee; Ops on PR #44 (${URL44})`, () => {}],
  ];
  for (const [back, extra] of backs) {
    const env = epicEnv({ codeHost: fakeHost([pr44Changes()]), mutate: (seed) => { seedComments('TEAM-11', handOff44, ['acc-jo', back])(seed); extra(seed); } });
    const r = await env.jac(['sync-reviews', '--apply']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(writes(env).length, 0, back);
    assert.match(r.stdout, /1 already handed back/, back);
  }
});

test('a hand-off needs "): " right after its URL: a remark or an unlinked label with a title\'s own link does not override a part', async () => {
  const sneaky = [
    ['acc-alex', `Alex Rivera please review PR #41 (${URL41}) again, thanks`],
    ['acc-sam', `@Jo Lindqvist please review PR other/x#7: (${URL41}): x (https://example.com/x/7)`],
  ];
  for (const remark of sneaky) {
    const env = epicEnv({ codeHost: fakeHost([pr41()]), mutate: seedComments('TEAM-10', partOn41, remark) });
    const r = await env.jac(['sync-reviews', '--apply']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(statusOf(env, 'TEAM-10'), 'In Progress', remark[1]);
  }
});
