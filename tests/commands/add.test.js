'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { adfToText } = require('../../lib/adf');
const { epicEnv, created, writes, commentTexts } = require('../helpers');

// Epic fixture: TEAM-1 (In Progress, due 2026-12-04), TEAM-2 (To Do); next key TEAM-23.
// Today is Monday 2026-11-23: next working day and next decide-by day are both 2026-11-24.
const START = 'customfield_10015';
const sprintMode = (seed, config) => { config.dating = { mode: 'sprint' }; };
const offScreen = (type, field) => (seed) => {
  seed.createmetaFields[type] = seed.createmetaFields[type].filter((f) => f !== field);
};
const OPTIONS_NOTES = 'Options\n- A: send on signup\n- B: send after a day\nRecommendation: B';

test('add work creates a Story under the Epic with no label, no prefix and no due date in sprint mode', async () => {
  const env = epicEnv({ mutate: sprintMode });
  const { code, stdout, stderr } = await env.jac(['add', 'TEAM-1', 'work', 'Build the form', '--assignee', 'sam']);
  assert.equal(code, 0, stderr);
  const made = created(env);
  assert.equal(made.key, 'TEAM-23');
  assert.equal(made.type, 'Story');
  assert.equal(made.parent, 'TEAM-1');
  assert.equal(made.summary, 'Build the form');
  assert.deepEqual(made.labels, []);
  assert.equal(made.duedate, null);
  assert.equal(made.start, null);
  assert.equal(made.assignee, 'acc-sam');
  assert.equal(made.description, null);
  assert.match(stdout, /^TEAM-\d+ Work: Build the form/m);
  assert.equal(stdout, 'TEAM-23 Work: Build the form\n');
  // No comment and no watcher for a plain work item.
  assert.deepEqual(writes(env).map((c) => `${c.method} ${c.path}`), ['POST /rest/api/3/issue']);
});

test('add work in dates mode takes the Epic due date; --type picks another work type', async () => {
  const env = epicEnv();
  const r = await env.jac(['add', 'TEAM-1', 'work', 'Fix the totals', '--type', 'bug']);
  assert.equal(r.code, 0, r.stderr);
  const made = created(env);
  assert.equal(made.type, 'Bug');
  assert.equal(made.duedate, '2026-12-04');
  assert.equal(made.assignee, null);
  assert.equal(r.stdout, 'TEAM-23 Work: Fix the totals\n  due: 2026-12-04 (focus due date)\n');

  const bad = await env.jac(['add', 'TEAM-1', 'work', 'x', '--type', 'Chore']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /unknown --type "Chore"; types\.work has Story, Task, Bug/);
});

test('add need is a labeled Task, assigned, dated next working day, reported by me, description is the notes only', async () => {
  const env = epicEnv();
  const r = await env.jac(['add', 'TEAM-1', 'need', 'Logo files', '--assignee', 'sam', '--notes', 'SVGs please']);
  assert.equal(r.code, 0, r.stderr);
  const made = created(env);
  assert.deepEqual([made.type, made.labels, made.assignee, made.reporter, made.duedate], ['Task', ['jac-need'], 'acc-sam', 'acc-alex', '2026-11-24']);
  assert.equal(made.parent, 'TEAM-1');
  assert.equal(made.summary, 'Logo files');
  assert.equal(adfToText(made.description), 'SVGs please');
  assert.equal(r.stdout, 'TEAM-23 Need: Logo files\n  due: 2026-11-24 (next working day)\n');
  // The reporter is the caller by default: jac does not send the field.
  const post = env.calls.find((c) => c.method === 'POST' && c.path === '/rest/api/3/issue');
  assert.equal(post.body.fields.reporter, undefined);
});

test('add need without --assignee is refused', async () => {
  const env = epicEnv();
  const r = await env.jac(['add', 'TEAM-1', 'need', 'Logo files', '--notes', 'SVGs please']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--assignee is required for a need: who is being asked\?/);
  assert.equal(writes(env).length, 0);
  assert.equal(created(env), null);
});

test('--with adds watchers and one mention comment for a decision, none for work', async () => {
  const env = epicEnv();
  const r = await env.jac(['add', 'TEAM-1', 'decision', 'Pick a font', '--with', 'sam,jo', '--assignee', 'alex', '--notes', 'Two options']);
  assert.equal(r.code, 0, r.stderr);
  const made = created(env);
  assert.deepEqual([made.type, made.labels, made.duedate, made.start], ['Task', ['jac-decision'], '2026-11-24', '2026-11-23']);
  assert.deepEqual([...made.watchers].sort(), ['acc-jo', 'acc-sam']);
  assert.deepEqual(commentTexts(env, made.key), ['@Sam Okafor @Jo Lindqvist: Pick a font']);
  const comment = env.state.issueByKey(made.key).comments[0].body;
  assert.equal((JSON.stringify(comment).match(/"type":"mention"/g) || []).length, 2);
  assert.equal(r.stdout, [
    'TEAM-23 Decision: Pick a font',
    '  due: 2026-11-24 (next decide-by day)',
    '  start: 2026-11-23',
    '  watchers: Sam Okafor, Jo Lindqvist',
    '',
  ].join('\n'));

  const work = epicEnv();
  const w = await work.jac(['add', 'TEAM-1', 'work', 'Build the form', '--with', 'jo']);
  assert.equal(w.code, 0, w.stderr);
  assert.deepEqual(created(work).watchers, ['acc-jo']);
  assert.deepEqual(commentTexts(work, created(work).key), []);
  assert.match(w.stdout, /^ {2}watchers: Jo Lindqvist$/m);

  // A need's ask comment names the --with people; the caller is never mentioned.
  const need = epicEnv();
  const n = await need.jac(['add', 'TEAM-1', 'need', 'Logo files', '--assignee', 'sam', '--with', 'jo,me']);
  assert.equal(n.code, 0, n.stderr);
  assert.deepEqual([...created(need).watchers].sort(), ['acc-alex', 'acc-jo']);
  assert.deepEqual(commentTexts(need, created(need).key), ['@Jo Lindqvist: Logo files']);
});

test('a decision without --with is nudged, and a question-shaped need is nudged as a small call', async () => {
  const env = epicEnv();
  const d = await env.jac(['add', 'TEAM-1', 'decision', 'Pick a font']);
  assert.equal(d.code, 0, d.stderr);
  assert.match(d.stderr, /^advice: decision without --with — who is it to be decided with\?$/m);
  const n = await env.jac(['add', 'TEAM-1', 'need', 'Red or blue?', '--assignee', 'sam']);
  assert.equal(n.code, 0, n.stderr);
  assert.match(n.stderr, /^advice: this need reads like a small call/m);
  // A decision is a question by nature: no small-call nudge, and no nudge is a warning.
  const q = await env.jac(['add', 'TEAM-1', 'decision', 'Red or blue?', '--with', 'sam']);
  assert.equal(q.code, 0, q.stderr);
  assert.doesNotMatch(q.stderr, /small call/);
  assert.doesNotMatch(`${d.stderr}${n.stderr}`, /^warning:/m);
});

test('nudges.smallCall false silences the small-call nudge on add', async () => {
  const env = epicEnv({ mutate: (seed, config) => { config.nudges = { smallCall: false }; } });
  const n = await env.jac(['add', 'TEAM-1', 'need', 'Red or blue?', '--assignee', 'sam']);
  assert.equal(n.code, 0, n.stderr);
  assert.doesNotMatch(n.stderr, /small call/);
});

test('--asked-by sets the reporter; without Modify Reporter it refuses and creates nothing', async () => {
  const env = epicEnv();
  const r = await env.jac(['add', 'TEAM-1', 'need', 'Logo files', '--assignee', 'jo', '--asked-by', 'sam']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(created(env).reporter, 'acc-sam');
  assert.match(r.stdout, /^ {2}asked by: Sam Okafor$/m);

  const denied = epicEnv({ mutate: (seed) => { seed.deniedPermissions = ['MODIFY_REPORTER']; } });
  const no = await denied.jac(['add', 'TEAM-1', 'need', 'Logo files', '--assignee', 'jo', '--asked-by', 'sam']);
  assert.equal(no.code, 1);
  assert.match(no.stderr, /--asked-by needs the Modify Reporter permission \(MODIFY_REPORTER\) in TEAM/);
  assert.equal(writes(denied).length, 0);
  assert.equal(created(denied), null);

  // Asked by me is the default: no reporter field, no permission check.
  const self = await denied.jac(['add', 'TEAM-1', 'need', 'Logo files', '--assignee', 'jo', '--asked-by', 'me']);
  assert.equal(self.code, 0, self.stderr);
  assert.equal(created(denied).reporter, 'acc-alex');
});

test('a required create field jac does not set is named; --field supplies it', async () => {
  // createmeta for Story requires customfield_10050 "Team"
  const env = epicEnv({
    mutate: (seed) => { seed.createmetaFields.Story.push({ fieldId: 'customfield_10050', name: 'Team', required: true }); },
  });
  const r = await env.jac(['add', 'TEAM-1', 'work', 'x']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Team \(customfield_10050\)/);
  assert.match(r.stderr, /--field <id>=<value>/);
  assert.match(r.stderr, /createDefaults\.10002\.<id>/);
  assert.equal(writes(env).length, 0);
  const ok = await env.jac(['add', 'TEAM-1', 'work', 'x', '--field', 'customfield_10050={"id":"7"}']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(env.state.issueByKey(created(env).key).custom.customfield_10050, { id: '7' });
});

test('createDefaults supplies a required field; repeated --field all apply and override the default', async () => {
  const env = epicEnv({
    mutate: (seed, config) => {
      seed.createmetaFields.Story.push({ fieldId: 'customfield_10050', name: 'Team', required: true });
      seed.createmetaFields.Story.push({ fieldId: 'customfield_10051', name: 'Area' });
      config.createDefaults = { 10002: { customfield_10050: { id: '3' } } };
    },
  });
  const r = await env.jac(['add', 'TEAM-1', 'work', 'x']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(env.state.issueByKey(created(env).key).custom.customfield_10050, { id: '3' });

  const two = await env.jac(['add', 'TEAM-1', 'work', 'y', '--field', 'customfield_10050={"id":"9"}', '--field', 'customfield_10051=checkout']);
  assert.equal(two.code, 0, two.stderr);
  const custom = env.state.issueByKey(created(env).key).custom;
  assert.deepEqual(custom.customfield_10050, { id: '9' });
  assert.equal(custom.customfield_10051, 'checkout');

  const before = writes(env).length;
  const off = await env.jac(['add', 'TEAM-1', 'work', 'z', '--field', 'customfield_10099=1']);
  assert.equal(off.code, 1);
  assert.match(off.stderr, /customfield_10099 is not on the create screen for Story/);
  const malformed = await env.jac(['add', 'TEAM-1', 'work', 'z', '--field', 'customfield_10051']);
  assert.equal(malformed.code, 1);
  assert.match(malformed.stderr, /--field needs <id>=<value>/);
  assert.equal(writes(env).length, before);
});

test('a required reporter on the create screen is left to Jira; a missing required custom field is still named', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      seed.createmetaFields.Story = seed.createmetaFields.Story.filter((f) => f !== 'reporter');
      seed.createmetaFields.Story.push({ fieldId: 'reporter', required: true });
    },
  });
  const r = await env.jac(['add', 'TEAM-1', 'work', 'Build the form']);
  assert.equal(r.code, 0, r.stderr);
  const post = env.calls.find((c) => c.method === 'POST' && c.path === '/rest/api/3/issue');
  assert.equal(post.body.fields.reporter, undefined);
  assert.equal(created(env).reporter, 'acc-alex');

  const team = epicEnv({
    mutate: (seed) => {
      seed.createmetaFields.Story = seed.createmetaFields.Story.filter((f) => f !== 'reporter');
      seed.createmetaFields.Story.push({ fieldId: 'reporter', required: true }, { fieldId: 'customfield_10050', name: 'Team', required: true });
    },
  });
  const t = await team.jac(['add', 'TEAM-1', 'work', 'Build the form']);
  assert.equal(t.code, 1);
  assert.match(t.stderr, /required field with no value: Team \(customfield_10050\)\n/);
  assert.doesNotMatch(t.stderr, /Reporter/);
  assert.equal(writes(team).length, 0);
});

test('--field and createDefaults cannot set a field jac manages; the refusal names the flag', async () => {
  const env = epicEnv();
  const cases = [
    [['--field', 'labels=[]'], /--field labels: jac sets labels itself \(from the kind, --later and scope\.label\)/],
    [['--field', 'parent={"key":"TEAM-2"}'], /--field parent: jac sets parent itself \(from the <focus> argument\)/],
    [['--field', 'duedate=2026-12-24'], /--field duedate: jac sets duedate itself \(use --due\)/],
    [['--field', 'description=x'], /--field description: jac sets description itself \(use --notes\)/],
    [['--field', 'customfield_10015=2026-12-01'], /--field customfield_10015: jac sets customfield_10015 itself \(use --start\)/],
    [['--field', 'project={"key":"OTHER"}'], /--field project: jac sets project itself/],
  ];
  for (const [extra, message] of cases) {
    const r = await env.jac(['add', 'TEAM-1', 'work', 'x', ...extra]);
    assert.equal(r.code, 1, extra[1]);
    assert.match(r.stderr, message);
  }
  assert.equal(writes(env).length, 0);

  const defaults = epicEnv({ mutate: (seed, config) => { config.createDefaults = { 10003: { labels: ['team-x'] } }; } });
  const d = await defaults.jac(['add', 'TEAM-1', 'need', 'Logo files', '--assignee', 'sam']);
  assert.equal(d.code, 1);
  assert.match(d.stderr, /createDefaults\.10003\.labels: jac sets labels itself \(from the kind, --later and scope\.label\)/);
  assert.equal(writes(defaults).length, 0);
});

test('--due when the due date field is not on the create screen refuses and names the field', async () => {
  const env = epicEnv({ mutate: offScreen('Story', 'duedate') });
  const r = await env.jac(['add', 'TEAM-1', 'work', 'Cache layer', '--due', '2026-12-02']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Due date \(duedate\) is not on the create screen for Story/);
  assert.equal(writes(env).length, 0);
  // A need is always dated, so the default due date refuses too.
  const task = epicEnv({ mutate: offScreen('Task', 'duedate') });
  const n = await task.jac(['add', 'TEAM-1', 'need', 'Logo files', '--assignee', 'sam']);
  assert.equal(n.code, 1);
  assert.match(n.stderr, /Due date \(duedate\) is not on the create screen for Task/);
  assert.equal(writes(task).length, 0);
});

test('--start goes to the start date field; off the screen or unconfigured it refuses', async () => {
  const env = epicEnv({ mutate: sprintMode });
  const r = await env.jac(['add', 'TEAM-1', 'work', 'Cache layer', '--start', '2026-11-30']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(created(env).start, '2026-11-30');
  assert.equal(r.stdout, 'TEAM-23 Work: Cache layer\n  start: 2026-11-30\n');

  const off = epicEnv({ mutate: offScreen('Story', START) });
  const o = await off.jac(['add', 'TEAM-1', 'work', 'Cache layer', '--start', '2026-11-30']);
  assert.equal(o.code, 1);
  assert.match(o.stderr, /Start date \(customfield_10015\) is not on the create screen for Story/);
  assert.equal(writes(off).length, 0);

  const unset = epicEnv({ mutate: (seed, config) => { config.fields.startDate = null; } });
  const u = await unset.jac(['add', 'TEAM-1', 'work', 'Cache layer', '--start', '2026-11-30']);
  assert.equal(u.code, 1);
  assert.match(u.stderr, /fields\.startDate/);
  assert.equal(writes(unset).length, 0);
  // A decision's default start is a convenience: with no start field configured it is left off silently.
  const d = await unset.jac(['add', 'TEAM-1', 'decision', 'Pick a font', '--with', 'sam']);
  assert.equal(d.code, 0, d.stderr);
  assert.equal(created(unset).duedate, '2026-11-24');
  assert.doesNotMatch(d.stdout, /start:/);
  assert.doesNotMatch(d.stderr, /start/i);
  // Configured but off the decision type's screen: left off, with one warning naming the field.
  const offTask = epicEnv({ mutate: offScreen('Task', START) });
  const w = await offTask.jac(['add', 'TEAM-1', 'decision', 'Pick a font', '--with', 'sam']);
  assert.equal(w.code, 0, w.stderr);
  assert.equal(created(offTask).start, null);
  assert.doesNotMatch(w.stdout, /start:/);
  const warnings = w.stderr.split('\n').filter((l) => /start date/i.test(l));
  assert.deepEqual(warnings, ['warning: left the default start date off: Start date (customfield_10015) is not on the create screen for Task']);
});

test('--blocks-start needs Options and Recommendation in the notes, then links Blocks to the Epic', async () => {
  const env = epicEnv();
  const missing = await env.jac(['add', 'TEAM-2', 'decision', 'Choose the sender', '--blocks-start', '--notes', 'Options\n- A\n- B']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--blocks-start needs .*Recommendation/);
  const none = await env.jac(['add', 'TEAM-2', 'decision', 'Choose the sender', '--blocks-start']);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /Options/);
  const work = await env.jac(['add', 'TEAM-2', 'work', 'Choose the sender', '--blocks-start', '--notes', OPTIONS_NOTES]);
  assert.equal(work.code, 1);
  assert.match(work.stderr, /--blocks-start is for decisions only/);
  assert.equal(writes(env).length, 0);

  const r = await env.jac(['add', 'TEAM-2', 'decision', 'Choose the sender', '--blocks-start', '--with', 'sam', '--notes', `## ${OPTIONS_NOTES}`]);
  assert.equal(r.code, 0, r.stderr);
  const made = created(env);
  assert.equal(made.parent, 'TEAM-2');
  // The brief is the description as written (ADF puts the list in its own block).
  assert.equal(adfToText(made.description).replace(/\n+/g, '\n'), `## ${OPTIONS_NOTES}`);
  const raw = await env.transport.request('GET', '/rest/api/3/issue/TEAM-2', { query: { fields: 'issuelinks' } });
  const blockers = raw.fields.issuelinks.filter((l) => l.type.id === '10000' && l.inwardIssue).map((l) => l.inwardIssue.key);
  assert.ok(blockers.includes(made.key), `TEAM-2 blocked by ${made.key}: ${JSON.stringify(blockers)}`);
  assert.match(r.stdout, /^ {2}blocks: TEAM-2 \(its start\)$/m);
});

test('--later sets the label and refuses --assignee and --due', async () => {
  const env = epicEnv();
  const r = await env.jac(['add', 'TEAM-1', 'work', 'Polish the empty state', '--later']);
  assert.equal(r.code, 0, r.stderr);
  const made = created(env);
  assert.deepEqual(made.labels, ['later']);
  assert.equal(made.assignee, null);
  assert.equal(made.duedate, null); // not the Epic's due date: a later item is undated
  assert.equal(r.stdout, 'TEAM-23 Work: Polish the empty state\n  later\n');

  const before = writes(env).length;
  for (const extra of [['--assignee', 'sam'], ['--due', '2026-12-01']]) {
    const bad = await env.jac(['add', 'TEAM-1', 'work', 'Polish', '--later', ...extra]);
    assert.equal(bad.code, 1, extra[0]);
    assert.match(bad.stderr, new RegExp(`--later cannot be combined with ${extra[0]}`));
  }
  const decision = await env.jac(['add', 'TEAM-1', 'decision', 'Pick a font', '--later']);
  assert.equal(decision.code, 1);
  assert.match(decision.stderr, /--later is for work items only/);
  assert.equal(writes(env).length, before);
});

test('--release sets an existing version and lists the choices for an unknown one', async () => {
  const env = epicEnv();
  const r = await env.jac(['add', 'TEAM-1', 'work', 'Ship the form', '--release', '1.5']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(created(env).fixVersions, [{ id: '10201', name: '1.5' }]);
  assert.match(r.stdout, /^ {2}release: 1\.5$/m);

  const before = writes(env).length;
  const bad = await env.jac(['add', 'TEAM-1', 'work', 'Ship the form', '--release', '2.0']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /no release "2\.0" in TEAM \(unreleased: 1\.4, 1\.5\)/);
  assert.equal(writes(env).length, before);
});

test('add refuses an item key, an unknown kind and the old --kind form', async () => {
  const env = epicEnv();
  const item = await env.jac(['add', 'TEAM-10', 'work', 'x']);
  assert.equal(item.code, 1);
  assert.match(item.stderr, /TEAM-10 is an item under TEAM-1, not a focus/);
  const kind = await env.jac(['add', 'TEAM-1', 'dev', 'x']);
  assert.equal(kind.code, 1);
  assert.match(kind.stderr, /unknown kind "dev" \(add creates work, need or decision\)/);
  const step = await env.jac(['add', 'TEAM-1', 'step', 'x']);
  assert.equal(step.code, 1);
  assert.match(step.stderr, /unknown kind "step"/);
  const old = await env.jac(['add', 'TEAM-1', '--kind', 'need', '--name', 'x']);
  assert.equal(old.code, 1);
  assert.match(old.stderr, /usage: jac add <focus> <work\|need\|decision> "<summary>"/);
  assert.equal(writes(env).length, 0);
});

test('add finds the focus by name within the branch initiative', async () => {
  const env = epicEnv({ branch: 'feat/launch-emails' });
  const r = await env.jac(['add', 'onboarding', 'work', 'Write the welcome email']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(created(env).parent, 'TEAM-2');
});

test('a failure after the create reports what was written and how to finish', async () => {
  const env = epicEnv();
  let failed = false;
  const inner = env.deps.transport;
  env.deps.transport = {
    request: async (method, p, opts) => {
      if (!failed && method === 'POST' && /\/comment$/.test(p)) { failed = true; throw new Error('socket hang up'); }
      return inner.request(method, p, opts);
    },
  };
  const r = await env.jac(['add', 'TEAM-1', 'decision', 'Pick a font', '--with', 'sam']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /written: created TEAM-23; Sam Okafor watching TEAM-23/);
  assert.match(r.stdout, /^to finish: jac comment TEAM-23 --text '@sam: Pick a font'$/m);
  assert.match(r.stderr, /stopped partway: socket hang up/);
  assert.equal(env.state.created.length, 1);
});

test('--dry-run prints the create and sends no write', async () => {
  const env = epicEnv();
  const r = await env.jac(['add', 'TEAM-2', 'decision', 'Choose the sender', '--with', 'sam', '--blocks-start', '--release', '1.5', '--notes', OPTIONS_NOTES, '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^DRY RUN POST \/rest\/api\/3\/issue$/m);
  assert.match(r.stdout, /"summary": "Choose the sender"/);
  assert.match(r.stdout, /^DRY RUN POST \/rest\/api\/3\/issueLink$/m);
  assert.match(r.stdout, /^DRY RUN POST \/rest\/api\/3\/issue\/DRY-RUN-1\/watchers$/m);
  assert.match(r.stdout, /^DRY RUN POST \/rest\/api\/3\/issue\/DRY-RUN-1\/comment$/m);
  assert.match(r.stdout, /^DRY-RUN-1 Decision: Choose the sender$/m);
  assert.equal(writes(env).length, 0);
  assert.equal(created(env), null);
});

test('add.js reads the board only (no snapshot, gh, meta, old kinds or legacy dating)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../lib/commands/add.js'), 'utf8');
  for (const banned of [/ctx\.snapshot\(/, /ctx\.gh\b/, /model\/meta/, /model\/kinds/, /model\/initiative/]) {
    assert.doesNotMatch(src, banned);
  }
});
