'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { run } = require('../../lib/cli/main');
const { boardEnv } = require('../helpers');

async function jac(argv, opts) {
  const env = boardEnv(opts);
  const code = await run(argv, env.deps);
  return { code, env, ...env.io.text() };
}

test('focus prints items in kind order with blockers and summaries', async () => {
  const { code, stdout, stderr } = await jac(['focus', 'TEAM-3']);
  assert.equal(code, 0, stderr);
  const lines = stdout.split('\n');
  assert.equal(lines[0], 'TEAM-3 Checkout redesign — In Progress (Launch)');
  assert.equal(lines[1], 'Due: 2026-12-04');

  const itemKeys = lines.filter((l) => /^ {2}TEAM-\d+ \[/.test(l)).map((l) => l.trim().split(' ')[0]);
  // Decide / Work through / Waiting on by due (7: 11-26, 8: 11-27, 9: 11-30), then Need (10, 16),
  // Review (12), Dev (11 before 15 by key), Deploy (13), Other (14). TEAM-17 is done: omitted.
  assert.deepEqual(itemKeys, ['TEAM-7', 'TEAM-8', 'TEAM-9', 'TEAM-10', 'TEAM-16', 'TEAM-12', 'TEAM-11', 'TEAM-15', 'TEAM-13', 'TEAM-14']);
  assert.ok(!stdout.includes('TEAM-17'));

  assert.ok(stdout.includes('  TEAM-7 [decide] Which payment providers at launch — Alex Rivera · due 2026-11-26 · With: sam, Pat Quinn\n'));
  assert.ok(stdout.includes('      Pick the providers we support first.\n'), 'first body line, metadata skipped');
  assert.ok(stdout.includes('  TEAM-15 [dev] Wire up the payment webhook — Sam Okafor · due 2026-11-28 · ⛔ TEAM-16 To Do, Sam Okafor\n'));
  assert.ok(stdout.includes('  TEAM-14 [other] Update the FAQ — unassigned · due none\n'));
  assert.ok(stdout.includes('  TEAM-16 [need] API credentials from vendor — Sam Okafor · due none\n'));
  assert.ok(stdout.includes('  TEAM-11 [dev] Build checkout form — Sam Okafor · due 2026-11-30\n'), 'a relates link is not a blocker');

  // Updates merged by date, then the last 5 other comments.
  const updates = lines.slice(lines.indexOf('Updates') + 1, lines.indexOf('Updates') + 4);
  assert.deepEqual(updates, [
    '  2026-11-20 Alex Rivera: Form wired to the sandbox',
    '  2026-11-21 Sam Okafor: Webhook blocked on credentials',
    '  2026-11-22 Alex Rivera: Tax rounding bug found',
  ]);
  const recent = lines.slice(lines.indexOf('Recent comments') + 1).filter(Boolean);
  assert.deepEqual(recent, [
    '  2026-11-18 Sam Okafor: Pricing options are in the shared doc.',
    '  2026-11-19 Pat Quinn: Vendor confirmed the sandbox is ready for testing.',
    '  2026-11-22 Alex Rivera: Can we ship the form behind a flag first?',
  ]);
});

test('focus shows one ⛔ per open blocker and per Waiting on PR line', async () => {
  const { code, stdout, stderr } = await jac(['focus', 'TEAM-3'], {
    mutate: (seed) => {
      seed.issues.find((i) => i.key === 'TEAM-15').links.push({ type: 'Blocks', inward: 'TEAM-10' });
      seed.issues.find((i) => i.key === 'TEAM-13').description = 'Waiting on PR: https://github.com/example/app/pull/57';
    },
  });
  assert.equal(code, 0, stderr);
  assert.match(stdout, /TEAM-15 \[dev\] .*⛔ TEAM-16 To Do, Sam Okafor · ⛔ TEAM-10 /);
  assert.match(stdout, /TEAM-13 \[deploy\] .* · ⛔ PR #57\n/);
});

test('focus resolves a fuzzy name, honors --initiative and the branch, and prints --json', async () => {
  const fuzzy = await jac(['focus', 'checkout']);
  assert.match(fuzzy.stdout, /^TEAM-3 Checkout redesign/);

  // "ing" matches TEAM-4, 5 and 6 across initiatives; the branch narrows it.
  const unscoped = await jac(['focus', 'ing']);
  assert.equal(unscoped.code, 1);
  assert.match(unscoped.stderr, /ambiguous/i);
  const byLaunch = await jac(['focus', 'ing'], { branch: 'feat/launch-x' });
  assert.equal(byLaunch.code, 0, byLaunch.stderr);
  assert.match(byLaunch.stdout, /^TEAM-4 Onboarding emails/);
  const byPlatform = await jac(['focus', 'ing'], { branch: 'feat/platform/x' });
  assert.equal(byPlatform.code, 1);
  assert.match(byPlatform.stderr, /ambiguous/i);
  assert.match(byPlatform.stderr, /TEAM-5/);
  assert.match(byPlatform.stderr, /TEAM-6/);
  assert.doesNotMatch(byPlatform.stderr, /TEAM-4/, 'only the branch initiative is listed');

  const scoped = await jac(['focus', 'ind', '--initiative', 'Platform']);
  assert.match(scoped.stdout, /^TEAM-5 Search indexing — In Review \(Platform\)/);

  const missing = await jac(['focus']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /usage: jac focus <focus>/i);

  const json = await jac(['focus', 'TEAM-5', '--json']);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.focus.key, 'TEAM-5');
  assert.deepEqual(parsed.items.map((i) => i.key), ['TEAM-21', 'TEAM-22', 'TEAM-23']);
  assert.equal(parsed.comments.length, 1);
});

test('focus on a focus with no open items and no comments', async () => {
  const { stdout } = await jac(['focus', 'TEAM-4'], { mutate: (seed) => { for (const i of seed.issues) if (i.parent === 'TEAM-4') i.status = 'Done'; } });
  assert.match(stdout, /No open items\./);
  assert.doesNotMatch(stdout, /Updates|Recent comments/);
});

test('focuses lists one line per focus with open counts', async () => {
  const all = await jac(['focuses']);
  assert.equal(all.code, 0, all.stderr);
  assert.equal(all.stdout, [
    'TEAM-3 developing Checkout redesign — 10 open, Alex Rivera',
    'TEAM-4 backlog Onboarding emails — 3 open, Sam Okafor',
    'TEAM-5 in-review Search indexing — 3 open, Sam Okafor',
    'TEAM-6 testing Audit logging — 2 open, Alex Rivera',
    '',
  ].join('\n'));

  const one = await jac(['focuses', '--initiative', 'platform']);
  assert.equal(one.stdout.trim().split('\n').length, 2);
  assert.match(one.stdout, /^TEAM-5 /);

  const bad = await jac(['focuses', '--initiative', 'nope']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /unknown initiative "nope"/);
});

test('focuses shows an unassigned focus and an unmapped stage', async () => {
  const { stdout } = await jac(['focuses'], {
    mutate: (seed) => {
      delete seed.issues.find((i) => i.key === 'TEAM-4').assignee;
      seed.statuses.push({ id: '10105', name: 'Parked', statusCategory: 'new' });
      seed.workflows.Task['To Do'].push({ id: '99', name: 'Park', to: 'Parked' });
      seed.issues.find((i) => i.key === 'TEAM-4').status = 'Parked';
    },
  });
  assert.match(stdout, /^TEAM-4 unmapped Onboarding emails — 3 open, unassigned$/m);
});
