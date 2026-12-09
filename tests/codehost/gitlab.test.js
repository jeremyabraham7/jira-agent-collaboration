'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createGitlabHost } = require('../../lib/codehost/gitlab');
const { JacError } = require('../../lib/errors');
const { runConformance } = require('./conformance');

const HOST = 'gitlab.example.com';
const ENC = 'group%2Fsub%2Fapp';
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

// Records every call's argv and answers with a recorded fixture's stdout.
function record(seen, recorded) {
  return async (cmd, args) => {
    seen.push(args);
    return args[0] === 'auth' ? '' : recorded.stdout;
  };
}

// Answers by API path: `routes` maps a path (no query) to stdout. Auth always succeeds.
function routed(routes, seen = []) {
  return async (cmd, args) => {
    seen.push(args);
    if (args[0] === 'auth') return '';
    const route = args[1].split('?')[0];
    if (!(route in routes)) throw Object.assign(new Error(`glab: 404 Not Found (${route})`), { code: 1 });
    return routes[route];
  };
}
const MR = `projects/${ENC}/merge_requests/12`;
const getOf = (over = {}) => JSON.stringify({ ...JSON.parse(fixture('glab-mr-get.json').stdout), ...over });

// Turns normalized change requests back into raw GitLab REST JSON, honoring the
// query the adapter sends, so the conformance suite can drive the adapter.
const RAW_STATES = { open: 'opened', merged: 'merged', closed: 'closed' };
function toRaw(cr, single) {
  const raw = {
    iid: cr.id,
    title: cr.title,
    description: cr.body,
    author: { username: cr.author.login },
    source_branch: cr.sourceBranch,
    target_branch: cr.targetBranch,
    state: RAW_STATES[cr.state],
    draft: cr.draft,
    created_at: cr.createdAt,
    updated_at: cr.updatedAt,
    merged_at: cr.mergedAt,
    closed_at: cr.closedAt,
    labels: cr.labels,
    reviewers: [],
    merge_when_pipeline_succeeds: false,
    detailed_merge_status: 'mergeable',
  };
  // Only the single-MR GET carries these two.
  if (single) Object.assign(raw, { changes_count: '1', head_pipeline: null });
  return raw;
}
function replay(changeRequests) {
  return async (cmd, args) => {
    if (args[0] === 'auth') return '';
    const [route, query = ''] = args[1].split('?');
    const params = new URLSearchParams(query);
    const one = route.match(/merge_requests\/(\d+)(\/\w+)?$/);
    if (one) {
      const found = changeRequests.find((cr) => String(cr.id) === one[1]);
      if (!found) throw Object.assign(new Error('glab: 404 Not Found'), { code: 1 });
      if (one[2] === '/approvals') return JSON.stringify({ approved: false, approvals_required: 1, approvals_left: 1, approved_by: [] });
      if (one[2] === '/diffs' || one[2] === '/reviewers') return '[]';
      return JSON.stringify(toRaw(found, true));
    }
    let found = changeRequests;
    if (params.get('state') === 'opened') found = found.filter((cr) => cr.state === 'open');
    if (params.has('source_branch')) found = found.filter((cr) => cr.sourceBranch === params.get('source_branch'));
    if (params.has('updated_after')) found = found.filter((cr) => Date.parse(cr.updatedAt) >= Date.parse(params.get('updated_after')));
    return JSON.stringify(found.map((cr) => toRaw(cr, false)));
  };
}

runConformance('gitlab adapter', ({ changeRequests }) => createGitlabHost({ exec: replay(changeRequests), host: HOST, projectKey: 'TEAM' }));

test('listOpen encodes a nested project path and paginates', async () => {
  const seen = [];
  const recorded = fixture('glab-mr-list.json');
  const host = createGitlabHost({ exec: record(seen, recorded), host: HOST, projectKey: 'TEAM' });
  const all = await host.listOpen('group/sub/app');
  assert.deepEqual(seen[1], ['api', `projects/${ENC}/merge_requests?state=opened&per_page=100`, '--hostname', HOST, '--paginate']);
  assert.deepEqual(recorded.argv, seen[1], 'the fixture records the same arguments');
  assert.deepEqual(all.map((cr) => cr.id), [12, 13], 'both pages are read');
  const [cr, second] = all;
  assert.equal(cr.url, 'https://gitlab.example.com/group/sub/app/-/merge_requests/12');
  assert.equal(cr.author.login, 'sam-o');
  assert.equal(cr.sourceBranch, 'feat/TEAM-11-form');
  assert.equal(cr.provider, 'gitlab');
  assert.equal(cr.host, HOST);
  assert.equal(cr.project, 'group/sub/app');
  assert.equal(cr.state, 'open');
  assert.equal(cr.targetBranch, 'main');
  assert.equal(cr.body, 'Mentions TEAM-99 in prose.');
  assert.deepEqual(cr.labels, ['needs-review']);
  assert.deepEqual(cr.keys, ['TEAM-11'], 'keys come from the title and branch, never the body');
  assert.deepEqual(cr.reviewers, [{ login: 'alex-r', state: 'requested' }]);
  assert.equal(cr.approval, null);
  assert.equal(cr.mergeability, 'clean');
  assert.equal(cr.mergeDetail, 'mergeable');
  assert.equal(cr.checks, 'unknown', 'the list API carries no pipeline');
  assert.equal(cr.size, null, 'the list API carries no changes_count');
  assert.equal(cr.paths, null);
  assert.equal(second.draft, true);
  assert.deepEqual(second.keys, ['TEAM-13']);
});

test('listOpen honors limit across pages', async () => {
  const host = createGitlabHost({ exec: record([], fixture('glab-mr-list.json')), host: HOST, projectKey: 'TEAM' });
  assert.deepEqual((await host.listOpen('group/sub/app', { limit: 1 })).map((cr) => cr.id), [12]);
});

test('the other reads send the exact glab arguments', async () => {
  const seen = [];
  const host = createGitlabHost({ exec: async (cmd, args) => { seen.push([cmd, ...args]); return args[0] === 'api' && args[1] === 'user' ? '{"username":"sam-o"}' : '[]'; }, host: HOST, projectKey: 'TEAM' });
  await host.listUpdatedSince('group/sub/app', '2026-11-21T00:00:00.000Z');
  await host.forBranch('group/sub/app', 'feat/TEAM-11 form#2');
  assert.deepEqual(await host.whoami(), { login: 'sam-o' });
  assert.deepEqual(seen[0], ['glab', 'auth', 'status', '--hostname', HOST]);
  assert.deepEqual(seen[1], ['glab', 'api', `projects/${ENC}/merge_requests?state=all&updated_after=2026-11-21T00:00:00.000Z&per_page=100`, '--hostname', HOST, '--paginate']);
  assert.deepEqual(seen[2], ['glab', 'api', `projects/${ENC}/merge_requests?state=opened&source_branch=feat%2FTEAM-11%20form%232`, '--hostname', HOST, '--paginate']);
  assert.deepEqual(seen[3], ['glab', 'api', 'user', '--hostname', HOST]);
});

test('get reads the merge request; detail adds approvals; lineCounts adds diffs', async () => {
  const seen = [];
  const host = createGitlabHost({ exec: routed({ [MR]: getOf(), [`${MR}/approvals`]: fixture('glab-mr-approvals.json').stdout, [`${MR}/reviewers`]: '[]', [`${MR}/diffs`]: '[]' }, seen), host: HOST, projectKey: 'TEAM' });
  await host.get('group/sub/app', 12);
  assert.deepEqual(seen.slice(1), [['api', MR, '--hostname', HOST]]);
  seen.length = 0;
  await host.get('group/sub/app', 12, { detail: true });
  assert.deepEqual(seen.map((args) => args[1]).sort(), [MR, `${MR}/approvals`, `${MR}/reviewers`]);
  seen.length = 0;
  await host.get('group/sub/app', 12, { lineCounts: true });
  assert.deepEqual(seen, [['api', MR, '--hostname', HOST], ['api', `${MR}/diffs?per_page=100`, '--hostname', HOST, '--paginate']]);
  assert.deepEqual(fixture('glab-mr-get.json').argv, ['api', MR, '--hostname', HOST]);
});

test('get maps the single merge request fields', async () => {
  const host = createGitlabHost({ exec: routed({ [MR]: getOf(), [`${MR}/approvals`]: fixture('glab-mr-approvals.json').stdout }), host: HOST, projectKey: 'TEAM' });
  const plain = await host.get('group/sub/app', 12);
  assert.equal(plain.id, 12);
  assert.equal(plain.checks, 'success');
  assert.equal(plain.autoMerge, true);
  assert.equal(plain.approval, null, 'approval needs detail');
  const cr = await host.get('group/sub/app', 12, { detail: true });
  assert.deepEqual(cr.approval, { approved: false, required: 2, left: 1 }, 'with required approvals the API decides');
});

test('approvals without approvals_required leave required and left null', async () => {
  const ce = fixture('glab-mr-approvals-ce.json');
  const make = (approvals) => createGitlabHost({ exec: routed({ [MR]: getOf(), [`${MR}/approvals`]: approvals }), host: HOST, projectKey: 'TEAM' });
  const cr = await make(ce.stdout).get('group/sub/app', 12, { detail: true });
  assert.deepEqual(cr.approval, { approved: true, required: null, left: null });
  // Free tier says approved: true with nothing required; jac counts approvals instead (ruling 11).
  const none = { ...JSON.parse(ce.stdout), approved: true, approved_by: [] };
  const unapproved = await make(JSON.stringify(none)).get('group/sub/app', 12, { detail: true });
  assert.deepEqual(unapproved.approval, { approved: false, required: null, left: null });
});

test('changes_count "1000+" is 1000 files with null line counts unless lineCounts is on', async () => {
  const diffs = [
    { old_path: 'lib/a.js', new_path: 'lib/a.js', diff: '@@ -1,3 +1,4 @@\n context\n-old line\n+new line\n+++plus-prefixed content\n\\ No newline at end of file\n' },
    { old_path: 'docs/old.md', new_path: 'docs/new.md', renamed_file: true, diff: '--- a/docs/old.md\n+++ b/docs/new.md\n@@ -1 +1 @@\n---dash-prefixed content\n+x\n' },
  ];
  const routes = { [MR]: getOf(), [`${MR}/diffs`]: JSON.stringify(diffs) };
  const host = createGitlabHost({ exec: routed(routes), host: HOST, projectKey: 'TEAM' });
  const plain = await host.get('group/sub/app', 12);
  assert.deepEqual(plain.size, { files: 1000, additions: null, deletions: null });
  assert.equal(plain.paths, null);
  const counted = await createGitlabHost({ exec: routed({ ...routes, [MR]: getOf({ changes_count: '2' }) }), host: HOST, projectKey: 'TEAM' })
    .get('group/sub/app', 12, { lineCounts: true });
  // File headers before the first hunk are skipped; inside a hunk every +/- line counts.
  assert.deepEqual(counted.size, { files: 2, additions: 3, deletions: 2 });
  assert.deepEqual(counted.paths, ['lib/a.js', 'docs/old.md', 'docs/new.md']);
  // "1000+" means the diff list is truncated: line counts are partial, so they stay null, and so do paths.
  const truncated = await host.get('group/sub/app', 12, { lineCounts: true });
  assert.deepEqual(truncated.size, { files: 1000, additions: null, deletions: null });
  assert.equal(truncated.paths, null);
  // A diff GitLab marked too large has no lines to count.
  const tooLarge = [...diffs, { old_path: 'big.bin', new_path: 'big.bin', diff: '', too_large: true }];
  const partial = await createGitlabHost({ exec: routed({ [MR]: getOf({ changes_count: '3' }), [`${MR}/diffs`]: JSON.stringify(tooLarge) }), host: HOST, projectKey: 'TEAM' })
    .get('group/sub/app', 12, { lineCounts: true });
  assert.deepEqual(partial.size, { files: 3, additions: null, deletions: null });
  assert.deepEqual(partial.paths, ['lib/a.js', 'docs/old.md', 'docs/new.md', 'big.bin']);
  // A missing changes_count is an unknown file count.
  const unknown = await createGitlabHost({ exec: routed({ [MR]: getOf({ changes_count: null }) }), host: HOST, projectKey: 'TEAM' }).get('group/sub/app', 12);
  assert.deepEqual(unknown.size, { files: null, additions: null, deletions: null });
});

const singleWith = (over) => createGitlabHost({ exec: routed({ [MR]: getOf(over) }), host: HOST, projectKey: 'TEAM' }).get('group/sub/app', 12);

test('detailed_merge_status maps conflict, need_rebase, checking and unknown values', async () => {
  const cases = {
    mergeable: 'clean', conflict: 'conflict', need_rebase: 'behind', checking: 'checking', unchecked: 'checking',
    preparing: 'checking', jira_association_missing: 'blocked', discussions_not_resolved: 'blocked', ci_still_running: 'blocked',
  };
  for (const [status, expected] of Object.entries(cases)) {
    const cr = await singleWith({ detailed_merge_status: status });
    assert.equal(cr.mergeability, expected, status);
    assert.equal(cr.mergeDetail, status, `${status} is kept as mergeDetail`);
  }
  const absent = await singleWith({ detailed_merge_status: undefined });
  assert.equal(absent.mergeability, 'unknown');
  assert.equal(absent.mergeDetail, null);
});

test('a merge request with no pipeline reports checks "none"', async () => {
  assert.equal((await singleWith({ head_pipeline: null })).checks, 'none');
  const cases = {
    success: 'success', failed: 'failure', canceled: 'failure', running: 'pending', pending: 'pending', created: 'pending',
    waiting_for_resource: 'pending', preparing: 'pending', scheduled: 'pending', manual: 'pending', skipped: 'unknown',
  };
  for (const [status, expected] of Object.entries(cases)) {
    assert.equal((await singleWith({ head_pipeline: { id: 1, status } })).checks, expected, status);
  }
});

test('state, draft, reviewers and auto-merge map from the REST fields', async () => {
  for (const [raw, expected] of Object.entries({ opened: 'open', locked: 'open', merged: 'merged', closed: 'closed' })) {
    assert.equal((await singleWith({ state: raw })).state, expected, raw);
  }
  assert.equal((await singleWith({ draft: true, title: 'TEAM-11 build the form' })).draft, true);
  assert.equal((await singleWith({ draft: false, title: 'Draft: TEAM-11 build the form' })).draft, false, 'draft comes from the boolean only');
  assert.equal((await singleWith({ merge_when_pipeline_succeeds: false })).autoMerge, false);
  // On the MR object `reviewers[].state` is the user's account state, never a review state.
  const cr = await singleWith({
    reviewers: [{ username: 'alex-r', state: 'active' }, { username: 'jo-k', state: 'blocked' }, { username: 'lee-v' }],
    labels: [{ name: 'backend' }, 'ui'],
  });
  assert.deepEqual(cr.reviewers, [
    { login: 'alex-r', state: 'requested' }, { login: 'jo-k', state: 'requested' }, { login: 'lee-v', state: 'requested' },
  ]);
  assert.deepEqual(cr.labels, ['backend', 'ui']);
});

test('unavailable reasons name glab and the host', async () => {
  const failing = (code) => createGitlabHost({ exec: async () => { throw Object.assign(new Error('x'), { code }); }, host: HOST });
  const missing = failing('ENOENT');
  assert.equal(await missing.available(), false);
  assert.equal(missing.unavailableReason, 'glab is not installed');
  const slow = failing('ETIMEDOUT');
  assert.equal(await slow.available(), false);
  assert.equal(slow.unavailableReason, 'glab timed out');
  const other = failing(1);
  assert.equal(await other.available(), false);
  assert.equal(other.unavailableReason, 'glab is not authenticated for gitlab.example.com (run "glab auth login --hostname gitlab.example.com")');
  await assert.rejects(other.listOpen('group/sub/app'), (err) => err instanceof JacError && err.message === `merge requests unavailable: ${other.unavailableReason}`);
  // The host comes from the remote or the config: the printed command quotes it.
  const odd = createGitlabHost({ exec: async () => { throw Object.assign(new Error('x'), { code: 1 }); }, host: 'code$(id).example.com' });
  assert.equal(await odd.available(), false);
  assert.match(odd.unavailableReason, /glab auth login --hostname 'code\$\(id\)\.example\.com'"\)$/);
  await assert.rejects(slow.get('group/sub/app', 12), (err) => err instanceof JacError && err.code === 'ETIMEDOUT');
  const unconfigured = createGitlabHost({ host: HOST });
  assert.equal(await unconfigured.available(), false);
  assert.equal(unconfigured.unavailableReason, 'glab is not configured');
});

test('available runs once however many reads follow', async () => {
  const seen = [];
  const host = createGitlabHost({ exec: async (cmd, args) => { seen.push(args); return '[]'; }, projectKey: 'TEAM' });
  await Promise.all([host.available(), host.available()]);
  await host.listOpen('group/sub/app');
  await host.forBranch('group/sub/app', 'feat/x');
  assert.equal(seen.filter((args) => args[0] === 'auth').length, 1);
  assert.deepEqual(seen[0], ['auth', 'status', '--hostname', 'gitlab.com'], 'the default host is gitlab.com');
});

test('every read failure is a JacError that keeps the exec code', async () => {
  const failAfterAuth = (code) => async (cmd, args) => {
    if (args[0] === 'auth') return '';
    throw Object.assign(new Error('glab: 500 Internal Server Error\nmore'), { code });
  };
  const host = createGitlabHost({ exec: failAfterAuth('ETIMEDOUT'), host: HOST, projectKey: 'TEAM' });
  for (const read of [() => host.listOpen('group/sub/app'), () => host.listUpdatedSince('group/sub/app', '2026-11-21T00:00:00.000Z'),
    () => host.forBranch('group/sub/app', 'feat/x'), () => host.whoami(), () => host.get('group/sub/app', 12, { detail: true })]) {
    await assert.rejects(read(), (err) => err instanceof JacError && err.code === 'ETIMEDOUT' && !/\n/.test(err.message));
  }
  const missing = createGitlabHost({ exec: routed({}), host: HOST, projectKey: 'TEAM' });
  await assert.rejects(missing.get('group/sub/app', 99), (err) => err instanceof JacError && /MR !99/.test(err.message) && /group\/sub\/app/.test(err.message) && err.code === 1);
  const garbled = createGitlabHost({ exec: routed({ [MR]: 'not json' }), host: HOST, projectKey: 'TEAM' });
  await assert.rejects(garbled.get('group/sub/app', 12), (err) => err instanceof JacError && /glab returned output jac could not read/.test(err.message));
});

test('a self-managed host is passed to glab and used in urls and the review command', async () => {
  const host = createGitlabHost({ exec: async () => '[]', host: HOST, projectKey: 'TEAM' });
  assert.equal(host.provider, 'gitlab');
  assert.deepEqual(host.noun, { short: 'MR', long: 'merge request' });
  assert.equal(host.urlFor('group/sub/app', 12), 'https://gitlab.example.com/group/sub/app/-/merge_requests/12');
  assert.equal(host.requestReviewCommand('group/sub/app', 12, 'alex-r'), 'glab mr update 12 --repo https://gitlab.example.com/group/sub/app --reviewer +alex-r');
  assert.equal(createGitlabHost({ exec: async () => '[]' }).requestReviewCommand('group/sub/app', 12, 'alex-r'), 'glab mr update 12 --repo group/sub/app --reviewer +alex-r');
});

test('whoami is null when glab returns no username', async () => {
  const host = createGitlabHost({ exec: async (cmd, args) => (args[0] === 'auth' ? '' : '{}'), host: HOST });
  assert.equal(await host.whoami(), null);
});

test('resolveProject reads the origin remote, nested groups included', async () => {
  const seen = [];
  const host = createGitlabHost({ exec: async (cmd, args, opts) => { seen.push([cmd, args, opts]); return 'git@gitlab.example.com:group/sub/app.git\n'; }, host: HOST });
  assert.deepEqual(await host.resolveProject('/work/app'), { host: HOST, project: 'group/sub/app' });
  assert.deepEqual(seen[0], ['git', ['remote', 'get-url', 'origin'], { cwd: '/work/app' }]);
  const none = createGitlabHost({ exec: async () => { throw new Error('no remote'); }, host: HOST });
  assert.equal(await none.resolveProject('/work/app'), null);
});

test('detail reads reviewer states from the reviewers endpoint', async () => {
  const seen = [];
  const recorded = fixture('glab-mr-reviewers.json');
  const routes = { [MR]: getOf(), [`${MR}/approvals`]: fixture('glab-mr-approvals.json').stdout, [`${MR}/reviewers`]: recorded.stdout };
  const host = createGitlabHost({ exec: routed(routes, seen), host: HOST, projectKey: 'TEAM' });
  const cr = await host.get('group/sub/app', 12, { detail: true });
  const call = seen.find((args) => args[1] === `${MR}/reviewers`);
  assert.deepEqual(call, ['api', `${MR}/reviewers`, '--hostname', HOST]);
  assert.deepEqual(recorded.argv, call, 'the fixture records the same arguments');
  // The MR GET names alex-r only; the endpoint's states win and its other reviewers follow.
  assert.deepEqual(cr.reviewers, [
    { login: 'alex-r', state: 'approved' },
    { login: 'jo-k', state: 'changes_requested' },
    { login: 'pat-q', state: 'reviewed' },
    { login: 'lee-v', state: 'requested' },
    { login: 'kim-d', state: 'requested' },
  ]);
});

test('without detail no reviewers call is made and reviewers stay requested', async () => {
  const seen = [];
  const host = createGitlabHost({ exec: routed({ [MR]: getOf(), [`${MR}/reviewers`]: fixture('glab-mr-reviewers.json').stdout }, seen), host: HOST, projectKey: 'TEAM' });
  const cr = await host.get('group/sub/app', 12);
  assert.equal(seen.some((args) => /\/reviewers/.test(args[1])), false);
  assert.deepEqual(cr.reviewers, [{ login: 'alex-r', state: 'requested' }]);
});

test('a failing reviewers endpoint keeps the requested fallback instead of failing the read', async () => {
  // routed() answers 404 for the missing /reviewers route, as an older self-managed version would.
  const host = createGitlabHost({ exec: routed({ [MR]: getOf(), [`${MR}/approvals`]: fixture('glab-mr-approvals.json').stdout }), host: HOST, projectKey: 'TEAM' });
  const cr = await host.get('group/sub/app', 12, { detail: true });
  assert.deepEqual(cr.reviewers, [{ login: 'alex-r', state: 'requested' }]);
  assert.deepEqual(cr.approval, { approved: false, required: 2, left: 1 }, 'the rest of the detail read still lands');
});

test('approval rules with zero required count approvers instead of trusting approved', async () => {
  const make = (approvals) => createGitlabHost({ exec: routed({ [MR]: getOf(), [`${MR}/approvals`]: JSON.stringify(approvals) }), host: HOST, projectKey: 'TEAM' })
    .get('group/sub/app', 12, { detail: true });
  const none = await make({ approved: true, approvals_required: 0, approvals_left: 0, approved_by: [] });
  assert.deepEqual(none.approval, { approved: false, required: 0, left: 0 });
  const one = await make({ approved: true, approvals_required: 0, approvals_left: 0, approved_by: [{ user: { username: 'jo-k' } }] });
  assert.deepEqual(one.approval, { approved: true, required: 0, left: 0 });
});

test('a failing diffs endpoint leaves line counts and paths null and the read succeeds', async () => {
  // routed() answers 404 for the missing /diffs route, as an older self-managed version might.
  const host = createGitlabHost({ exec: routed({ [MR]: getOf({ changes_count: '2' }) }), host: HOST, projectKey: 'TEAM' });
  const cr = await host.get('group/sub/app', 12, { lineCounts: true });
  assert.equal(cr.id, 12);
  assert.deepEqual(cr.size, { files: 2, additions: null, deletions: null });
  assert.equal(cr.paths, null);
});

test('glab output with no JSON is a JacError, not a TypeError or an empty result', async () => {
  const empty = (stdout) => createGitlabHost({ exec: async (cmd, args) => (args[0] === 'auth' ? '' : stdout), host: HOST, projectKey: 'TEAM' });
  const isEmpty = (err) => err instanceof JacError && err.message === 'glab returned output jac could not read: empty';
  for (const stdout of ['', '  \n']) {
    await assert.rejects(empty(stdout).get('group/sub/app', 12), isEmpty);
    await assert.rejects(empty(stdout).get('group/sub/app', 12, { detail: true }), isEmpty);
    await assert.rejects(empty(stdout).whoami(), isEmpty);
    await assert.rejects(empty(stdout).listOpen('group/sub/app'), isEmpty);
  }
});

test('reviewerStatesRead: true only when a detail read got /reviewers', async () => {
  const routes = { [MR]: getOf(), [`${MR}/approvals`]: fixture('glab-mr-approvals.json').stdout, [`${MR}/reviewers`]: '[]' };
  const host = createGitlabHost({ exec: routed(routes), host: HOST, projectKey: 'TEAM' });
  assert.equal((await host.get('group/sub/app', 12)).reviewerStatesRead, false);
  assert.equal((await host.get('group/sub/app', 12, { detail: true })).reviewerStatesRead, true);
  // /reviewers failing: the read still succeeds, but the states are the MR object's `requested`.
  delete routes[`${MR}/reviewers`];
  const failing = createGitlabHost({ exec: routed(routes), host: HOST, projectKey: 'TEAM' });
  const cr = await failing.get('group/sub/app', 12, { detail: true });
  assert.equal(cr.reviewerStatesRead, false);
  assert.ok(cr.reviewers.every((r) => r.state === 'requested'));
});

test('jiraIntegration and approvalsRequired read the project settings through glab api', async () => {
  const seen = [];
  const routes = {
    [`projects/${ENC}/integrations/jira`]: JSON.stringify({ active: true, commit_events: true, jira_issue_transition_automatic: false }),
    [`projects/${ENC}/approvals`]: JSON.stringify({ approvals_before_merge: 2 }),
  };
  const host = createGitlabHost({ exec: routed(routes, seen), host: HOST, projectKey: 'TEAM' });
  // Normalized; the transition settings are read from `properties`, else the top level.
  assert.deepEqual(await host.jiraIntegration('group/sub/app'), { active: true, commitEvents: true, mergeRequestEvents: false, transitions: false });
  assert.equal(await host.approvalsRequired('group/sub/app'), 2);
  assert.deepEqual(seen.filter((a) => a[0] === 'api').map((a) => a.slice(1)), [
    [`projects/${ENC}/integrations/jira`, '--hostname', HOST],
    [`projects/${ENC}/approvals`, '--hostname', HOST],
  ]);
  // No count in the answer is null; a refused read rejects with a JacError naming the setting.
  routes[`projects/${ENC}/approvals`] = '{}';
  assert.equal(await createGitlabHost({ exec: routed(routes), host: HOST }).approvalsRequired('group/sub/app'), null);
  delete routes[`projects/${ENC}/integrations/jira`];
  await assert.rejects(createGitlabHost({ exec: routed(routes), host: HOST }).jiraIntegration('group/sub/app'),
    (err) => err instanceof JacError && /^the Jira integration of group\/sub\/app could not be read: glab: 404/.test(err.message));
});

test('jiraIntegrationSettings reads transitions from properties first, then the top level, else null', () => {
  const { jiraIntegrationSettings } = require('../../lib/codehost/gitlab');
  assert.deepEqual(jiraIntegrationSettings({ active: true, commit_events: true, merge_requests_events: true, properties: { jira_issue_transition_id: '31,41' } }),
    { active: true, commitEvents: true, mergeRequestEvents: true, transitions: true });
  assert.equal(jiraIntegrationSettings({ properties: { jira_issue_transition_automatic: false, jira_issue_transition_id: '' }, jira_issue_transition_automatic: true }).transitions, false);
  assert.equal(jiraIntegrationSettings({ jira_issue_transition_automatic: true }).transitions, true);
  assert.equal(jiraIntegrationSettings({ active: false, properties: {} }).transitions, null);
  assert.equal(jiraIntegrationSettings({ active: false }).active, false);
});
