'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCodeHost, codeProjectFor, NO_CODE_HOST } = require('../../lib/codehost');
const { createFakeCodeHost } = require('../../lib/codehost/fake');
const { createContext } = require('../../lib/cli/context');
const { normalizeConfig } = require('../../lib/config');
const { JacError, ConfigError } = require('../../lib/errors');
const { epicEnv, EPIC_CONFIG } = require('../helpers');

const cfg = (codeHost) => normalizeConfig({ project: { key: 'TEAM' }, codeHost });
const exec = async () => { throw new Error('exec is not expected here'); };

test('createCodeHost picks the adapter from config, then from the remote', async () => {
  assert.equal(createCodeHost({ config: cfg({ provider: 'gitlab', host: 'gitlab.example.com' }), exec }).provider, 'gitlab');
  assert.equal(createCodeHost({ config: cfg({}), exec, remoteUrl: 'git@github.com:example/app.git' }).provider, 'github');
  const none = createCodeHost({ config: cfg({}), exec, remoteUrl: 'git@code.example.com:a/b.git' });
  assert.equal(await none.available(), false);
  assert.match(none.unavailableReason, /set codeHost\.provider/);
});

test('createCodeHost takes the host from config, else the remote, else the provider default', () => {
  const configured = createCodeHost({ config: cfg({ provider: 'gitlab', host: 'gitlab.example.com' }), exec, remoteUrl: 'git@gitlab.com:group/sub/app.git' });
  assert.equal(configured.host, 'gitlab.example.com');
  const fromRemote = createCodeHost({ config: cfg({ provider: 'gitlab' }), exec, remoteUrl: 'git@gitlab.example.com:group/sub/app.git' });
  assert.equal(fromRemote.host, 'gitlab.example.com');
  assert.equal(fromRemote.urlFor('group/sub/app', 12), 'https://gitlab.example.com/group/sub/app/-/merge_requests/12');
  const detected = createCodeHost({ config: cfg({}), exec, remoteUrl: 'https://gitlab.com/group/sub/app.git' });
  assert.equal(detected.provider, 'gitlab');
  assert.equal(detected.host, 'gitlab.com');
  const noRemote = createCodeHost({ config: cfg({ provider: 'github' }), exec });
  assert.equal(noRemote.host, 'github.com');
  const mirror = createCodeHost({ config: cfg({ provider: 'gitlab' }), exec, remoteUrl: 'git@github.com:example/app.git' });
  assert.equal(mirror.host, 'gitlab.com');
});

test('createCodeHost passes the project key, so change requests carry item keys', async () => {
  const ghExec = async (cmd, args) => (args[0] === 'auth' ? ''
    : JSON.stringify([{ number: 7, title: 'TEAM-5 checkout', headRefName: 'feat/team-9-x', state: 'OPEN', labels: [] }]));
  const host = createCodeHost({ config: cfg({ provider: 'github' }), exec: ghExec });
  const [cr] = await host.listOpen('example/app');
  assert.deepEqual(cr.keys, ['TEAM-5', 'TEAM-9']);
});

test('a remote that is not a URL, or none at all, gives an unavailable code host without throwing', async () => {
  for (const remoteUrl of [undefined, null, '', 'feat/launch-checkout\n']) {
    const none = createCodeHost({ config: cfg({}), exec, remoteUrl });
    assert.equal(none.provider, null);
    assert.equal(await none.available(), false, String(remoteUrl));
    assert.equal(none.unavailableReason, NO_CODE_HOST);
    assert.equal(none.parseRef('12', { defaultProject: 'example/app' }), null);
    await assert.rejects(none.listOpen('example/app'), (e) => e instanceof JacError && /set codeHost\.provider/.test(e.message));
    await assert.rejects(none.get('example/app', 1), JacError);
    await assert.rejects(none.whoami(), JacError);
  }
  assert.equal(NO_CODE_HOST, 'no code host configured (set codeHost.provider in .jira-agent.json)');
});

test('the unavailable code host still resolves the project from a parseable remote', async () => {
  const none = createCodeHost({ config: cfg({}), exec, remoteUrl: 'git@code.example.com:group/sub/app.git' });
  assert.deepEqual(await none.resolveProject(), { host: 'code.example.com', project: 'group/sub/app' });
});

test('codeProjectFor: the remote when listed or the list is empty, else defaultProject, else projects[0]', () => {
  const both = { projects: ['example/app', 'example/web'], defaultProject: 'example/app' };
  assert.equal(codeProjectFor(both, 'example/web'), 'example/web');
  assert.equal(codeProjectFor(both, 'example/other'), 'example/app');
  assert.equal(codeProjectFor(both, null), 'example/app');
  assert.equal(codeProjectFor({ projects: ['example/web', 'example/app'], defaultProject: null }, 'example/other'), 'example/web');
  assert.equal(codeProjectFor({ projects: [], defaultProject: 'example/app' }, 'group/sub/app'), 'group/sub/app');
  assert.equal(codeProjectFor({ projects: [], defaultProject: 'example/app' }, null), 'example/app');
  assert.equal(codeProjectFor({ projects: [], defaultProject: null }, null), null);
});

// An epic env whose .jira-agent.json is EPIC_CONFIG with `codeHost` overlaid
// and no deps.codeHost, so createContext builds one.
function epicEnvWith(codeHost, opts) {
  const env = epicEnv(opts);
  delete env.deps.codeHost;
  fs.writeFileSync(path.join(env.cwd, '.jira-agent.json'), JSON.stringify({ ...EPIC_CONFIG, codeHost }));
  return env;
}

test('codeProject prefers the current remote over defaultProject', async () => {
  const env = epicEnvWith({ provider: 'github', projects: ['example/app', 'example/web'], defaultProject: 'example/app' });
  const ctx = await createContext({ ...env.deps, codeHost: createFakeCodeHost({ project: 'example/web' }) });
  assert.equal(await ctx.codeProject(), 'example/web');
  const elsewhere = await createContext({ ...env.deps, codeHost: createFakeCodeHost({ project: 'example/other' }) });
  assert.equal(await elsewhere.codeProject(), 'example/app');
});

test('createContext builds ctx.codeHost from the origin remote read through git', async () => {
  const env = epicEnvWith({ provider: null, projects: [], defaultProject: 'example/app' }, { branch: 'feat/launch-checkout' });
  const seen = [];
  const git = env.deps.exec;
  env.deps.exec = (cmd, args, opts, cb) => {
    seen.push([cmd, ...args].join(' '));
    if (cmd === 'git' && args[0] === 'remote') return cb(null, 'git@github.com:example/web.git\n', '');
    return git(cmd, args, opts, cb);
  };
  const ctx = await createContext(env.deps);
  assert.equal(ctx.codeHost.provider, 'github');
  assert.equal(ctx.codeHost.host, 'github.com');
  assert.ok(seen.includes('git remote get-url origin'));
  assert.equal(await ctx.codeProject(), 'example/web');
  assert.equal(ctx.branch, 'feat/launch-checkout');
});

test('an old config is refused, and with no provider the code host is unavailable', async () => {
  const env = epicEnvWith({ provider: null, projects: [], defaultProject: null }, { branch: 'feat/launch-checkout', remote: null });
  const ctx = await createContext(env.deps);
  assert.equal('gh' in ctx, false);
  assert.equal('snapshot' in ctx, false);
  assert.equal(ctx.codeHost.provider, null);
  assert.equal(await ctx.codeHost.available(), false);
  assert.equal(ctx.codeHost.unavailableReason, NO_CODE_HOST);
  assert.equal(await ctx.codeProject(), null);
  fs.writeFileSync(path.join(env.cwd, '.jira-agent.json'), JSON.stringify({ ...EPIC_CONFIG, github: { repos: ['example/app'] } }));
  await assert.rejects(createContext(env.deps), (e) => e instanceof ConfigError && e.message.endsWith('github is from an older jac; run "jac init" and "jac workflow discover --write"'));
});

test('deps.codeHost replaces the built code host', async () => {
  const env = epicEnv();
  const fake = createFakeCodeHost({ provider: 'gitlab', project: 'group/sub/app' });
  const ctx = await createContext({ ...env.deps, codeHost: fake });
  assert.equal(ctx.codeHost, fake);
});
