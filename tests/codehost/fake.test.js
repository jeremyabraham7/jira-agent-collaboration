'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeCodeHost } = require('../../lib/codehost/fake');
const { emptyChangeRequest } = require('../../lib/codehost/core');
const { JacError } = require('../../lib/errors');
const { runConformance } = require('./conformance');

runConformance('fake github', (o) => createFakeCodeHost({ provider: 'github', project: 'example/app', ...o }));
runConformance('fake gitlab', (o) => createFakeCodeHost({ provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app', ...o }));

const cr = (overrides) => ({
  ...emptyChangeRequest(), provider: 'github', host: 'github.com', project: 'example/app', state: 'open', ...overrides,
});

test('an unavailable fake throws from reads with the long noun', async () => {
  const host = createFakeCodeHost({ provider: 'gitlab', unavailable: 'glab is not installed' });
  assert.equal(await host.available(), false);
  await assert.rejects(host.listOpen('group/sub/app'), /merge requests unavailable: glab is not installed/);
});

test('every read of an unavailable fake rejects with a JacError and sets unavailableReason', async () => {
  const host = createFakeCodeHost({ provider: 'github', unavailable: 'gh is not authenticated', changeRequests: [cr({ id: 1 })] });
  assert.equal(host.unavailableReason, null, 'nothing is known before available() runs');
  const reads = [
    host.whoami(),
    host.listOpen('example/app'),
    host.listUpdatedSince('example/app', '2026-11-01'),
    host.forBranch('example/app', 'main'),
    host.get('example/app', 1),
  ];
  for (const read of reads) {
    await assert.rejects(read, (err) => err instanceof JacError && err.message === 'pull requests unavailable: gh is not authenticated');
  }
  assert.equal(host.unavailableReason, 'gh is not authenticated');
});

test('a hanging fake reports the CLI timed out and reads reject with ETIMEDOUT', async () => {
  const gh = createFakeCodeHost({ provider: 'github', hang: true, changeRequests: [cr({ id: 1 })] });
  assert.equal(await gh.available(), false);
  assert.equal(gh.unavailableReason, 'gh timed out');
  await assert.rejects(gh.listOpen('example/app'), (err) => err instanceof JacError
    && err.message === 'pull requests unavailable: gh timed out' && err.code === 'ETIMEDOUT');
  await assert.rejects(gh.whoami(), (err) => err.code === 'ETIMEDOUT');

  const glab = createFakeCodeHost({ provider: 'gitlab', hang: true });
  await assert.rejects(glab.forBranch('group/sub/app', 'main'), (err) => err.code === 'ETIMEDOUT'
    && err.message === 'merge requests unavailable: glab timed out');
  assert.equal(glab.unavailableReason, 'glab timed out');
});

test('an available fake has a null unavailableReason', async () => {
  const host = createFakeCodeHost();
  assert.equal(await host.available(), true);
  assert.equal(host.unavailableReason, null);
});

test('gitlab urls and refs use the merge request shape', () => {
  const host = createFakeCodeHost({ provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app' });
  assert.equal(host.urlFor('group/sub/app', 12), 'https://gitlab.example.com/group/sub/app/-/merge_requests/12');
  assert.equal(host.shortRef('group/sub/app', 12), 'group/sub/app!12');
  assert.equal(host.label(12), 'MR !12');
});

test('the default host follows the provider', () => {
  const gh = createFakeCodeHost();
  assert.equal(gh.provider, 'github');
  assert.equal(gh.host, 'github.com');
  assert.deepEqual(gh.noun, { short: 'PR', long: 'pull request' });
  assert.equal(gh.urlFor('example/app', 12), 'https://github.com/example/app/pull/12');
  const gl = createFakeCodeHost({ provider: 'gitlab' });
  assert.equal(gl.host, 'gitlab.com');
  assert.equal(gl.urlFor('group/sub/app', 3), 'https://gitlab.com/group/sub/app/-/merge_requests/3');
});

test('whoami returns me and resolveProject returns the configured host and project', async () => {
  const host = createFakeCodeHost({ provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app', me: { login: 'alex-r' } });
  assert.deepEqual(await host.whoami(), { login: 'alex-r' });
  assert.deepEqual(await host.resolveProject('/any/dir'), { host: 'gitlab.example.com', project: 'group/sub/app' });
  assert.equal(await createFakeCodeHost().whoami(), null);
});

test('listOpen honors limit and filters by project', async () => {
  const host = createFakeCodeHost({ changeRequests: [
    cr({ id: 1 }), cr({ id: 2 }), cr({ id: 3, state: 'merged' }), cr({ id: 4, project: 'example/web' }),
  ] });
  assert.deepEqual((await host.listOpen('example/app')).map((c) => c.id), [1, 2]);
  assert.deepEqual((await host.listOpen('example/app', { limit: 1 })).map((c) => c.id), [1]);
  assert.deepEqual((await host.listOpen('example/web')).map((c) => c.id), [4]);
});

test('seeded change requests are filled to the full shape, with provider, host, project and url defaulted', async () => {
  const host = createFakeCodeHost({ provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app', changeRequests: [{ id: 7, state: 'open', title: 'TEAM-7 x' }] });
  const got = await host.get('group/sub/app', 7);
  assert.deepEqual(got, {
    ...emptyChangeRequest(), id: 7, state: 'open', title: 'TEAM-7 x',
    provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app',
    url: 'https://gitlab.example.com/group/sub/app/-/merge_requests/7', reviewerStatesRead: true,
  });
});

test('get ignores detail and lineCounts, returns copies, and rejects an unknown id', async () => {
  const host = createFakeCodeHost({ changeRequests: [cr({ id: 5, labels: ['ui'] })] });
  const plain = await host.get('example/app', 5);
  assert.deepEqual(await host.get('example/app', 5, { detail: true, lineCounts: true }), plain);
  plain.labels.push('changed');
  assert.deepEqual((await host.get('example/app', 5)).labels, ['ui'], 'callers cannot mutate the seed');
  await assert.rejects(host.get('example/app', 6), (err) => err instanceof JacError && err.message === 'PR #6 not found in example/app');
});

test('requestReviewCommand prints the provider command', () => {
  assert.equal(createFakeCodeHost().requestReviewCommand('example/app', 12, 'sam-o'), 'gh pr edit 12 --repo example/app --add-reviewer sam-o');
  assert.equal(createFakeCodeHost({ provider: 'gitlab' }).requestReviewCommand('group/sub/app', 12, 'sam-o'), 'glab mr update 12 --repo group/sub/app --reviewer +sam-o');
});

test('an unknown provider is refused', () => {
  assert.throws(() => createFakeCodeHost({ provider: 'other' }), /unknown code host provider "other"/);
});

test('reviewerStatesRead is true by default and false when the fake is built with it false', async () => {
  const read = createFakeCodeHost({ changeRequests: [cr({ id: 1 })] });
  assert.equal((await read.get('example/app', 1, { detail: true })).reviewerStatesRead, true);
  assert.equal((await read.listOpen('example/app'))[0].reviewerStatesRead, true);
  const unread = createFakeCodeHost({ changeRequests: [cr({ id: 1 })], reviewerStatesRead: false });
  assert.equal((await unread.get('example/app', 1, { detail: true })).reviewerStatesRead, false);
});

test('a GitLab fake answers the project-settings reads it was seeded with, and rejects the rest', async () => {
  const seeded = createFakeCodeHost({ provider: 'gitlab', jiraIntegration: { active: true }, approvalsRequired: 0 });
  // Seeded as the raw GitLab shape, answered normalized like the adapter.
  assert.deepEqual(await seeded.jiraIntegration('group/sub/app'), { active: true, commitEvents: false, mergeRequestEvents: false, transitions: null });
  assert.equal(await seeded.approvalsRequired('group/sub/app'), 0);
  const unseeded = createFakeCodeHost({ provider: 'gitlab' });
  await assert.rejects(unseeded.jiraIntegration('group/sub/app'), /the Jira integration of group\/sub\/app could not be read/);
  await assert.rejects(unseeded.approvalsRequired('group/sub/app'), /the approval settings of group\/sub\/app could not be read/);
  // GitHub has no such settings.
  assert.equal(createFakeCodeHost({ provider: 'github' }).jiraIntegration, undefined);
});
