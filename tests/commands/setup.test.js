'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { epicEnv, fakeHost, cr, tmpDir, writes } = require('../helpers');
const { normalizeConfig } = require('../../lib/config');

const configFile = (env) => path.join(env.cwd, '.jira-agent.json');
const readConfig = (env) => JSON.parse(fs.readFileSync(configFile(env), 'utf8'));
// The JSON proposal discover prints before its `//` notes.
const proposalOf = (stdout) => JSON.parse(stdout.slice(0, stdout.indexOf('\n}\n') + 2));

// An env with no .jira-agent.json yet, for init.
function initEnv(opts = {}) {
  const env = epicEnv(opts);
  fs.rmSync(configFile(env));
  return env;
}

// Answers the development-panel probe with one hit (the fake rejects the
// `development[...]` field, as a site without the field would).
function devPanelHits(env) {
  const inner = env.deps.transport;
  env.deps.transport = {
    request: async (method, p, opts) => {
      const jql = opts && opts.body && opts.body.jql;
      if (jql && jql.includes('development[')) return { issues: [{ id: '10004', key: 'TEAM-10', fields: {} }], isLast: true };
      return inner.request(method, p, opts);
    },
  };
}

// Makes every request whose path matches `re` fail with `message`.
function failing(env, re, message = 'Internal server error') {
  const inner = env.deps.transport;
  env.deps.transport = {
    request: async (method, p, opts) => {
      if (re.test(String(p))) throw new Error(message);
      return inner.request(method, p, opts);
    },
  };
}

async function doctor(env) {
  const r = await env.jac(['doctor']);
  const lines = r.stdout.split('\n').filter((l) => l && l !== 'Assumptions');
  return { ...r, lines };
}
const lineFor = (lines, re) => lines.find((l) => re.test(l));

// ---- init ------------------------------------------------------------------

test('init writes type ids, the code host from the remote and dating.mode from the board type', async () => {
  const env = initEnv({ remote: 'git@gitlab.example.com:group/sub/app.git' });
  const r = await env.jac(['init', '--project', 'TEAM']);
  assert.equal(r.code, 0, r.stderr);
  const written = readConfig(env);
  assert.deepEqual(written.project, { key: 'TEAM', id: '10000' });
  assert.deepEqual(written.types.focus, { id: '10001', name: 'Epic' });
  assert.deepEqual(written.types.work.map((t) => t.name), ['Story', 'Task', 'Bug']);
  assert.deepEqual(written.types.work.map((t) => t.id), ['10002', '10003', '10005']);
  assert.deepEqual(written.types.task, { id: '10003', name: 'Task' });
  assert.deepEqual(written.types.step, { id: '10004', name: 'Sub-task' });
  assert.equal(written.types.decision, null);
  assert.equal(written.dating.mode, 'sprint');
  assert.equal(written.codeHost.provider, null);
  assert.equal(written.codeHost.host, 'gitlab.example.com');
  assert.deepEqual(written.codeHost.projects, ['group/sub/app']);
  assert.equal(written.codeHost.defaultProject, 'group/sub/app');
  assert.deepEqual(written.people.alex, { accountId: 'acc-alex', name: 'Alex Rivera' });
  assert.deepEqual(written.initiatives, {});
  // Only v2 keys, never a request base, and the file loads.
  for (const old of ['baseUrl', 'hierarchy', 'issueTypeIds', 'stages', 'github']) assert.ok(!(old in written), old);
  assert.doesNotThrow(() => normalizeConfig(written));
  // The unknown host gets a printed instruction, including the SSH alias case.
  assert.match(r.stdout, /set codeHost\.provider/);
  assert.match(r.stdout, /gitlab\.example\.com is an SSH host alias/);
  assert.match(r.stdout, /jac workflow discover --write/);
  assert.match(r.stdout, /jac doctor/);
});

test('init on gitlab.com sets provider gitlab; on github.com github, with the login and dates on a kanban board', async () => {
  const gl = initEnv({ remote: 'https://gitlab.com/group/sub/app.git' });
  assert.equal((await gl.jac(['init', '--project', 'TEAM'])).code, 0);
  const glConfig = readConfig(gl);
  assert.equal(glConfig.codeHost.provider, 'gitlab');
  assert.equal(glConfig.codeHost.host, 'gitlab.com');
  assert.deepEqual(glConfig.codeHost.projects, ['group/sub/app']);

  const gh = initEnv({
    remote: 'git@github.com:example/app.git',
    mutate: (seed) => {
      seed.boards = [{ id: 1, name: 'TEAM board', type: 'kanban' }];
      seed.issueTypes.push({ id: '10006', name: 'Decision', subtask: false, hierarchyLevel: 0 });
    },
  });
  const r = await gh.jac(['init', '--project', 'TEAM']);
  assert.equal(r.code, 0, r.stderr);
  const ghConfig = readConfig(gh);
  assert.equal(ghConfig.codeHost.provider, 'github');
  assert.equal(ghConfig.codeHost.host, 'github.com');
  assert.deepEqual(ghConfig.codeHost.projects, ['example/app']);
  assert.equal(ghConfig.dating.mode, 'dates');
  assert.deepEqual(ghConfig.types.decision, { id: '10006', name: 'Decision' });
  // The Decision type is not a work type.
  assert.deepEqual(ghConfig.types.work.map((t) => t.name), ['Story', 'Task', 'Bug']);
  // The code host's own login fills people.<alias>.login.
  assert.deepEqual(ghConfig.people.alex, { accountId: 'acc-alex', name: 'Alex Rivera', login: 'alex-r' });
  assert.doesNotMatch(r.stdout, /set codeHost\.provider/);
});

test('init with no standard types named Story, Task or Bug takes every level-0 type', async () => {
  const env = initEnv({
    mutate: (seed) => {
      const renamed = { Story: 'Feature', Task: 'Chore', Bug: 'Defect' };
      for (const t of seed.issueTypes) t.name = renamed[t.name] || t.name;
      for (const issue of seed.issues) issue.type = renamed[issue.type] || issue.type;
      for (const table of [seed.workflows, seed.createmetaFields]) {
        for (const [from, to] of Object.entries(renamed)) { table[to] = table[from]; delete table[from]; }
      }
    },
  });
  assert.equal((await env.jac(['init', '--project', 'TEAM'])).code, 0);
  const written = readConfig(env);
  assert.deepEqual(written.types.work.map((t) => t.name), ['Feature', 'Chore', 'Defect']);
  assert.deepEqual(written.types.task, { id: '10002', name: 'Feature' });
});

test('init refuses to overwrite, needs --project, writes at the git root and fails clearly on a read', async () => {
  const env = epicEnv();
  const before = fs.readFileSync(configFile(env), 'utf8');
  const again = await env.jac(['init', '--project', 'TEAM']);
  assert.equal(again.code, 3);
  assert.match(again.stderr, /already exists/);
  assert.equal(fs.readFileSync(configFile(env), 'utf8'), before);
  // --force is not an override.
  assert.equal((await env.jac(['init', '--project', 'TEAM', '--force'])).code, 3);
  assert.equal(fs.readFileSync(configFile(env), 'utf8'), before);

  const bare = initEnv();
  const missing = await bare.jac(['init']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--project/);

  const root = tmpDir('jac-root-');
  const rooted = initEnv({ branch: root });
  assert.equal((await rooted.jac(['init', '--project', 'TEAM'])).code, 0);
  assert.ok(fs.existsSync(path.join(root, '.jira-agent.json')));

  const broken = initEnv();
  failing(broken, /\/rest\/agile\/1\.0\/board/);
  const r = await broken.jac(['init', '--project', 'TEAM']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /could not read the boards of TEAM: Internal server error/);
  assert.ok(!fs.existsSync(configFile(broken)));
});

// ---- workflow discover ------------------------------------------------------

test('discover proposes statuses and actions by id and finds the sprint and flagged fields by schema', async () => {
  const env = epicEnv();
  const r = await env.jac(['workflow', 'discover']);
  assert.equal(r.code, 0, r.stderr);
  const p = proposalOf(r.stdout);
  // Only action targets and the single `new` status get a stage; the rest take one from their category when read.
  assert.deepEqual(p.statuses['10100'], { name: 'To Do', category: 'new', stage: 'backlog' });
  assert.deepEqual(p.statuses['10102'], { name: 'In Review', category: 'indeterminate', stage: 'in-review' });
  assert.deepEqual(p.statuses['10104'], { name: 'Verifying', category: 'indeterminate', stage: 'verifying' });
  assert.deepEqual(p.statuses['10199'], { name: 'Parked', category: 'indeterminate' });
  assert.deepEqual(p.statuses['10101'], { name: 'In Progress', category: 'indeterminate', stage: 'developing' });
  assert.match(r.stdout, /^\/\/ unmapped \(no stage written\): Parked \(10199\); sync-reviews --apply will not move items out of them; add a stage by hand to opt in$/m);
  assert.deepEqual(p.statuses['10103'], { name: 'Done', category: 'done', stage: 'done' });
  // Parked is a second developing status: the start target is the one a transition from To Do reaches.
  assert.deepEqual(p.actions.work, {
    start: '10101', 'submit-review': '10102', 'submit-verify': '10104', 'request-changes': '10101', close: '10103',
  });
  assert.deepEqual(p.actions.step, { start: '10101', close: '10103' });
  assert.deepEqual(p.resolutions, { done: '10000', wontDo: '10001' });
  assert.deepEqual(p.links.blocks, { id: '10000', name: 'Blocks' });
  assert.deepEqual(p.fields, {
    flagged: 'customfield_10021', startDate: 'customfield_10015', sprint: 'customfield_10020', reviewer: null,
  });
  assert.equal(p.verify.mode, 'subtask');
  // Name-based guesses are listed as guesses; the reviewer field is listed, not chosen.
  assert.match(r.stdout, /^\/\/ guessed: statuses\.10102\.stage in-review \(from the name "In Review"/m);
  assert.match(r.stdout, /^\/\/ guessed: statuses\.10104\.stage verifying/m);
  assert.match(r.stdout, /^\/\/ guessed: resolutions\.done Done \(10000\).*choices: Done \(10000\), Won't Do \(10001\)/m);
  assert.match(r.stdout, /^\/\/ fields\.reviewer is not set; user-picker candidates: Reviewer \(customfield_10030\)/m);
  assert.match(r.stdout, /^\/\/ close work: "Done" \(31\) screen: resolution \(required\)/m);
  assert.match(r.stdout, /^\/\/ close step: "Done" \(41\) has no screen/m);
  // Read-only: nothing written to Jira or the file.
  assert.deepEqual(writes(env), []);
  assert.deepEqual(readConfig(env), env.config);
});

test('discover --write keeps hand-set values and unions the rest', async () => {
  const env = epicEnv({
    mutate: (seed, config) => {
      config.statuses = { 10102: { name: 'Code review', category: 'indeterminate', stage: 'in-review' } };
      config.actions = { work: { close: '10103', start: null }, step: {} };
      config.fields = { flagged: 'customfield_10099', startDate: null };
      delete config.resolutions;
      delete config.links;
    },
  });
  const r = await env.jac(['workflow', 'discover', '--write']);
  assert.equal(r.code, 0, r.stderr);
  const after = readConfig(env);
  // Hand-set: kept, even where the proposal differs.
  assert.deepEqual(after.statuses['10102'], { name: 'Code review', category: 'indeterminate', stage: 'in-review' });
  assert.equal(after.fields.flagged, 'customfield_10099');
  assert.equal(after.actions.work.close, '10103');
  // Unset: filled from the proposal.
  assert.deepEqual(after.statuses['10199'], { name: 'Parked', category: 'indeterminate' });
  assert.deepEqual(after.statuses['10100'], { name: 'To Do', category: 'new', stage: 'backlog' });
  assert.equal(after.statuses['10103'].stage, 'done');
  assert.equal(after.actions.work.start, '10101');
  assert.equal(after.actions.work['submit-review'], '10102');
  assert.deepEqual(after.actions.step, { start: '10101', close: '10103' });
  assert.equal(after.fields.startDate, 'customfield_10015');
  assert.equal(after.fields.sprint, 'customfield_10020');
  assert.equal(after.fields.reviewer, undefined);
  assert.deepEqual(after.resolutions, { done: '10000', wontDo: '10001' });
  assert.deepEqual(after.links.blocks, { id: '10000', name: 'Blocks' });
  assert.equal(after.verify.mode, 'subtask');
  // Everything else is untouched.
  assert.deepEqual(after.people, env.config.people);
  assert.deepEqual(after.initiatives, env.config.initiatives);
  assert.deepEqual(after.codeHost, env.config.codeHost);
  assert.ok(!('baseUrl' in after));
  assert.match(r.stdout, /^wrote .*\.jira-agent\.json$/m);
  assert.match(r.stdout, /kept \(already set\): .*statuses\.10102.*fields\.flagged/);
  assert.match(r.stdout, /written: .*actions\.work\.start = 10101/);
  assert.doesNotThrow(() => normalizeConfig(after));
});

test('after discover --write, sync-reviews --apply moves an item from a mapped status but not from an unmapped hold status', async () => {
  const reviewOf = (id, key) => cr({ id, title: `${key} change`, reviewers: [{ login: 'jo-l', state: 'requested' }] });
  const env = epicEnv({
    codeHost: fakeHost([reviewOf(41, 'TEAM-10'), reviewOf(42, 'TEAM-22')]),
    mutate: (seed, config) => { config.statuses = {}; },
  });
  assert.equal((await env.jac(['workflow', 'discover', '--write'])).code, 0);
  const statuses = readConfig(env).statuses;
  assert.equal(statuses['10101'].stage, 'developing');
  assert.equal(statuses['10199'].stage, undefined);
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Review');
  assert.equal(env.state.issueByKey('TEAM-22').status, 'Parked');
});

test('discover maps backlog when exactly one status is in category new, and an item there is placed', async () => {
  const reviewOf = (id, key) => cr({ id, title: `${key} change`, reviewers: [{ login: 'jo-l', state: 'requested' }] });
  const env = epicEnv({
    codeHost: fakeHost([reviewOf(43, 'TEAM-21'), reviewOf(42, 'TEAM-22')]),
    mutate: (seed, config) => {
      config.statuses = {};
      // A path from To Do into review, so an item in To Do can be placed.
      for (const type of ['Story', 'Task', 'Bug']) seed.workflows[type]['To Do'].push({ id: '21', name: 'Request review', to: 'In Review' });
    },
  });
  const d = await env.jac(['workflow', 'discover', '--write']);
  assert.equal(d.code, 0, d.stderr);
  assert.match(d.stdout, /^\/\/ guessed: statuses\.10100\.stage backlog \(the only work-level status in category new\)/m);
  const statuses = readConfig(env).statuses;
  assert.deepEqual(statuses['10100'], { name: 'To Do', category: 'new', stage: 'backlog' });
  assert.equal(statuses['10199'].stage, undefined);
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-21').status, 'In Review');
  assert.equal(env.state.issueByKey('TEAM-22').status, 'Parked');
});

test('discover maps no backlog status when several are in category new, and nothing is moved out of them', async () => {
  const reviewOf = (id, key) => cr({ id, title: `${key} change`, reviewers: [{ login: 'jo-l', state: 'requested' }] });
  const env = epicEnv({
    codeHost: fakeHost([reviewOf(43, 'TEAM-21'), reviewOf(44, 'TEAM-15'), reviewOf(42, 'TEAM-22')]),
    mutate: (seed, config) => {
      config.statuses = {};
      seed.statuses.push({ id: '10105', name: 'Icebox', statusCategory: 'new' });
      for (const type of ['Story', 'Task', 'Bug']) {
        seed.workflows[type]['To Do'].push({ id: '21', name: 'Request review', to: 'In Review' });
        seed.workflows[type].Icebox = [{ id: '21', name: 'Request review', to: 'In Review' }];
      }
      seed.issues.find((i) => i.key === 'TEAM-15').status = 'Icebox';
    },
  });
  const d = await env.jac(['workflow', 'discover', '--write']);
  assert.equal(d.code, 0, d.stderr);
  assert.match(d.stdout, /^\/\/ unmapped \(no stage written\): To Do \(10100\), Icebox \(10105\), Parked \(10199\); sync-reviews --apply will not move items out of them; add a stage by hand to opt in/m);
  assert.match(d.stdout, /2 work-level statuses are in category new/);
  const statuses = readConfig(env).statuses;
  assert.equal(statuses['10100'].stage, undefined);
  assert.equal(statuses['10105'].stage, undefined);
  await env.jac(['sync-reviews', '--apply']);
  assert.equal(env.state.issueByKey('TEAM-21').status, 'To Do');
  assert.equal(env.state.issueByKey('TEAM-15').status, 'Icebox');
  assert.equal(env.state.issueByKey('TEAM-22').status, 'Parked');
});

test('discover prints no stage guess for a status it leaves unmapped, and the backlog rule counts work-level statuses only', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      // Two statuses only the Epic workflow uses: one named like a review, one in category new.
      seed.statuses.push({ id: '10106', name: 'Epic Review', statusCategory: 'indeterminate' }, { id: '10107', name: 'Idea', statusCategory: 'new' });
      seed.workflows.Epic['In Progress'].push({ id: '25', name: 'Review', to: 'Epic Review' });
      seed.workflows.Epic.Idea = [{ id: '11', name: 'Start', to: 'In Progress' }];
    },
  });
  const r = await env.jac(['workflow', 'discover']);
  assert.equal(r.code, 0, r.stderr);
  const p = proposalOf(r.stdout);
  assert.deepEqual(p.statuses['10106'], { name: 'Epic Review', category: 'indeterminate' });
  assert.doesNotMatch(r.stdout, /guessed: statuses\.10106/);
  assert.match(r.stdout, /^\/\/ guessed: statuses\.10102\.stage in-review/m);
  // To Do is the only work-level status in category new: it is the backlog guess.
  assert.deepEqual(p.statuses['10100'], { name: 'To Do', category: 'new', stage: 'backlog' });
  assert.deepEqual(p.statuses['10107'], { name: 'Idea', category: 'new' });
  assert.match(r.stdout, /^\/\/ guessed: statuses\.10100\.stage backlog \(the only work-level status in category new\)/m);
  assert.doesNotMatch(r.stdout, /statuses are in category new/);
});

test('discover reads create metadata fresh, never through the cache', async () => {
  const env = epicEnv();
  assert.equal((await env.jac(['workflow', 'discover'])).code, 0);
  assert.equal((await env.jac(['doctor'])).code, 0);
  assert.deepEqual(fs.readdirSync(env.cacheDir).filter((f) => f.includes('createmeta')), []);
});

test('doctor and discover delete the create-screen cache add and link use, so all agree after a screen is fixed', async () => {
  const { createMetaCachePath } = require('../../lib/jira/api');
  const env = epicEnv();
  const file = createMetaCachePath(env.config, env.cacheDir);
  for (const argv of [['workflow', 'discover'], ['doctor']]) {
    fs.writeFileSync(file, JSON.stringify({ 10005: { at: Date.parse('2026-11-23T11:00:00.000Z'), fields: [] } }));
    await env.jac(argv);
    assert.equal(fs.existsSync(file), false, argv.join(' '));
  }
  // add reads the screen fresh after that, and caches it again.
  const added = await env.jac(['add', 'TEAM-1', 'work', 'Fix the totals', '--type', 'bug']);
  assert.equal(added.code, 0, added.stderr);
  assert.equal(fs.existsSync(file), true);
});

test('discover lists several schema candidates as guesses and --write leaves the field unset', async () => {
  const env = epicEnv({
    mutate: (seed, config) => {
      seed.fieldCatalog.push({
        id: 'customfield_10040', name: 'Blocked flag', custom: true,
        schema: { type: 'array', items: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes' },
      });
      config.fields = { flagged: null };
    },
  });
  const r = await env.jac(['workflow', 'discover', '--write']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(proposalOf(r.stdout).fields.flagged, null);
  assert.match(r.stdout, /^\/\/ guessed: fields\.flagged has 2 candidates: Flagged \(customfield_10021\), Blocked flag \(customfield_10040\); set one by hand/m);
  assert.equal(readConfig(env).fields.flagged, null);
});

test('discover fails clearly when a read fails, and writes nothing', async () => {
  const env = epicEnv();
  failing(env, /\/resolution\/search/);
  const r = await env.jac(['workflow', 'discover', '--write']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /could not read the resolutions: Internal server error/);
  assert.deepEqual(readConfig(env), env.config);
  const bad = await env.jac(['workflow']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /discover/);
});

// ---- users find ------------------------------------------------------------

test('users find prints accountIds and explains empty results', async () => {
  const env = epicEnv();
  const found = await env.jac(['users', 'find', 'sam']);
  assert.equal(found.code, 0);
  assert.equal(found.stdout, 'acc-sam  Sam Okafor  sam@example.com\n');
  fs.rmSync(configFile(env));
  const none = await env.jac(['users', 'find', 'nobody-here']);
  assert.equal(none.code, 0);
  assert.equal(none.stdout, 'no users found (an empty result can also mean you lack "Browse users and groups")\n');
  assert.equal((await env.jac(['users', 'find'])).code, 1);
});

// ---- doctor ----------------------------------------------------------------

test('doctor reports the scope label and the drift setting without a network check', async () => {
  const plain = epicEnv();
  devPanelHits(plain);
  const p = await doctor(plain);
  assert.ok(lineFor(p.lines, /^ok {3}scope: the configured Epics \(no scope\.label\)$/), p.stdout);
  assert.ok(lineFor(p.lines, /^ok {3}drift: unlisted Epics not searched \(drift\.unlistedEpics false\)$/), p.stdout);
  const set = epicEnv({ mutate: (seed, config) => { config.scope = { label: 'team-a' }; config.drift = { unlistedEpics: true }; } });
  devPanelHits(set);
  const s = await doctor(set);
  assert.ok(lineFor(s.lines, /^ok {3}scope: the configured Epics and TEAM issues labeled "team-a"; jac adds "team-a" to every issue it creates$/), s.stdout);
  assert.ok(lineFor(s.lines, /^ok {3}drift: searches TEAM for open Epics no initiative lists \(drift\.unlistedEpics true\)$/), s.stdout);
});

test('doctor is all ok on a healthy board and prints an Assumptions block', async () => {
  const env = epicEnv();
  devPanelHits(env);
  const r = await doctor(env);
  assert.equal(r.code, 0, r.stdout);
  // The only non-ok line: writing an issue property cannot be checked read-only.
  const bad = r.lines.filter((l) => !l.startsWith('ok   '));
  assert.deepEqual(bad, ['warn issue property jac.flag: reads work and EDIT_ISSUES is granted; writing was not verified (doctor is read-only)'], r.stdout);
  for (const re of [
    /^ok {3}config /, /^ok {3}credentials \(injected transport\)/, /^ok {3}myself \(Alex Rivera\)/, /^ok {3}project TEAM \(id 10000\)/,
    /^ok {3}type focus: Epic \(10001\)/, /^ok {3}type step: Sub-task \(10004\)/, /^ok {3}kind need: Task \(10003\) \+ label "jac-need"/,
    /^ok {3}epic TEAM-1 \(Launch\)/, /^ok {3}epic TEAM-3 \(Platform\)/,
    /^ok {3}status 10199 Parked is not in config: stage from its category \(developing\)/,
    /^ok {3}action work\.start -> In Progress \(10101\), reachable from To Do$/,
    /^ok {3}action work\.request-changes -> In Progress \(10101\), reachable from In Review$/,
    /^ok {3}action step\.close -> Done \(10103\)/,
    /^ok {3}close work: "Done" \(31\) asks for a resolution; jac sends Done \(10000\), and Won't Do \(10001\) for decide --wont-do/,
    /^ok {3}close step: "Done" \(41\) has no resolution field; Jira sets it/,
    /^ok {3}link type Blocks \(10000\): outward "blocks", inward "is blocked by"/,
    /^ok {3}field sprint: Sprint \(customfield_10020\)/,
    /^ok {3}create screen Story \(10002\) has Start date/,
    /^ok {3}edit screen of TEAM-\d+ \(Story\) has Flagged/,
    /^ok {3}create screen Sub-task \(10004\) has every field a Verify step needs/,
    /^ok {3}permission EDIT_OWN_COMMENTS/, /^ok {3}permission MODIFY_REPORTER/,
    /^ok {3}item search under the configured Epics/,
    /^ok {3}code host github on github\.com/, /^ok {3}github\.com CLI is installed and logged in/,
    /^ok {3}project example\/app is readable/, /^ok {3}you are alex-r on github\.com = alex/,
    /^ok {3}every person has a code-host login/,
  ]) assert.ok(lineFor(r.lines, re), `${re} in\n${r.stdout}`);
  // The Assumptions block comes last.
  const tail = r.stdout.slice(r.stdout.indexOf('\nAssumptions\n'));
  assert.ok(r.stdout.includes('\nAssumptions\n'), r.stdout);
  for (const re of [
    /^ok {3}remote-link upsert is not relied on/m,
    /^ok {3}development panel has data; set codeHost\.devPanel true/m,
    /^ok {3}sprint field is readable/m,
    /^ok {3}resolution is on the close screen/m,
    /^ok {3}tool\.minVersion is not set/m,
  ]) assert.match(tail, re);
  // Read-only, and nothing printed on stderr.
  assert.deepEqual(writes(env), []);
  assert.equal(r.stderr, '');
});

test('doctor warns when the development panel probe is rejected', async () => {
  const env = epicEnv();
  const r = await doctor(env);
  assert.equal(r.code, 0, r.stdout);
  assert.ok(lineFor(r.lines, /^warn development panel: the probe query was rejected .*codeHost\.devPanel stays false/), r.stdout);
});

test('doctor fails for each missing required permission and only warns for MODIFY_REPORTER and watchers', async () => {
  const env = epicEnv({
    mutate: (seed) => { seed.deniedPermissions = ['CREATE_ISSUES', 'LINK_ISSUES', 'MODIFY_REPORTER', 'MANAGE_WATCHERS', 'VIEW_VOTERS_AND_WATCHERS']; },
  });
  const r = await doctor(env);
  assert.equal(r.code, 1);
  assert.ok(lineFor(r.lines, /^fail permission CREATE_ISSUES: missing on TEAM: add and link cannot create issues/), r.stdout);
  assert.ok(lineFor(r.lines, /^fail permission LINK_ISSUES: missing on TEAM: /));
  assert.ok(lineFor(r.lines, /^warn permission MODIFY_REPORTER: missing on TEAM: add --asked-by/));
  assert.ok(lineFor(r.lines, /^warn permission MANAGE_WATCHERS: missing on TEAM: .*decision participants/));
  assert.ok(lineFor(r.lines, /^warn permission VIEW_VOTERS_AND_WATCHERS: /));
  assert.ok(lineFor(r.lines, /^ok {3}permission TRANSITION_ISSUES$/));
  assert.doesNotMatch(r.stdout, /Review owners/);
});

test('doctor reports an unavailable code host as a warn with its reason and still exits 0', async () => {
  for (const host of [
    fakeHost([], { unavailable: 'gh is not authenticated for github.com (run "gh auth login --hostname github.com")' }),
    fakeHost([], { hang: true }),
  ]) {
    const env = epicEnv({ codeHost: host });
    devPanelHits(env);
    const r = await doctor(env);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(lineFor(r.lines, /^warn github\.com CLI: (gh is not authenticated for github\.com|gh timed out)/), r.stdout);
    assert.ok(lineFor(r.lines, /^warn not checked \(code host unavailable\): project example\/app is readable, your code-host login/), r.stdout);
    // Every Jira check still ran.
    assert.ok(lineFor(r.lines, /^ok {3}epic TEAM-1 /));
    assert.ok(lineFor(r.lines, /^ok {3}action work\.close -> Done/));
    assert.ok(lineFor(r.lines, /^ok {3}every person has a code-host login/));
  }
});

test('doctor names the fix when no code host is configured or the remote host is an SSH alias', async () => {
  const env = epicEnv({
    remote: 'git@work-alias:example/app.git',
    mutate: (seed, config) => { config.codeHost = { provider: null, projects: ['example/app'] }; },
  });
  delete env.deps.codeHost;
  devPanelHits(env);
  const r = await doctor(env);
  assert.equal(r.code, 0, r.stdout);
  assert.ok(lineFor(r.lines, /^warn code host: not configured: the origin remote's host work-alias is not github\.com or gitlab\.com; set codeHost\.provider, and codeHost\.host if work-alias is an SSH host alias/), r.stdout);
  assert.ok(lineFor(r.lines, /^warn not checked \(no code host\): CLI login, project example\/app is readable, your code-host login/), r.stdout);
});

test('doctor fails a codeHost.host the user did not allow and says how to allow it (an SSH alias remote)', async () => {
  const env = epicEnv({
    remote: 'git@work-alias:example/app.git',
    mutate: (seed, config) => { config.codeHost = { provider: 'github', host: 'ghe.example.com', projects: ['example/app'] }; },
  });
  delete env.deps.codeHost;
  env.deps.home = tmpDir('jac-home-');
  devPanelHits(env);
  const r = await doctor(env);
  assert.notEqual(r.code, 0, r.stdout);
  const line = lineFor(r.lines, /^fail code host: codeHost\.host "ghe\.example\.com"/);
  assert.ok(line, r.stdout);
  assert.match(line, /work-alias/);
  assert.match(line, /JAC_CODE_HOSTS=ghe\.example\.com/);
  assert.match(line, /"codeHosts"/);
  assert.ok(lineFor(r.lines, /^warn not checked \(code host not allowed\): CLI login, project example\/app is readable, your code-host login/), r.stdout);
  // Every Jira check still ran.
  assert.ok(lineFor(r.lines, /^ok {3}action work\.close -> Done/), r.stdout);
});

test('doctor warns when the GitLab Jira integration has transitions enabled', async () => {
  const gitlab = (options) => fakeHost([], { provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app', me: { login: 'alex-r' }, ...options });
  const configure = (seed, config) => {
    config.codeHost = { provider: 'gitlab', host: 'gitlab.example.com', projects: ['group/sub/app'], defaultProject: 'group/sub/app' };
  };
  const on = epicEnv({
    mutate: configure,
    codeHost: gitlab({
      jiraIntegration: { active: true, commit_events: true, merge_requests_events: true, jira_issue_transition_automatic: true },
      approvalsRequired: 0,
    }),
  });
  const r = await doctor(on);
  assert.equal(r.code, 0, r.stdout);
  assert.ok(lineFor(r.lines, /^warn GitLab Jira integration on group\/sub\/app transitions issues on commit and merge request events/), r.stdout);
  assert.ok(lineFor(r.lines, /^ok {3}merge request approvals on group\/sub\/app: none required; "approved" means at least one approval, a passing pipeline and a mergeable state/), r.stdout);

  const off = epicEnv({
    mutate: configure,
    codeHost: gitlab({ jiraIntegration: { active: true, commit_events: true, merge_requests_events: true, jira_issue_transition_id: '' }, approvalsRequired: 2 }),
  });
  const r2 = await doctor(off);
  assert.ok(lineFor(r2.lines, /^ok {3}GitLab Jira integration on group\/sub\/app: issue transitions are off/), r2.stdout);
  assert.ok(lineFor(r2.lines, /^ok {3}merge request approvals on group\/sub\/app: 2 required/), r2.stdout);

  // Settings nested under `properties` (the believed live shape) are read first.
  const nested = epicEnv({
    mutate: configure,
    codeHost: gitlab({
      jiraIntegration: { active: true, commit_events: true, merge_requests_events: false, properties: { jira_issue_transition_id: '31' } },
      approvalsRequired: 0,
    }),
  });
  const r4 = await doctor(nested);
  assert.ok(lineFor(r4.lines, /^warn GitLab Jira integration on group\/sub\/app transitions issues on commit events/), r4.stdout);
  const silent = epicEnv({ mutate: configure, codeHost: gitlab({ jiraIntegration: { active: true, commit_events: true, properties: {} }, approvalsRequired: 0 }) });
  const r5 = await doctor(silent);
  assert.ok(lineFor(r5.lines, /^warn GitLab Jira integration on group\/sub\/app: could not tell whether issue transitions are on/), r5.stdout);

  const unreadable = epicEnv({ mutate: configure, codeHost: gitlab({}) });
  const r3 = await doctor(unreadable);
  assert.ok(lineFor(r3.lines, /^warn GitLab Jira integration on group\/sub\/app: could not read/), r3.stdout);
  assert.ok(lineFor(r3.lines, /^warn merge request approvals on group\/sub\/app: could not read/), r3.stdout);
});

test('doctor fails when an action status id is not a status of the project', async () => {
  const env = epicEnv({ mutate: (seed, config) => { config.actions.work.close = '99999'; } });
  const r = await doctor(env);
  assert.equal(r.code, 1);
  assert.ok(lineFor(r.lines, /^fail action work\.close: 99999 is not a status of TEAM; run: jac workflow discover --write, or fix actions\.work\.close/), r.stdout);
});

test('doctor fails for unknown ids and a missing reviewer field, and warns for screens and logins', async () => {
  const env = epicEnv({
    mutate: (seed, config) => {
      config.initiatives.Launch.epics = ['TEAM-1', 'TEAM-10'];
      config.statuses['10555'] = { name: 'Gone', category: 'indeterminate', stage: 'developing' };
      config.types.work.push({ id: '10777', name: 'Spike' });
      config.links.blocks = { id: '10999', name: 'Blocks' };
      config.resolutions.wontDo = '10888';
      config.fields.startDate = 'customfield_10666';
      config.verify = { mode: 'status' };
      config.dating = { mode: 'sprint' };
      config.fields.sprint = null;
      config.people.pat = { accountId: 'acc-pat', name: 'Pat Quinn' };
    },
  });
  const r = await doctor(env);
  assert.equal(r.code, 1);
  for (const re of [
    /^fail epic TEAM-10 \(Launch\): a Story, not an Epic/,
    /^fail status 10555: not a status of TEAM/,
    /^fail type work: 10777 is not an issue type of TEAM/,
    /^fail link type 10999: not a link type on this site/,
    /^fail resolution wontDo: 10888 is not a resolution on this site/,
    /^fail field startDate: customfield_10666 is not a field on this site/,
    /^fail field reviewer: verify\.mode is "status" but fields\.reviewer is not set/,
    /^fail field sprint: dating\.mode is "sprint" but fields\.sprint is not set/,
    /^fail close work: "Done" \(31\) does not offer resolutions\.wontDo 10888/,
    /^warn people without a code-host login: pat \(add people\.pat\.login\)/,
  ]) assert.ok(lineFor(r.lines, re), `${re} in\n${r.stdout}`);
});

test('doctor checks the create and edit screens each command needs', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      seed.createmetaFields.Bug = seed.createmetaFields.Bug.filter((f) => f !== 'customfield_10015' && f !== 'customfield_10021');
      seed.createmetaFields['Sub-task'] = seed.createmetaFields['Sub-task'].filter((f) => f !== 'duedate');
    },
  });
  devPanelHits(env);
  const r = await doctor(env);
  assert.equal(r.code, 1, r.stdout);
  assert.ok(lineFor(r.lines, /^warn create screen Bug \(10005\) lacks Start date \(customfield_10015\): add --start refuses for Bug/), r.stdout);
  assert.ok(lineFor(r.lines, /^warn edit screen of TEAM-15 \(Bug\) lacks Flagged \(customfield_10021\): block cannot flag a Bug/), r.stdout);
  // Verify steps (verify.mode subtask): link refuses, so it is a failure.
  assert.ok(lineFor(r.lines, /^fail create screen Sub-task \(10004\): Due date \(duedate\) is not on the create screen for Sub-task; link cannot create Verify steps/), r.stdout);
  assert.ok(lineFor(r.lines, /^warn edit screen of TEAM-18 \(Sub-task\) lacks Due date \(duedate\): link cannot re-date a Verify step/), r.stdout);
  assert.ok(lineFor(r.lines, /^ok {3}create screen Story \(10002\) has Start date/));
});

test('doctor checks the reviewer field is on the submit-verify screen or the edit screen in status mode', async () => {
  const env = epicEnv({
    mutate: (seed, config) => {
      config.verify = { mode: 'status' };
      config.fields.reviewer = 'customfield_10030';
    },
  });
  devPanelHits(env);
  const off = await doctor(env);
  assert.equal(off.code, 1, off.stdout);
  assert.ok(lineFor(off.lines, /^fail field reviewer Reviewer \(customfield_10030\) is on neither the "Verify" \(24\) transition screen nor the edit screen of TEAM-\d+: link cannot name a verifier/), off.stdout);

  const on = epicEnv({
    mutate: (seed, config) => {
      config.verify = { mode: 'status' };
      config.fields.reviewer = 'customfield_10030';
      seed.transitionScreens['24'] = { customfield_10030: { required: false } };
    },
  });
  devPanelHits(on);
  const r = await doctor(on);
  assert.ok(lineFor(r.lines, /^ok {3}field reviewer Reviewer \(customfield_10030\) is on the "Verify" \(24\) transition screen/), r.stdout);
  // No Verify steps in status mode, so the Sub-task screens are not needed.
  assert.ok(!lineFor(r.lines, /Verify step needs/), r.stdout);
});

test('doctor explains a baseUrl in the repo config and a JIRA_BASE_URL that is ignored', async () => {
  const env = epicEnv({ mutate: (seed, config) => { config.baseUrl = 'https://example.atlassian.net'; } });
  const r = await doctor(env);
  assert.equal(r.code, 1);
  assert.ok(lineFor(r.lines, /^fail config: "baseUrl" is not allowed in \.jira-agent\.json: .*JIRA_BASE_URL.*credentials\.json/), r.stdout);

  const ignored = epicEnv({ env: { JIRA_BASE_URL: 'https://api.atlassian.com/ex/jira/abc', JIRA_SITE: 'fake.atlassian.net' } });
  devPanelHits(ignored);
  const r2 = await doctor(ignored);
  assert.equal(r2.code, 0, r2.stdout);
  assert.ok(lineFor(r2.lines, /^warn JIRA_BASE_URL is set but ignored: it is used only when JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN are all set/), r2.stdout);
});

test('doctor never prints credentials', async () => {
  const env = epicEnv();
  delete env.deps.transport;
  env.deps.env = { ...env.deps.env, JIRA_SITE: 'fake.atlassian.net', JIRA_EMAIL: 'me@example.com', JIRA_API_TOKEN: 'sekrit-token' };
  env.deps.fetch = async () => ({
    ok: false, status: 401, statusText: 'Unauthorized', headers: new Headers(), text: async () => '{}', json: async () => ({}),
  });
  const r = await doctor(env);
  assert.equal(r.code, 1);
  assert.ok(lineFor(r.lines, /^ok {3}credentials \(env\)/), r.stdout);
  assert.ok(lineFor(r.lines, /^fail myself: /), r.stdout);
  // The code host is still checked when Jira is not reachable.
  assert.ok(lineFor(r.lines, /^ok {3}code host github on github\.com/), r.stdout);
  assert.doesNotMatch(r.stdout + r.stderr, /sekrit-token/);
  assert.doesNotMatch(r.stdout + r.stderr, /me@example\.com/);
});

test('doctor prints credential warnings once, on stdout', async () => {
  const env = epicEnv();
  delete env.deps.transport;
  const home = tmpDir('jac-home-');
  fs.mkdirSync(path.join(home, '.config', 'jira-agent'), { recursive: true });
  const file = path.join(home, '.config', 'jira-agent', 'credentials.json');
  fs.writeFileSync(file, JSON.stringify({ site: 'fake.atlassian.net', email: 'me@example.com', token: 'sekrit-token' }));
  fs.chmodSync(file, 0o644);
  env.deps.home = home;
  env.deps.env = { JAC_TODAY: '2026-11-23' };
  env.deps.fetch = async () => ({
    ok: false, status: 401, statusText: 'Unauthorized', headers: new Headers(), text: async () => '{}', json: async () => ({}),
  });
  const r = await doctor(env);
  assert.equal(r.stdout.match(/readable by other users/g).length, 1);
  assert.doesNotMatch(r.stderr, /readable by other users/);
  assert.doesNotMatch(r.stdout + r.stderr, /sekrit-token/);
});

test('doctor checks the sprint field is readable in sprint mode and says when it cannot tell', async () => {
  const env = epicEnv({
    mutate: (seed, config) => {
      config.dating = { mode: 'sprint' };
      for (const issue of seed.issues) delete issue.sprints;
    },
  });
  devPanelHits(env);
  const r = await doctor(env);
  assert.equal(r.code, 0, r.stdout);
  assert.ok(lineFor(r.lines, /^warn sprint field: could not verify: no item under the configured Epics is in a sprint/), r.stdout);
});

test('doctor fails without a config file and with a minVersion above this version', async () => {
  const env = epicEnv();
  fs.rmSync(configFile(env));
  const r = await doctor(env);
  assert.equal(r.code, 1);
  assert.ok(lineFor(r.lines, /^fail config: /));

  const newer = epicEnv({ mutate: (seed, config) => { config.tool = { minVersion: '99.0.0' }; } });
  devPanelHits(newer);
  const r2 = await doctor(newer);
  assert.equal(r2.code, 1);
  assert.ok(lineFor(r2.lines, /^fail tool\.minVersion 99\.0\.0 is newer than this jac \(\d+\.\d+\.\d+\)/), r2.stdout);
});

test('doctor checks reachability from the stages an action starts from', async () => {
  // No "Back to work": In Progress is reached only from To Do and Parked, never from review.
  const noWayBack = epicEnv({
    mutate: (seed) => {
      for (const type of ['Story', 'Task', 'Bug']) {
        for (const from of ['In Review', 'Verifying']) seed.workflows[type][from] = seed.workflows[type][from].filter((t) => t.id !== '23');
      }
    },
  });
  devPanelHits(noWayBack);
  const r = await doctor(noWayBack);
  assert.ok(lineFor(r.lines, /^warn action work\.request-changes -> In Progress \(10101\) is reached only from To Do, Parked; expected from in-review or verifying/), r.stdout);

  // No open item in review or verifying: nothing to sample.
  const none = epicEnv({ mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-11').status = 'In Progress'; } });
  devPanelHits(none);
  const r2 = await doctor(none);
  assert.ok(lineFor(r2.lines, /^warn action work\.request-changes -> In Progress \(10101\): could not verify \(no issue in in-review or verifying to sample\)/), r2.stdout);
});

test('doctor checks every transition into the close status, and reads the screens fresh on a re-run', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      for (const type of ['Story', 'Task', 'Bug']) seed.workflows[type].Parked.push({ id: '33', name: 'Abandon', to: 'Done' });
      seed.transitionScreens['33'] = { resolution: { required: true } };
      seed.createmetaFields.Bug = seed.createmetaFields.Bug.filter((f) => f !== 'customfield_10015');
    },
  });
  devPanelHits(env);
  const r = await doctor(env);
  assert.ok(lineFor(r.lines, /^ok {3}close work: "Done" \(31\) asks for a resolution/), r.stdout);
  assert.ok(lineFor(r.lines, /^ok {3}close work: "Abandon" \(33\) asks for a resolution/), r.stdout);
  assert.ok(lineFor(r.lines, /^warn create screen Bug \(10005\) lacks Start date/), r.stdout);
  // An admin fixes the screen; the re-run sees it.
  env.state.createmetaFields.Bug.push('customfield_10015');
  const again = await doctor(env);
  assert.ok(lineFor(again.lines, /^ok {3}create screen Bug \(10005\) has Start date/), again.stdout);
});

test('doctor reads resolutions from the close screen when the resolution list cannot be read', async () => {
  const env = epicEnv();
  failing(env, /\/resolution\/search/);
  const r = await doctor(env);
  assert.ok(lineFor(r.lines, /^fail resolutions: Internal server error/), r.stdout);
  assert.ok(lineFor(r.lines, /^ok {3}close work: "Done" \(31\) asks for a resolution; jac sends Done \(10000\)/), r.stdout);
  assert.doesNotMatch(r.stdout, /not a resolution jac can send/);
});

const SPLIT_TYPE = { id: '10002', name: 'Issue split', inward: 'split from', outward: 'split to' };

test('discover proposes links.split from a link type named "Issue split", and --write fills it only when unset', async () => {
  const none = epicEnv();
  const plain = await none.jac(['workflow', 'discover']);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(proposalOf(plain.stdout).links.split, null);
  assert.match(plain.stdout, /^\/\/ links\.split: no link type named "Issue split"; split makes no link \(jac never creates a link type\)$/m);

  const env = epicEnv({ mutate: (seed) => { seed.linkTypes.push(SPLIT_TYPE); } });
  const r = await env.jac(['workflow', 'discover', '--write']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(proposalOf(r.stdout).links.split, { id: '10002', name: 'Issue split' });
  assert.deepEqual(readConfig(env).links.split, { id: '10002', name: 'Issue split' });
  assert.match(r.stdout, /written: .*links\.split = Issue split \(10002\)/);

  // null means "not set": discover fills it. false is the opt-out: kept.
  const nulled = epicEnv({ mutate: (seed, config) => { seed.linkTypes.push(SPLIT_TYPE); config.links.split = null; } });
  assert.equal((await nulled.jac(['workflow', 'discover', '--write'])).code, 0);
  assert.deepEqual(readConfig(nulled).links.split, { id: '10002', name: 'Issue split' });
  const off = epicEnv({ mutate: (seed, config) => { seed.linkTypes.push(SPLIT_TYPE); config.links.split = false; } });
  const o = await off.jac(['workflow', 'discover', '--write']);
  assert.equal(o.code, 0, o.stderr);
  assert.equal(readConfig(off).links.split, false);
  assert.match(o.stdout, /kept \(already set\): .*links\.split/);

  // A value set by hand is kept.
  const kept = epicEnv({ mutate: (seed, config) => { seed.linkTypes.push(SPLIT_TYPE); config.links.split = { id: '10001', name: 'Relates' }; } });
  const k = await kept.jac(['workflow', 'discover', '--write']);
  assert.equal(k.code, 0, k.stderr);
  assert.deepEqual(readConfig(kept).links.split, { id: '10001', name: 'Relates' });
  assert.match(k.stdout, /kept \(already set\): .*links\.split/);
});

test('doctor checks links.split when set and says what split does when it is not', async () => {
  const unset = await doctor(epicEnv());
  assert.ok(lineFor(unset.lines, /^ok {3}links\.split is not set: split makes no link \(workflow discover finds a link type named "Issue split"\)$/), unset.stdout);

  const set = await doctor(epicEnv({ mutate: (seed, config) => { seed.linkTypes.push(SPLIT_TYPE); config.links.split = { id: '10002', name: 'Issue split' }; } }));
  assert.ok(lineFor(set.lines, /^ok {3}link type Issue split \(10002\): the original "split to" each new item$/), set.stdout);

  const off = await doctor(epicEnv({ mutate: (seed, config) => { config.links.split = false; } }));
  assert.ok(lineFor(off.lines, /^ok {3}links\.split is false: split never makes a link$/), off.stdout);

  const gone = await doctor(epicEnv({ mutate: (seed, config) => { config.links.split = { id: '10999', name: 'Issue split' }; } }));
  assert.equal(gone.code, 1);
  assert.ok(lineFor(gone.lines, /^fail links\.split 10999: not a link type on this site; split would be refused/), gone.stdout);
});

test('doctor reads the link direction by the outward description', async () => {
  const env = epicEnv();
  await doctor(env);
  const jqls = env.calls.filter((c) => c.path.endsWith('/search/jql')).map((c) => c.body.jql);
  assert.ok(jqls.includes('project = "TEAM" AND issueLinkType = "blocks"'), jqls.join('\n'));
  // The search finds a blocker, so the direction is read from a real link.
  const r = await doctor(env);
  assert.ok(lineFor(r.lines, /^ok {3}Blocks link direction: TEAM-\d+ blocks TEAM-\d+ \(outward side = blocker\)/), r.stdout);
});

test('doctor says an unset start action only matters to jac start', async () => {
  const env = epicEnv({ mutate: (seed, config) => { config.actions.work.start = null; config.actions.step.start = null; } });
  devPanelHits(env);
  const r = await doctor(env);
  assert.equal(r.code, 0, r.stdout);
  assert.ok(lineFor(r.lines, /^ok {3}action work\.start: not set \(jac start uses it, and done and decide on a way round to the close; start fails until it is set\)$/), r.stdout);
  assert.ok(lineFor(r.lines, /^ok {3}action step\.start: not set \(only jac start uses it; start fails until it is set\)$/), r.stdout);
});

test('doctor says which branches the Stop reminder covers, from git alone', async () => {
  const matching = epicEnv({ branch: 'feat/launch-form' });
  devPanelHits(matching);
  let r = await doctor(matching);
  assert.ok(lineFor(r.lines, /^ok {3}branches: feat\/launch-form matches a pattern of Launch; the Stop reminder covers only branches that match a pattern$/), r.stdout);
  const other = epicEnv({ branch: 'feat/other' });
  devPanelHits(other);
  r = await doctor(other);
  assert.ok(lineFor(r.lines, /^ok {3}branches: feat\/other matches no pattern, so the Stop reminder is silent on it \(it covers only branches that match a pattern\)$/), r.stdout);
  const none = epicEnv({ branch: 'feat/other', mutate: (seed, config) => { for (const i of Object.values(config.initiatives)) i.branches = []; } });
  devPanelHits(none);
  r = await doctor(none);
  assert.ok(lineFor(r.lines, /^ok {3}branches: no branch patterns configured; the Stop reminder covers every branch except the default \(main, master\)$/), r.stdout);
  const detached = epicEnv({ branch: null });
  devPanelHits(detached);
  r = await doctor(detached);
  assert.ok(lineFor(r.lines, /^ok {3}branches: no current branch \(detached HEAD or not a git repository\); the Stop reminder covers only branches that match a pattern$/), r.stdout);
});

test('init prints a branch pattern example and the agents-snippet pointer, and writes only .jira-agent.json', async () => {
  const env = initEnv();
  const before = fs.readdirSync(env.cwd);
  const r = await env.jac(['init', '--project', 'TEAM']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^ {2}2\. add initiatives to \.jira-agent\.json: \{ "<name>": \{ "epics": \["TEAM-1"\], "branches": \["feat\/launch-\*"\] \} \}$/m);
  assert.match(r.stdout, /^ {5}branches: the git branches that work on those Epics; they pick the initiative and limit the end-of-session reminder \(none: every branch but the default\)$/m);
  assert.match(r.stdout, /^ {2}5\. jac agents-snippet {14}a short block to paste into your AGENTS\.md or CLAUDE\.md \(init never writes it\)$/m);
  assert.deepEqual(fs.readdirSync(env.cwd).sort(), [...before, '.jira-agent.json'].sort());
});

test('doctor says, as one ok line, when Done is reached only through review and needs and decisions go through it', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      for (const type of ['Story', 'Task', 'Bug']) {
        const flow = seed.workflows[type];
        for (const from of ['To Do', 'In Progress', 'Parked']) flow[from] = flow[from].filter((t) => t.to !== 'Done');
      }
    },
  });
  devPanelHits(env);
  const r = await doctor(env);
  assert.ok(lineFor(r.lines, /^ok {3}close work: Done \(10103\) is reached only from In Review; done on a need and decide go through actions\.work\.start and submit-review to close$/), r.stdout);
  assert.doesNotMatch(r.stdout, /^fail .*reached only/m);
  const direct = epicEnv();
  devPanelHits(direct);
  assert.doesNotMatch((await doctor(direct)).stdout, /reached only from/);
});
