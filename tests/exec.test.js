'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { promisedExec } = require('../lib/exec');

test('promisedExec passes timeout and maxBuffer and rejects on timeout', async () => {
  const seen = [];
  const execFile = (cmd, args, opts, cb) => {
    seen.push(opts);
    cb(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }));
  };
  const exec = promisedExec(execFile, '/repo', { timeoutMs: 50 });
  await assert.rejects(exec('gh', ['auth', 'status']), (e) => e.code === 'ETIMEDOUT');
  assert.equal(seen[0].timeout, 50);
  assert.equal(seen[0].cwd, '/repo');
  assert.equal(seen[0].maxBuffer, 10 * 1024 * 1024);
});

test('promisedExec defaults to a 15 second timeout and resolves stdout as a string', async () => {
  const seen = [];
  const execFile = (cmd, args, opts, cb) => { seen.push(opts); cb(null, Buffer.from('ok\n')); };
  const exec = promisedExec(execFile, '/repo');
  assert.equal(await exec('git', ['status']), 'ok\n');
  assert.equal(seen[0].timeout, 15000);
});

test('promisedExec keeps other errors as they are and returns null without an exec function', async () => {
  const boom = Object.assign(new Error('exit 1'), { code: 1 });
  const exec = promisedExec((c, a, o, cb) => cb(boom), '/repo');
  await assert.rejects(exec('gh', []), (e) => e === boom && e.code === 1);
  assert.equal(promisedExec(undefined, '/repo'), null);
});
