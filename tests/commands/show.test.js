'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const show = require('../../lib/commands/show');
const lookup = require('../../lib/commands/lookup');
const { findBoardIssue } = lookup;
const { createContext } = require('../../lib/cli/context');
const { epicEnv, epicConfig, cr, fakeHost } = require('../helpers');

const config = epicConfig();
const TODAY = '2026-11-23';

async function boardOf(env) {
  const ctx = await createContext(env.deps, {});
  return { ctx, board: await ctx.board() };
}

test('oneLine, dateOf and timeOf read text and times', () => {
  assert.equal(show.oneLine('  a\n b\t c '), 'a b c');
  assert.equal(show.oneLine(null), '');
  assert.equal(show.dateOf('2026-11-22T23:30:00.000-0200'), '2026-11-23');
  assert.equal(show.dateOf('2026-11-22'), '2026-11-22');
  assert.equal(show.dateOf(undefined), '');
  assert.equal(show.timeOf('2026-11-22T10:00:00.000+0000'), Date.parse('2026-11-22T10:00:00.000Z'));
  assert.equal(show.timeOf('nonsense'), 0);
});

test('standingText phrases each standing', () => {
  const s = (state, reason, waitingOn = []) => show.standingText({ state, reason, waitingOn }, config);
  assert.equal(s('late', 'due 2026-11-20'), 'late: due 2026-11-20');
  assert.equal(s('late', 'sprint Sprint 7 ended 2026-11-20'), 'late: sprint Sprint 7 ended 2026-11-20');
  assert.equal(s('waiting', 'verifying', [{ accountId: 'acc-jo', displayName: 'Jo L.' }]), 'waiting on Jo Lindqvist');
  assert.equal(s('waiting', 'in review', [{ accountId: 'acc-pat', displayName: 'Pat Quinn' }, { login: 'outside-dev' }]), 'waiting on Pat Quinn, outside-dev');
  assert.equal(s('waiting', 'in review'), 'waiting: in review');
  assert.equal(s('undated', 'no due date'), 'undated');
  assert.equal(s('backlog', 'later'), 'backlog');
  assert.equal(s('backlog', 'in no sprint'), 'backlog');
  assert.equal(s('on-track', 'due 2026-11-30'), '');
  assert.equal(s('closed', 'closed'), '');
});

test('issueLine shows kind, assignee, standing, release, flag and blockers', async () => {
  const { board } = await boardOf(epicEnv());
  const line = (key, changeRequests) => show.issueLine(board.byKey[key], { board, config, today: TODAY, changeRequests });
  assert.equal(line('TEAM-17'), 'TEAM-17 Work Brand the receipt page — Sam Okafor · waiting on Sam Okafor · ⚑ flagged · ⛔ TEAM-13 To Do, Sam Okafor');
  assert.equal(line('TEAM-12'), 'TEAM-12 Work Tax rounding — Sam Okafor · undated · release 1.4');
  assert.equal(line('TEAM-13'), 'TEAM-13 Need Logo files — Sam Okafor · late: due 2026-11-20');
  assert.equal(line('TEAM-18'), 'TEAM-18 Verify Verify address autocomplete — Jo Lindqvist · due 2026-11-24');
  assert.equal(line('TEAM-19'), 'TEAM-19 Step Add field validation — Sam Okafor');
  assert.equal(line('TEAM-15'), 'TEAM-15 Work Coupon field overflows on small screens — unassigned · backlog');
  assert.equal(line('TEAM-16'), 'TEAM-16 Work Cart summary — Sam Okafor · done');
  assert.equal(line('TEAM-21'), 'TEAM-21 Work Welcome email — Pat Quinn · undated');
  assert.equal(line('TEAM-1'), 'TEAM-1 Other Checkout redesign — Alex Rivera · due 2026-12-04');
});

test('issueLine reads the waits from the change requests it is given', async () => {
  const env = epicEnv({ mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-18').status = 'Done'; } });
  const { board } = await boardOf(env);
  const crs = [cr({ id: 12, title: 'TEAM-11 Address autocomplete', reviewers: [{ login: 'jo-l', state: 'requested' }, { login: 'outside-dev', state: 'requested' }] })];
  const line = show.issueLine(board.byKey['TEAM-11'], { board, config, today: TODAY, changeRequests: crs });
  assert.equal(line, 'TEAM-11 Work Address autocomplete — Sam Okafor · waiting on Jo Lindqvist, outside-dev');
  assert.equal(show.issueLine(board.byKey['TEAM-11'], { board, config, today: TODAY }), 'TEAM-11 Work Address autocomplete — Sam Okafor · waiting: in review');
});

test('blockerText names the blocker, its status and, when on the board, its assignee', async () => {
  const { board } = await boardOf(epicEnv());
  assert.equal(show.blockerText({ key: 'TEAM-13', status: 'To Do' }, board, config), '⛔ TEAM-13 To Do, Sam Okafor');
  assert.equal(show.blockerText({ key: 'TEAM-99', status: null }, board, config), '⛔ TEAM-99 open');
});

test('unavailableText and changeRequestText use the code host noun and label', async () => {
  const host = fakeHost([]);
  await host.available();
  assert.equal(show.unavailableText(host, 'gh is not installed'), 'pull requests unavailable: gh is not installed');
  assert.equal(show.changeRequestText(cr({ id: 12, title: 'TEAM-11 Address autocomplete' }), host), 'PR #12 TEAM-11 Address autocomplete — open');
  assert.equal(show.changeRequestText(cr({ id: 3, title: 'Draft', draft: true }), host), 'PR #3 Draft — open · draft');
  const gitlab = fakeHost([], { provider: 'gitlab', project: 'group/sub/app' });
  assert.equal(show.changeRequestText(cr({ provider: 'gitlab', host: 'gitlab.com', project: 'group/sub/app', id: 7, title: 'TEAM-10 Form', state: 'merged' }), gitlab), 'MR !7 TEAM-10 Form — merged');
  assert.equal(show.unavailableText({ noun: { long: 'merge request' } }, 'glab timed out'), 'merge requests unavailable: glab timed out');
  assert.equal(show.unavailableText({}, 'no code host configured'), 'change requests unavailable: no code host configured');
});

test('findBoardIssue gives an off-board item its sub-tasks as steps; a board hit and a sub-task make no step search', async () => {
  const sub = (key, extra) => ({ type: 'Sub-task', parent: 'TEAM-40', reporter: 'acc-alex', labels: [], ...extra, key });
  const env = epicEnv({
    mutate: (seed) => {
      seed.issues.push(
        { key: 'TEAM-40', type: 'Story', summary: 'Loose story', status: 'In Progress', reporter: 'acc-alex', assignee: 'acc-sam', labels: [] },
        sub('TEAM-42', { summary: 'Check copy', status: 'Done', resolution: 'Done', labels: ['jac-verify'] }),
        sub('TEAM-41', { summary: 'Wire the form', status: 'To Do', assignee: 'acc-jo' }),
      );
    },
  });
  const { ctx } = await boardOf(env);
  const searches = () => env.calls.filter((c) => c.path.endsWith('/search/jql')).length;

  let before = searches();
  const loose = await findBoardIssue(ctx, 'TEAM-40');
  assert.equal(searches(), before + 1);
  assert.deepEqual(loose.steps.map((s) => [s.key, s.kind, s.open, s.parentKey]), [
    ['TEAM-41', 'step', true, 'TEAM-40'],
    ['TEAM-42', 'verify', false, 'TEAM-40'],
  ]);
  assert.equal(loose.steps[0].assignee.displayName, 'Jo Lindqvist');

  before = env.calls.length;
  await findBoardIssue(ctx, 'TEAM-11');
  assert.equal(env.calls.length, before, 'a board hit makes no request');

  before = searches();
  const step = await findBoardIssue(ctx, 'TEAM-41');
  assert.equal(searches(), before, 'a sub-task gets no step search');
  assert.equal(step.steps, undefined);
});

test('findBoardIssue reads the board first and falls back to Jira; the snapshot lookup is gone', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      seed.issues.push({ key: 'TEAM-30', type: 'Task', summary: 'Loose task', status: 'In Progress', reporter: 'acc-alex', assignee: 'acc-pat', labels: ['jac-need'] });
    },
  });
  const { ctx, board } = await boardOf(env);
  assert.equal(await findBoardIssue(ctx, ' team-11 '), board.byKey['TEAM-11']);
  const before = env.calls.length;
  assert.equal(await findBoardIssue(ctx, 'TEAM-1'), board.byKey['TEAM-1']);
  assert.equal(env.calls.length, before, 'a board hit makes no request');

  const loose = await findBoardIssue(ctx, 'TEAM-30');
  assert.equal(loose.key, 'TEAM-30');
  assert.equal(loose.kind, 'need');
  assert.equal(loose.stage, 'developing');
  assert.equal(loose.assignee.displayName, 'Pat Quinn');
  assert.equal(loose.parentKey, null);

  // A step made after the board loaded: its parent is a board item, so it is a step.
  const made = await ctx.jira.createIssue({ typeId: '10004', parentKey: 'TEAM-10', summary: 'Check the totals' });
  const step = await findBoardIssue(ctx, made.key);
  assert.equal(step.kind, 'step');
  assert.equal(step.parentKey, 'TEAM-10');

  await assert.rejects(findBoardIssue(ctx, '  '), /which issue\? give a key such as TEAM-12/);
  assert.equal('findIssue' in lookup, false);
});

test('shellQuote leaves safe words bare and single-quotes everything else', () => {
  const { shellQuote } = show;
  assert.equal(shellQuote('1.5'), '1.5');
  assert.equal(shellQuote('TEAM-12'), 'TEAM-12');
  assert.equal(shellQuote('/tmp/out/a_b.md'), '/tmp/out/a_b.md');
  assert.equal(shellQuote('b@c+d:e'), 'b@c+d:e');
  // zsh expands a leading `=word` to a path, so `=` is never left bare.
  assert.equal(shellQuote('=ls'), "'=ls'");
  assert.equal(shellQuote('a=b'), "'a=b'");
  assert.equal(shellQuote('two words'), "'two words'");
  assert.equal(shellQuote('say "hi"'), `'say "hi"'`);
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
  assert.equal(shellQuote('run `date`'), "'run `date`'");
  assert.equal(shellQuote('$HOME'), "'$HOME'");
  assert.equal(shellQuote('a\nb'), "'a\nb'");
  assert.equal(shellQuote('~'), "'~'");
  assert.equal(shellQuote(''), "''");
});

test('shellQuote has one definition, in lib/shell.js, re-exported by show.js', () => {
  assert.equal(show.shellQuote, require('../../lib/shell').shellQuote);
});

test('shellQuote round-trips byte for byte through sh', () => {
  const { execFileSync } = require('node:child_process');
  const values = ['plain', 'two words', `it's "quoted" \`date\` $HOME $(id) \\ back`, 'line\nbreak', '📎 Attached a.md', '', '*', '=ls'];
  for (const value of values) {
    const out = execFileSync('sh', ['-c', `printf %s ${show.shellQuote(value)}`], { encoding: 'utf8' });
    assert.equal(out, value);
  }
});
