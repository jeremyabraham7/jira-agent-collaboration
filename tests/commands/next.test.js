'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { epicEnv, cr, fakeHost } = require('../helpers');
const { JacError } = require('../../lib/errors');
const { createContext } = require('../../lib/cli/context');
const { loadChangeRequests, crForItem, itemKeysOf } = require('../../lib/commands/crs');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);
const keys = (list) => list.map((i) => i.key);

async function nextJson(env, argv) {
  const r = await env.jac(['next', ...argv, '--json']);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
}

// The lines under one heading of the text output, up to the next blank line.
function section(stdout, heading) {
  const lines = stdout.split('\n');
  const start = lines.indexOf(heading);
  if (start < 0) return null;
  const out = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('  ')) break;
    out.push(line.trim());
  }
  return out;
}

// The unindented lines of the text output: the title and the section headings.
const headings = (stdout) => stdout.split('\n').filter((l) => l && !l.startsWith(' ') && !/unavailable: /.test(l));

// Seeds an extra standard issue (TEAM-23 is the next free key).
const addIssue = (seed, fields) => seed.issues.push({
  type: 'Story', status: 'To Do', reporter: 'acc-alex', labels: [],
  created: '2026-11-02T10:00:00.000Z', updated: '2026-11-20T10:00:00.000Z', ...fields,
});

test('next --for sam separates late, yours and waiting on others', async () => {
  const env = epicEnv();
  const j = await nextJson(env, ['--for', 'sam']);
  assert.deepEqual(j.late.map((i) => i.key), ['TEAM-13']);
  // TEAM-17 is blocked by TEAM-13 (and flagged): waiting on its assignee, not yours.
  assert.deepEqual(j.waitingOnOthers.map((i) => [i.key, i.waitingOn[0].displayName]), [['TEAM-11', 'Jo Lindqvist'], ['TEAM-17', 'Sam Okafor']]);
  assert.ok(!j.late.some((i) => i.key === 'TEAM-11'));
  const team17 = j.waitingOnOthers[1];
  assert.deepEqual([team17.standing.reason, team17.blockers, team17.flagged],
    ['blocked by TEAM-13', [{ key: 'TEAM-13', status: 'To Do', assignee: 'Sam Okafor' }], true]);
  // Yours: in-sprint first (TEAM-10 is in the active Sprint 8), then by key; a
  // plain step counts; the Epics sam owns and the done TEAM-16 are not listed.
  assert.deepEqual(keys(j.yours), ['TEAM-10', 'TEAM-12', 'TEAM-19', 'TEAM-22']);
  assert.equal(j.backlog, 0);
  // TEAM-13 is a need assigned to sam, but late wins over waiting on you.
  assert.deepEqual(j.waitingOnYou, []);
  assert.deepEqual(j.ready, []);
  assert.deepEqual(j.changeRequests, []);
  assert.equal(j.codeHostUnavailable, null);
  assert.equal(j.late[0].standing.state, 'late');
  assert.equal(j.late[0].focusKey, 'TEAM-1');
  assert.equal(j.yours.find((i) => i.key === 'TEAM-19').focusKey, 'TEAM-1', 'a step reaches its Epic through its item');

  const { code, stdout } = await env.jac(['next', '--for', 'sam']);
  assert.equal(code, 0);
  assert.deepEqual(headings(stdout), ['Next for Sam Okafor (2026-11-23)', 'Late', 'Yours', 'Waiting on others']);
  assert.deepEqual(section(stdout, 'Late'), ['TEAM-13 Need Logo files — Sam Okafor · late: due 2026-11-20']);
  assert.deepEqual(section(stdout, 'Waiting on others'), [
    'TEAM-11 Work Address autocomplete — Sam Okafor · waiting on Jo Lindqvist',
    'TEAM-17 Work Brand the receipt page — Sam Okafor · waiting on Sam Okafor · ⚑ flagged · ⛔ TEAM-13 To Do, Sam Okafor',
  ]);
  assert.doesNotMatch(stdout, /backlog/);
  assert.doesNotMatch(stdout, /unavailable/);
});

test('next --for jo lists the verify step under waiting on you', async () => {
  const env = epicEnv();
  const j = await nextJson(env, ['--for', 'jo']);
  assert.deepEqual(keys(j.waitingOnYou), ['TEAM-18']);
  assert.equal(j.waitingOnYou[0].kind, 'verify');
  assert.equal(j.waitingOnYou[0].parentKey, 'TEAM-11');
  assert.deepEqual([j.late, j.yours, j.waitingOnOthers], [[], [], []]);
  const { stdout } = await env.jac(['next', '--for', 'jo']);
  assert.deepEqual(headings(stdout), ['Next for Jo Lindqvist (2026-11-23)', 'Waiting on you']);
  assert.deepEqual(section(stdout, 'Waiting on you'), ['TEAM-18 Verify Verify address autocomplete — Jo Lindqvist · due 2026-11-24']);
});

test('next --for alex lists a change request where alex is a requested reviewer', async () => {
  const codeHost = fakeHost([
    cr({ id: 41, title: 'TEAM-11 Address autocomplete', reviewers: [{ login: 'alex-r', state: 'requested' }] }),
    cr({ id: 42, title: 'Docs tweak', reviewers: [{ login: 'alex-r', state: 'requested' }] }),
    cr({ id: 43, title: 'TEAM-10 Payment form', reviewers: [{ login: 'alex-r', state: 'approved' }] }),
    cr({ id: 44, title: 'TEAM-12 Tax', reviewers: [{ login: 'sam-o', state: 'requested' }] }),
    cr({ id: 45, title: 'TEAM-13 Logo', draft: true, reviewers: [{ login: 'alex-r', state: 'requested' }] }),
    cr({ id: 46, title: 'TEAM-1 Epic-wide', reviewers: [{ login: 'alex-r', state: 'requested' }] }),
    cr({ id: 7, project: 'other/lib', title: 'TEAM-17 Receipt', reviewers: [{ login: 'alex-r', state: 'requested' }] }),
  ]);
  const env = epicEnv({ codeHost, mutate: (seed, config) => { config.codeHost.projects = ['example/app', 'other/lib']; } });
  const j = await nextJson(env, ['--for', 'alex']);
  // Decisions assigned to alex by due date, then the change requests naming an
  // item on the board. 42 names no key, 46 only an Epic, 43 is approved and 44 asks sam.
  assert.deepEqual(j.waitingOnYou.map((e) => e.key || e.name), ['TEAM-20', 'TEAM-14', 'PR #41', 'PR #45', 'PR other/lib#7']);
  const pr41 = j.waitingOnYou[2];
  assert.deepEqual([pr41.kind, pr41.project, pr41.id, pr41.items, pr41.url],
    ['changeRequest', 'example/app', 41, ['TEAM-11'], 'https://github.com/example/app/pull/41']);
  const { stdout } = await env.jac(['next', '--for', 'alex']);
  assert.deepEqual(section(stdout, 'Waiting on you'), [
    'TEAM-20 Decision Choose the email vendor — Alex Rivera · due 2026-11-25',
    'TEAM-14 Decision Pick the payment provider — Alex Rivera · due 2026-11-26',
    'PR #41 TEAM-11 Address autocomplete — review requested · TEAM-11',
    'PR #45 TEAM-13 Logo — review requested · draft · TEAM-13',
    'PR other/lib#7 TEAM-17 Receipt — review requested · TEAM-17',
  ]);
  // TEAM-11 still waits on Jo's open Verify step before any requested reviewer.
  const sam = await nextJson(env, ['--for', 'sam']);
  assert.equal(sam.waitingOnOthers[0].waitingOn[0].displayName, 'Jo Lindqvist');
});

test('waiting on others names the requested reviewers of an item with no Verify step', async () => {
  const codeHost = fakeHost([cr({ id: 44, title: 'TEAM-12 Tax', reviewers: [{ login: 'jo-l', state: 'requested' }, { login: 'outside-dev', state: 'requested' }] })]);
  const env = epicEnv({ codeHost, mutate: (seed) => { issue(seed, 'TEAM-12').status = 'In Review'; } });
  const j = await nextJson(env, ['--for', 'sam']);
  const team12 = j.waitingOnOthers.find((i) => i.key === 'TEAM-12');
  assert.deepEqual(team12.waitingOn, [{ accountId: 'acc-jo', displayName: 'Jo Lindqvist' }, { login: 'outside-dev' }]);
  const { stdout } = await env.jac(['next', '--for', 'sam']);
  assert.ok(section(stdout, 'Waiting on others').includes('TEAM-12 Work Tax rounding — Sam Okafor · waiting on Jo Lindqvist, outside-dev · release 1.4'), stdout);
});

test('sprint mode with no sprint field: nothing is backlog for want of a sprint, and no count line', async () => {
  const env = epicEnv({ mutate: (seed, config) => { config.dating = { mode: 'sprint' }; delete config.fields.sprint; } });
  const j = await nextJson(env, ['--for', 'sam']);
  assert.equal(j.backlog, 0);
  assert.ok(keys(j.yours).includes('TEAM-22'));
  assert.doesNotMatch((await env.jac(['next', '--for', 'sam'])).stdout, /backlog/);
});

// verify.mode "status": the item sits in Verifying with the reviewer field set
// and no Verify step; the owner stays the assignee.
function statusModeEnv(reviewerId) {
  const env = epicEnv({
    mutate: (seed, config) => {
      config.verify = { mode: 'status' };
      config.fields.reviewer = 'customfield_10030';
      issue(seed, 'TEAM-10').status = 'Verifying';
    },
  });
  env.state.issueByKey('TEAM-10').custom.customfield_10030 = { accountId: reviewerId };
  return env;
}

test('status mode: the reviewer sees the item under waiting on you, the owner under waiting on others', async () => {
  const env = statusModeEnv('acc-jo');
  const sam = await nextJson(env, ['--for', 'sam']);
  const team10 = sam.waitingOnOthers.find((i) => i.key === 'TEAM-10');
  assert.deepEqual(team10.waitingOn, [{ accountId: 'acc-jo', displayName: 'Jo Lindqvist' }]);
  assert.ok(!keys(sam.yours).includes('TEAM-10'));
  const jo = await nextJson(env, ['--for', 'jo']);
  assert.deepEqual(keys(jo.waitingOnYou), ['TEAM-18', 'TEAM-10']);
  const { stdout } = await env.jac(['next', '--for', 'jo']);
  assert.ok(section(stdout, 'Waiting on you').includes('TEAM-10 Work Build the payment form — Sam Okafor · waiting on Jo Lindqvist'), stdout);

  // Owner and reviewer at once: listed once, under waiting on you.
  const both = await nextJson(statusModeEnv('acc-sam'), ['--for', 'sam']);
  const all = [...both.late, ...both.waitingOnYou, ...both.yours, ...both.waitingOnOthers].map((i) => i.key);
  assert.equal(all.filter((k) => k === 'TEAM-10').length, 1);
  assert.ok(keys(both.waitingOnYou).includes('TEAM-10'));
});

test('GitLab: a reviewer who approved (seen in detail) is not waited on', async () => {
  // Summary reviewers on GitLab are always "requested"; the detail read has the real state.
  const summary = cr({ provider: 'gitlab', host: 'gitlab.com', id: 12, title: 'TEAM-12 Tax', reviewers: [{ login: 'jo-l', state: 'requested' }] });
  const codeHost = fakeHost([summary], { provider: 'gitlab' });
  const gets = [];
  codeHost.get = async (project, id, options) => {
    gets.push(id);
    return { ...summary, reviewers: [{ login: 'jo-l', state: 'approved' }] };
  };
  const env = epicEnv({ codeHost, mutate: (seed) => { issue(seed, 'TEAM-12').status = 'In Review'; } });
  const j = await nextJson(env, ['--for', 'sam']);
  const team12 = j.waitingOnOthers.find((i) => i.key === 'TEAM-12');
  assert.deepEqual(team12.waitingOn, []);
  assert.deepEqual(gets, [12], 'one detail read, for sam\'s own merge request');
  const { stdout } = await env.jac(['next', '--for', 'sam']);
  assert.ok(section(stdout, 'Waiting on others').includes('TEAM-12 Work Tax rounding — Sam Okafor · waiting: in review · release 1.4'), stdout);
});

test('GitLab: reviewer states never read are not "waiting on you" and not waited on', async () => {
  // The fake serves every change request unread, in detail too (the /reviewers read failed).
  const mr = (id, key, login) => cr({ provider: 'gitlab', host: 'gitlab.com', id, title: `${key} change`, author: { login: 'jo-l' }, reviewers: [{ login, state: 'requested' }] });
  const codeHost = fakeHost([mr(12, 'TEAM-12', 'alex-r')], { provider: 'gitlab', reviewerStatesRead: false });
  const env = epicEnv({ codeHost, mutate: (seed) => { issue(seed, 'TEAM-12').status = 'In Review'; } });
  const alex = await nextJson(env, ['--for', 'alex']);
  assert.deepEqual(alex.waitingOnYou.map((e) => e.key || e.name), ['TEAM-20', 'TEAM-14']);
  const sam = await nextJson(env, ['--for', 'sam']);
  const team12 = sam.waitingOnOthers.find((i) => i.key === 'TEAM-12');
  assert.deepEqual([team12.waitingOn, team12.standing.reason], [[], 'in review (review state unknown: alex-r)']);
  // Read in detail with states, the same request is waiting on alex again.
  const readable = fakeHost([mr(12, 'TEAM-12', 'alex-r')], { provider: 'gitlab', reviewerStatesRead: false });
  const inner = readable.get;
  readable.get = async (...args) => ({ ...(await inner(...args)), reviewerStatesRead: true });
  const env2 = epicEnv({ codeHost: readable, mutate: (seed) => { issue(seed, 'TEAM-12').status = 'In Review'; } });
  assert.deepEqual((await nextJson(env2, ['--for', 'alex'])).waitingOnYou.map((e) => e.key || e.name), ['TEAM-20', 'TEAM-14', 'MR !12']);
  const sam2 = await nextJson(env2, ['--for', 'sam']);
  assert.deepEqual(sam2.waitingOnOthers.find((i) => i.key === 'TEAM-12').waitingOn, [{ accountId: 'acc-alex', displayName: 'Alex Rivera' }]);
});

test('step mode: an open Verify step decides who an item in review waits on, not the reviewer field', async () => {
  // TEAM-11 is in review with Jo's open Verify step TEAM-18; alex is in its reviewer field.
  const env = epicEnv({ mutate: (seed, config) => { config.fields.reviewer = 'customfield_10030'; } });
  env.state.issueByKey('TEAM-11').custom.customfield_10030 = { accountId: 'acc-alex' };
  const alex = await nextJson(env, ['--for', 'alex']);
  assert.ok(!keys(alex.waitingOnYou).includes('TEAM-11'), JSON.stringify(alex.waitingOnYou));
  const jo = await nextJson(env, ['--for', 'jo']);
  assert.ok(keys(jo.waitingOnYou).includes('TEAM-18'));
  const sam = await nextJson(env, ['--for', 'sam']);
  assert.deepEqual(sam.waitingOnOthers.find((i) => i.key === 'TEAM-11').waitingOn, [{ accountId: 'acc-jo', displayName: 'Jo Lindqvist' }]);
});

test('with nothing in Jira and an unreadable code host, next says review requests could not be checked', async () => {
  const env = epicEnv({
    codeHost: fakeHost([], { unavailable: 'gh is not installed' }),
    mutate: (seed) => { for (const i of seed.issues) delete i.assignee; },
  });
  const { stdout } = await env.jac(['next', '--for', 'sam']);
  assert.equal(stdout, 'Next for Sam Okafor (2026-11-23)\n\nNothing waiting in Jira; review requests could not be checked.\n\npull requests unavailable: gh is not installed\n');
});

test('a review request that names only a closed item is not waiting on you', async () => {
  const codeHost = fakeHost([cr({ id: 41, title: 'TEAM-16 Cart summary follow-up', reviewers: [{ login: 'alex-r', state: 'requested' }] })]);
  const j = await nextJson(epicEnv({ codeHost }), ['--for', 'alex']);
  assert.deepEqual(j.waitingOnYou.map((e) => e.key || e.name), ['TEAM-20', 'TEAM-14']);
});

test('next --for me finds the caller\'s code-host login through whoami when people has none', async () => {
  const codeHost = fakeHost([cr({ id: 41, title: 'TEAM-11 Address autocomplete', reviewers: [{ login: 'alex-r', state: 'requested' }] })]);
  const env = epicEnv({ codeHost, mutate: (seed, config) => { delete config.people.alex.login; } });
  const j = await nextJson(env, ['--for', 'me']);
  assert.deepEqual(j.waitingOnYou.map((e) => e.key || e.name), ['TEAM-20', 'TEAM-14', 'PR #41']);
  // Without --for it is the caller's view as well.
  const plain = await nextJson(env, []);
  assert.deepEqual(plain.waitingOnYou.map((e) => e.key || e.name), ['TEAM-20', 'TEAM-14', 'PR #41']);
  // Another person with no login gets no change requests: whoami is the caller, not them.
  const mine = fakeHost([cr({ id: 41, title: 'TEAM-11 x', author: { login: 'alex-r' } })]);
  const sam = await nextJson(epicEnv({ codeHost: mine, mutate: (seed, config) => { delete config.people.sam.login; } }), ['--for', 'sam']);
  assert.deepEqual(sam.changeRequests, []);
});

test('sprint mode puts ended-sprint work in late and excludes backlog from yours', async () => {
  const env = epicEnv({ mutate: (seed, config) => { config.dating = { mode: 'sprint' }; } });
  const j = await nextJson(env, ['--for', 'sam']);
  // TEAM-13 is past its due date; TEAM-12 is only in the closed Sprint 7.
  assert.deepEqual(keys(j.late), ['TEAM-13', 'TEAM-12']);
  assert.equal(j.late[1].standing.reason, 'sprint Sprint 7 ended 2026-11-20');
  // TEAM-22 is in no sprint: backlog, not yours, and counted. TEAM-17 (also in
  // no sprint) is blocked, so it waits instead.
  assert.deepEqual(keys(j.yours), ['TEAM-10', 'TEAM-19']);
  assert.deepEqual(keys(j.waitingOnOthers), ['TEAM-11', 'TEAM-17']);
  assert.equal(j.backlog, 1);
  const { stdout } = await env.jac(['next', '--for', 'sam']);
  assert.match(stdout, /\n\n1 of yours is in the backlog \(later or in no sprint\) — see jac focus\n$/);
  assert.match(stdout, /TEAM-12 Work Tax rounding — Sam Okafor · late: sprint Sprint 7 ended 2026-11-20 · release 1\.4/);
});

test('ready to pick up excludes later-labeled items', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      addIssue(seed, { key: 'TEAM-23', summary: 'Saved cards', parent: 'TEAM-1' });
      addIssue(seed, { key: 'TEAM-24', summary: 'Welcome email', parent: 'TEAM-2' });
      addIssue(seed, { key: 'TEAM-25', summary: 'Card icons', parent: 'TEAM-1', status: 'In Progress' });
      addIssue(seed, { key: 'TEAM-26', type: 'Task', summary: 'Ask legal', parent: 'TEAM-1', labels: ['jac-need'] });
    },
  });
  const j = await nextJson(env, ['--for', 'sam']);
  // TEAM-15 is later; TEAM-24's Epic has not started; TEAM-25 is past
  // backlog; TEAM-26 is a need, not work.
  assert.deepEqual(keys(j.ready), ['TEAM-23']);
  const { stdout } = await env.jac(['next', '--for', 'sam']);
  assert.deepEqual(section(stdout, 'Ready to pick up (unassigned)'), ['TEAM-23 Work Saved cards — unassigned · undated']);

  const unlabeled = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-15').labels = []; } });
  assert.deepEqual(keys((await nextJson(unlabeled, ['--for', 'sam'])).ready), ['TEAM-15']);
  // The title says the list is not the person's own: the same for every --for.
  const sam = (await unlabeled.jac(['next', '--for', 'sam'])).stdout;
  assert.ok(sam.split('\n').includes('Ready to pick up (unassigned)'), sam);
  assert.equal(section(sam, 'Ready to pick up'), null);
});

test('sprint mode: ready to pick up is unassigned backlog work in an active sprint', async () => {
  const env = epicEnv({
    mutate: (seed, config) => {
      config.dating = { mode: 'sprint' };
      issue(seed, 'TEAM-15').sprints = [8];
      addIssue(seed, { key: 'TEAM-23', summary: 'Saved cards', parent: 'TEAM-2', sprints: [8] });
      addIssue(seed, { key: 'TEAM-24', summary: 'Card icons', parent: 'TEAM-1' });
      addIssue(seed, { key: 'TEAM-25', summary: 'Old idea', parent: 'TEAM-1', sprints: [7] });
    },
  });
  // TEAM-15 is still later; TEAM-23 is in Sprint 8 (its Epic's state does not
  // matter in sprint mode); TEAM-24 is in no sprint; TEAM-25's sprint closed.
  assert.deepEqual(keys((await nextJson(env, ['--for', 'sam'])).ready), ['TEAM-23']);
});

test('change requests: the person\'s open ones with one hint each, read in detail', async () => {
  const codeHost = fakeHost([
    cr({ id: 51, title: 'TEAM-10 Form', draft: true, mergeability: 'conflict' }),
    cr({ id: 52, title: 'TEAM-12 Tax', mergeability: 'conflict', checks: 'failure' }),
    cr({ id: 53, title: 'TEAM-17 Receipt', checks: 'failure', approval: { approved: true, required: 1, left: 0 } }),
    cr({ id: 54, title: 'TEAM-19 Validation', approval: { approved: true, required: null, left: null } }),
    cr({ id: 55, title: 'Cleanup' }),
    cr({ id: 56, title: 'TEAM-14 Provider', author: { login: 'alex-r' } }),
    cr({ id: 57, title: 'TEAM-10 Old', state: 'merged' }),
  ]);
  const gets = [];
  const realGet = codeHost.get;
  codeHost.get = async (project, id, options) => { gets.push([project, id, options]); return realGet(project, id, options); };
  const env = epicEnv({ codeHost });
  const j = await nextJson(env, ['--for', 'sam']);
  assert.deepEqual(j.changeRequests.map((c) => [c.name, c.hint]), [
    ['PR #51', 'draft'], ['PR #52', 'conflict'], ['PR #53', 'failing checks'], ['PR #54', 'approved'], ['PR #55', null],
  ]);
  assert.deepEqual(j.changeRequests[0].items, ['TEAM-10']);
  assert.deepEqual(j.changeRequests[4].items, []);
  // Only sam's own change requests are read in detail.
  assert.deepEqual(gets.map(([p, id, o]) => [p, id, o.detail]), [51, 52, 53, 54, 55].map((id) => ['example/app', id, true]));
  const { stdout } = await env.jac(['next', '--for', 'sam']);
  assert.deepEqual(section(stdout, 'Pull requests'), [
    'PR #51 TEAM-10 Form — draft',
    'PR #52 TEAM-12 Tax — conflict',
    'PR #53 TEAM-17 Receipt — failing checks',
    'PR #54 TEAM-19 Validation — approved',
    'PR #55 Cleanup',
  ]);
  assert.equal(headings(stdout).at(-1), 'Pull requests');
});

test('an unavailable code host prints one line and every Jira section', async () => {
  const env = epicEnv({ codeHost: fakeHost([], { unavailable: 'gh is not installed' }) });
  const { stdout, code } = await env.jac(['next', '--for', 'sam']);
  assert.equal(code, 0);
  assert.match(stdout, /pull requests unavailable: gh is not installed/);
  assert.match(stdout, /TEAM-13/);
  assert.equal(stdout.match(/unavailable/g).length, 1);
  assert.deepEqual(headings(stdout), ['Next for Sam Okafor (2026-11-23)', 'Late', 'Yours', 'Waiting on others']);
  assert.ok(stdout.endsWith('\npull requests unavailable: gh is not installed\n'));
  const j = await nextJson(env, ['--for', 'sam']);
  assert.equal(j.codeHostUnavailable, 'gh is not installed');
  assert.deepEqual(keys(j.late), ['TEAM-13']);
  assert.equal(keys(j.yours).length, 4);
  // Jo's Jira part of "waiting on you" still prints.
  assert.deepEqual(keys((await nextJson(env, ['--for', 'jo'])).waitingOnYou), ['TEAM-18']);
});

test('a hanging code host does not hang next', async () => {
  // The fake with hang: true answers available() false with "gh timed out".
  const env = epicEnv({ codeHost: fakeHost([], { hang: true }) });
  const { stdout, code } = await env.jac(['next', '--for', 'sam']);
  assert.equal(code, 0);
  assert.equal(stdout.match(/unavailable/g).length, 1);
  assert.match(stdout, /\npull requests unavailable: gh timed out\n$/);
  assert.match(stdout, /TEAM-13/);

  // A host that says it is available, then times out on the list read.
  const timesOut = fakeHost([]);
  timesOut.listOpen = async () => {
    throw Object.assign(new JacError('pull requests unavailable: gh timed out'), { code: 'ETIMEDOUT' });
  };
  const late = epicEnv({ codeHost: timesOut });
  const r = await late.jac(['next', '--for', 'sam']);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.match(/unavailable/g).length, 1);
  assert.match(r.stdout, /\npull requests unavailable: gh timed out\n$/);
});

test('an unconfigured code host prints the change-request line', async () => {
  const env = epicEnv({ remote: 'git@code.example.com:example/app.git', mutate: (seed, config) => { delete config.codeHost; } });
  delete env.deps.codeHost;
  const { stdout, code } = await env.jac(['next', '--for', 'sam']);
  assert.equal(code, 0);
  assert.match(stdout, /\nchange requests unavailable: no code host configured \(set codeHost.provider in .jira-agent.json\)\n$/);
  assert.match(stdout, /TEAM-13/);
});

test('next reads no fact from description text: a "Waiting on PR:" line is not a wait', async () => {
  const env = epicEnv({
    mutate: (seed) => { issue(seed, 'TEAM-10').description = 'Waiting on PR: https://github.com/example/app/pull/57\nDue: 2026-11-01'; },
  });
  const j = await nextJson(env, ['--for', 'sam']);
  assert.deepEqual(keys(j.waitingOnOthers), ['TEAM-11', 'TEAM-17']);
  assert.equal(j.yours[0].key, 'TEAM-10');
  assert.equal(j.yours[0].standing.state, 'undated');
});

test('next renders issues the config does not know', async () => {
  // Unmapped status (Parked), an unlisted type (a Spike) and a Verify step
  // assigned to someone outside people (Pat Quinn).
  const env = epicEnv({
    mutate: (seed) => {
      seed.issueTypes.push({ id: '10777', name: 'Spike', subtask: false, hierarchyLevel: 0 });
      addIssue(seed, { key: 'TEAM-23', type: 'Spike', summary: 'Try a new index', status: 'Parked', parent: 'TEAM-3', assignee: 'acc-sam' });
      issue(seed, 'TEAM-10').status = 'Verifying';
      addIssue(seed, { key: 'TEAM-24', type: 'Sub-task', summary: 'Check the form', parent: 'TEAM-10', labels: ['jac-verify'], assignee: 'acc-pat', duedate: '2026-11-25' });
    },
  });
  const { code, stdout, stderr } = await env.jac(['next', '--for', 'sam']);
  assert.equal(code, 0, stderr);
  assert.ok(section(stdout, 'Yours').includes('TEAM-23 Other Try a new index — Sam Okafor'), stdout);
  assert.ok(section(stdout, 'Waiting on others').includes('TEAM-10 Work Build the payment form — Sam Okafor · waiting on Pat Quinn'), stdout);
  const j = await nextJson(env, ['--for', 'sam']);
  assert.equal(j.yours.find((i) => i.key === 'TEAM-23').kind, 'other');
});

test('next --with keeps the issues every named person is in on', async () => {
  const env = epicEnv();
  // alex's decisions: TEAM-14 is watched by sam, TEAM-20 is not.
  const j = await nextJson(env, ['--for', 'alex', '--with', 'sam']);
  assert.deepEqual(keys(j.waitingOnYou), ['TEAM-14']);
  assert.deepEqual(keys((await nextJson(env, ['--for', 'alex', '--with', 'sam,jo'])).waitingOnYou), []);
  // The assignee is in on an issue: sam's own items need no watch.
  assert.deepEqual(keys((await nextJson(env, ['--for', 'sam', '--with', 'sam'])).late), ['TEAM-13']);
  const bare = await env.jac(['next', '--with']);
  assert.equal(bare.code, 1);
  assert.match(bare.stderr, /--with needs names/);
  const unknown = await env.jac(['next', '--with', 'nobody']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /unknown person "nobody"/);
});

test('next rejects an unknown person and a bare --for', async () => {
  const env = epicEnv();
  const r = await env.jac(['next', '--for', 'nobody']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unknown person "nobody"/);
  const bare = await env.jac(['next', '--for']);
  assert.equal(bare.code, 1);
  assert.match(bare.stderr, /--for needs a person/);
});

test('next with nothing to do says so', async () => {
  const env = epicEnv({ mutate: (seed) => { for (const i of seed.issues) delete i.assignee; } });
  const { code, stdout } = await env.jac(['next', '--for', 'sam']);
  assert.equal(code, 0);
  assert.equal(stdout, 'Next for Sam Okafor (2026-11-23)\n\nNothing to do.\n');
});

// ---- crs.js -----------------------------------------------------------------

const ctxFor = (codeHost, projects, codeProject = 'example/app') => ({
  codeHost,
  config: { codeHost: { projects } },
  codeProject: async () => codeProject,
});

test('loadChangeRequests keeps the other projects when one project fails', async () => {
  const host = fakeHost([cr({ id: 1, title: 'TEAM-10 a' }), cr({ id: 2, project: 'other/lib', title: 'TEAM-11 b' })]);
  const realList = host.listOpen;
  host.listOpen = async (project, o) => {
    if (project === 'example/web') throw new Error('HTTP 404: Could not resolve to a Repository');
    return realList(project, o);
  };
  const r = await loadChangeRequests(ctxFor(host, ['example/app', 'example/web', 'other/lib']));
  assert.deepEqual(r.list.map((c) => c.id), [1, 2]);
  assert.equal(r.unavailable, 'example/web: HTTP 404: Could not resolve to a Repository');
  assert.match(r.error.message, /404/);
});

test('loadChangeRequests never gives an empty unavailable reason', async () => {
  const host = fakeHost([]);
  host.listOpen = async () => { throw new Error(''); };
  const r = await loadChangeRequests(ctxFor(host, ['example/app']));
  assert.deepEqual(r.list, []);
  assert.equal(r.unavailable, 'read failed');
  const down = await loadChangeRequests(ctxFor(fakeHost([], { unavailable: 'gh is not installed' }), []));
  assert.deepEqual([down.list, down.unavailable, down.error], [[], 'gh is not installed', null]);
});

test('loadChangeRequests reads the context project when none is listed, and in detail on request', async () => {
  const host = fakeHost([cr({ id: 1, title: 'TEAM-10 a' }), cr({ id: 2, title: 'TEAM-11 b', draft: true })]);
  const gets = [];
  const realGet = host.get;
  host.get = async (project, id, o) => { gets.push([project, id, o.detail]); return realGet(project, id, o); };
  const plain = await loadChangeRequests(ctxFor(host, []));
  assert.deepEqual(plain.list.map((c) => c.id), [1, 2]);
  assert.deepEqual(gets, []);
  const detailed = await loadChangeRequests(ctxFor(host, []), { detail: true });
  assert.deepEqual(detailed.list.map((c) => c.id), [1, 2]);
  assert.deepEqual(gets, [['example/app', 1, true], ['example/app', 2, true]]);
  // A detail read that fails keeps the summary.
  host.get = async () => { throw new Error('boom'); };
  const kept = await loadChangeRequests(ctxFor(host, []), { detail: true });
  assert.deepEqual(kept.list.map((c) => c.id), [1, 2]);
  assert.equal(kept.unavailable, null);
});

test('crForItem and itemKeysOf match change requests to board items', async () => {
  const env = epicEnv();
  const ctx = await createContext(env.deps, {});
  const board = await ctx.board();
  const a = cr({ id: 1, title: 'TEAM-11 and TEAM-1 and TEAM-18 and TEAM-99' });
  const b = cr({ id: 2, title: 'TEAM-11 again' });
  const c = cr({ id: 3, title: 'TEAM-11 merged', state: 'merged' });
  assert.deepEqual(itemKeysOf(a, board), ['TEAM-11'], 'an Epic, a step and an unknown key are not items');
  assert.deepEqual(itemKeysOf(cr({ id: 4, title: 'TEAM-16 and TEAM-12' }), board), ['TEAM-12'], 'a closed item is not listed');
  assert.deepEqual(crForItem([a, b, c], 'TEAM-11').map((x) => x.id), [1, 2]);
  assert.deepEqual(crForItem([a, b, c], 'team-11').map((x) => x.id), [1, 2]);
  assert.deepEqual(crForItem([a, b], 'TEAM-12'), []);
});

// ---- after a hand-back --------------------------------------------------------
// TEAM-11 (Sam's) was handed back to In Progress; PR #44 (by sam-o) names it and
// jo-l's latest review asks for changes.
const handedBack = (reviewers = [{ login: 'jo-l', state: 'changes_requested' }], o = {}, hostOptions = {}) => epicEnv({
  codeHost: fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete', author: { login: 'sam-o' }, reviewers, ...o })], hostOptions),
  mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-11').status = 'In Progress'; },
});

test('the owner sees an item whose review asks for changes under waiting on you, with who asked', async () => {
  const env = handedBack();
  const r = await env.jac(['next', '--for', 'sam']);
  assert.equal(r.code, 0, r.stderr);
  const waiting = r.stdout.split('\n\n').find((b) => b.startsWith('Waiting on you'));
  assert.ok(waiting, r.stdout);
  assert.match(waiting, /^ {2}TEAM-11 Work Address autocomplete — Sam Okafor · undated · changes requested on PR #44 by Jo Lindqvist$/m);
  assert.doesNotMatch(r.stdout.split('\n\n').find((b) => b.startsWith('Yours')) || '', /TEAM-11/);

  const json = JSON.parse((await env.jac(['next', '--for', 'sam', '--json'])).stdout);
  const entry = json.waitingOnYou.find((v) => v.key === 'TEAM-11');
  assert.deepEqual(entry.changesRequested, [{ name: 'PR #44', url: 'https://github.com/example/app/pull/44', by: ['Jo Lindqvist'] }]);
});

test('a re-requested or approved review, a draft, or an item still in review is not a hand-back for next', async () => {
  for (const env of [
    handedBack([{ login: 'jo-l', state: 'requested' }]),
    handedBack([{ login: 'jo-l', state: 'approved' }]),
    // GitLab states never read (the /reviewers call failed): not guessed.
    handedBack(undefined, {}, { reviewerStatesRead: false }),
    handedBack(undefined, { draft: true }),
  ]) {
    const r = await env.jac(['next', '--for', 'sam']);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /changes requested/);
    assert.match(r.stdout.split('\n\n').find((b) => b.startsWith('Yours')), /TEAM-11/);
  }
});

test('an item of yours still in review whose open request asks for changes is waiting on you; one with none asked is waiting on others, as before', async () => {
  // A part handed over with --part may ask for changes while another request keeps the item in review.
  const inReview = epicEnv({ codeHost: fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete', reviewers: [{ login: 'jo-l', state: 'changes_requested' }] })]) });
  const r = await inReview.jac(['next', '--for', 'sam']);
  assert.equal(r.code, 0, r.stderr);
  const blocks = r.stdout.split('\n\n');
  const waitingOnYou = blocks.find((b) => b.startsWith('Waiting on you')) || '';
  // Led by the requested changes; not also "waiting on" the reviewer who asked (Jo, its Verify step's assignee).
  assert.match(waitingOnYou, /^ {2}TEAM-11 Work Address autocomplete — Sam Okafor · changes requested on PR #44 by Jo Lindqvist$/m, r.stdout);
  assert.doesNotMatch(blocks.find((b) => b.startsWith('Waiting on others')) || '', /TEAM-11/);

  const asked = epicEnv({ codeHost: fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete', reviewers: [{ login: 'jo-l', state: 'requested' }] })]) });
  const q = await asked.jac(['next', '--for', 'sam']);
  assert.doesNotMatch(q.stdout, /changes requested/);
  assert.match(q.stdout.split('\n\n').find((b) => b.startsWith('Waiting on others')) || '', /TEAM-11/);
});

test('next labels a login not in people, and joins reviewer names with "and"', async () => {
  const env = handedBack([{ login: 'jo-l', state: 'changes_requested' }, { login: 'lint-bot', state: 'changes_requested' }]);
  const r = await env.jac(['next', '--for', 'sam']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /· changes requested on PR #44 by Jo Lindqvist and lint-bot \(not in people\)$/m);
});
