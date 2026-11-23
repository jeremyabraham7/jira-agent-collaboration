'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeGh, board, descriptionText, reviewsFor } = require('./pr-helpers');

const pr = (number, extra) => ({
  number, title: `Change ${number}`, url: `https://github.com/example/app/pull/${number}`,
  author: { login: 'sam-o' }, headRefName: `branch-${number}`, isDraft: false, body: '', reviewRequests: [], ...extra,
});

const OPEN_PRS = [
  // Names Dev item TEAM-11: Jo gets a new Review; Alex already has TEAM-12 for PR 41.
  pr(41, { title: 'feat: TEAM-11 checkout form', reviewRequests: [{ login: 'jo-l' }, { login: 'alex-r' }, { login: 'stranger' }] }),
  // Names focus TEAM-4 in the branch: a Review under it, linked to nothing.
  pr(50, { title: 'docs: welcome copy', headRefName: 'feat/team-4-emails', author: { login: 'alex-r' }, reviewRequests: [{ login: 'sam-o' }] }),
  pr(51, { title: 'No key here', reviewRequests: [{ login: 'jo-l' }] }),
  pr(52, { title: 'TEAM-11 follow-up', author: { login: 'ghost' }, reviewRequests: [{ login: 'jo-l' }] }),
  pr(53, { title: 'TEAM-11 wip', isDraft: true, reviewRequests: [{ login: 'jo-l' }] }),
  pr(54, { title: 'TEAM-11 nobody asked' }),
];

test('sync-prs files Reviews owned by the PR author and skips unknown keys/authors', async () => {
  const env = board({ gh: fakeGh({ list: OPEN_PRS }) });
  const r = await env.jac(['sync-prs']);
  assert.equal(r.code, 0, r.stderr);

  const [jo] = reviewsFor(env, 'acc-jo');
  assert.equal(jo.summary, 'Review: review PR #41 — TEAM-11 checkout form');
  assert.equal(jo.parent, 'TEAM-3');
  assert.deepEqual(jo.watchers, ['acc-sam']);
  assert.match(descriptionText(env, jo.key), /^Asked by Sam Okafor, 2026-11-23\.\nWork item: TEAM-11\nPR: https:\/\/github\.com\/example\/app\/pull\/41$/m);
  const relates = env.state.linkTypes.find((t) => t.name === 'Relates');
  assert.ok(env.state.links.some((l) => l.typeId === relates.id && l.from === 'TEAM-11' && l.to === jo.key));

  const [sam] = reviewsFor(env, 'acc-sam');
  assert.equal(sam.summary, 'Review: review PR #50 — welcome copy');
  assert.equal(sam.parent, 'TEAM-4');
  assert.deepEqual(sam.watchers, ['acc-alex']);
  assert.ok(!descriptionText(env, sam.key).includes('Work item:'));
  assert.ok(!env.state.links.some((l) => l.to === sam.key || l.from === sam.key));

  // Nothing is transitioned, and no Review was filed for the skipped PRs.
  assert.ok(!env.calls.some((c) => c.method === 'POST' && c.path.endsWith('/transitions')));
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Progress');
  assert.equal(reviewsFor(env, 'acc-jo').length, 1);

  assert.equal(r.stdout, [
    // TEAM-12 predates jac and lacks the owner as watcher: the sync heals that.
    `#41: created ${jo.key} for Jo Lindqvist; TEAM-12 already open for Alex Rivera (healed: Sam Okafor watching); reviewer stranger not in people`,
    `#50: created ${sam.key} for Sam Okafor`,
    'skipped #51: no issue key for this project',
    'skipped #52: author ghost not in people',
    'skipped #53: draft (use --include-drafts)',
    '',
  ].join('\n'));

  // Idempotent: a second sync files nothing new.
  const again = await env.jac(['sync-prs']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, new RegExp(`^#41: ${jo.key} already open for Jo Lindqvist; TEAM-12 already open`, 'm'));
  assert.ok(!again.stdout.includes('healed'), 'nothing left to heal');
  assert.equal(reviewsFor(env, 'acc-jo').length, 1);
  assert.equal(reviewsFor(env, 'acc-sam').length, 1);

  const drafts = await env.jac(['sync-prs', '--include-drafts']);
  assert.match(drafts.stdout, /^#53: created TEAM-\d+ for Jo Lindqvist$/m);
});

test('sync-prs goes on when watchers cannot be listed or added (non-admin site)', async () => {
  const { JiraError } = require('../../lib/errors');
  const env = board({ gh: fakeGh({ list: OPEN_PRS.slice(0, 1) }) });
  const real = env.deps.transport;
  env.deps.transport = {
    request(method, route, opts) {
      if (route.endsWith('/watchers')) return Promise.reject(new JiraError(403, 'You do not have permission.'));
      return real.request(method, route, opts);
    },
  };
  const r = await env.jac(['sync-prs']);
  assert.equal(r.code, 0, r.stderr);
  // Jo's Review is created; Alex's existing TEAM-12 is reused although its watchers cannot be read.
  assert.match(r.stdout, /^#41: created TEAM-\d+ for Jo Lindqvist; TEAM-12 already open for Alex Rivera; reviewer stranger not in people$/m);
  assert.match(r.stderr, /could not add Sam Okafor as a watcher/);
  assert.equal(reviewsFor(env, 'acc-jo').length, 1);
});

test('sync-prs needs GitHub', async () => {
  const env = board({ gh: fakeGh({ prs: null }) });
  const r = await env.jac(['sync-prs']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /GitHub unavailable: gh is not installed/);
});
