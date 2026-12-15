'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { epicEnv, cr, fakeHost } = require('../helpers');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);

// TEAM-1 on the Epic fixture in dates mode, today 2026-11-23.
const TEAM_1 = [
  'TEAM-1 Checkout redesign — In Progress (Launch)',
  'Start: none · Due: 2026-12-04',
  '',
  'Decisions',
  '  TEAM-14 Decision Pick the payment provider — Alex Rivera · due 2026-11-26',
  '',
  'Needs',
  '  TEAM-13 Need Logo files — Sam Okafor · late: due 2026-11-20',
  '',
  'Work',
  '  TEAM-11 Work Address autocomplete — Sam Okafor · waiting on Jo Lindqvist',
  '      TEAM-18 Verify Verify address autocomplete — Jo Lindqvist · due 2026-11-24',
  '  TEAM-10 Work Build the payment form — Sam Okafor · undated',
  '      TEAM-19 Step Add field validation — Sam Okafor',
  '  TEAM-12 Work Tax rounding — Sam Okafor · undated · release 1.4',
  '  TEAM-17 Work Brand the receipt page — Sam Okafor · waiting on Sam Okafor · ⚑ flagged · ⛔ TEAM-13 To Do, Sam Okafor',
  '  TEAM-15 Work Coupon field overflows on small screens — unassigned · backlog',
  '  1 done',
  '',
].join('\n');

test('focus groups by kind and indents steps under their item', async () => {
  const env = epicEnv();
  const { code, stdout, stderr } = await env.jac(['focus', 'TEAM-1']);
  assert.equal(code, 0, stderr);
  assert.match(stdout, /Decisions\n\s+TEAM-14 /);
  assert.match(stdout, /TEAM-11 .*waiting on Jo Lindqvist\n\s+TEAM-18 Verify/);
  assert.doesNotMatch(stdout, /Dev:|Need:|Decide:/);
  // Work by stage: in review first, then developing (by key), then backlog; done is a count.
  assert.equal(stdout, TEAM_1);
});

test('focuses prints one line per Epic with late and waiting counts', async () => {
  const env = epicEnv();
  const { code, stdout, stderr } = await env.jac(['focuses']);
  assert.equal(code, 0, stderr);
  assert.match(stdout, /TEAM-1 .*1 late.*2 waiting/);
  assert.equal(stdout, [
    'TEAM-1 Checkout redesign — developing · 7 open · 1 late · 2 waiting · start none · due 2026-12-04',
    'TEAM-2 Onboarding emails — backlog · 2 open · 0 late · 0 waiting · start 2026-11-27 · due none',
    'TEAM-3 Search indexing — backlog · 1 open · 0 late · 0 waiting · start 2026-12-20 · due none',
    '',
  ].join('\n'));

  const one = await env.jac(['focuses', '--initiative', 'platform']);
  assert.equal(one.stdout, 'TEAM-3 Search indexing — backlog · 1 open · 0 late · 0 waiting · start 2026-12-20 · due none\n');
  const bad = await env.jac(['focuses', '--initiative', 'nope']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /unknown initiative "nope"/);
});

test('focuses --json prints the board focuses with their counts', async () => {
  const env = epicEnv();
  const data = JSON.parse((await env.jac(['focuses', '--json'])).stdout);
  assert.deepEqual(data.map((f) => [f.key, f.stage, f.initiative, f.openItems, f.late, f.waiting]), [
    ['TEAM-1', 'developing', 'Launch', 7, 1, 2],
    ['TEAM-2', 'backlog', 'Launch', 2, 0, 0],
    ['TEAM-3', 'backlog', 'Platform', 1, 0, 0],
  ]);
  assert.equal(data[0].due, '2026-12-04');
  assert.equal(data[0].items, undefined, 'items are counted, not listed');
});

test('focus on an item key says what it is', async () => {
  const env = epicEnv();
  const item = await env.jac(['focus', 'TEAM-10']);
  assert.equal(item.code, 1);
  assert.match(item.stderr, /TEAM-10 is an item under TEAM-1/);
  assert.equal(item.stdout, '');
  const step = await env.jac(['focus', 'TEAM-18']);
  assert.equal(step.code, 1);
  assert.match(step.stderr, /TEAM-18 is a step under TEAM-11/);
});

test('focus resolves a name, honors --initiative and the branch, and needs a token', async () => {
  const env = epicEnv();
  assert.match((await env.jac(['focus', 'checkout'])).stdout, /^TEAM-1 Checkout redesign/);

  // "in" is in "Onboarding" (TEAM-2) and "indexing" (TEAM-3); the Platform branch narrows it.
  const ambiguous = await env.jac(['focus', 'in']);
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.stderr, /ambiguous/);
  const byBranch = epicEnv({ branch: 'feat/platform/index' });
  assert.match((await byBranch.jac(['focus', 'in'])).stdout, /^TEAM-3 Search indexing — To Do \(Platform\)/);
  assert.match((await env.jac(['focus', 'in', '--initiative', 'Platform'])).stdout, /^TEAM-3 /);

  const missing = await env.jac(['focus']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /usage: jac focus <focus>/);
});

test('focus --json emits kind, stage, sprints and releases', async () => {
  const env = epicEnv();
  const { code, stdout } = await env.jac(['focus', 'TEAM-1', '--json']);
  assert.equal(code, 0);
  const data = JSON.parse(stdout);
  assert.equal(data.focus.key, 'TEAM-1');
  assert.equal(data.focus.stage, 'developing');
  assert.equal(data.focus.items, undefined);
  assert.deepEqual(data.items.map((i) => i.key), ['TEAM-10', 'TEAM-11', 'TEAM-12', 'TEAM-13', 'TEAM-14', 'TEAM-15', 'TEAM-16', 'TEAM-17']);
  const byKey = Object.fromEntries(data.items.map((i) => [i.key, i]));
  assert.equal(byKey['TEAM-12'].kind, 'work');
  assert.equal(byKey['TEAM-12'].stage, 'developing');
  assert.deepEqual(byKey['TEAM-12'].sprints.map((s) => [s.id, s.name, s.state]), [[7, 'Sprint 7', 'closed']]);
  assert.deepEqual(byKey['TEAM-12'].releases.map((r) => [r.name, r.released]), [['1.4', false]]);
  assert.equal(byKey['TEAM-13'].kind, 'need');
  assert.deepEqual(byKey['TEAM-13'].standing, { state: 'late', waitingOn: [], reason: 'due 2026-11-20' });
  assert.equal(byKey['TEAM-14'].kind, 'decision');
  assert.equal(byKey['TEAM-11'].stage, 'in-review');
  assert.equal(byKey['TEAM-11'].standing.state, 'waiting');
  assert.deepEqual(byKey['TEAM-11'].standing.waitingOn, [{ accountId: 'acc-jo', displayName: 'Jo Lindqvist' }]);
  assert.equal(byKey['TEAM-11'].steps[0].key, 'TEAM-18');
  assert.equal(byKey['TEAM-11'].steps[0].kind, 'verify');
  assert.equal(byKey['TEAM-11'].steps[0].standing.state, 'on-track');
  assert.deepEqual(data.changeRequests, []);
  assert.equal(data.codeHostUnavailable, null);
  assert.deepEqual(data.updates, []);
  assert.deepEqual(data.comments, []);
});

test('focus prints the Epic links, updates and recent comments', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-2').comments = [
        { author: 'acc-alex', body: 'Updates (Alex Rivera)\n- 2026-11-20: Vendor shortlist done\n- 2026-11-22: Templates drafted', created: '2026-11-22T09:00:00.000Z' },
        { author: 'acc-pat', body: 'The vendor   sent\na quote.', created: '2026-11-21T09:00:00.000Z' },
        { author: 'acc-sam', body: 'x'.repeat(300), created: '2026-11-22T10:00:00.000Z' },
      ];
    },
  });
  const { code, stdout, stderr } = await env.jac(['focus', 'TEAM-2']);
  assert.equal(code, 0, stderr);
  assert.equal(stdout, [
    'TEAM-2 Onboarding emails — To Do (Launch)',
    'Start: 2026-11-27 · Due: none',
    '',
    'Decisions',
    '  TEAM-20 Decision Choose the email vendor — Alex Rivera · due 2026-11-25',
    '',
    'Work',
    '  TEAM-21 Work Welcome email — Pat Quinn · undated',
    '',
    'Links',
    '  is blocked by TEAM-20 Choose the email vendor (To Do)',
    '',
    'Updates',
    '  2026-11-20 Alex Rivera: Vendor shortlist done',
    '  2026-11-22 Alex Rivera: Templates drafted',
    '',
    'Recent comments',
    '  2026-11-21 Pat Quinn: The vendor sent a quote.',
    `  2026-11-22 Sam Okafor: ${'x'.repeat(200)}… (200 of 300 characters)`,
    'Cut short above. Read in full: jac comments TEAM-2',
    '',
  ].join('\n'));
});

test('focus marks a cut Updates line, keeps a 200-character one whole, and never cuts --json', async () => {
  const long = `${'u'.repeat(250)}`;
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-2').comments = [
        { author: 'acc-alex', body: `Updates (Alex Rivera)\n- 2026-11-20: ${long}`, created: '2026-11-22T09:00:00.000Z' },
        { author: 'acc-pat', body: `${'p'.repeat(200)}`, created: '2026-11-21T09:00:00.000Z' },
        { author: 'acc-sam', body: 'Fine \u001b[2Jnow\u0007', created: '2026-11-21T10:00:00.000Z' },
      ];
    },
  });
  const { stdout } = await env.jac(['focus', 'TEAM-2']);
  assert.ok(stdout.includes(`  2026-11-20 Alex Rivera: ${'u'.repeat(200)}… (200 of 250 characters)\n`), stdout);
  assert.ok(stdout.includes(`  2026-11-21 Pat Quinn: ${'p'.repeat(200)}\n`), stdout);
  assert.ok(stdout.includes('  2026-11-21 Sam Okafor: Fine now\n'), stdout);
  assert.equal(stdout.split('\n').filter((l) => l.startsWith('Cut short above.')).length, 1);
  const data = JSON.parse((await env.jac(['focus', 'TEAM-2', '--json'])).stdout);
  assert.equal(data.updates[0].text, long);
  assert.equal(data.comments[0].text, 'p'.repeat(200));
});

test('focus prints no read-in-full line when nothing was cut', async () => {
  const env = epicEnv({
    mutate: (seed) => { issue(seed, 'TEAM-2').comments = [{ author: 'acc-pat', body: 'Short.', created: '2026-11-21T09:00:00.000Z' }]; },
  });
  assert.doesNotMatch((await env.jac(['focus', 'TEAM-2'])).stdout, /Cut short|jac comments/);
});

test('focus lists change requests on the focus and waits on their requested reviewers', async () => {
  const host = fakeHost([
    cr({ id: 12, title: 'TEAM-11 Address autocomplete', sourceBranch: 'feat/TEAM-11', reviewers: [{ login: 'alex-r', state: 'requested' }] }),
    cr({ id: 13, title: 'TEAM-22 Index rebuild job', sourceBranch: 'feat/TEAM-22', draft: true }),
  ]);
  const env = epicEnv({ codeHost: host, mutate: (seed) => { issue(seed, 'TEAM-18').status = 'Done'; } });
  const { code, stdout, stderr } = await env.jac(['focus', 'TEAM-1']);
  assert.equal(code, 0, stderr);
  assert.match(stdout, /\n {2}TEAM-11 Work Address autocomplete — Sam Okafor · waiting on Alex Rivera\n/);
  assert.match(stdout, /\nPull requests\n {2}PR #12 TEAM-11 Address autocomplete — open\n$/);
  assert.doesNotMatch(stdout, /PR #13/, 'a change request on another focus');

  const other = await env.jac(['focus', 'TEAM-3']);
  assert.match(other.stdout, /\nPull requests\n {2}PR #13 TEAM-22 Index rebuild job — open · draft\n$/);
});

test('focus reads unread GitLab reviewer states in detail and never trusts them unread', async () => {
  const mr = cr({ provider: 'gitlab', host: 'gitlab.com', id: 12, title: 'TEAM-11 Address autocomplete', reviewers: [{ login: 'alex-r', state: 'requested' }] });
  const unread = fakeHost([mr], { provider: 'gitlab', reviewerStatesRead: false });
  const env = epicEnv({ codeHost: unread, mutate: (seed) => { issue(seed, 'TEAM-18').status = 'Done'; } });
  const r = await env.jac(['focus', 'TEAM-1']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\n {2}TEAM-11 Work Address autocomplete — Sam Okafor · waiting: in review \(review state unknown: alex-r\)\n/);
  const readable = fakeHost([mr], { provider: 'gitlab', reviewerStatesRead: false });
  const gets = [];
  const inner = readable.get;
  readable.get = async (...args) => { gets.push(args[1]); return { ...(await inner(...args)), reviewerStatesRead: true }; };
  const env2 = epicEnv({ codeHost: readable, mutate: (seed) => { issue(seed, 'TEAM-18').status = 'Done'; } });
  const r2 = await env2.jac(['focus', 'TEAM-1']);
  assert.match(r2.stdout, /\n {2}TEAM-11 Work Address autocomplete — Sam Okafor · waiting on Alex Rivera\n/);
  assert.deepEqual(gets, [12]);
});

test('an unavailable code host prints one line and every Jira section', async () => {
  for (const [host, line] of [
    [fakeHost([], { unavailable: 'gh is not installed' }), 'pull requests unavailable: gh is not installed'],
    [fakeHost([], { hang: true }), 'pull requests unavailable: gh timed out'],
  ]) {
    const env = epicEnv({ codeHost: host });
    const { code, stdout, stderr } = await env.jac(['focus', 'TEAM-1']);
    assert.equal(code, 0, stderr);
    assert.equal(stdout, `${TEAM_1}\n${line}\n`);
    const json = JSON.parse((await env.jac(['focus', 'TEAM-1', '--json'])).stdout);
    assert.equal(json.codeHostUnavailable, line.replace('pull requests unavailable: ', ''));
    assert.deepEqual(json.changeRequests, []);
  }

  // No provider configured and a remote on an unknown host: the unconfigured
  // code host has no urlFor/label, and focus never asks for them.
  const env = epicEnv({ remote: 'git@code.example.com:example/app.git', mutate: (seed, config) => { delete config.codeHost.provider; } });
  delete env.deps.codeHost;
  const { code, stdout, stderr } = await env.jac(['focus', 'TEAM-1']);
  assert.equal(code, 0, stderr);
  assert.ok(stdout.startsWith(TEAM_1));
  assert.match(stdout, /\nchange requests unavailable: no code host configured \(set codeHost.provider in .jira-agent.json\)\n$/);
});

test('read commands render issues the config does not know', async () => {
  // Unmapped status (Parked), an unlisted type (a Spike), an assignee outside
  // people (Pat Quinn) and sprint mode with no sprint field configured.
  const env = epicEnv({
    mutate: (seed, config) => {
      seed.issueTypes.push({ id: '10777', name: 'Spike', subtask: false, hierarchyLevel: 0 });
      seed.issues.push({
        key: 'TEAM-30', type: 'Spike', summary: 'Try a new index', status: 'Parked', parent: 'TEAM-3',
        reporter: 'acc-alex', assignee: 'acc-pat', labels: [], duedate: '2026-11-21',
        comments: [{ author: 'acc-pat', body: 'Spike notes are up.', created: '2026-11-22T08:00:00.000Z' }],
      });
      delete config.fields.sprint;
      config.dating = { mode: 'sprint' };
    },
  });
  const focus = await env.jac(['focus', 'TEAM-3']);
  assert.equal(focus.code, 0, focus.stderr);
  assert.equal(focus.stdout, [
    'TEAM-3 Search indexing — To Do (Platform)',
    'Start: 2026-12-20 · Due: none',
    '',
    'Work',
    '  TEAM-22 Work Index rebuild job — Sam Okafor',
    '',
    'Other',
    '  TEAM-30 Other Try a new index — Pat Quinn · late: due 2026-11-21',
    '',
  ].join('\n'));
  const json = JSON.parse((await env.jac(['focus', 'TEAM-3', '--json'])).stdout);
  assert.deepEqual(json.items.map((i) => [i.key, i.kind, i.stage, i.status, i.sprints]), [
    ['TEAM-22', 'work', 'developing', 'Parked', []],
    ['TEAM-30', 'other', 'developing', 'Parked', []],
  ]);

  const focuses = await env.jac(['focuses']);
  assert.equal(focuses.code, 0, focuses.stderr);
  assert.match(focuses.stdout, /^TEAM-3 Search indexing — backlog · 2 open · 1 late · 0 waiting/m);

  const loops = await env.jac(['open-loops']);
  assert.equal(loops.code, 0, loops.stderr);
  assert.equal(loops.stdout, 'TEAM-30 2026-11-22 08:00 UTC Pat Quinn: Spike notes are up.\n');
});
