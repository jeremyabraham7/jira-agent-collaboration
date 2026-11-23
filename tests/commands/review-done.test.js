'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PR41, fakeGh, board, failOnce, writes, commentTexts, issue } = require('./pr-helpers');

// TEAM-12 is Alex's Review of Sam's Dev item TEAM-11 (PR 41). This board's
// Sub-task workflow only reaches Done from In Progress, so the Review starts there.
const reviewing = (devStatus = 'In Review') => (seed) => {
  issue(seed, 'TEAM-12').status = 'In Progress';
  issue(seed, 'TEAM-11').status = devStatus;
};

test('done --approved comments on the Dev item and approves the Review', async () => {
  const env = board({ mutate: reviewing() });
  const r = await env.jac(['done', 'TEAM-12', '--note', 'looks good', '--approved']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['Approved by Alex Rivera: looks good — merge when checks are green. (TEAM-12)']);
  assert.equal(env.state.issueByKey('TEAM-12').status, 'Done');
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Review');
  assert.match(r.stdout, /^approved TEAM-12 \(PR #41\)$/m);
  assert.match(r.stdout, /^notified: Sam Okafor$/m);
});

test('done --changes moves the Dev item back and closes the Review', async () => {
  const env = board({ mutate: reviewing() });
  const r = await env.jac(['done', 'TEAM-12', '--note', 'rename the field', '--changes']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['Changes requested by Alex Rivera: rename the field (TEAM-12)']);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Progress');
  assert.equal(env.state.issueByKey('TEAM-11').assignee, 'acc-sam');
  assert.equal(env.state.issueByKey('TEAM-12').status, 'Done');
  assert.match(r.stdout, /^changes requested on TEAM-11; closed TEAM-12$/m);
  assert.match(r.stdout, /^notified: Sam Okafor$/m);
});

test('done on a review requires exactly one of --approved/--changes', async () => {
  const env = board({ mutate: reviewing() });
  for (const extra of [[], ['--approved', '--changes']]) {
    const r = await env.jac(['done', 'TEAM-12', '--note', 'x', ...extra]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /a Review item closes with exactly one of --approved or --changes/);
  }
  assert.deepEqual(writes(env), []);
});

test('done --changes writes nothing when request-changes is unavailable', async () => {
  // Review Focus 3: the Dev item is still In Progress, which has no "Back to work".
  const env = board({ mutate: reviewing('In Progress') });
  const r = await env.jac(['done', 'TEAM-12', '--note', 'rename it', '--changes']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"request-changes" is not available on TEAM-11 from "In Progress"/);
  assert.deepEqual(writes(env), []);
});

test('done --approved writes nothing when the Review cannot be approved or closed', async () => {
  const env = board(); // TEAM-12 is To Do: neither "Done" transition is offered.
  const r = await env.jac(['done', 'TEAM-12', '--note', 'ok', '--approved']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /is not available on TEAM-12 from "To Do"/);
  assert.deepEqual(writes(env), []);
});

test('done --changes that fails partway prints what was written and the step left', async () => {
  const env = board({ mutate: reviewing() });
  failOnce(env, (method, path) => method === 'POST' && path.endsWith('/issue/TEAM-12/transitions'));
  const r = await env.jac(['done', 'TEAM-12', '--note', 'rename the field', '--changes']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: commented on TEAM-11; TEAM-11 → In Progress$/m);
  assert.match(r.stdout, /^to finish: move TEAM-12 to Done in Jira \(transition "Done"\)$/m);
  assert.match(r.stderr, /error: stopped partway: socket hang up/);
  assert.equal(env.state.issueByKey('TEAM-12').status, 'In Progress');
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Progress');
});

test('done on a review whose PR is merged only closes the Review', async () => {
  const env = board({ gh: fakeGh({ prs: [{ ...PR41, state: 'MERGED' }] }), mutate: reviewing('In Progress') });
  // No verdict flag needed once the PR is merged.
  const r = await env.jac(['done', 'TEAM-12', '--note', 'merged before I got to it']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-12').status, 'Done');
  assert.deepEqual(commentTexts(env, 'TEAM-12'), ['merged before I got to it']);
  assert.deepEqual(commentTexts(env, 'TEAM-11'), []);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Progress');
  assert.match(r.stdout, /^closed TEAM-12: PR #41 is merged$/m);
});

test('done on a review treats the PR as open when GitHub is unavailable, and finds the Dev item by link', async () => {
  const env = board({
    gh: fakeGh({ prs: null }),
    mutate: (seed) => {
      reviewing()(seed);
      issue(seed, 'TEAM-12').description = 'PR: https://github.com/example/app/pull/41\n\nReview the form PR.';
    },
  });
  const r = await env.jac(['done', 'TEAM-12', '--note', 'ship it', '--approved']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /GitHub unavailable \(gh is not installed\): treating PR #41 as open/);
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['Approved by Alex Rivera: ship it — merge when checks are green. (TEAM-12)']);
});

// sync-prs files a Review under the focus (no Dev item, no link) when the PR names only the focus key.
const focusPlaced = (seed) => {
  reviewing()(seed);
  issue(seed, 'TEAM-11').links = [];
  issue(seed, 'TEAM-12').description = 'Asked by Sam Okafor, 2026-11-20.\nPR: https://github.com/example/app/pull/41\n\nReview the form PR.';
};

test('done --approved on a focus-placed Review comments the verdict on the focus with an @mention', async () => {
  const env = board({ mutate: focusPlaced });
  const r = await env.jac(['done', 'TEAM-12', '--note', 'looks good', '--approved']);
  assert.equal(r.code, 0, r.stderr);
  const [comment] = env.state.issueByKey('TEAM-3').comments.slice(-1);
  assert.deepEqual(commentTexts(env, 'TEAM-3').slice(-1), ['@Sam Okafor Approved by Alex Rivera: looks good — merge when checks are green. (TEAM-12)']);
  assert.match(JSON.stringify(comment.body), /"type":"mention".*acc-sam/);
  assert.equal(env.state.issueByKey('TEAM-12').status, 'Done');
  assert.match(r.stdout, /^approved TEAM-12 \(PR #41\)$/m);
  assert.match(r.stdout, /^notified: Sam Okafor$/m);
});

test('done --changes on a focus-placed Review comments on the focus and closes the Review', async () => {
  const env = board({ mutate: focusPlaced });
  const r = await env.jac(['done', 'TEAM-12', '--note', 'rename the field', '--changes']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-3').slice(-1), ['@Sam Okafor Changes requested by Alex Rivera: rename the field (TEAM-12)']);
  assert.equal(env.state.issueByKey('TEAM-12').status, 'Done');
  assert.match(r.stdout, /^changes requested on TEAM-3; closed TEAM-12$/m);
});

test('done on a Dev item with an open Review is refused unless --force', async () => {
  const env = board();
  const refused = await env.jac(['done', 'TEAM-11', '--note', 'merged #41']);
  assert.equal(refused.code, 3);
  assert.match(refused.stderr, /refused: open review TEAM-12 on this item \(override: --force\)/);
  assert.deepEqual(writes(env), []);

  const forced = await env.jac(['done', 'TEAM-11', '--note', 'merged #41', '--force']);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'Done');
});
