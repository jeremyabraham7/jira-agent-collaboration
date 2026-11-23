'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('../../lib/cli/main');
const { createGithub } = require('../../lib/github');
const { boardEnv } = require('../helpers');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);

// A gh whose exec answers from `prs` (or fails like a missing CLI when prs is null).
function fakeGh(prs) {
  return createGithub({
    exec: async (cmd, args) => {
      if (prs === null) throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
      return args[0] === 'auth' ? 'ok' : JSON.stringify(prs);
    },
  });
}

async function jac(argv, { gh, ...opts } = {}) {
  const env = boardEnv(opts);
  if (gh) env.deps.gh = gh;
  const code = await run(argv, env.deps);
  return { code, env, ...env.io.text() };
}

// The keys listed under one section heading, in order.
function sectionKeys(stdout, heading) {
  const lines = stdout.split('\n');
  const start = lines.indexOf(heading);
  assert.ok(start >= 0, `section "${heading}" missing in:\n${stdout}`);
  const keys = [];
  for (const line of lines.slice(start + 1)) {
    if (line && !line.startsWith(' ')) break;
    const m = /^\s+(TEAM-\d+) \[/.exec(line);
    if (m) keys.push(m[1]);
  }
  return keys;
}

const overdue = (seed) => { issue(seed, 'TEAM-13').duedate = '2026-11-20'; };

test('next --for alex lists assigned items, overdue first, grouped by initiative', async () => {
  const { code, stdout, stderr } = await jac(['next', '--for', 'alex'], { mutate: overdue });
  assert.equal(code, 0, stderr);
  assert.deepEqual(sectionKeys(stdout, 'Assigned to you'), ['TEAM-13', 'TEAM-7', 'TEAM-18', 'TEAM-20', 'TEAM-24']);
  assert.match(stdout, /^ {2}Launch$/m);
  assert.match(stdout, /^ {2}Platform$/m);
  assert.match(stdout, /^ {4}TEAM-13 \[deploy\] .* due 2026-11-20 \(overdue\)/m);
  // Reviews and waiting-on items have their own sections, not this one.
  assert.deepEqual(sectionKeys(stdout, 'Reviews on you'), ['TEAM-12', 'TEAM-22']);
  assert.deepEqual(sectionKeys(stdout, 'Waiting on'), ['TEAM-9', 'TEAM-23']);
  // No assignee pickup, no decisions due: those sections are omitted.
  assert.ok(!stdout.includes('Ready to pick up'));
  assert.ok(!stdout.includes('Due to be decided'));
  assert.match(stdout, /^Focuses in motion$/m);
});

test('next shows blockers and a Dev item waiting on a linked open Review', async () => {
  const { stdout } = await jac(['next', '--for', 'sam']);
  assert.match(stdout, /TEAM-15 \[dev\] .*⛔ TEAM-16 To Do, Sam Okafor/);
  assert.match(stdout, /TEAM-11 \[dev\] .*waiting on Alex Rivera's review \(TEAM-12\)/);
  assert.match(stdout, /TEAM-21 \[dev\] .*waiting on Alex Rivera's review \(TEAM-22\)/);
  // A blocked item also shows under Waiting on.
  assert.ok(sectionKeys(stdout, 'Waiting on').includes('TEAM-15'));
});

test('next shows a Waiting on PR line as ⛔ PR #n and lists the item under Waiting on', async () => {
  const waiting = (seed) => { issue(seed, 'TEAM-13').description = 'Waiting on PR: https://github.com/example/app/pull/57\n\nShip it.'; };
  const { code, stdout, stderr } = await jac(['next', '--for', 'alex'], { mutate: waiting });
  assert.equal(code, 0, stderr);
  assert.match(stdout, /TEAM-13 \[deploy\] .*⛔ PR #57/);
  assert.ok(sectionKeys(stdout, 'Waiting on').includes('TEAM-13'));
  const json = JSON.parse((await jac(['next', '--for', 'alex', '--json'], { mutate: waiting })).stdout);
  const row = json.sections.waitingOn.find((r) => r.key === 'TEAM-13');
  assert.deepEqual(row.waitingOnPrs, [{ repo: 'example/app', number: 57, url: 'https://github.com/example/app/pull/57' }]);
});

test('next lists "you are blocking"', async () => {
  const { stdout } = await jac(['next', '--for', 'sam']);
  assert.deepEqual(sectionKeys(stdout, 'You are blocking'), ['TEAM-16']);
  assert.match(stdout, /TEAM-16 \[need\] .*blocks TEAM-15 Wire up the payment webhook \(Sam Okafor\)/);
  const none = await jac(['next', '--for', 'alex']);
  assert.ok(!none.stdout.includes('You are blocking'));
});

test('next --with alex,sam filters decisions', async () => {
  const mutate = (seed) => { issue(seed, 'TEAM-7').duedate = '2026-11-25'; };
  const all = await jac(['next', '--for', 'alex'], { mutate });
  assert.deepEqual(sectionKeys(all.stdout, 'Open for discussion now'), ['TEAM-8', 'TEAM-18', 'TEAM-20']);
  assert.deepEqual(sectionKeys(all.stdout, 'Due to be decided'), ['TEAM-7']);

  const both = await jac(['next', '--for', 'alex', '--with', 'alex,sam'], { mutate });
  assert.deepEqual(sectionKeys(both.stdout, 'Open for discussion now'), ['TEAM-8', 'TEAM-18']);
  assert.deepEqual(sectionKeys(both.stdout, 'Due to be decided'), ['TEAM-7']);

  const withPat = await jac(['next', '--for', 'alex', '--with', 'Pat Quinn'], { mutate });
  assert.ok(!withPat.stdout.includes('Open for discussion now'));
  assert.deepEqual(sectionKeys(withPat.stdout, 'Due to be decided'), ['TEAM-7']);
});

test('next lists decisions only once they open', async () => {
  // TEAM-7 opens 2026-11-24, so on the 23rd it is not open for discussion yet.
  const { stdout } = await jac(['next', '--for', 'alex']);
  assert.ok(!sectionKeys(stdout, 'Open for discussion now').includes('TEAM-7'));
  const later = await jac(['next', '--for', 'alex'], { env: { JAC_TODAY: '2026-11-24' } });
  assert.ok(sectionKeys(later.stdout, 'Open for discussion now').includes('TEAM-7'));
});

test('next team view without --for', async () => {
  const gh = fakeGh([{ number: 60, title: 'TEAM-11 form', url: 'u', author: { login: 'sam-o' }, headRefName: 'b', isDraft: false, reviewRequests: [{ login: 'alex-r' }] }]);
  const { code, stdout } = await jac(['next'], {
    gh,
    mutate: (seed) => {
      delete issue(seed, 'TEAM-19').assignee;
      issue(seed, 'TEAM-7').duedate = '2026-11-25';
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(sectionKeys(stdout, 'Ready to pick up'), ['TEAM-19']);
  assert.deepEqual(sectionKeys(stdout, 'Due to be decided'), ['TEAM-7']);
  assert.ok(!stdout.includes('Assigned to you'));
  assert.ok(!stdout.includes('You are blocking'));
  const motion = stdout.split('\n').filter((l) => /^ {2}TEAM-\d+ /.test(l) && !l.includes('['));
  assert.deepEqual(motion.map((l) => l.trim().split(' ')[0]), ['TEAM-3', 'TEAM-5', 'TEAM-6'], 'TEAM-4 has no assigned Dev item left');
  assert.match(stdout, /^Open PRs$/m);
  assert.match(stdout, /example\/app#60 TEAM-11 form/);
});

const PRS = [
  { number: 60, title: 'TEAM-11 form', url: 'u60', author: { login: 'sam-o' }, headRefName: 'b', isDraft: false, reviewRequests: [{ login: 'alex-r' }] },
  { number: 61, title: 'WIP', url: 'u61', author: { login: 'sam-o' }, headRefName: 'b', isDraft: true, reviewRequests: [{ login: 'alex-r' }] },
  { number: 62, title: 'Other', url: 'u62', author: { login: 'alex-r' }, headRefName: 'b', isDraft: false, reviewRequests: [{ login: 'sam-o' }] },
];

test('next prints PRs requesting my review when gh is available', async () => {
  const { stdout } = await jac(['next', '--for', 'alex'], { gh: fakeGh(PRS) });
  const lines = stdout.split('\n');
  const at = lines.indexOf('PRs waiting on you');
  assert.ok(at >= 0);
  assert.match(lines[at + 1], /example\/app#60 TEAM-11 form — sam-o/);
  assert.ok(!stdout.includes('#61') && !stdout.includes('#62'));
});

test('next prints a single notice when gh is unavailable', async () => {
  const { code, stdout } = await jac(['next', '--for', 'alex'], { gh: fakeGh(null) });
  assert.equal(code, 0);
  assert.equal(stdout.split('(GitHub unavailable: gh is not installed)').length - 1, 1);
  assert.ok(!stdout.includes('PRs waiting on you'));
  const team = await jac(['next'], { gh: fakeGh(null) });
  assert.equal(team.stdout.split('(GitHub unavailable:').length - 1, 1);
});

test('next labels a failing gh call as a GitHub error, not unavailable', async () => {
  const failing = createGithub({ exec: async (cmd, args) => { if (args[0] === 'auth') return 'ok'; throw new Error('HTTP 502'); } });
  const { code, stdout } = await jac(['next'], { gh: failing });
  assert.equal(code, 0);
  assert.match(stdout, /\(GitHub error: .*HTTP 502.*\)/);
  assert.ok(!stdout.includes('GitHub unavailable'));
});

test('next skips the PR section silently when the person has no github login', async () => {
  const env = boardEnv();
  const file = path.join(env.cwd, '.jira-agent.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete config.people.alex.github;
  fs.writeFileSync(file, JSON.stringify(config));
  env.deps.gh = fakeGh(PRS);
  assert.equal(await run(['next', '--for', 'alex'], env.deps), 0);
  const { stdout } = env.io.text();
  assert.ok(!stdout.includes('PRs waiting on you'));
  assert.ok(!stdout.includes('GitHub unavailable'));
  assert.match(stdout, /Assigned to you/);
});

test('next --json is valid JSON with the same sections', async () => {
  const { code, stdout } = await jac(['next', '--for', 'alex', '--json'], { gh: fakeGh(PRS), mutate: overdue });
  assert.equal(code, 0);
  const data = JSON.parse(stdout);
  assert.equal(data.for, 'alex');
  assert.deepEqual(Object.keys(data.sections), [
    'assigned', 'reviews', 'blocking', 'discussionNow', 'dueToBeDecided', 'ready', 'waitingOn', 'prs', 'focusesInMotion',
  ]);
  assert.deepEqual(data.sections.assigned.map((i) => i.key), ['TEAM-13', 'TEAM-7', 'TEAM-18', 'TEAM-20', 'TEAM-24']);
  assert.equal(data.sections.assigned[0].overdue, true);
  assert.equal(data.sections.assigned[0].initiative, 'Launch');
  assert.deepEqual(data.sections.prs.map((p) => p.number), [60]);
});

test('next rejects an unknown person', async () => {
  const { code, stderr } = await jac(['next', '--for', 'nobody']);
  assert.equal(code, 1);
  assert.match(stderr, /unknown person "nobody"/);
});
