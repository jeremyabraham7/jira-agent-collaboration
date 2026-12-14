'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createGithubHost } = require('../../lib/codehost/github');
const { JacError } = require('../../lib/errors');
const { runConformance } = require('./conformance');

const SUMMARY = 'number,title,url,body,author,headRefName,baseRefName,state,isDraft,createdAt,updatedAt,mergedAt,closedAt,labels,reviewRequests,latestReviews,reviewDecision';
const DETAIL = `${SUMMARY},mergeable,mergeStateStatus,statusCheckRollup,autoMergeRequest,additions,deletions,changedFiles,files`;

const fixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

// Records every call and answers with a recorded fixture's stdout.
function record(seen, recorded) {
  return async (cmd, args) => {
    seen.push([cmd, ...args]);
    return args[0] === 'auth' ? '' : recorded.stdout;
  };
}
const argvOf = (call) => call.slice(1);

// Turns normalized change requests back into raw `gh` JSON, honoring the same
// filters the CLI arguments ask for, so the conformance suite can drive the adapter.
function toRaw(cr) {
  return {
    number: cr.id,
    title: cr.title,
    url: cr.url,
    body: cr.body,
    author: { login: cr.author.login },
    headRefName: cr.sourceBranch,
    baseRefName: cr.targetBranch,
    state: cr.state.toUpperCase(),
    isDraft: cr.draft,
    createdAt: cr.createdAt,
    updatedAt: cr.updatedAt,
    mergedAt: cr.mergedAt,
    closedAt: cr.closedAt,
    labels: cr.labels.map((name) => ({ name })),
    reviewRequests: [],
    latestReviews: [],
    reviewDecision: '',
  };
}
function replay(changeRequests) {
  return async (cmd, args) => {
    const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    if (args[0] === 'auth') return '';
    if (args[0] === 'pr' && args[1] === 'view') {
      const found = changeRequests.find((cr) => String(cr.id) === args[2]);
      if (!found) throw new Error('GraphQL: Could not resolve to a PullRequest');
      return JSON.stringify(toRaw(found));
    }
    let found = changeRequests;
    if (flag('--state') !== 'all') found = found.filter((cr) => cr.state === flag('--state'));
    if (args.includes('--head')) found = found.filter((cr) => cr.sourceBranch === flag('--head'));
    if (args.includes('--search')) {
      const since = Date.parse(flag('--search').replace('updated:>=', ''));
      found = found.filter((cr) => Date.parse(cr.updatedAt) >= since);
    }
    return JSON.stringify(found.slice(0, Number(flag('--limit') || 100)).map(toRaw));
  };
}

runConformance('github adapter', ({ changeRequests }) => createGithubHost({ exec: replay(changeRequests), projectKey: 'TEAM' }));

test('listOpen sends the exact gh arguments and normalizes a pull request', async () => {
  const seen = [];
  const recorded = fixture('gh-pr-list.json');
  const host = createGithubHost({ exec: record(seen, recorded), projectKey: 'TEAM' });
  const [cr] = await host.listOpen('example/app');
  assert.deepEqual(argvOf(seen[1]), ['pr', 'list', '--repo', 'example/app', '--state', 'open', '--limit', '100', '--json', SUMMARY]);
  assert.deepEqual(recorded.argv, argvOf(seen[1]), 'the fixture records the same arguments');
  assert.equal(seen[1][0], 'gh');
  assert.equal(cr.provider, 'github');
  assert.equal(cr.host, 'github.com');
  assert.equal(cr.project, 'example/app');
  assert.equal(cr.id, 41);
  assert.equal(cr.state, 'open');
  assert.equal(cr.sourceBranch, 'feat/team-11-form');
  assert.equal(cr.targetBranch, 'main');
  assert.deepEqual(cr.author, { login: 'sam-o' });
  assert.deepEqual(cr.labels, ['needs-review']);
  assert.deepEqual(cr.keys, ['TEAM-11'], 'keys come from the title and branch, never the body');
  assert.deepEqual(cr.reviewers, [{ login: 'alex-r', state: 'requested' }]);
  assert.deepEqual(cr.approval, { approved: false, required: null, left: null });
  assert.equal(cr.mergeability, 'unknown');
  assert.equal(cr.checks, 'unknown');
  assert.equal(cr.size, null);
  assert.equal(cr.paths, null);
});

test('the other reads send the exact gh arguments', async () => {
  const seen = [];
  const host = createGithubHost({ exec: async (cmd, args) => { seen.push(args); return '[]'; }, projectKey: 'TEAM' });
  await host.listOpen('example/app', { limit: 5 });
  await host.listUpdatedSince('example/app', '2026-11-21T00:00:00.000Z');
  await host.forBranch('example/app', 'feat/x');
  assert.deepEqual(seen[1], ['pr', 'list', '--repo', 'example/app', '--state', 'open', '--limit', '5', '--json', SUMMARY]);
  assert.deepEqual(seen[2], ['pr', 'list', '--repo', 'example/app', '--state', 'all', '--search', 'updated:>=2026-11-21T00:00:00.000Z', '--limit', '100', '--json', SUMMARY]);
  assert.deepEqual(seen[3], ['pr', 'list', '--repo', 'example/app', '--head', 'feat/x', '--state', 'open', '--json', SUMMARY]);
});

test('get asks for the summary by default and the detail fields on request', async () => {
  const seen = [];
  const raw = JSON.stringify(JSON.parse(fixture('gh-pr-list.json').stdout)[0]);
  const host = createGithubHost({ exec: async (cmd, args) => { seen.push(args); return args[0] === 'auth' ? '' : raw; }, projectKey: 'TEAM' });
  await host.get('example/app', 7);
  await host.get('example/app', 7, { detail: true, lineCounts: true });
  assert.deepEqual(seen[1], ['pr', 'view', '7', '--repo', 'example/app', '--json', SUMMARY]);
  assert.deepEqual(seen[2], ['pr', 'view', '7', '--repo', 'example/app', '--json', DETAIL]);
});

test('detail maps conflicts, failing checks, auto-merge, size and paths', async () => {
  const recorded = fixture('gh-pr-view.json');
  const host = createGithubHost({ exec: record([], recorded), projectKey: 'TEAM' });
  const cr = await host.get('example/app', 42, { detail: true });
  assert.equal(cr.id, 42);
  assert.equal(cr.mergeability, 'conflict');
  assert.equal(cr.checks, 'failure');
  assert.equal(cr.autoMerge, true);
  assert.deepEqual(cr.size, { files: 3, additions: 120, deletions: 4 });
  assert.deepEqual(cr.paths, ['lib/a.js', 'lib/b.js', 'docs/c.md']);
  assert.deepEqual(cr.approval, { approved: true, required: null, left: null });
  assert.deepEqual(cr.reviewers, [{ login: 'jo-k', state: 'approved' }]);
  // Without detail the same payload reports no size and no paths.
  const plain = await createGithubHost({ exec: record([], recorded), projectKey: 'TEAM' }).get('example/app', 42);
  assert.equal(plain.size, null);
  assert.equal(plain.paths, null);
});

test('paths are null when gh truncated the file list', async () => {
  const view = JSON.parse(fixture('gh-pr-view.json').stdout);
  view.changedFiles = 250;
  const host = createGithubHost({ exec: record([], { stdout: JSON.stringify(view) }), projectKey: 'TEAM' });
  const cr = await host.get('example/app', 42, { detail: true });
  assert.equal(cr.paths, null);
  assert.equal(cr.size.files, 250);
});

function detailOf(over) {
  const view = JSON.parse(fixture('gh-pr-view.json').stdout);
  return createGithubHost({ exec: record([], { stdout: JSON.stringify({ ...view, ...over }) }), projectKey: 'TEAM' })
    .get('example/app', 42, { detail: true });
}

test('mergeability maps mergeStateStatus when there is no conflict', async () => {
  const cases = { BEHIND: 'behind', BLOCKED: 'blocked', CLEAN: 'clean', HAS_HOOKS: 'clean', UNSTABLE: 'clean', UNKNOWN: 'checking' };
  for (const [status, expected] of Object.entries(cases)) {
    assert.equal((await detailOf({ mergeable: 'MERGEABLE', mergeStateStatus: status })).mergeability, expected, status);
  }
  assert.equal((await detailOf({ mergeable: undefined, mergeStateStatus: undefined })).mergeability, 'unknown');
});

test('checks: failure beats pending beats success; empty is none; absent is unknown', async () => {
  const run = (conclusion, status = 'COMPLETED') => ({ __typename: 'CheckRun', status, conclusion });
  const checks = async (statusCheckRollup) => (await detailOf({ statusCheckRollup })).checks;
  assert.equal(await checks([run('SUCCESS'), run('TIMED_OUT')]), 'failure');
  assert.equal(await checks([run('CANCELLED')]), 'failure');
  assert.equal(await checks([{ __typename: 'StatusContext', state: 'ERROR' }]), 'failure');
  assert.equal(await checks([run('SUCCESS'), run('', 'IN_PROGRESS')]), 'pending');
  assert.equal(await checks([{ __typename: 'StatusContext', state: 'EXPECTED' }]), 'pending');
  assert.equal(await checks([run('SUCCESS'), { __typename: 'StatusContext', state: 'SUCCESS' }]), 'success');
  assert.equal(await checks([]), 'none');
  assert.equal(await checks(undefined), 'unknown');
});

test('state maps OPEN, MERGED and CLOSED; approval is null without a review decision', async () => {
  const states = { OPEN: 'open', MERGED: 'merged', CLOSED: 'closed' };
  for (const [raw, expected] of Object.entries(states)) assert.equal((await detailOf({ state: raw })).state, expected);
  assert.equal((await detailOf({ reviewDecision: '' })).approval, null);
  assert.equal((await detailOf({ reviewDecision: 'CHANGES_REQUESTED' })).approval.approved, false);
});

test('reviewers: one entry per login; a review replaces nothing a pending request says', async () => {
  // gh's reviewRequests holds only pending requests: submitting a review removes
  // the reviewer's request, and re-requesting adds it back. So a login in both
  // lists was asked again after its latest review: the request is the newer fact.
  const cr = await detailOf({
    reviewRequests: [{ login: 'alex-r' }, { slug: 'platform' }, { name: 'Design' }],
    latestReviews: [
      { author: { login: 'jo-k' }, state: 'CHANGES_REQUESTED' },
      { author: { login: 'sam-o' }, state: 'COMMENTED' },
      { author: { login: 'alex-r' }, state: 'CHANGES_REQUESTED' },
      { author: { login: 'lee-v' }, state: 'APPROVED' },
      { author: null, state: 'APPROVED' },
    ],
  });
  assert.deepEqual(cr.reviewers, [
    { login: 'alex-r', state: 'requested' },
    { login: 'platform', state: 'requested' },
    { login: 'Design', state: 'requested' },
    { login: 'jo-k', state: 'changes_requested' },
    { login: 'sam-o', state: 'reviewed' },
    { login: 'lee-v', state: 'approved' },
  ]);
});

test('reviewers: the recorded-shape fixture of a re-requested review reads as requested', async () => {
  const recorded = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gh-pr-view-rerequested.json'), 'utf8'));
  const host = createGithubHost({ exec: async (cmd, args) => (args[0] === 'auth' ? '' : recorded.stdout), projectKey: 'TEAM' });
  const cr = await host.get('example/app', 43, { detail: true });
  assert.deepEqual(cr.reviewers, [{ login: 'jo-k', state: 'requested' }, { login: 'lee-v', state: 'changes_requested' }]);
});

test('a missing gh is "not installed"; any other auth failure is "not authenticated"; a timeout is "timed out"', async () => {
  const failing = (code) => createGithubHost({ exec: async () => { throw Object.assign(new Error('x'), { code }); } });
  const missing = failing('ENOENT');
  assert.equal(await missing.available(), false);
  assert.equal(missing.unavailableReason, 'gh is not installed');
  const slow = failing('ETIMEDOUT');
  assert.equal(await slow.available(), false);
  assert.equal(slow.unavailableReason, 'gh timed out');
  const other = failing(1);
  assert.equal(await other.available(), false);
  assert.equal(other.unavailableReason, 'gh is not authenticated for github.com (run "gh auth login")');
  await assert.rejects(other.listOpen('example/app'), (err) => err instanceof JacError && /pull requests unavailable: gh is not authenticated/.test(err.message));
  await assert.rejects(slow.listOpen('example/app'), (err) => err instanceof JacError && err.code === 'ETIMEDOUT');
});

test('available runs once however many reads follow', async () => {
  const seen = [];
  const host = createGithubHost({ exec: async (cmd, args) => { seen.push(args); return '[]'; }, projectKey: 'TEAM' });
  await Promise.all([host.available(), host.available()]);
  await host.listOpen('example/app');
  await host.forBranch('example/app', 'feat/x');
  assert.equal(seen.filter((args) => args[0] === 'auth').length, 1);
  assert.deepEqual(seen[0], ['auth', 'status', '--hostname', 'github.com']);
});

test('whoami reads the signed-in login', async () => {
  const seen = [];
  const host = createGithubHost({ exec: async (cmd, args) => { seen.push(args); return args[0] === 'api' ? '{"login":"sam-o"}' : ''; } });
  assert.deepEqual(await host.whoami(), { login: 'sam-o' });
  assert.deepEqual(seen[1], ['api', 'user', '--hostname', 'github.com']);
});

test('a GitHub Enterprise host is passed to gh and used in urls', async () => {
  const seen = [];
  const host = createGithubHost({ exec: async (cmd, args) => { seen.push(args); return '[]'; }, host: 'ghe.example.com', projectKey: 'TEAM' });
  assert.equal(host.host, 'ghe.example.com');
  assert.equal(host.urlFor('example/app', 12), 'https://ghe.example.com/example/app/pull/12');
  assert.equal(host.requestReviewCommand('example/app', 12, 'alex-r'), 'gh pr edit 12 --repo ghe.example.com/example/app --add-reviewer alex-r');
  await host.listOpen('example/app');
  assert.deepEqual(seen[0], ['auth', 'status', '--hostname', 'ghe.example.com']);
  assert.equal(seen[1][seen[1].indexOf('--repo') + 1], 'ghe.example.com/example/app');
});

test('get wraps a gh failure in a JacError that names the pull request', async () => {
  const host = createGithubHost({ exec: replay([]), projectKey: 'TEAM' });
  await assert.rejects(host.get('example/app', 99), (err) => err instanceof JacError && /PR #99/.test(err.message) && /example\/app/.test(err.message));
});

test('resolveProject reads the origin remote of a working directory', async () => {
  const seen = [];
  const host = createGithubHost({ exec: async (cmd, args, opts) => { seen.push([cmd, args, opts]); return 'git@github.com:example/app.git\n'; } });
  assert.deepEqual(await host.resolveProject('/work/app'), { host: 'github.com', project: 'example/app' });
  assert.deepEqual(seen[0], ['git', ['remote', 'get-url', 'origin'], { cwd: '/work/app' }]);
  const none = createGithubHost({ exec: async () => { throw new Error('no remote'); } });
  assert.equal(await none.resolveProject('/work/app'), null);
});

test('reviewerStatesRead: the list read already carries review states', async () => {
  const host = createGithubHost({ exec: record([], fixture('gh-pr-list.json')), projectKey: 'TEAM' });
  const [cr] = await host.listOpen('example/app');
  assert.equal(cr.reviewerStatesRead, true);
});
