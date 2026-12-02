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
  assert.equal(seen.deps, d);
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

test('<command> --help prints usage and never touches Jira or GitHub, for every command', async () => {
  const { boardEnv } = require('../helpers');
  const { USAGE } = require('../../lib/cli/help');
  for (const name of Object.keys(COMMANDS)) {
    assert.ok(USAGE[name], `no help entry for ${name}`);
    const env = boardEnv();
    const ghCalls = [];
    env.deps.exec = (cmd, args, opts, cb) => { ghCalls.push(cmd); cb(new Error('no exec under --help')); };
    const argv = name === 'done' ? ['done', 'TEAM-9', '--note', 'x', '--help'] : [name, '--help'];
    assert.equal(await run(argv, env.deps), 0, `${name}: ${env.io.text().stderr}`);
    assert.match(env.io.text().stdout, new RegExp(`Usage: jac ${name}`));
    assert.equal(env.calls.length, 0, `${name} --help made ${env.calls.length} Jira calls`);
    assert.deepEqual(ghCalls, [], `${name} --help ran ${ghCalls.join(', ')}`);
  }
});

test('sync-reviews --help makes zero transport calls', async () => {
  const { boardEnv } = require('../helpers');
  const env = boardEnv();
  assert.equal(await run(['sync-reviews', '--help'], env.deps), 0);
  assert.match(env.io.text().stdout, /Usage: jac sync-reviews \[--apply\] \[--include-drafts\]/);
  assert.deepEqual(env.calls, []);
});

test('sync-prs is replaced: unknown (exit 2), with a pointer to sync-reviews and no calls', async () => {
  const { boardEnv } = require('../helpers');
  const env = boardEnv();
  assert.equal(await run(['sync-prs', '--apply'], env.deps), 2);
  assert.match(env.io.text().stderr, /unknown command "sync-prs"[\s\S]*replaced by "jac sync-reviews"/);
  assert.doesNotMatch(env.io.text().stderr, /did you mean/);
  assert.deepEqual(env.calls, []);
  assert.ok(!Object.hasOwn(COMMANDS, 'sync-prs'));
  assert.ok(!Object.hasOwn(ALIASES, 'sync-prs'));
});

test('sync-status is removed: unknown (exit 2), with a pointer to drift and no calls', async () => {
  const { boardEnv } = require('../helpers');
  const env = boardEnv();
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
