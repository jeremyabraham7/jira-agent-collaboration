'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { run, COMMANDS } = require('../../lib/cli/main');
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
  for (const name of ['next', 'add', 'link-pr', 'workflow']) assert.match(stdout, new RegExp(name));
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

test('sync-status --help and sync-prs --help make zero transport calls', async () => {
  const { boardEnv } = require('../helpers');
  for (const name of ['sync-status', 'sync-prs']) {
    const env = boardEnv();
    assert.equal(await run([name, '--help'], env.deps), 0);
    assert.deepEqual(env.calls, []);
  }
});

test('a command whose module is not built yet reports it and exits 1', async () => {
  const { io, deps: d } = deps();
  COMMANDS.__missing = '../commands/__missing';
  try { assert.equal(await run(['__missing'], d), 1); } finally { delete COMMANDS.__missing; }
  assert.match(io.text().stderr, /not implemented/);
});
