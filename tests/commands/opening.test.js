'use strict';
// jac opening: Epics that have not started and start within N working days,
// each with what blocks its start. Read-only; dates pinned to 2026-11-23 (a
// Monday), so the default 10 working days reach 2026-12-07.
const test = require('node:test');
const assert = require('node:assert/strict');
const { epicEnv, cr, fakeHost, writes } = require('../helpers');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);
// Seeds an extra standard issue (TEAM-23 is the next free key).
const addIssue = (seed, fields) => seed.issues.push({
  type: 'Task', status: 'To Do', reporter: 'acc-alex', labels: [],
  created: '2026-11-02T10:00:00.000Z', updated: '2026-11-20T10:00:00.000Z', ...fields,
});

async function openingJson(env, argv = []) {
  const r = await env.jac(['opening', ...argv, '--json']);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('opening lists TEAM-2 with the decision that blocks its start and omits TEAM-3', async () => {
  const env = epicEnv();
  const j = await openingJson(env);
  assert.deepEqual(j.map((e) => e.key), ['TEAM-2']);
  // TEAM-20 is both a decision under TEAM-2 and a Blocks link into it: listed once.
  assert.deepEqual(j[0].blockers.map((b) => [b.key, b.kind]), [['TEAM-20', 'decision']]);
  const [epic] = j;
  assert.deepEqual([epic.start, epic.overdueToStart, epic.assignee, epic.status, epic.initiative],
    ['2026-11-27', false, 'Sam Okafor', 'To Do', 'Launch']);
  const [b] = epic.blockers;
  assert.deepEqual([b.assignee, b.blocks, b.flagged, b.onBoard, b.standing.state, b.standing.reason],
    ['Alex Rivera', ['TEAM-2'], false, true, 'on-track', 'due 2026-11-25']);
  assert.deepEqual(writes(env), []);
});

test('--days 30 includes TEAM-3 after TEAM-2', async () => {
  const env = epicEnv();
  const j = await openingJson(env, ['--days', '30']);
  assert.deepEqual(j.map((e) => e.key), ['TEAM-2', 'TEAM-3']);
  assert.deepEqual(j[1].blockers, []);
  const text = await env.jac(['opening', '--days', '30']);
  assert.equal(text.code, 0, text.stderr);
  const lines = text.stdout.split('\n');
  const at3 = lines.findIndex((l) => l.startsWith('TEAM-3 '));
  assert.ok(at3 > lines.findIndex((l) => l.startsWith('TEAM-2 ')));
  assert.equal(lines[at3 + 1], '  nothing blocking');
});

test('an Epic already in progress is not opening', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-1').start = '2026-11-25'; // In Progress
      issue(seed, 'TEAM-3').start = '2026-11-25'; // To Do
    },
  });
  const j = await openingJson(env);
  assert.deepEqual(j.map((e) => e.key), ['TEAM-3', 'TEAM-2']);
});

test('a done Epic and an Epic with no start date are not opening', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-3').status = 'Done';
      issue(seed, 'TEAM-3').start = '2026-11-24';
      delete issue(seed, 'TEAM-2').start;
    },
  });
  assert.deepEqual(await openingJson(env), []);
  const text = await env.jac(['opening']);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /Nothing opening through 2026-12-07 \(10 working days\)\./);
});

test('a past start date is listed first and marked overdue to start', async () => {
  const env = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-3').start = '2026-11-18'; } });
  const j = await openingJson(env);
  assert.deepEqual(j.map((e) => [e.key, e.overdueToStart]), [['TEAM-3', true], ['TEAM-2', false]]);
  const { stdout } = await env.jac(['opening']);
  assert.match(stdout, /^TEAM-3 Search indexing — Sam Okafor · starts 2026-11-18 · overdue to start · To Do$/m);
  assert.match(stdout, /^TEAM-2 Onboarding emails — Sam Okafor · starts 2026-11-27 · To Do$/m);
});

test('open needs, blockers of its items and flagged items are listed; closed ones are not', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      // A need under TEAM-2, and a closed decision under it.
      addIssue(seed, { key: 'TEAM-23', summary: 'Send the brand copy', labels: ['jac-need'], parent: 'TEAM-2', assignee: 'acc-jo', duedate: '2026-11-20' });
      addIssue(seed, { key: 'TEAM-24', summary: 'Pick the sender name', labels: ['jac-decision'], parent: 'TEAM-2', status: 'Done', duedate: '2026-11-20' });
      // TEAM-21 (assigned to Pat Quinn, who is not in config) is flagged and
      // blocked by TEAM-12 (on the board under TEAM-1) and a closed TEAM-16.
      Object.assign(issue(seed, 'TEAM-21'), { flagged: true });
      issue(seed, 'TEAM-12').links = [{ type: 'Blocks', outward: 'TEAM-21' }];
      issue(seed, 'TEAM-16').links = [{ type: 'Blocks', outward: 'TEAM-21' }];
    },
  });
  const [epic] = await openingJson(env);
  assert.deepEqual(epic.blockers.map((b) => [b.key, b.kind, b.blocks, b.flagged]), [
    ['TEAM-20', 'decision', ['TEAM-2'], false],
    ['TEAM-23', 'need', [], false],
    ['TEAM-12', 'work', ['TEAM-21'], false],
    ['TEAM-21', 'work', [], true],
  ]);
  const late = epic.blockers[1];
  assert.deepEqual([late.assignee, late.standing.state], ['Jo Lindqvist', 'late']);
  // Review Focus 5: an assignee outside `people` renders by Jira's display name.
  assert.equal(epic.blockers[3].assignee, 'Pat Quinn');
  assert.deepEqual(epic.blockers[3].standing.reason, 'blocked by TEAM-12');

  const { stdout } = await env.jac(['opening']);
  assert.match(stdout, /^ {2}TEAM-12 Work .* — Sam Okafor · .*· blocks TEAM-21$/m);
  assert.match(stdout, /^ {2}TEAM-21 Work Welcome email — Pat Quinn · waiting on Sam Okafor · ⚑ flagged · ⛔ TEAM-12 In Progress, Sam Okafor$/m);
  assert.doesNotMatch(stdout, /TEAM-16|TEAM-24/);
});

test('a blocker off the board is read from Jira with its assignee and standing', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      addIssue(seed, { key: 'TEAM-23', summary: 'Mail server quota', assignee: 'acc-jo', duedate: '2026-11-30', links: [{ type: 'Blocks', outward: 'TEAM-2' }] });
    },
  });
  const [epic] = await openingJson(env);
  const off = epic.blockers.find((b) => b.key === 'TEAM-23');
  assert.deepEqual([off.onBoard, off.kind, off.assignee, off.blocks, off.standing.state, off.standing.reason],
    [false, 'work', 'Jo Lindqvist', ['TEAM-2'], 'on-track', 'due 2026-11-30']);
  assert.deepEqual(writes(env), []);
});

test('a blocker of an unknown type in an unmapped status still renders', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      Object.assign(issue(seed, 'TEAM-22'), { parent: 'TEAM-2', links: [{ type: 'Blocks', outward: 'TEAM-21' }] });
    },
  });
  const [epic] = await openingJson(env);
  const parked = epic.blockers.find((b) => b.key === 'TEAM-22');
  assert.deepEqual([parked.status, parked.blocks], ['Parked', ['TEAM-21']]);
  const text = await env.jac(['opening']);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /TEAM-22 .*Index rebuild job/);
});

test('a blocker in review names the requested reviewer from the code host', async () => {
  const env = epicEnv({
    mutate: (seed) => { Object.assign(issue(seed, 'TEAM-20'), { status: 'In Review' }); },
    codeHost: fakeHost([cr({ id: 70, title: 'TEAM-20 vendor notes', reviewers: [{ login: 'jo-l', state: 'requested' }] })]),
  });
  const [epic] = await openingJson(env);
  assert.deepEqual(epic.blockers[0].standing.waitingOn.map((p) => p.displayName), ['Jo Lindqvist']);
});

test('GitLab reviewer states are read in detail and never trusted unread', async () => {
  const host = fakeHost([cr({
    provider: 'gitlab', host: 'gitlab.com', id: 70, title: 'TEAM-20 vendor notes', reviewers: [{ login: 'jo-l', state: 'requested' }],
  })], { provider: 'gitlab', reviewerStatesRead: false });
  const gets = [];
  const inner = host.get;
  host.get = (...args) => { gets.push(args.slice(0, 2)); return inner(...args); };
  const env = epicEnv({
    remote: 'git@gitlab.com:example/app.git',
    mutate: (seed, config) => {
      Object.assign(issue(seed, 'TEAM-20'), { status: 'In Review' });
      config.codeHost = { ...config.codeHost, provider: 'gitlab' };
    },
    codeHost: host,
  });
  const [epic] = await openingJson(env);
  assert.deepEqual(gets, [['example/app', 70]]);
  // The detail read did not return reviewer states: no one is named.
  assert.deepEqual([epic.blockers[0].standing.state, epic.blockers[0].standing.waitingOn], ['waiting', []]);
});

test('an unavailable code host prints every Jira fact and one unavailable line', async () => {
  for (const codeHost of [fakeHost([], { unavailable: 'gh is not installed' }), fakeHost([], { hang: true })]) {
    const env = epicEnv({ codeHost });
    const text = await env.jac(['opening']);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^TEAM-2 Onboarding emails/m);
    assert.match(text.stdout, /^ {2}TEAM-20 Decision Choose the email vendor — Alex Rivera · due 2026-11-25 · blocks TEAM-2$/m);
    assert.equal(text.stdout.split('\n').filter((l) => /unavailable: /.test(l)).length, 1);
    assert.match(text.stdout, /pull requests unavailable: (gh is not installed|gh timed out)/);
    // --json keeps stdout a parseable list; the reason goes to stderr once.
    const json = await env.jac(['opening', '--json']);
    assert.deepEqual(JSON.parse(json.stdout).map((e) => e.key), ['TEAM-2']);
    assert.equal(json.stderr.split('\n').filter((l) => /unavailable: /.test(l)).length, 1);
    assert.deepEqual(writes(env), []);
  }
});

test('--days must be a whole number of working days', async () => {
  const env = epicEnv();
  for (const argv of [['--days', 'soon'], ['--days', '-1'], ['--days', '2.5'], ['--days']]) {
    const r = await env.jac(['opening', ...argv]);
    assert.equal(r.code, 1, `${argv.join(' ')}: ${r.stdout}`);
    assert.match(r.stderr, /--days/);
  }
  assert.deepEqual((await openingJson(env, ['--days', '0'])).map((e) => e.key), []);
  assert.deepEqual((await openingJson(env, ['--days', '4'])).map((e) => e.key), ['TEAM-2']);
});

test('--days is capped at 366: a larger value is a usage error, not a hang', async () => {
  const env = epicEnv();
  for (const days of ['367', '99999999999']) {
    const r = await env.jac(['opening', '--days', days]);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, new RegExp(`--days must be at most 366 working days \\(got ${days}\\)`));
    assert.equal(env.calls.length, 0, 'nothing read');
  }
  assert.equal((await env.jac(['opening', '--days', '366'])).code, 0);
});

test('the text view heads with the window', async () => {
  const env = epicEnv();
  const { stdout } = await env.jac(['opening']);
  assert.equal(stdout.split('\n')[0], 'Opening through 2026-12-07 (10 working days)');
  assert.doesNotMatch(stdout, /unavailable/);
});
