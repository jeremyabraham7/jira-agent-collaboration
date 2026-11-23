'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('../../lib/cli/main');
const { JiraError } = require('../../lib/errors');
const { boardEnv, tmpDir, BOARD_CONFIG } = require('../helpers');

async function jac(argv, opts = {}) {
  const env = boardEnv(opts);
  if (opts.noConfig) fs.rmSync(path.join(env.cwd, '.jira-agent.json'));
  const code = await run(argv, env.deps);
  return { code, env, ...env.io.text() };
}

const configOf = (env) => JSON.parse(fs.readFileSync(path.join(env.cwd, '.jira-agent.json'), 'utf8'));
const proposalOf = (stdout) => JSON.parse(stdout.slice(0, stdout.lastIndexOf('\n}') + 2));

test('init writes config with project id, issue type ids and hierarchy; refuses overwrite', async () => {
  const r = await jac(['init', '--project', 'TEAM'], { noConfig: true });
  assert.equal(r.code, 0, r.stderr);
  const file = path.join(r.env.cwd, '.jira-agent.json');
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.endsWith('}\n'));
  const config = JSON.parse(text);
  assert.deepEqual(config.project, { key: 'TEAM', id: '10000' });
  assert.deepEqual(config.issueTypeIds, { Epic: '10001', Task: '10002', Bug: '10003', 'Sub-task': '10004' });
  assert.deepEqual(config.hierarchy, { initiative: 'Epic', focus: ['Task'], item: 'Sub-task' });
  assert.deepEqual(config.people, { alex: { accountId: 'acc-alex', name: 'Alex Rivera' } });
  assert.deepEqual(config.initiatives, {});
  assert.equal(config.decideByWeekdays.length, 2);
  assert.match(r.stdout, /jac workflow discover --write/);
  assert.match(r.stdout, /jac users find/);
  assert.doesNotMatch(text, /token/i);

  const again = await run(['init', '--project', 'TEAM'], r.env.deps);
  assert.equal(again, 3);
  assert.match(r.env.io.text().stderr, /already exists/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.equal(await run(['init', '--project', 'TEAM', '--force'], r.env.deps), 0);
});

test('init writes into the git root and derives an ASCII alias, falling back to me', async () => {
  const root = tmpDir('jac-root-');
  const env = boardEnv({ mutate: (seed) => { seed.users[0].displayName = 'Élodie Martin'; } });
  fs.rmSync(path.join(env.cwd, '.jira-agent.json'));
  env.deps.exec = (cmd, args, opts, cb) => cb(null, `${root}\n`, '');
  assert.equal(await run(['init', '--project', 'TEAM'], env.deps), 0, env.io.text().stderr);
  const written = JSON.parse(fs.readFileSync(path.join(root, '.jira-agent.json'), 'utf8'));
  assert.deepEqual(Object.keys(written.people), ['elodie']);

  const env2 = boardEnv({ mutate: (seed) => { seed.users[0].displayName = '田中 太郎'; } });
  fs.rmSync(path.join(env2.cwd, '.jira-agent.json'));
  assert.equal(await run(['init', '--project', 'TEAM'], env2.deps), 0);
  assert.deepEqual(Object.keys(configOf(env2).people), ['me']);
});

test('init without --project is an error', async () => {
  const r = await jac(['init'], { noConfig: true });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--project/);
});

test('workflow discover proposes stages and actions from the fake workflows', async () => {
  const r = await jac(['workflow', 'discover']);
  assert.equal(r.code, 0, r.stderr);
  const proposal = proposalOf(r.stdout);
  assert.deepEqual(proposal.stages, {
    backlog: ['To Do'], developing: ['In Progress'], 'in-review': ['In Review'], testing: ['Testing'], done: ['Done'],
  });
  assert.equal(proposal.actions.item.start, 'Start');
  assert.equal(proposal.actions.item.close, 'Done');
  assert.equal(proposal.actions.focus.start, 'Start');
  assert.equal(proposal.actions.focus.close, 'Done');
  assert.deepEqual(proposal.fields, { flagged: 'customfield_10021', startDate: 'customfield_10015' });
  assert.equal(proposal.itemHasDueDate, true);
  // Probed from a To Do issue the review transitions are not visible: guessed and flagged.
  assert.match(r.stdout, /\/\/ unverified: actions\.item\.submit-review/);
  assert.equal(proposal.actions.item['submit-review'], 'In Review');
});

test('workflow discover sees review transitions when the probe issue is in review', async () => {
  const r = await jac(['workflow', 'discover'], {
    mutate: (seed) => {
      for (const i of seed.issues) {
        if (i.type === 'Sub-task' || i.typeId === '10004') i.status = 'In Review';
      }
    },
  });
  assert.equal(r.code, 0, r.stderr);
  const proposal = proposalOf(r.stdout);
  assert.equal(proposal.actions.item['request-changes'], 'Back to work');
  assert.equal(proposal.actions.item['submit-review'], 'In Review');
});

test('workflow discover --write keeps people and initiatives', async () => {
  const r = await jac(['workflow', 'discover', '--write']);
  assert.equal(r.code, 0, r.stderr);
  const text = fs.readFileSync(path.join(r.env.cwd, '.jira-agent.json'), 'utf8');
  assert.ok(text.endsWith('}\n'));
  assert.ok(text.includes('\n  "project"'));
  const config = JSON.parse(text);
  assert.deepEqual(config.people, BOARD_CONFIG.people);
  assert.deepEqual(config.initiatives, BOARD_CONFIG.initiatives);
  assert.deepEqual(config.github, BOARD_CONFIG.github);
  assert.deepEqual(config.stages.done, ['Done']);
  assert.equal(config.actions.item.start, 'Start');
  assert.match(r.stdout, /wrote .*\.jira-agent\.json/);
});

test('workflow without a known subcommand is an error', async () => {
  const r = await jac(['workflow']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /discover/);
});

test('users find prints accountIds and explains empty results', async () => {
  const found = await jac(['users', 'find', 'sam']);
  assert.equal(found.code, 0);
  assert.equal(found.stdout, 'acc-sam  Sam Okafor  sam@example.com\n');
  const none = await jac(['users', 'find', 'nobody-here'], { noConfig: true });
  assert.equal(none.code, 0);
  assert.equal(none.stdout, 'no users found (an empty result can also mean you lack "Browse users and groups")\n');
  assert.equal((await jac(['users', 'find'])).code, 1);
});

test('doctor reports ok lines and exits 0 on a healthy board', async () => {
  const r = await jac(['doctor']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.ok(lines.every((l) => /^(ok  |warn|fail) /.test(l)), r.stdout);
  assert.ok(lines.some((l) => l.startsWith('ok   myself')));
  assert.ok(lines.some((l) => /^ok   link type Blocks/.test(l) && l.includes('blocks') && l.includes('is blocked by')));
  assert.ok(lines.some((l) => /^ok   Blocks link direction: TEAM-\d+ blocks TEAM-\d+ \(outward side = blocker\)/.test(l)), r.stdout);
  assert.ok(lines.some((l) => l.startsWith('ok   issueLinkType query')));
  assert.ok(lines.some((l) => l.startsWith('ok   epic-children query')));
  assert.ok(lines.some((l) => l.startsWith('ok   epic TEAM-1')));
  assert.ok(lines.some((l) => /^(ok  |warn) gh/.test(l)));
});

test('doctor reports ok/warn/fail lines and exits 1 on a missing epic', async () => {
  const env = boardEnv();
  const config = configOf(env);
  config.initiatives.Ghost = { epic: 'TEAM-999', branches: [] };
  config.stages.testing = ['Testing', 'Nope'];
  fs.writeFileSync(path.join(env.cwd, '.jira-agent.json'), JSON.stringify(config));
  const code = await run(['doctor'], env.deps);
  const { stdout } = env.io.text();
  assert.equal(code, 1);
  assert.match(stdout, /^fail epic TEAM-999: /m);
  assert.match(stdout, /^fail status "Nope": /m);
  assert.match(stdout, /^ok   epic TEAM-1/m);
});

// Answers 400 to every search whose JQL includes `fragment`.
function rejectingJql(env, fragment) {
  const real = env.deps.transport.request;
  env.deps.transport = {
    request: async (method, p, opts) => {
      const jql = opts && opts.body && opts.body.jql;
      if (jql && jql.includes(fragment)) throw new JiraError(400, 'Error in the JQL Query: unsupported field');
      return real(method, p, opts);
    },
  };
}

test('doctor turns a rejected issueLinkType query into a warn', async () => {
  const env = boardEnv();
  rejectingJql(env, 'issueLinkType');
  const code = await run(['doctor'], env.deps);
  const { stdout } = env.io.text();
  assert.equal(code, 0, stdout);
  assert.match(stdout, /^warn issueLinkType query: .*unsupported field/m);
});

test('doctor fails on a rejected epic-children query (every command runs it)', async () => {
  const env = boardEnv();
  rejectingJql(env, 'type in');
  const code = await run(['doctor'], env.deps);
  const { stdout } = env.io.text();
  assert.equal(code, 1, stdout);
  assert.match(stdout, /^fail epic-children query: .*unsupported field/m);
});

test('doctor warns about each missing project permission', async () => {
  const env = boardEnv({ mutate: (seed) => { seed.deniedPermissions = ['MANAGE_WATCHERS', 'VIEW_VOTERS_AND_WATCHERS']; } });
  const code = await run(['doctor'], env.deps);
  const { stdout } = env.io.text();
  assert.equal(code, 0, stdout);
  assert.match(stdout, /^warn permission MANAGE_WATCHERS: missing on TEAM: .*watchers/m);
  assert.match(stdout, /^warn permission VIEW_VOTERS_AND_WATCHERS: /m);
  assert.match(stdout, /^ok   permission LINK_ISSUES$/m);
  assert.match(stdout, /^ok   permission TRANSITION_ISSUES$/m);
});

test('doctor fails without a config file', async () => {
  const r = await jac(['doctor'], { noConfig: true });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^fail config: /m);
});

test('doctor never prints credentials', async () => {
  const env = boardEnv();
  delete env.deps.transport;
  env.deps.env = { ...env.deps.env, JIRA_SITE: 'x.atlassian.net', JIRA_EMAIL: 'me@example.com', JIRA_API_TOKEN: 'sekrit-token' };
  env.deps.fetch = async () => ({
    ok: false, status: 401, statusText: 'Unauthorized', headers: new Headers(), text: async () => '{}', json: async () => ({}),
  });
  const code = await run(['doctor'], env.deps);
  const { stdout, stderr } = env.io.text();
  assert.equal(code, 1);
  assert.match(stdout, /^ok   credentials \(env\)/m);
  assert.doesNotMatch(stdout + stderr, /sekrit-token/);
});

test('discover --write keeps a hand-set action over a guess and unions stage names', async () => {
  const env = boardEnv();
  const config = configOf(env);
  config.actions.item['request-changes'] = 'Send back';
  config.actions.item['submit-review'] = 'Ready for review';
  config.stages.testing = ['Testing', 'UAT'];
  fs.writeFileSync(path.join(env.cwd, '.jira-agent.json'), JSON.stringify(config));
  const code = await run(['workflow', 'discover', '--write'], env.deps);
  const { stdout } = env.io.text();
  assert.equal(code, 0);
  const after = configOf(env);
  // The To Do probe cannot see review transitions, so both are guesses and must not win.
  assert.equal(after.actions.item['request-changes'], 'Send back');
  assert.equal(after.actions.item['submit-review'], 'Ready for review');
  assert.deepEqual(after.stages.testing, ['Testing', 'UAT']);
  assert.match(stdout, /skipped as guess: .*actions\.item\.request-changes/);
  assert.match(stdout, /kept \(already set\): .*actions\.item\.start/);
});

test('discover --write fills an empty key from a verified transition and not over a guess', async () => {
  const env = boardEnv();
  const config = configOf(env);
  config.actions.item.start = null;
  config.actions.item.close = 'Old name';
  config.stages.done = [];
  fs.writeFileSync(path.join(env.cwd, '.jira-agent.json'), JSON.stringify(config));
  assert.equal(await run(['workflow', 'discover', '--write'], env.deps), 0);
  const after = configOf(env);
  assert.equal(after.actions.item.start, 'Start');
  assert.equal(after.actions.item.close, 'Old name');
  assert.deepEqual(after.stages.done, ['Done']);
});

test('doctor prints credential warnings once, on stdout', async () => {
  const env = boardEnv();
  delete env.deps.transport;
  const home = tmpDir('jac-home-');
  fs.mkdirSync(path.join(home, '.config', 'jira-agent'), { recursive: true });
  const file = path.join(home, '.config', 'jira-agent', 'credentials.json');
  fs.writeFileSync(file, JSON.stringify({ site: 'x.atlassian.net', email: 'me@example.com', token: 'sekrit-token' }));
  fs.chmodSync(file, 0o644);
  env.deps.home = home;
  env.deps.env = { JAC_TODAY: '2026-11-23' };
  env.deps.fetch = async () => ({
    ok: false, status: 401, statusText: 'Unauthorized', headers: new Headers(), text: async () => '{}', json: async () => ({}),
  });
  await run(['doctor'], env.deps);
  const { stdout, stderr } = env.io.text();
  assert.equal(stdout.match(/readable by other users/g).length, 1);
  assert.doesNotMatch(stderr, /readable by other users/);
});
