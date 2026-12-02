'use strict';
// block and unblock on the Epic board (tests/fixtures/epic-board.json):
// TEAM-10 (Story, In Progress, Sam) is not flagged and blocked by nothing;
// TEAM-13 (need, To Do) blocks TEAM-17 (Story, flagged); TEAM-12 is open work;
// TEAM-16 is Done. The Blocks link type is id 10000. A wait is a remote link
// with globalId `jac-wait:<url>` (lib/waits.js). The flag is derived: it stays
// while an open Blocks link or a wait remains, and no comment text decides it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createContext } = require('../../lib/cli/context');
const { createCodeHost } = require('../../lib/codehost');
const { listWaits } = require('../../lib/waits');
const {
  epicEnv, cr, fakeHost, writes, commentTexts, descriptionText, failOnce,
} = require('../helpers');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);
const linkPosts = (env) => writes(env).filter((c) => c.path.endsWith('/issueLink'));
const flagPuts = (env, key) => writes(env).filter((c) => c.method === 'PUT' && c.path.endsWith(`/issue/${key}`));
const issueLinks = (env, key) => env.state.renderIssue(env.state.issueByKey(key)).fields.issuelinks;
const inwardBlockers = (env, key) => issueLinks(env, key)
  .filter((l) => l.type.id === '10000' && l.inwardIssue).map((l) => l.inwardIssue.key).sort();
const waitsOf = async (env, key) => listWaits(await createContext(env.deps, {}), key);
const remoteLinksOf = (env, key) => env.state.issueByKey(key).remoteLinks;
const PR57 = cr({ id: 57, title: 'API change' });
const githubEnv = (opts = {}) => epicEnv({ codeHost: fakeHost([PR57]), ...opts });
const WAIT_57 = {
  globalId: 'jac-wait:https://github.com/example/app/pull/57',
  relationship: 'waits on',
  object: { url: 'https://github.com/example/app/pull/57', title: 'PR #57: API change' },
};

test('block --on an issue key creates a Blocks link by id and flags with one comment', async () => {
  const env = githubEnv();
  const r = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  const [link] = linkPosts(env);
  assert.equal(link.body.type.id, '10000');
  assert.equal(link.body.outwardIssue.key, 'TEAM-13');
  assert.equal(link.body.inwardIssue.key, 'TEAM-10');
  assert.deepEqual(inwardBlockers(env, 'TEAM-10'), ['TEAM-13']);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, true);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Flagged by jac: blocked by TEAM-13']);
  assert.match(r.stdout, /^TEAM-10: blocked by TEAM-13; flagged$/m);
});

test('block --on a change request writes a wait remote link, not a description line', async () => {
  const env = githubEnv();
  const before = descriptionText(env, 'TEAM-10');
  const r = await env.jac(['block', 'TEAM-10', '--on', '#57', '--reason', 'needs the API change']);
  assert.equal(r.code, 0, r.stderr);
  const [wait] = await waitsOf(env, 'TEAM-10');
  assert.equal(wait.url, 'https://github.com/example/app/pull/57');
  assert.equal(wait.title, 'PR #57: API change');
  const [stored] = remoteLinksOf(env, 'TEAM-10');
  assert.equal(stored.globalId, 'jac-wait:https://github.com/example/app/pull/57');
  assert.equal(stored.relationship, 'waits on');
  assert.equal(descriptionText(env, 'TEAM-10'), before);
  assert.equal(writes(env).filter((c) => c.body && c.body.fields && 'description' in c.body.fields).length, 0);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, true);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Flagged by jac: needs the API change']);
  assert.match(r.stdout, /^TEAM-10: waiting on PR #57; flagged$/m);
});

test('block on a merge request ref uses the gitlab shape', async () => {
  const mr = cr({ provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app', id: 12, title: 'Form' });
  const env = epicEnv({
    remote: 'git@gitlab.example.com:group/sub/app.git',
    codeHost: fakeHost([mr], { provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app' }),
    mutate: (seed, config) => {
      config.codeHost = { provider: 'gitlab', host: 'gitlab.example.com', projects: [], defaultProject: null, devPanel: false };
    },
  });
  const r = await env.jac(['block', 'TEAM-10', '--on', '!12', '--reason', 'waits for the form']);
  assert.equal(r.code, 0, r.stderr);
  const [wait] = await waitsOf(env, 'TEAM-10');
  assert.equal(wait.url, 'https://gitlab.example.com/group/sub/app/-/merge_requests/12');
  assert.equal(wait.title, 'MR !12: Form');
  assert.equal(remoteLinksOf(env, 'TEAM-10')[0].globalId, 'jac-wait:https://gitlab.example.com/group/sub/app/-/merge_requests/12');
  assert.match(r.stdout, /^TEAM-10: waiting on MR !12; flagged$/m);
});

test('block with only a change request and no --reason is an error', async () => {
  const env = githubEnv();
  const r = await env.jac(['block', 'TEAM-10', '--on', '#57']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--reason is required/);
  assert.equal(writes(env).length, 0);
  // With an issue key among the refs, the blocked-by text stands in for a reason.
  const both = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-13,#57']);
  assert.equal(both.code, 0, both.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Flagged by jac: blocked by TEAM-13, PR #57']);
  assert.equal((await waitsOf(env, 'TEAM-10')).length, 1);
});

// Dispatch ruling for this task (Task 6 note, Review Focus 4): with the code
// host unavailable a change-request ref cannot be checked, so block refuses
// before any write; Jira-only blocking still works.
test('block refuses a change request when the code host is unavailable, before any write', async () => {
  const env = epicEnv({ codeHost: fakeHost([PR57], { unavailable: 'gh is not installed' }) });
  const r = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-13,#57', '--reason', 'needs the API change']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /cannot check #57: pull requests unavailable: gh is not installed/);
  assert.equal(writes(env).length, 0);
  const keyOnly = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-13']);
  assert.equal(keyOnly.code, 0, keyOnly.stderr);
  assert.deepEqual(inwardBlockers(env, 'TEAM-10'), ['TEAM-13']);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, true);
});

test('block refuses a change request with no code host configured, naming the ref', async () => {
  const env = epicEnv({
    remote: 'git@code.example.com:example/app.git',
    mutate: (seed, config) => { config.codeHost = { provider: null, projects: [], defaultProject: null, devPanel: false }; },
  });
  env.deps.codeHost = createCodeHost({ config: { codeHost: { provider: null } }, exec: () => {}, remoteUrl: 'git@code.example.com:example/app.git' });
  const r = await env.jac(['block', 'TEAM-10', '--on', '#57', '--reason', 'x']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /cannot check #57: /);
  assert.equal(writes(env).length, 0);
});

test('block checks every ref before the first write', async () => {
  const env = githubEnv();
  let r = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-13,#99', '--reason', 'x']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /PR #99 not found/);
  r = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-13,TEAM-404']);
  assert.equal(r.code, 1);
  r = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-13,OTHER-5', '--reason', 'x']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /OTHER-5 is not an issue key of TEAM or a pull request reference/);
  r = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-10']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /cannot block itself/);
  r = await env.jac(['block', 'TEAM-10']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--on is required/);
  assert.equal(writes(env).length, 0);
});

test('block is idempotent: a second run writes nothing', async () => {
  const env = githubEnv();
  const argv = ['block', 'TEAM-10', '--on', 'TEAM-13,#57', '--reason', 'needs the API change'];
  assert.equal((await env.jac(argv)).code, 0);
  const seen = writes(env).length;
  const again = await env.jac(argv);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(writes(env).length, seen);
  assert.match(again.stdout, /^TEAM-10: already up to date$/m);
});

test('block on an already flagged item adds the link without flagging again', async () => {
  const env = githubEnv();
  const r = await env.jac(['block', 'TEAM-17', '--on', 'TEAM-12']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(linkPosts(env).length, 1);
  assert.deepEqual(inwardBlockers(env, 'TEAM-17'), ['TEAM-12', 'TEAM-13']);
  assert.equal(flagPuts(env, 'TEAM-17').length, 0);
  assert.deepEqual(commentTexts(env, 'TEAM-17'), []);
});

test('block on a closed issue links it but does not flag', async () => {
  const env = githubEnv();
  const r = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-16']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(inwardBlockers(env, 'TEAM-10'), ['TEAM-16']);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, false);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), []);
});

test('no flagged field configured -> links only, one warning', async () => {
  const env = epicEnv({ codeHost: fakeHost([PR57]), mutate: (seed, config) => { config.fields.flagged = null; } });
  const r = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-13,TEAM-12']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr.split('no Flagged field configured').length - 1, 1, r.stderr);
  assert.equal(linkPosts(env).length, 2);
  assert.equal(flagPuts(env, 'TEAM-10').length, 0);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), []);
});

test('a failure after a write says what was written and what is left', async () => {
  const env = githubEnv();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-10/remotelink'));
  const r = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-13,#57', '--reason', "it's the API"]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: linked TEAM-13 blocks TEAM-10$/m);
  assert.match(r.stdout, /^to finish: jac block TEAM-10 --on '#57' --reason 'it'\\''s the API'$/m);
  assert.match(r.stderr, /stopped partway: socket hang up/);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, false);
});

test('unblock removes the wait and clears the flag only when nothing else blocks', async () => {
  const env = githubEnv();
  assert.equal((await env.jac(['block', 'TEAM-10', '--on', 'TEAM-13,#57', '--reason', 'needs the API change'])).code, 0);
  const comments = commentTexts(env, 'TEAM-10').length;

  let r = await env.jac(['unblock', 'TEAM-10', '--from', '#57']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(await waitsOf(env, 'TEAM-10'), []);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, true, 'TEAM-13 still blocks it');
  assert.match(r.stdout, /^TEAM-10 is no longer waiting on PR #57: API change$/m);

  r = await env.jac(['unblock', 'TEAM-10', '--from', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(inwardBlockers(env, 'TEAM-10'), []);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, false);
  assert.match(r.stdout, /^TEAM-10 is no longer blocked by TEAM-13$/m);
  assert.match(r.stdout, /^cleared the flag on TEAM-10$/m);
  // Clearing the flag posts no comment (spec section 14).
  assert.equal(commentTexts(env, 'TEAM-10').length, comments);
});

test('unblock keeps the flag while a wait remains, and accepts the wait by URL', async () => {
  const env = githubEnv({ mutate: (seed) => { issue(seed, 'TEAM-17').remoteLinks = [WAIT_57]; } });
  let r = await env.jac(['unblock', 'TEAM-17', '--from', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(inwardBlockers(env, 'TEAM-17'), []);
  assert.equal(env.state.issueByKey('TEAM-17').flagged, true);
  assert.doesNotMatch(r.stdout, /cleared the flag/);
  r = await env.jac(['unblock', 'TEAM-17', '--from', 'https://github.com/example/app/pull/57']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(remoteLinksOf(env, 'TEAM-17'), []);
  assert.equal(env.state.issueByKey('TEAM-17').flagged, false);
});

test('unblock leaves a flag jac did not set', async () => {
  // TEAM-12 is flagged by hand and nothing blocks it: there is nothing to
  // unblock, so nothing is written and the flag stays.
  const env = githubEnv({ mutate: (seed) => { issue(seed, 'TEAM-12').flagged = true; } });
  let r = await env.jac(['unblock', 'TEAM-12', '--from', 'TEAM-13']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /TEAM-12 is not blocked by TEAM-13/);
  r = await env.jac(['unblock', 'TEAM-12', '--from', '#57']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /TEAM-12 is not waiting on #57/);
  assert.equal(writes(env).length, 0);
  assert.equal(env.state.issueByKey('TEAM-12').flagged, true);
  r = await env.jac(['unblock', 'TEAM-12']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--from is required/);
});

test('unblock with the code host unavailable still removes a wait given by URL', async () => {
  const env = epicEnv({
    codeHost: fakeHost([], { unavailable: 'gh is not installed' }),
    mutate: (seed) => { issue(seed, 'TEAM-10').remoteLinks = [WAIT_57]; },
  });
  const r = await env.jac(['unblock', 'TEAM-10', '--from', 'https://github.com/example/app/pull/57']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(remoteLinksOf(env, 'TEAM-10'), []);
});

test('block and unblock read only the board and the code host', () => {
  for (const file of ['lib/commands/block.js', 'lib/waits.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8');
    assert.doesNotMatch(source, /snapshot|model\/meta|findIssue\b|ctx\.gh\b|putDescription|defaultRepo/, file);
  }
});
