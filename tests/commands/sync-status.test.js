'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeGh, board, issue } = require('./pr-helpers');
const { deriveStage, prsForFocus } = require('../../lib/commands/sync-status');

const dev = (open, assignee = { accountId: 'acc-sam' }) => ({ kind: 'dev', open, assignee, name: 'build it', key: 'TEAM-90' });
const focus = (stage, items) => ({ key: 'TEAM-80', stage, items });
const reviewOpen = { kind: 'review', open: true, assignee: null, name: 'Review: x', key: 'TEAM-91' };
const pr = { number: 1, title: 'TEAM-80 work', state: 'OPEN' };

test('deriveStage rules incl. PR does not pull a focus out of testing', () => {
  assert.equal(deriveStage(focus('backlog', [dev(true)])), 'developing');
  assert.equal(deriveStage(focus('backlog', [dev(true, null)])), null, 'an unassigned Dev item is not work in progress');
  assert.equal(deriveStage(focus('backlog', []), [pr]), 'developing');
  assert.equal(deriveStage(focus('testing', []), [pr]), 'testing', 'a PR alone never moves a focus out of testing');
  assert.equal(deriveStage(focus('testing', [dev(true)]), [pr]), 'developing', 'an open assigned Dev item does');
  assert.equal(deriveStage(focus('developing', [dev(false), reviewOpen])), 'testing');
  assert.equal(deriveStage(focus('developing', [dev(false), { kind: 'need', open: true, name: 'QA sign-off', key: 'TEAM-92' }])), 'testing');
  assert.equal(deriveStage(focus('developing', [dev(false), { kind: 'need', open: false, name: 'QA sign-off', key: 'TEAM-92' }])), null, 'a closed check does not count');
  assert.equal(deriveStage(focus('developing', [dev(true), dev(false), reviewOpen])), 'developing', 'testing needs every Dev item done');
  assert.equal(deriveStage(focus('developing', [reviewOpen])), null, 'testing needs at least one Dev item');
  assert.equal(deriveStage(focus('done', [dev(true)]), [pr]), null, 'never out of done');
  assert.equal(deriveStage(focus('backlog', [])), null);
});

test('prsForFocus matches open PRs naming the focus or one of its items', () => {
  const f = focus('developing', [dev(true)]);
  const prs = [
    { number: 1, title: 'TEAM-90 fix', state: 'OPEN' },
    { number: 2, title: 'TEAM-80: focus', state: 'OPEN' },
    { number: 3, title: 'TEAM-90 merged', state: 'MERGED', mergedAt: '2026-11-20T00:00:00Z' },
    { number: 4, title: 'TEAM-5 other', state: 'OPEN' },
  ];
  assert.deepEqual(prsForFocus(f, prs, 'TEAM').map((p) => p.number), [1, 2]);
});

// TEAM-3 moves to testing: every Dev item done and TEAM-12 (a Review) still open.
const toTesting = (seed) => {
  for (const key of ['TEAM-11', 'TEAM-15']) issue(seed, key).status = 'Done';
};

test('sync-status transitions mismatched focuses and reports unavailable transitions', async () => {
  const env = board({ gh: fakeGh({ list: [] }), mutate: toTesting });
  const r = await env.jac(['sync-status']);
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  // TEAM-3 -> testing (submit-review), TEAM-4 -> developing (start); TEAM-5's In Review has no Start.
  assert.ok(lines.includes('TEAM-3: In Progress → In Review'), r.stdout);
  assert.ok(lines.includes('TEAM-4: To Do → In Progress'), r.stdout);
  assert.ok(lines.some((l) => /^TEAM-5: cannot move to developing: "start" is not available on TEAM-5 from "In Review"/.test(l)), r.stdout);
  assert.equal(lines.some((l) => l.startsWith('TEAM-6')), false, 'TEAM-6 already matches');
  assert.equal(env.state.issueByKey('TEAM-3').status, 'In Review');
  assert.equal(env.state.issueByKey('TEAM-4').status, 'In Progress');
  assert.equal(env.state.issueByKey('TEAM-5').status, 'In Review');
  const again = await env.jac(['sync-status']);
  // TEAM-4 now matches. (This board's "Request review" lands in In Review, not a testing column, so TEAM-3 keeps asking.)
  assert.doesNotMatch(again.stdout, /TEAM-4:/);
});

test('sync-status skips a target stage whose action is not configured', async () => {
  const env = board({ gh: fakeGh({ list: [] }), mutate: toTesting });
  const file = path.join(env.cwd, '.jira-agent.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete cfg.actions.focus['submit-review'];
  fs.writeFileSync(file, JSON.stringify(cfg));
  const r = await env.jac(['sync-status']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^TEAM-3: skipped moving to testing: actions\.focus\.submit-review is not set in \.jira-agent\.json$/m);
  assert.equal(env.state.issueByKey('TEAM-3').status, 'In Progress');
});

test('sync-status never touches done focuses', async () => {
  const env = board({ gh: fakeGh({ list: [{ number: 7, title: 'TEAM-4 emails', state: 'OPEN' }] }), mutate: (seed) => { issue(seed, 'TEAM-4').status = 'Done'; } });
  const r = await env.jac(['sync-status']);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /TEAM-4/);
  assert.equal(env.state.issueByKey('TEAM-4').status, 'Done');
});

test('sync-status counts an open PR as developing, and warns when gh is unavailable', async () => {
  const withPr = board({ gh: fakeGh({ list: [{ number: 7, title: 'TEAM-4 emails', state: 'OPEN' }] }), mutate: (seed) => { issue(seed, 'TEAM-19').status = 'Done'; } });
  assert.match((await withPr.jac(['sync-status'])).stdout, /^TEAM-4: To Do → In Progress$/m);
  const noGh = board({ gh: fakeGh({ prs: null }) });
  const r = await noGh.jac(['sync-status']);
  assert.match(r.stderr, /stages derived without PRs/);
});

test('sync-status survives a gh error and marks dry-run moves as such', async () => {
  const { createGithub } = require('../../lib/github');
  const failing = createGithub({ exec: async (cmd, args) => { if (args[0] === 'auth') return 'ok'; throw new Error('HTTP 502'); } });
  const env = board({ gh: failing, mutate: (seed) => { issue(seed, 'TEAM-19').status = 'In Progress'; } });
  const r = await env.jac(['sync-status', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /GitHub error \(.*HTTP 502.*\): stages derived without PRs/);
  assert.match(r.stdout, /^TEAM-4: To Do → In Progress \(dry run\)$/m);
  assert.equal(env.state.issueByKey('TEAM-4').status, 'To Do');
});
