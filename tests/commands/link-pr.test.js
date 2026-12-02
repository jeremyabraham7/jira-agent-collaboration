'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PR41, fakeGh, board, failOnce, writes, commentTexts, descriptionText, issue, reviewsFor } = require('./pr-helpers');
const { reviewItemName, parseReviewName, PURPOSE } = require('../../lib/commands/link-pr');
const { rereadLines } = require('../../lib/reread');
const { createContext } = require('../../lib/cli/context');

const asSam = (seed) => { seed.me = 'acc-sam'; };
const HANDED = 'PR #41 (https://github.com/example/app/pull/41): feat(checkout): build the form — handed to Jo Lindqvist for a review.';

test('reviewItemName strips the conventional prefix; parseReviewName reads it back', () => {
  const name = reviewItemName('ux-check', { number: 41, title: 'feat(checkout)!: build the form' });
  assert.equal(name, 'Review: UX check PR #41 — build the form');
  assert.equal(reviewItemName('review', { number: 7, title: 'fix: rounding' }), 'Review: review PR #7 — rounding');
  assert.equal(reviewItemName('merge', { number: 8, title: 'Plain title' }), 'Review: merge PR #8 — Plain title');
  assert.deepEqual(parseReviewName(name), { purpose: 'ux-check', number: 41 });
  assert.deepEqual(parseReviewName('Review: verify PR #12 — x'), { purpose: 'verify', number: 12 });
  assert.equal(parseReviewName('Review: Build checkout form'), null);
  assert.deepEqual(PURPOSE, { review: 'review', 'ux-check': 'UX check', verify: 'verify', merge: 'merge' });
});

test('hand-to creates a linked Review for the reviewer and keeps the Dev item with its owner', async () => {
  const env = board({ mutate: asSam });
  const r = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11', '--hand-to', 'jo']);
  assert.equal(r.code, 0, r.stderr);

  const dev = env.state.issueByKey('TEAM-11');
  assert.equal(dev.status, 'In Review');
  assert.equal(dev.assignee, 'acc-sam');
  assert.deepEqual(commentTexts(env, 'TEAM-11'), [HANDED]);
  assert.equal(commentTexts(env, 'TEAM-3').at(-1), HANDED);

  const [review] = reviewsFor(env, 'acc-jo');
  assert.ok(review, 'a Review item for Jo');
  assert.equal(review.summary, 'Review: review PR #41 — build the form');
  assert.equal(review.parent, 'TEAM-3');
  assert.equal(review.duedate, '2026-11-24');
  assert.deepEqual(review.labels, ['kind-review']);
  assert.deepEqual(review.watchers, ['acc-sam']);
  assert.equal(descriptionText(env, review.key), [
    'Asked by Sam Okafor, 2026-11-23.',
    'Work item: TEAM-11',
    'PR: https://github.com/example/app/pull/41',
    '',
    'build the form.',
    `Needed: a review. Approve it with jac done ${review.key} --approved, or --changes with what to change.`,
  ].join('\n'));
  const relates = env.state.linkTypes.find((t) => t.name === 'Relates');
  assert.ok(env.state.links.some((l) => l.typeId === relates.id && l.from === 'TEAM-11' && l.to === review.key));

  assert.match(r.stdout, new RegExp(`created ${review.key} Review: review PR #41 — build the form for Jo Lindqvist`));
  assert.match(r.stdout, /^Comments since your last read:$/m);
  assert.match(r.stdout, /^Task read through: 2026-11-23T12:00:00\.000Z$/m);
});

test('hand-to is idempotent: second run comments "Asked again"', async () => {
  const env = board({ mutate: asSam });
  const argv = ['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11', '--hand-to', 'jo'];
  assert.equal((await env.jac(argv)).code, 0);
  const second = await env.jac(argv);
  assert.equal(second.code, 0, second.stderr);
  const reviews = reviewsFor(env, 'acc-jo');
  assert.equal(reviews.length, 1);
  assert.deepEqual(commentTexts(env, reviews[0].key), ['Asked again by Sam Okafor, 2026-11-23']);
  assert.match(second.stdout, new RegExp(`asked again on ${reviews[0].key}`));
  // Already in review: not transitioned a second time.
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Review');

  // An existing Review named by its PR: line (TEAM-12, Alex, PR 41) is reused too.
  const alex = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11', '--hand-to', 'alex']);
  assert.equal(alex.code, 0, alex.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-12'), ['Asked again by Sam Okafor, 2026-11-23']);
  assert.equal(reviewsFor(env, 'acc-alex').length, 2); // TEAM-12 and TEAM-22, nothing new
});

test('hand-to that fails partway prints what was written and the command to finish; the re-run heals', async () => {
  const env = board({ mutate: asSam });
  failOnce(env, (method, path) => method === 'POST' && path.endsWith('/issueLink'));
  const argv = ['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11', '--hand-to', 'jo'];
  const broken = await env.jac(argv);
  assert.equal(broken.code, 1);
  const [review] = reviewsFor(env, 'acc-jo');
  assert.ok(review, 'the Review was created before the failure');
  assert.match(broken.stdout, new RegExp(`^written: commented on TEAM-11; commented on TEAM-3; TEAM-11 → In Review; created ${review.key}; set ${review.key} description$`, 'm'));
  assert.match(broken.stdout, /^to finish: jac link-pr TEAM-3 --pr 41 --item TEAM-11 --hand-to jo --for review$/m);
  assert.match(broken.stderr, /error: stopped partway: socket hang up/);
  const relates = env.state.linkTypes.find((t) => t.name === 'Relates');
  const linked = () => env.state.links.some((l) => l.typeId === relates.id && l.from === 'TEAM-11' && l.to === review.key);
  assert.equal(linked(), false);
  assert.deepEqual(env.state.issueByKey(review.key).watchers, []);

  const again = await env.jac(argv);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(reviewsFor(env, 'acc-jo').length, 1);
  assert.ok(linked(), 'the re-run adds the missing link');
  assert.deepEqual(env.state.issueByKey(review.key).watchers, ['acc-sam']);
  assert.match(again.stdout, new RegExp(`^asked again on ${review.key} .*; healed: linked to TEAM-11, Sam Okafor watching$`, 'm'));
});

test('hand-to writes nothing when submit-review is unavailable', async () => {
  // Review Focus 3: To Do has no "Request review" transition on this board.
  const env = board({ mutate: (seed) => { asSam(seed); issue(seed, 'TEAM-11').status = 'To Do'; } });
  const r = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11', '--hand-to', 'jo']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"submit-review" is not available on TEAM-11 from "To Do"/);
  assert.deepEqual(writes(env), []);
  assert.ok(!r.stdout.includes('Comments since your last read'));
});

test('hand-to validates its flags and warns about draft PRs', async () => {
  const env = board({ gh: fakeGh({ prs: [{ ...PR41, isDraft: true }] }), mutate: asSam });
  const noItem = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--hand-to', 'jo']);
  assert.equal(noItem.code, 1);
  assert.match(noItem.stderr, /--hand-to needs --item/);
  assert.match(noItem.stderr, /hint: usage: jac link-pr/);
  const both = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11', '--hand-to', 'jo', '--self-review', '--note', 'x']);
  assert.equal(both.code, 1);
  assert.match(both.stderr, /only one of --hand-to, --self-review, --reviewed/);
  const badFor = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11', '--hand-to', 'jo', '--for', 'vibes']);
  assert.match(badFor.stderr, /--for must be one of review, ux-check, verify, merge/);
  assert.deepEqual(writes(env), []);

  const verify = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11', '--hand-to', 'jo', '--for', 'verify', '--env', 'staging']);
  assert.equal(verify.code, 0, verify.stderr);
  assert.match(verify.stdout, /draft PR — asks usually start when it is marked ready/);
  const [review] = reviewsFor(env, 'acc-jo');
  assert.equal(review.summary, 'Review: verify PR #41 — build the form');
  assert.match(descriptionText(env, review.key), /^Needed: verify it on staging and report back here\.$/m);
  assert.match(commentTexts(env, 'TEAM-11')[0], /handed to Jo Lindqvist for a verify\.$/);
});

test('self-review and reviewed record comments, no Review item', async () => {
  const env = board();
  const before = env.state.issues.size;
  const self = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11', '--self-review', '--note', 'small fix']);
  assert.equal(self.code, 0, self.stderr);
  const selfText = 'Self-reviewed by Alex Rivera, 2026-11-23: PR #41 (https://github.com/example/app/pull/41) — small fix';
  assert.equal(commentTexts(env, 'TEAM-11').at(-1), selfText);
  assert.equal(commentTexts(env, 'TEAM-3').at(-1), selfText);
  assert.match(self.stdout, /^close it at merge: jac done TEAM-11 --note "merged"$/m);

  const reviewed = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11', '--reviewed', 'pr-review', '--note', 'two fixes']);
  assert.equal(reviewed.code, 0, reviewed.stderr);
  assert.equal(commentTexts(env, 'TEAM-11').at(-1), 'Reviewed with pr-review by Alex Rivera, 2026-11-23: PR #41 (https://github.com/example/app/pull/41) — two fixes');
  assert.equal(env.state.issues.size, before);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Progress');

  const bad = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--reviewed', 'eyeballs', '--note', 'x']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--reviewed must be pr-review or superpowers/);
  const noNote = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--self-review']);
  assert.equal(noNote.code, 1);
  assert.match(noNote.stderr, /--note is required/);
});

test('plain link-pr comments the PR on the focus and item', async () => {
  const env = board();
  const r = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11']);
  assert.equal(r.code, 0, r.stderr);
  const text = 'PR #41 (https://github.com/example/app/pull/41): feat(checkout): build the form';
  assert.deepEqual(commentTexts(env, 'TEAM-11'), [text]);
  assert.equal(commentTexts(env, 'TEAM-3').at(-1), text);
  const other = await env.jac(['link-pr', 'TEAM-4', '--pr', '41', '--item', 'TEAM-11']);
  assert.equal(other.code, 1);
  assert.match(other.stderr, /TEAM-11 is not under TEAM-4/);
});

test('re-read lists others\' comments since my last and prints Task read through', async () => {
  const pr = { ...PR41, body: 'Closes TEAM-11\n\nTask read through: 2026-11-20T00:00:00Z' };
  const env = board({
    gh: fakeGh({ prs: [pr] }),
    mutate: (seed) => {
      // TEAM-3: Alex last spoke 2026-11-22T10:00, so only the newer comment by Sam counts.
      issue(seed, 'TEAM-3').comments.push({ author: 'acc-sam', body: 'Use the new tax table.', created: '2026-11-23T09:00:00.000Z' });
      // TEAM-11: Alex never commented, so the PR body's read-through time is the cutoff.
      issue(seed, 'TEAM-11').comments.push(
        { author: 'acc-sam', body: 'Old note.', created: '2026-11-19T10:00:00.000Z' },
        { author: 'acc-pat', body: 'Label the button "Pay".', created: '2026-11-21T10:00:00.000Z' },
      );
    },
  });
  const r = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11']);
  assert.equal(r.code, 0, r.stderr);
  const tail = r.stdout.slice(r.stdout.indexOf('Comments since your last read:'));
  assert.equal(tail, [
    'Comments since your last read:',
    '  TEAM-11 2026-11-21 10:00 UTC Pat Quinn: Label the button "Pay".',
    '  TEAM-3 2026-11-23 09:00 UTC Sam Okafor: Use the new tax table.',
    'Task read through: 2026-11-23T12:00:00.000Z',
    '',
  ].join('\n'));
});

test('rereadLines falls back to the last 7 days and says when there is nothing new', async () => {
  const env = board({
    mutate: (seed) => {
      issue(seed, 'TEAM-9').comments.push(
        { author: 'acc-sam', body: 'Too old.', created: '2026-11-15T10:00:00.000Z' },
        { author: 'acc-sam', body: 'Legal replied.', created: '2026-11-17T10:00:00.000Z' },
      );
    },
  });
  const ctx = await createContext(env.deps, {});
  assert.deepEqual(await rereadLines(ctx, ['TEAM-9']), [
    'Comments since your last read:',
    '  TEAM-9 2026-11-17 10:00 UTC Sam Okafor: Legal replied.',
    'Task read through: 2026-11-23T12:00:00.000Z',
  ]);
  assert.deepEqual(await rereadLines(ctx, ['TEAM-13'], { since: '2026-11-01T00:00:00Z' }), [
    'Comments since your last read:',
    '  none',
    'Task read through: 2026-11-23T12:00:00.000Z',
  ]);
});

test('re-read cutoff is the later of my last comment and the recorded read time', async () => {
  const pr = { ...PR41, body: 'Closes TEAM-11\n\nTask read through: 2026-11-21T12:00:00.000Z' };
  const env = board({
    gh: fakeGh({ prs: [pr] }),
    mutate: (seed) => {
      issue(seed, 'TEAM-11').comments.push(
        { author: 'acc-alex', body: 'Looking at it.', created: '2026-11-20T10:00:00.000Z' },
        { author: 'acc-sam', body: 'First ask.', created: '2026-11-21T10:00:00.000Z' },
        { author: 'acc-sam', body: 'Second ask.', created: '2026-11-22T10:00:00.000Z' },
      );
    },
  });
  const r = await env.jac(['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11']);
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.split('\n').filter((l) => l.includes('TEAM-11 2026-'));
  assert.deepEqual(lines, ['  TEAM-11 2026-11-22 10:00 UTC Sam Okafor: Second ask.']);
});
