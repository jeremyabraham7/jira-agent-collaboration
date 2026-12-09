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
const { epicEnv, EPIC_CONFIG, tmpDir } = require('../helpers');

const cfg = (codeHost) => normalizeConfig({ project: { key: 'TEAM' }, codeHost });
const exec = async () => { throw new Error('exec is not expected here'); };

test('createCodeHost picks the adapter from config, then from the remote', async () => {
  assert.equal(createCodeHost({ config: cfg({ provider: 'gitlab', host: 'gitlab.example.com' }), exec, allowedHosts: ['gitlab.example.com'] }).provider, 'gitlab');
  assert.equal(createCodeHost({ config: cfg({}), exec, remoteUrl: 'git@github.com:example/app.git' }).provider, 'github');
  const none = createCodeHost({ config: cfg({}), exec, remoteUrl: 'git@code.example.com:a/b.git' });
  assert.equal(await none.available(), false);
  assert.match(none.unavailableReason, /set codeHost\.provider/);
});

test('createCodeHost takes the host from config, else the remote, else the provider default', () => {
  const configured = createCodeHost({ config: cfg({ provider: 'gitlab', host: 'gitlab.example.com' }), exec, remoteUrl: 'git@gitlab.com:group/sub/app.git', allowedHosts: ['gitlab.example.com'] });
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

// Final ruling A2: a checked-in codeHost.host must not choose where gh/glab
// authenticate. It is used only when it is the origin remote's host, the
// provider's public host, or a host the user allowed outside the repository.
test('codeHost.host is used when it is the remote host, the provider default, or allowed by the user', () => {
  const sameAsRemote = createCodeHost({ config: cfg({ provider: 'gitlab', host: 'GitLab.Example.com' }), exec, remoteUrl: 'git@gitlab.example.com:group/app.git' });
  assert.equal(sameAsRemote.host, 'GitLab.Example.com');
  assert.equal(createCodeHost({ config: cfg({ provider: 'github', host: 'github.com' }), exec, remoteUrl: 'git@work-alias:example/app.git' }).host, 'github.com');
  assert.equal(createCodeHost({ config: cfg({ provider: 'gitlab', host: 'gitlab.com' }), exec }).host, 'gitlab.com');
  // The SSH host alias case the allowlist exists for: the remote names an
  // alias from ~/.ssh/config, codeHost.host the real server.
  const alias = { config: cfg({ provider: 'github', host: 'ghe.example.com' }), exec, remoteUrl: 'git@work-alias:example/app.git' };
  assert.equal(createCodeHost({ ...alias, allowedHosts: ['GHE.example.com'] }).host, 'ghe.example.com');
  let asked = 0;
  assert.equal(createCodeHost({ ...alias, allowedHosts: () => { asked += 1; return ['ghe.example.com']; } }).host, 'ghe.example.com');
  assert.equal(asked, 1);
  // The allowlist is not read when the host needs no allowing.
  createCodeHost({ config: cfg({ provider: 'github', host: 'github.com' }), exec, allowedHosts: () => { throw new Error('not read'); } });
});

test('codeHost.host naming any other host is a ConfigError naming the key, the remote host and how to allow it', () => {
  const refused = (opts, remoteText) => {
    assert.throws(() => createCodeHost({ exec, ...opts }), (e) => {
      assert.ok(e instanceof ConfigError, e.message);
      assert.match(e.message, /^codeHost\.host "ghe\.example\.com" in \.jira-agent\.json /);
      assert.ok(e.message.includes(remoteText), e.message);
      assert.match(e.message, /github\.com/);
      assert.match(e.hint, /JAC_CODE_HOSTS=ghe\.example\.com/);
      assert.match(e.hint, /"codeHosts": \["ghe\.example\.com"\] to ~\/\.config\/jira-agent\/credentials\.json/);
      return true;
    });
  };
  const config = cfg({ provider: 'github', host: 'ghe.example.com' });
  refused({ config, remoteUrl: 'git@work-alias:example/app.git' }, "the origin remote's host work-alias");
  refused({ config, remoteUrl: 'git@work-alias:example/app.git', allowedHosts: ['other.example.com'] }, 'work-alias');
  refused({ config }, 'no origin remote');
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
  await assert.rejects(createContext(env.deps), (e) => e instanceof ConfigError && e.message.endsWith('github is from an older jac; move the old .jira-agent.json away, then run "jac init" and "jac workflow discover --write"'));
});

test('deps.codeHost replaces the built code host', async () => {
  const env = epicEnv();
  const fake = createFakeCodeHost({ provider: 'gitlab', project: 'group/sub/app' });
  const ctx = await createContext({ ...env.deps, codeHost: fake });
  assert.equal(ctx.codeHost, fake);
});

test('createContext refuses a checked-in codeHost.host the user did not allow, before any request; JAC_CODE_HOSTS or codeHosts allows it', async () => {
  const codeHost = { provider: 'github', host: 'ghe.example.com', projects: ['example/app'], defaultProject: 'example/app' };
  const env = epicEnvWith(codeHost, { remote: 'git@work-alias:example/app.git' });
  env.deps.home = tmpDir('jac-home-');
  await assert.rejects(createContext(env.deps), (e) => e instanceof ConfigError && /^codeHost\.host "ghe\.example\.com"/.test(e.message) && /work-alias/.test(e.message));
  assert.equal(env.calls.length, 0, 'nothing was sent');
  const byEnv = await createContext({ ...env.deps, env: { ...env.deps.env, JAC_CODE_HOSTS: 'ghe.example.com' } });
  assert.equal(byEnv.codeHost.host, 'ghe.example.com');
  const dir = path.join(env.deps.home, '.config', 'jira-agent');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({ codeHosts: ['ghe.example.com'] }));
  const byFile = await createContext(env.deps);
  assert.equal(byFile.codeHost.host, 'ghe.example.com');
});

test('the refusal with no origin remote reads as a sentence', () => {
  const exec = async () => { throw new Error('no process'); };
  assert.throws(() => createCodeHost({ config: cfg({ provider: 'github', host: 'ghe.example.com' }), exec }),
    (e) => e.message.startsWith('codeHost.host "ghe.example.com" in .jira-agent.json is not github.com, and there is no origin remote;') && !/is not no origin/.test(e.message));
  assert.throws(() => createCodeHost({ config: cfg({ provider: 'github', host: 'ghe.example.com' }), exec, remoteUrl: 'git@work-alias:example/app.git' }),
    (e) => e.message.startsWith('codeHost.host "ghe.example.com" in .jira-agent.json is not github.com or the origin remote\'s host work-alias;'));
});
