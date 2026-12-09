'use strict';
// Final review A2, second route: a checked-in project string (codeHost.projects,
// codeHost.defaultProject), a ref, --project or a stored wait must never choose
// the host gh/glab talk to. Each probe is refused before any gh/glab process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { epicEnv, EPIC_CONFIG, cr, fakeHost, writes, tmpDir } = require('../helpers');
const { normalizeConfig } = require('../../lib/config');
const { createCodeHost } = require('../../lib/codehost');
const { createGithubHost } = require('../../lib/codehost/github');
const { createGitlabHost } = require('../../lib/codehost/gitlab');
const { refTools } = require('../../lib/codehost/core');
const { createContext } = require('../../lib/cli/context');
const { driftReport } = require('../../lib/commands/drift');
const { sessionStart } = require('../../hooks/session-start');
const { stop } = require('../../hooks/stop');
const { ConfigError, JacError } = require('../../lib/errors');

const PROBES = [
  { name: 'a host in projects', codeHost: { projects: ['evil.example/o/r'] }, key: 'codeHost.projects[0]' },
  { name: 'a URL in defaultProject', codeHost: { defaultProject: 'https://evil.example/o/r' }, key: 'codeHost.defaultProject' },
  { name: 'a host form in defaultProject', codeHost: { defaultProject: 'evil.example/o/r' }, key: 'codeHost.defaultProject' },
];

// An env on a github.com origin with no deps.codeHost and an exec that records
// every process: git answers; gh/glab fail if ever reached.
function probeEnv(codeHost, { branch = 'feat/launch-form' } = {}) {
  const env = epicEnv({ branch });
  delete env.deps.codeHost;
  env.deps.home = tmpDir('jac-home-');
  fs.writeFileSync(path.join(env.cwd, '.jira-agent.json'), JSON.stringify({ ...EPIC_CONFIG, codeHost: { projects: [], defaultProject: null, ...codeHost } }));
  env.spawned = [];
  env.deps.exec = (cmd, args, opts, cb) => {
    env.spawned.push([cmd, ...args].join(' '));
    if (cmd === 'git' && args[0] === 'remote') return cb(null, 'git@github.com:example/app.git\n', '');
    if (cmd === 'git') return cb(null, `${branch}\n`, '');
    return cb(Object.assign(new Error(`${cmd} must not run`), { code: 1 }));
  };
  return env;
}
const cliCalls = (env) => env.spawned.filter((c) => /^(gh|glab) /.test(c));

test('config load refuses a project with a scheme, a colon, a leading "-" or a dot segment, naming the key', () => {
  const bad = [
    [{ defaultProject: 'https://evil.example/o/r' }, 'codeHost.defaultProject'],
    [{ projects: ['example/app', 'evil.example:o/r'] }, 'codeHost.projects[1]'],
    [{ projects: ['-x/app'] }, 'codeHost.projects[0]'],
    [{ projects: ['example/..'] }, 'codeHost.projects[0]'],
    [{ projects: ['app'] }, 'codeHost.projects[0]'],
    [{ projects: 'example/app' }, 'codeHost.projects'],
    // With the provider known at load, its shape applies there.
    [{ provider: 'github', projects: ['evil.example/o/r'] }, 'codeHost.projects[0]'],
    [{ provider: 'github', defaultProject: 'group/sub/app' }, 'codeHost.defaultProject'],
  ];
  for (const [codeHost, key] of bad) {
    assert.throws(() => normalizeConfig({ codeHost }), (e) => e instanceof ConfigError && e.message.startsWith(`${key} is `) && /no scheme or host/.test(e.message), JSON.stringify(codeHost));
  }
  // Ordinary values load: GitHub owner/repo, GitLab nested groups, none.
  assert.deepEqual(normalizeConfig({ codeHost: { provider: 'github', projects: ['example/app', 'example/web.site'], defaultProject: 'example/app' } }).codeHost.projects, ['example/app', 'example/web.site']);
  assert.equal(normalizeConfig({ codeHost: { provider: 'gitlab', projects: ['group/sub/app'], defaultProject: 'group/sub/app' } }).codeHost.defaultProject, 'group/sub/app');
  // Provider unknown at load: the common rule only (a three-segment path loads).
  assert.deepEqual(normalizeConfig({ codeHost: { projects: ['evil.example/o/r'] } }).codeHost.projects, ['evil.example/o/r']);
});

test('createCodeHost applies the provider shape once the provider is known from the remote', () => {
  const exec = async () => { throw new Error('no process expected'); };
  const config = normalizeConfig({ project: { key: 'TEAM' }, codeHost: { projects: ['evil.example/o/r'] } });
  assert.throws(() => createCodeHost({ config, exec, remoteUrl: 'git@github.com:example/app.git' }),
    (e) => e instanceof ConfigError && e.message.startsWith('codeHost.projects[0] is "evil.example/o/r"; expected a GitHub project path'));
  const nested = normalizeConfig({ project: { key: 'TEAM' }, codeHost: { projects: ['group/sub/app'], defaultProject: 'group/sub/app' } });
  assert.equal(createCodeHost({ config: nested, exec, remoteUrl: 'git@gitlab.com:group/sub/app.git' }).provider, 'gitlab');
});

for (const probe of PROBES) {
  test(`${probe.name}: next is refused before any gh call; with provider set, before any process`, async () => {
    const env = probeEnv(probe.codeHost);
    const r = await env.jac(['next']);
    assert.notEqual(r.code, 0, r.stdout);
    assert.match(r.stderr, new RegExp(`${probe.key.replace(/[[\]]/g, '\\$&')} is `));
    assert.deepEqual(cliCalls(env), []);
    assert.deepEqual(env.calls, [], 'no Jira request');
    const explicit = probeEnv({ provider: 'github', ...probe.codeHost });
    assert.notEqual((await explicit.jac(['next'])).code, 0);
    assert.deepEqual(explicit.spawned, [], 'no process at all');
  });

  test(`${probe.name}: both hooks stay silent and make no call`, async () => {
    const env = probeEnv(probe.codeHost);
    assert.equal(await sessionStart(env.deps), null);
    assert.equal(await stop(env.deps), null);
    assert.deepEqual(cliCalls(env), []);
    assert.deepEqual(env.calls, []);
  });

  test(`${probe.name}: doctor fails it with the fix`, async () => {
    const env = probeEnv(probe.codeHost);
    const r = await env.jac(['doctor']);
    assert.notEqual(r.code, 0);
    const line = r.stdout.split('\n').find((l) => l.startsWith('fail ') && l.includes(`${probe.key} is `));
    assert.ok(line, r.stdout);
    assert.match(line, /no scheme or host: the host is codeHost\.host/);
    assert.deepEqual(cliCalls(env), []);
  });
}

test('the adapters refuse a project of the wrong shape before running gh or glab; the host is only the gated one', async () => {
  const seen = [];
  const exec = async (cmd, args) => { seen.push([cmd, ...args]); return cmd === 'gh' && args[0] === 'auth' ? '' : '[]'; };
  const gh = createGithubHost({ exec });
  for (const project of ['evil.example/o/r', 'https://evil.example/o/r', '-R/x', 'o']) {
    await assert.rejects(gh.listOpen(project), (e) => e instanceof JacError && /expected a GitHub project path/.test(e.message), project);
    await assert.rejects(gh.get(project, 5), JacError);
    await assert.rejects(gh.forBranch(project, 'main'), JacError);
  }
  assert.deepEqual(seen.filter((c) => c[1] !== 'auth'), []);
  await gh.listOpen('example/app');
  assert.deepEqual(seen.at(-1).slice(0, 5), ['gh', 'pr', 'list', '--repo', 'example/app']);
  const ghe = createGithubHost({ exec, host: 'ghe.example.com' });
  await ghe.listOpen('example/app');
  assert.equal(seen.at(-1)[4], 'ghe.example.com/example/app');

  const glabSeen = [];
  const gl = createGitlabHost({ exec: async (cmd, args) => { glabSeen.push(args); return args[0] === 'auth' ? '' : '[]'; }, host: 'gitlab.example.com' });
  for (const project of ['https://evil.example/o/r', 'app', '-x/y']) {
    await assert.rejects(gl.listOpen(project), (e) => e instanceof JacError && /expected a GitLab project path/.test(e.message), project);
    await assert.rejects(gl.approvalsRequired(project), JacError);
  }
  assert.deepEqual(glabSeen.filter((a) => a[0] !== 'auth'), []);
  await gl.listOpen('group/sub/app');
  assert.deepEqual(glabSeen.at(-1).slice(0, 4), ['api', 'projects/group%2Fsub%2Fapp/merge_requests?state=opened&per_page=100', '--hostname', 'gitlab.example.com']);
});

test('parseRef: a URL on another host or a project of the wrong shape parses to nothing; foreignHost names the host', () => {
  const t = refTools('github', 'github.com');
  assert.equal(t.parseRef('https://evil.example/o/r/pull/5'), null);
  assert.equal(t.foreignHost('https://Evil.example/o/r/pull/5'), 'evil.example');
  assert.equal(t.foreignHost('https://GitHub.com/example/app/pull/5'), null);
  assert.equal(t.foreignHost('example/app#5'), null);
  assert.equal(t.parseRef('#5', { defaultProject: 'https://evil.example/o/r' }), null);
  assert.equal(t.parseRef('#5', { defaultProject: 'evil.example/o/r' }), null);
  assert.equal(t.parseRef('-x/app#5'), null);
  assert.deepEqual(t.parseRef('https://github.com/Example/App/pull/5'), { host: 'github.com', project: 'Example/App', id: 5, url: 'https://github.com/Example/App/pull/5' });
  const gl = refTools('gitlab', 'gitlab.example.com');
  assert.equal(gl.parseRef('group/sub/app!5').project, 'group/sub/app');
  assert.equal(gl.parseRef('https://evil.example/group/app/-/merge_requests/5'), null);
});

test('link and block refuse a ref on another host, naming it; on the allowed host a URL ref works', async () => {
  const host = fakeHost([cr({ id: 41, title: 'TEAM-10 build the form' }), cr({ id: 57, title: 'API change' })]);
  const env = epicEnv({ codeHost: host });
  const gets = [];
  const inner = host.get;
  host.get = (...a) => { gets.push(a); return inner(...a); };
  for (const argv of [['link', 'TEAM-10', 'https://evil.example/o/r/pull/41'], ['block', 'TEAM-10', '--on', 'https://evil.example/o/r/pull/57', '--reason', 'x']]) {
    const r = await env.jac(argv);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, /https:\/\/evil\.example\/o\/r\/pull\/\d+ is on evil\.example, not github\.com/);
  }
  const bad = await env.jac(['link', 'TEAM-10', '41', '--project', 'evil.example/o/r']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--project is "evil\.example\/o\/r"; expected a GitHub project path/);
  assert.deepEqual(gets, []);
  assert.equal(writes(env).length, 0);
  const ok = await env.jac(['link', 'TEAM-10', 'https://github.com/example/app/pull/41']);
  assert.equal(ok.code, 0, ok.stderr);
});

test('drift reports a stored wait on another host and never follows it', async () => {
  const host = fakeHost([]);
  const gets = [];
  host.get = async (...a) => { gets.push(a); throw new Error('must not be read'); };
  const env = epicEnv({
    codeHost: host,
    mutate: (seed) => {
      const ten = seed.issues.find((i) => i.key === 'TEAM-10');
      ten.remoteLinks = [{ globalId: 'jac-wait:https://evil.example/o/r/pull/9', relationship: 'waits on', object: { url: 'https://evil.example/o/r/pull/9', title: 'PR #9: x' } }];
      ten.flagged = true;
    },
  });
  const io = [];
  const ctx = await createContext({ ...env.deps, stderr: { write: (t) => { io.push(t); return true; } } }, {});
  const { groups } = await driftReport(ctx);
  assert.deepEqual(gets, []);
  assert.deepEqual(groups['wait-over'], []);
  assert.match(io.join(''), /the wait "PR #9: x" on TEAM-10 points at evil\.example, not github\.com: not followed/);
});
