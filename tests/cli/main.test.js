'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { run, COMMANDS, ALIASES } = require('../../lib/cli/main');
const { capture } = require('../helpers');
const { JacError, RefusalError, JiraError } = require('../../lib/errors');

function deps(extra = {}) {
  const io = capture();
  return { io, deps: { env: {}, cwd: process.cwd(), stdout: io.stdout, stderr: io.stderr, ...extra } };
}

// Registers a throwaway handler for the duration of fn.
async function withProbe(handler, fn) {
  COMMANDS.__probe = handler;
  try { return await fn(); } finally { delete COMMANDS.__probe; }
}

test('jac --help exits 0 and lists commands', async () => {
  const { io, deps: d } = deps();
  assert.equal(await run(['--help'], d), 0);
  const { stdout } = io.text();
  for (const name of ['next', 'add', 'link', 'workflow', 'release']) assert.match(stdout, new RegExp(name));
});

test('hidden aliases dispatch to their command and are not listed in help', async () => {
  assert.deepEqual(ALIASES, { 'link-pr': 'link', 'link-mr': 'link' });
  for (const alias of Object.keys(ALIASES)) assert.equal(Object.hasOwn(COMMANDS, alias), false);
  const { io, deps: d } = deps();
  assert.equal(await run(['--help'], d), 0);
  assert.doesNotMatch(io.text().stdout, /link-pr|link-mr/);
  let seen;
  COMMANDS.__aliased = (args) => { seen = args.command; return 0; };
  ALIASES.__old = '__aliased';
  try {
    assert.equal(await run(['__old', 'TEAM-1'], deps().deps), 0);
  } finally {
    delete COMMANDS.__aliased;
    delete ALIASES.__old;
  }
  assert.equal(seen, '__aliased');
});

test('no arguments prints help and exits 0', async () => {
  const { io, deps: d } = deps();
  assert.equal(await run([], d), 0);
  assert.match(io.text().stdout, /Usage/);
});

test('unknown command exits 2 with a suggestion', async () => {
  const { io, deps: d } = deps();
  assert.equal(await run(['nxt'], d), 2);
  assert.match(io.text().stderr, /unknown command "nxt".*did you mean "next"/s);
});

test('unknown command with no close match exits 2 without a suggestion', async () => {
  const { io, deps: d } = deps();
  assert.equal(await run(['zzzzzzzz'], d), 2);
  assert.doesNotMatch(io.text().stderr, /did you mean/);
});

test('dispatch calls a registered handler with parsed args and deps', async () => {
  const { deps: d } = deps();
  let seen;
  const code = await withProbe((args, deps) => { seen = { args, deps }; return 0; },
    () => run(['__probe', 'X', '--json'], d));
  assert.equal(code, 0);
  assert.deepEqual(seen.args.positionals, ['X']);
  assert.equal(seen.args.flags.json, true);
  // The handler gets the caller's deps plus the dispatcher's dry-run counter.
  for (const k of Object.keys(d)) assert.equal(seen.deps[k], d[k], k);
  assert.deepEqual(seen.deps.dryRunWrites, { count: 0 });
});

test('a handler returning nothing exits 0', async () => {
  const { deps: d } = deps();
  assert.equal(await withProbe(() => {}, () => run(['__probe'], d)), 0);
});

test('JacError prints error and hint, exit 1', async () => {
  const { io, deps: d } = deps();
  const code = await withProbe(() => { throw new JacError('boom', { hint: 'try again' }); }, () => run(['__probe'], d));
  assert.equal(code, 1);
  assert.equal(io.text().stderr, 'error: boom\nhint: try again\n');
});

test('JiraError is a JacError and exits 1', async () => {
  const { io, deps: d } = deps();
  const code = await withProbe(() => { throw new JiraError(404, 'not found', { errors: ['x'] }); }, () => run(['__probe'], d));
  assert.equal(code, 1);
  assert.match(io.text().stderr, /^error: .*not found/);
});

test('RefusalError prints refused with the override flag, exit 3', async () => {
  const { io, deps: d } = deps();
  const code = await withProbe(() => { throw new RefusalError('no top-level adds', { override: 'allow-top-level' }); }, () => run(['__probe'], d));
  assert.equal(code, 3);
  assert.equal(io.text().stderr, 'refused: no top-level adds (override: --allow-top-level)\n');
});

test('unknown errors print the stack only when JAC_DEBUG=1', async () => {
  const boom = () => { throw new Error('kaboom'); };
  const quiet = deps();
  assert.equal(await withProbe(boom, () => run(['__probe'], quiet.deps)), 1);
  assert.equal(quiet.io.text().stderr, 'error: kaboom\n');
  const loud = deps({ env: { JAC_DEBUG: '1' } });
  assert.equal(await withProbe(boom, () => run(['__probe'], loud.deps)), 1);
  assert.match(loud.io.text().stderr, /at /);
});

test('<command> --help prints usage and never touches Jira or the code host, for every command', async () => {
  const { epicEnv } = require('../helpers');
  const { USAGE } = require('../../lib/cli/help');
  for (const name of Object.keys(COMMANDS)) {
    assert.ok(USAGE[name], `no help entry for ${name}`);
    const env = epicEnv();
    const execCalls = [];
    env.deps.exec = (cmd, args, opts, cb) => { execCalls.push(cmd); cb(new Error('no exec under --help')); };
    const argv = name === 'done' ? ['done', 'TEAM-9', '--note', 'x', '--help'] : [name, '--help'];
    assert.equal(await run(argv, env.deps), 0, `${name}: ${env.io.text().stderr}`);
    assert.match(env.io.text().stdout, new RegExp(`Usage: jac ${name}`));
    assert.equal(env.calls.length, 0, `${name} --help made ${env.calls.length} Jira calls`);
    assert.deepEqual(execCalls, [], `${name} --help ran ${execCalls.join(', ')}`);
  }
});

test('help names --allow-outside on every command that writes to a named issue, and release adds a version', async () => {
  const { epicEnv } = require('../helpers');
  for (const name of ['assign', 'comment', 'attach', 'release', 'done', 'decide', 'block', 'unblock', 'link']) {
    const env = epicEnv();
    assert.equal(await run([name, '--help'], env.deps), 0);
    assert.match(env.io.text().stdout, /--allow-outside/, name);
  }
  const env = epicEnv();
  assert.equal(await run(['release', '--help'], env.deps), 0);
  assert.match(env.io.text().stdout, /^jac release: add an existing fix version to work items \(their other fix versions stay\)$/m);
  const top = epicEnv();
  assert.equal(await run(['--help'], top.deps), 0);
  assert.match(top.io.text().stdout, /--allow-outside \(write to an issue outside this board's scope\)/);
});

test('sync-reviews --help makes zero transport calls', async () => {
  const { epicEnv } = require('../helpers');
  const env = epicEnv();
  assert.equal(await run(['sync-reviews', '--help'], env.deps), 0);
  assert.match(env.io.text().stdout, /Usage: jac sync-reviews \[--apply\] \[--include-drafts\]/);
  assert.deepEqual(env.calls, []);
});

test('sync-prs is replaced: unknown (exit 2), with a pointer to sync-reviews and no calls', async () => {
  const { epicEnv } = require('../helpers');
  const env = epicEnv();
  assert.equal(await run(['sync-prs', '--apply'], env.deps), 2);
  assert.match(env.io.text().stderr, /unknown command "sync-prs"[\s\S]*replaced by "jac sync-reviews"/);
  assert.doesNotMatch(env.io.text().stderr, /did you mean/);
  assert.deepEqual(env.calls, []);
  assert.ok(!Object.hasOwn(COMMANDS, 'sync-prs'));
  assert.ok(!Object.hasOwn(ALIASES, 'sync-prs'));
});

test('sync-status is removed: unknown (exit 2), with a pointer to drift and no calls', async () => {
  const { epicEnv } = require('../helpers');
  const env = epicEnv();
  assert.equal(await run(['sync-status', '--help'], env.deps), 2);
  assert.match(env.io.text().stderr, /unknown command "sync-status"[\s\S]*"jac drift" reports an Epic/);
  assert.doesNotMatch(env.io.text().stderr, /did you mean/);
  assert.deepEqual(env.calls, []);
  assert.ok(!Object.hasOwn(COMMANDS, 'sync-status'));
});

test('a command whose module is not built yet reports it and exits 1', async () => {
  const { io, deps: d } = deps();
  COMMANDS.__missing = '../commands/__missing';
  try { assert.equal(await run(['__missing'], d), 1); } finally { delete COMMANDS.__missing; }
  assert.match(io.text().stderr, /not implemented/);
});

test('createContext takes the request base only from JIRA_BASE_URL or the credentials file', async () => {
  const { createContext } = require('../../lib/cli/context');
  const { ConfigError } = require('../../lib/errors');
  const fs = require('node:fs');
  const path = require('node:path');
  const { tmpDir, EPIC_CONFIG } = require('../helpers');
  const urls = [];
  const fetch = async (url) => { urls.push(url); return new Response(JSON.stringify({ accountId: 'acc-alex', displayName: 'Alex Rivera' }), { status: 200 }); };
  const ENV = { JIRA_SITE: 'fake.atlassian.net', JIRA_EMAIL: 'a@example.com', JIRA_API_TOKEN: 't' };
  const attempt = async ({ config = EPIC_CONFIG, env = ENV, file } = {}) => {
    const cwd = tmpDir('jac-repo-');
    fs.writeFileSync(path.join(cwd, '.jira-agent.json'), JSON.stringify(config));
    const home = tmpDir('jac-home-');
    if (file) {
      fs.mkdirSync(path.join(home, '.config', 'jira-agent'), { recursive: true });
      fs.writeFileSync(path.join(home, '.config', 'jira-agent', 'credentials.json'), JSON.stringify({ site: 'fake.atlassian.net', email: 'a@example.com', token: 't', ...file }), { mode: 0o600 });
    }
    const io = capture();
    urls.length = 0;
    await createContext({
      env, cwd, stdout: io.stdout, stderr: io.stderr, fetch, home,
      exec: (c, a, o, cb) => cb(new Error('no git')),
    });
    return urls[0];
  };
  const gw = 'https://api.atlassian.com/ex/jira/abc';
  assert.equal(await attempt(), 'https://fake.atlassian.net/rest/api/3/myself');
  assert.equal(await attempt({ env: { ...ENV, JIRA_BASE_URL: `${gw}/` } }), `${gw}/rest/api/3/myself`);
  assert.equal(await attempt({ env: { ...ENV, JIRA_BASE_URL: 'https://fake.atlassian.net' } }), 'https://fake.atlassian.net/rest/api/3/myself');
  assert.equal(await attempt({ env: {}, file: { baseUrl: `${gw}-file` } }), `${gw}-file/rest/api/3/myself`);
  assert.equal(await attempt({ file: { baseUrl: `${gw}-file` }, env: { ...ENV, JIRA_BASE_URL: gw } }), `${gw}/rest/api/3/myself`, 'env beats the credentials file');

  for (const bad of ['http://fake.atlassian.net', 'https://evil.example.com', 'fake.atlassian.net']) {
    urls.length = 0;
    await assert.rejects(() => attempt({ env: { ...ENV, JIRA_BASE_URL: bad } }), ConfigError);
    assert.equal(urls.length, 0, `${bad}: no request was made`);
  }
  urls.length = 0;
  await assert.rejects(() => attempt({ config: { ...EPIC_CONFIG, baseUrl: gw } }), (e) => e instanceof ConfigError && /baseUrl/.test(e.message));
  assert.equal(urls.length, 0, 'a repo config baseUrl makes no request');
});

// Stale-copy guard (tool.minVersion). Reads are whatever lib/transport/dry-run's
// isReadRequest says, so these tests count writes the same way.
const { epicEnv, writes, commentTexts } = require('../helpers');
const { isReadRequest } = require('../../lib/transport/dry-run');
const INSTALLED = require('../../package.json').version;
const staleEnv = (extra = {}) => epicEnv({ mutate: (seed, config) => { config.tool = { minVersion: '99.0.0' }; }, ...extra });
const sent = (env) => env.calls.filter((c) => !isReadRequest(c.method, c.path));

test('a stale copy refuses a write, names both versions and the override, and sends nothing', async () => {
  const env = staleEnv();
  const r = await env.jac(['comment', 'TEAM-10', '--text', 'x']);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /needs 99\.0\.0 or newer/);
  assert.match(r.stderr, new RegExp(`this jac is ${INSTALLED.replace(/\./g, '\\.')}`));
  assert.match(r.stderr, /--allow-stale/);
  assert.match(r.stderr, /hint: update the jira-agent-collaboration plugin: claude plugin update jira-agent-collaboration@jira-agent-collaboration, then \/reload-plugins/);
  assert.equal(writes(env).length, 0);
  assert.equal(sent(env).length, 0);
});

test('a stale copy refuses before the first write of a multi-write command', async () => {
  const env = staleEnv();
  const r = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-13', '--reason', 'waiting']);
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /refused: this jac is .*needs 99\.0\.0 or newer \(override: --allow-stale\)/);
  assert.match(r.stderr, /hint: update the jira-agent-collaboration plugin/);
  assert.doesNotMatch(r.stdout, /written:/);
  assert.equal(sent(env).length, 0);
  assert.equal(env.state.issueByKey('TEAM-10').flagged, false);
});

test('a stale copy still reads, with one warning', async () => {
  const env = staleEnv();
  const r = await env.jac(['focus', 'TEAM-1']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /TEAM-10/);
  const warnings = r.stderr.split('\n').filter((l) => /99\.0\.0/.test(l));
  assert.equal(warnings.length, 1, r.stderr);
  assert.match(warnings[0], /^warning: this jac is .*needs 99\.0\.0 or newer.*writes are refused/);
  assert.equal(sent(env).length, 0);
});

test('--allow-stale lets the write through', async () => {
  const env = staleEnv();
  const r = await env.jac(['comment', 'TEAM-10', '--text', 'stale but allowed', '--allow-stale']);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /refused/);
  assert.equal(writes(env).length, 1);
  assert.equal(env.state.issueByKey('TEAM-10').comments.length > 0, true);
});

test('a stale copy: a move with a comment is refused at the move (nothing sent); --allow-stale sends the move and then the comment', async () => {
  const refused = staleEnv();
  const r = await refused.jac(['done', 'TEAM-12', '--note', 'merged']);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(sent(refused).length, 0);
  assert.doesNotMatch(r.stdout, /written:/);

  const allowed = staleEnv();
  const ok = await allowed.jac(['done', 'TEAM-12', '--note', 'merged', '--allow-stale']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(writes(allowed).map((c) => c.path.replace('/rest/api/3', '')), ['/issue/TEAM-12/transitions', '/issue/TEAM-12/comment']);
  assert.deepEqual(commentTexts(allowed, 'TEAM-12'), ['merged']);
});

test('a stale copy under --dry-run still prints the write and sends nothing', async () => {
  const env = staleEnv();
  const r = await env.jac(['comment', 'TEAM-10', '--text', 'x', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-10\/comment/);
  assert.equal(sent(env).length, 0);
});

test('a current copy is not guarded; a malformed tool.minVersion is a config error naming the key', async () => {
  const current = epicEnv({ mutate: (seed, config) => { config.tool = { minVersion: INSTALLED }; } });
  const ok = await current.jac(['comment', 'TEAM-10', '--text', 'x']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.doesNotMatch(ok.stderr, /warning/);

  const bad = epicEnv({ mutate: (seed, config) => { config.tool = { minVersion: '1.2.0-beta' }; } });
  const r = await bad.jac(['focus', 'TEAM-1']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /error: .*tool\.minVersion/);
  assert.equal(bad.calls.length, 0);
});

// Every write invocation in the dry-run table (tests/e2e/write-entries.js), so a
// future write command is held to the guard automatically.
const { ENTRIES: WRITE_ENTRIES } = require('../e2e/write-entries');

for (const entry of WRITE_ENTRIES) {
  const { argv } = entry;
  test(`a stale copy refuses with exit 3 and writes nothing: ${argv.filter((a) => !a.startsWith('--')).slice(0, 3).join(' ')}`, async () => {
    const env = epicEnv({
      codeHost: entry.codeHost,
      mutate: (seed, config) => { if (entry.mutate) entry.mutate(seed, config); config.tool = { minVersion: '99.0.0' }; },
    });
    if (entry.before) await entry.before(env);
    const seen = env.calls.length;
    const r = await env.jac(argv);
    assert.equal(r.code, 3, `${argv.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /^refused: this jac is .*; this repository needs 99\.0\.0 or newer \(override: --allow-stale\)$/m);
    assert.match(r.stderr, /^hint: update the jira-agent-collaboration plugin: claude plugin update jira-agent-collaboration@jira-agent-collaboration, then \/reload-plugins$/m);
    assert.doesNotMatch(r.stdout, /written:|to finish:|not moved/);
    assert.equal(env.calls.slice(seen).filter((c) => !isReadRequest(c.method, c.path)).length, 0);
    assert.equal((r.stderr.match(/^warning: this jac is /mg) || []).length, 1, r.stderr);
  });
}

// The scope sweep: every entry of the write table that names an existing issue
// is pointed at an issue outside scope by dropping that issue's Epic from the
// initiatives (the issue and its argv stay as they are). Each must be refused
// with exit 3 and --allow-outside named, sending no write, with and without
// --dry-run. Entries that name a focus (add, note) or none (drift, sync-reviews)
// resolve from the board only and are covered in tests/scope.test.js.
const NAMES_AN_ISSUE = new Set(['start', 'assign', 'comment', 'attach', 'release', 'done', 'decide', 'block', 'unblock', 'link', 'split']);
const namedKeys = (argv) => (argv[0] === 'release' ? argv.slice(2) : [argv[1]]).filter((a) => /^[A-Z]+-\d+$/.test(a));
function epicOf(seed, key) {
  let issue = seed.issues.find((i) => i.key === key);
  while (issue && issue.type !== 'Epic') issue = seed.issues.find((i) => i.key === issue.parent);
  return issue ? issue.key : null;
}
// Drops the Epics of `keys` from every initiative (an initiative left with no
// Epic goes too), so those issues are off the board and outside scope.
const unlistEpicsOf = (keys) => (seed, config) => {
  const gone = new Set(keys.map((k) => epicOf(seed, k)));
  for (const [name, initiative] of Object.entries(config.initiatives)) {
    initiative.epics = initiative.epics.filter((e) => !gone.has(e));
    if (!initiative.epics.length) delete config.initiatives[name];
  }
};

for (const entry of WRITE_ENTRIES.filter((e) => NAMES_AN_ISSUE.has(e.argv[0]))) {
  const keys = namedKeys(entry.argv);
  for (const dry of [false, true]) {
    const argv = [...entry.argv, ...(dry ? ['--dry-run'] : [])];
    test(`an outside issue is refused with exit 3 and nothing written: ${argv.filter((a) => !a.startsWith('/')).slice(0, 4).join(' ')}${dry ? ' --dry-run' : ''}`, async () => {
      assert.ok(keys.length, `no issue key in ${argv.join(' ')}`);
      const env = epicEnv({
        codeHost: entry.codeHost,
        mutate: (seed, config) => { if (entry.mutate) entry.mutate(seed, config); unlistEpicsOf(keys)(seed, config); },
      });
      if (entry.before) await entry.before(env);
      const seen = env.calls.length;
      const r = await env.jac(argv);
      assert.equal(r.code, 3, `${argv.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /^refused: .*outside this board's scope.* \(override: --allow-outside\)$/m);
      assert.doesNotMatch(r.stdout, /DRY RUN|written:|to finish:/);
      assert.equal(env.calls.slice(seen).filter((c) => !isReadRequest(c.method, c.path)).length, 0);
    });
  }
}

// A dry run that held back a write and then failed still says nothing was
// written; one that failed before holding anything back does not.
test('the dry-run closing line also follows a command that fails after holding back a write', async () => {
  const { createContext } = require('../../lib/cli/context');
  const { epicEnv: env0 } = require('../helpers');
  const failing = (writeFirst) => async (args, d) => {
    const ctx = await createContext(d, args.flags);
    if (writeFirst) await ctx.jira.addComment('TEAM-10', 'held back');
    throw new JacError('something broke');
  };
  for (const [writeFirst, expected] of [[true, 1], [false, 0]]) {
    const e = env0();
    const r = await withProbe(failing(writeFirst), () => e.jac(['__probe', '--dry-run']));
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^error: something broke$/m);
    assert.equal((r.stdout.match(/^dry run: nothing was written$/mg) || []).length, expected, r.stdout);
  }
  // A refusal before any write (TEAM-10 outside scope) prints no line.
  const outside = env0({ mutate: (seed, config) => { config.initiatives.Launch.epics = ['TEAM-2']; } });
  const refused = await outside.jac(['comment', 'TEAM-10', 'hi', '--dry-run']);
  assert.equal(refused.code, 3);
  assert.doesNotMatch(`${refused.stdout}${refused.stderr}`, /dry run: nothing was written/);
});
