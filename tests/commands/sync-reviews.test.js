'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { epicEnv, cr, fakeHost, writes, failOnce } = require('../helpers');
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
