'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { run } = require('../../lib/cli/main');
const { adfToText } = require('../../lib/adf');
const { boardEnv } = require('../helpers');

const START = 'customfield_10015';

async function jac(argv, opts) {
  const env = boardEnv(opts);
  const code = await run(argv, env.deps);
  return { code, env, ...env.io.text() };
}
const created = (env, key) => {
  const rec = env.state.issueByKey(key);
  return { rec, text: adfToText(rec.description) };
};
const keyOf = (stdout) => /^created (TEAM-\d+)/.exec(stdout)[1];
const writes = (env) => env.calls.filter((c) => c.method !== 'GET' && !c.path.endsWith('/search/jql'));
const without = (field) => (seed) => {
  seed.createmetaFields['Sub-task'] = seed.createmetaFields['Sub-task'].filter((f) => f !== field);
};

test('add need requires --assignee and --notes and prepends Asked by', async () => {
  const noAssignee = await jac(['add', 'TEAM-3', '--kind', 'need', '--name', 'Logo files', '--notes', 'Need the SVGs']);
  assert.equal(noAssignee.code, 1);
  assert.match(noAssignee.stderr, /--assignee/);
  const noNotes = await jac(['add', 'TEAM-3', '--kind', 'need', '--name', 'Logo files', '--assignee', 'sam']);
  assert.equal(noNotes.code, 1);
  assert.match(noNotes.stderr, /--notes/);
  assert.equal(writes(noNotes.env).length, 0);

  const ok = await jac(['add', 'TEAM-3', '--kind', 'need', '--name', 'Logo files', '--assignee', 'sam', '--notes', 'Need the SVGs']);
  assert.equal(ok.code, 0, ok.stderr);
  const { rec, text } = created(ok.env, keyOf(ok.stdout));
  assert.equal(rec.summary, 'Need: Logo files');
  assert.deepEqual(rec.labels, ['kind-need']);
  assert.equal(rec.assignee, 'acc-sam');
  assert.equal(rec.parent, 'TEAM-3');
  assert.equal(text, 'Asked by Alex Rivera, 2026-11-23.\n\nNeed the SVGs');
});

test('add decide writes With:, watchers, start and decide-by', async () => {
  const r = await jac(['add', 'TEAM-3', '--kind', 'decide', '--name', 'Ship behind a flag', '--due', 'next-decide-by', '--with', 'sam,jo', '--assignee', 'alex', '--notes', 'Flag or not']);
  assert.equal(r.code, 0, r.stderr);
  const { rec, text } = created(r.env, keyOf(r.stdout));
  assert.equal(rec.summary, 'Decide: Ship behind a flag');
  assert.deepEqual(rec.labels, ['kind-decide']);
  assert.equal(rec.duedate, '2026-11-24'); // the Tuesday decide-by day after Monday 2026-11-23
  assert.equal(rec.custom[START], '2026-11-23');
  assert.equal(text, 'With: Sam Okafor, Jo Lindqvist, Alex Rivera\n\nFlag or not');
  assert.deepEqual([...rec.watchers].sort(), ['acc-alex', 'acc-jo', 'acc-sam']);
  assert.match(r.stdout, /^created TEAM-\d+ Decide: Ship behind a flag — due 2026-11-24 \(next decide-by day\)\n$/);
});

test('add dedupes the caller out of --with and falls back to an Opens: line without a start field', async () => {
  const r = await jac(['add', 'TEAM-3', '--kind', 'work-through', '--name', 'Pricing page', '--due', '2026-12-02', '--with', 'alex,sam'], { mutate: without(START) });
  assert.equal(r.code, 0, r.stderr);
  const { rec, text } = created(r.env, keyOf(r.stdout));
  assert.match(text, /^With: Alex Rivera, Sam Okafor\nOpens: 2026-11-27$/);
  assert.deepEqual(rec.custom, {});
  assert.equal(rec.watchers.length, 2);
});

test('add falls back to a Due: line when duedate is not on the screen', async () => {
  const r = await jac(['add', 'TEAM-3', '--kind', 'dev', '--name', 'Cache layer', '--due', '2026-12-02'], { mutate: without('duedate') });
  assert.equal(r.code, 0, r.stderr);
  const { rec, text } = created(r.env, keyOf(r.stdout));
  assert.equal(rec.duedate, null);
  assert.match(text, /^Due: 2026-12-02/);
  assert.equal((r.stderr.match(/due date field/g) || []).length, 1);
});

test('add prints the date and reason, nudges go to stderr', async () => {
  const r = await jac(['add', 'TEAM-3', '--kind', 'decide', '--name', 'Which logo or which font?']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^created TEAM-\d+ Decide: Which logo or which font\? — due 2026-11-25 \(follow-up on a focus in motion\)\n$/);
  assert.match(r.stderr, /warning: decide without --with/);
  assert.match(r.stderr, /small call/);
});

test('add refuses an Epic as the target and unknown kinds', async () => {
  const epic = await jac(['add', 'TEAM-1', '--kind', 'dev', '--name', 'x']);
  assert.equal(epic.code, 3);
  assert.match(epic.stderr, /override: --allow-top-level/);
  assert.equal(writes(epic.env).length, 0);
  const bad = await jac(['add', 'TEAM-3', '--kind', 'chore', '--name', 'x']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /kind/);
});
