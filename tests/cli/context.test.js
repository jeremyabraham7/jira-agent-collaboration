'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { refLinker } = require('../../lib/cli/context');
const { createFakeCodeHost } = require('../../lib/codehost/fake');
const { createCodeHost } = require('../../lib/codehost');
const { epicEnv } = require('../helpers');

const ROOT = path.join(__dirname, '..', '..');

test('no source file reads the old model', () => {
  const deleted = [
    'lib/model/snapshot.js', 'lib/model/kinds.js', 'lib/model/meta.js', 'lib/model/workflow.js', 'lib/model/initiative.js',
    'lib/github.js', 'lib/commands/render.js',
  ].map((rel) => path.join(ROOT, rel));
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  for (const dir of ['lib', 'hooks', 'bin']) walk(path.join(ROOT, dir));
  assert.ok(files.length > 50, `walked ${files.length} files`);
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file);
    for (const [, spec] of source.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const target = path.resolve(path.dirname(file), spec);
      const resolved = target.endsWith('.js') ? target : `${target}.js`;
      assert.ok(!deleted.includes(resolved), `${rel} requires ${spec}`);
    }
    assert.doesNotMatch(source, /ctx\.snapshot|ctx\.gh\b|\.snapshot\(\)/, rel);
  }
  for (const file of deleted) assert.equal(fs.existsSync(file), false, `${path.relative(ROOT, file)} still exists`);
});

test('refLinker on GitHub: PR #n, owner/repo#n and PR owner/repo#n link; a bare #n and the other sigil do not', () => {
  const link = refLinker(createFakeCodeHost({ provider: 'github' }), 'example/app');
  assert.equal(link('PR #12'), 'https://github.com/example/app/pull/12');
  assert.equal(link('example/web#3'), 'https://github.com/example/web/pull/3');
  assert.equal(link('PR other/lib#41'), 'https://github.com/other/lib/pull/41');
  assert.equal(link('#12'), null, 'a bare #12 is ordinary prose');
  assert.equal(link('!12'), null);
  assert.equal(link('PR !12'), null);
  assert.equal(link('MR !12'), null, 'the other provider\'s noun');
  assert.equal(link('example/app!12'), null);
  assert.equal(link('group/sub/app#12'), null, 'GitHub projects are owner/repo');
  // No default project: only project-qualified references link.
  const bare = refLinker(createFakeCodeHost({ provider: 'github' }), null);
  assert.equal(bare('PR #12'), null);
  assert.equal(bare('example/app#12'), 'https://github.com/example/app/pull/12');
});

test('refLinker on self-managed GitLab: MR !n, !n, group/app!n and nested groups link; #n does not', () => {
  const link = refLinker(createFakeCodeHost({ provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app' }), 'group/sub/app');
  assert.equal(link('MR !12'), 'https://gitlab.example.com/group/sub/app/-/merge_requests/12');
  assert.equal(link('!12'), 'https://gitlab.example.com/group/sub/app/-/merge_requests/12');
  assert.equal(link('group/app!12'), 'https://gitlab.example.com/group/app/-/merge_requests/12');
  assert.equal(link('MR group/sub/app!7'), 'https://gitlab.example.com/group/sub/app/-/merge_requests/7');
  assert.equal(link('#12'), null, 'on GitLab #12 is an issue');
  assert.equal(link('group/app#12'), null);
  assert.equal(link('PR #12'), null);
});

test('refLinker gives no linker when no code host is configured', () => {
  assert.equal(refLinker(createCodeHost({ config: { codeHost: {} }, remoteUrl: 'git@code.example.com:group/app.git' }), 'group/app'), undefined);
  assert.equal(refLinker(null, 'example/app'), undefined);
});

const linkOf = (env, key) => {
  const doc = env.state.issueByKey(key).comments.at(-1).body;
  const texts = doc.content.flatMap((p) => p.content);
  return texts.filter((n) => (n.marks || []).some((m) => m.type === 'link'))
    .map((n) => [n.text, n.marks.find((m) => m.type === 'link').attrs.href]);
};

test('a comment links change request references through ctx.codeHost', async () => {
  const env = epicEnv();
  const { code, stderr } = await env.jac(['comment', 'TEAM-10', '--text', 'see PR #12, example/web#3 and item #4']);
  assert.equal(code, 0, stderr);
  assert.deepEqual(linkOf(env, 'TEAM-10'), [
    ['PR #12', 'https://github.com/example/app/pull/12'],
    ['example/web#3', 'https://github.com/example/web/pull/3'],
  ]);
});

test('on GitLab a comment links MR !n to the default project of the remote', async () => {
  const env = epicEnv({
    remote: 'git@gitlab.example.com:group/sub/app.git',
    codeHost: createFakeCodeHost({ provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app' }),
    mutate: (seed, config) => {
      config.codeHost = { provider: 'gitlab', host: 'gitlab.example.com', projects: ['group/sub/app'], defaultProject: 'group/sub/app' };
    },
  });
  const { code, stderr } = await env.jac(['comment', 'TEAM-10', '--text', 'MR !12 then group/app!5']);
  assert.equal(code, 0, stderr);
  assert.deepEqual(linkOf(env, 'TEAM-10'), [
    ['MR !12', 'https://gitlab.example.com/group/sub/app/-/merge_requests/12'],
    ['group/app!5', 'https://gitlab.example.com/group/app/-/merge_requests/5'],
  ]);
});

test('with the code host unavailable the reference still links; with none configured it stays plain', async () => {
  const down = epicEnv({ codeHost: createFakeCodeHost({ unavailable: 'gh is not installed' }) });
  assert.equal((await down.jac(['comment', 'TEAM-10', '--text', 'see PR #12'])).code, 0);
  assert.deepEqual(linkOf(down, 'TEAM-10'), [['PR #12', 'https://github.com/example/app/pull/12']]);

  const none = epicEnv({ codeHost: createCodeHost({ config: { codeHost: {} }, remoteUrl: null }) });
  const { code, stderr } = await none.jac(['comment', 'TEAM-10', '--text', 'see PR #12']);
  assert.equal(code, 0, stderr);
  assert.deepEqual(linkOf(none, 'TEAM-10'), []);
  assert.equal(none.state.issueByKey('TEAM-10').comments.at(-1).body.content[0].content[0].text, 'see PR #12');
});

test('createContext: me, today, now, branch, output helpers and dry run', async () => {
  const { createContext } = require('../../lib/cli/context');
  const env = epicEnv({ branch: 'feat/launch-x' });
  const ctx = await createContext(env.deps, {});
  assert.deepEqual([ctx.me.accountId, ctx.me.displayName], ['acc-alex', 'Alex Rivera']);
  assert.equal(ctx.today, '2026-11-23');
  assert.equal(ctx.now.toISOString(), '2026-11-23T12:00:00.000Z');
  assert.equal(ctx.branch, 'feat/launch-x');
  assert.equal(ctx.dryRun, false);
  assert.equal(ctx.config.project.key, 'TEAM');
  ctx.out('hello');
  ctx.warn('careful');
  assert.deepEqual(env.io.text(), { stdout: 'hello\n', stderr: 'warning: careful\n' });

  assert.equal((await createContext(epicEnv({ branch: null }).deps, {})).branch, null, 'not a repository');
  assert.equal((await createContext(epicEnv({ branch: 'HEAD' }).deps, {})).branch, null, 'detached HEAD is no branch');

  const dry = await createContext(env.deps, { 'dry-run': true });
  assert.equal(dry.dryRun, true);
  await dry.jira.addComment('TEAM-10', 'hi');
  assert.match(env.io.text().stdout, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-10\/comment/);
  assert.ok(!env.calls.some((c) => c.method === 'POST' && c.path.endsWith('/comment')), 'nothing was sent');
});

test('createContext without JAC_TODAY and JAC_NOW uses the real clock', async () => {
  const { createContext } = require('../../lib/cli/context');
  const env = epicEnv({ env: { JAC_TODAY: undefined, JAC_NOW: undefined } });
  const ctx = await createContext(env.deps, {});
  assert.match(ctx.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Math.abs(ctx.now.getTime() - Date.now()) < 60000, ctx.now.toISOString());
});

test('createContext without an injected transport loads credentials', async () => {
  const { createContext } = require('../../lib/cli/context');
  const env = epicEnv();
  delete env.deps.transport;
  await assert.rejects(createContext({ ...env.deps, home: env.cwd }, {}), /no Jira credentials/);
});

// defaultBranches reads git locally, in order: origin/HEAD; the HEAD of the
// only remote; init.defaultBranch; then main and master. `answers` maps the
// git argument list (joined by spaces) to stdout; anything else fails.
function gitAnswers(answers) {
  const seen = [];
  const exec = (cmd, args, opts, cb) => {
    seen.push(`${cmd} ${args.join(' ')}`);
    const key = args.join(' ');
    if (Object.hasOwn(answers, key)) cb(null, `${answers[key]}\n`, '');
    else cb(new Error(`fatal: ${key}`));
  };
  return { exec, seen };
}

test('defaultBranches tries origin/HEAD, the only remote, init.defaultBranch, then main and master', async () => {
  const { defaultBranches } = require('../../lib/cli/context');
  const ORIGIN = 'symbolic-ref --short refs/remotes/origin/HEAD';
  let g = gitAnswers({ [ORIGIN]: 'origin/trunk' });
  assert.deepEqual(await defaultBranches(g.exec, '/repo'), ['trunk']);
  assert.deepEqual(g.seen, [`git ${ORIGIN}`]);

  g = gitAnswers({ remote: 'upstream', 'symbolic-ref --short refs/remotes/upstream/HEAD': 'upstream/develop' });
  assert.deepEqual(await defaultBranches(g.exec, '/repo'), ['develop']);

  // Two remotes, neither origin: their HEADs are not guessed between.
  g = gitAnswers({ remote: 'a\nb', 'symbolic-ref --short refs/remotes/a/HEAD': 'a/x', 'config --get init.defaultBranch': 'stable' });
  assert.deepEqual(await defaultBranches(g.exec, '/repo'), ['stable']);

  g = gitAnswers({ remote: 'upstream', 'config --get init.defaultBranch': 'stable' });
  assert.deepEqual(await defaultBranches(g.exec, '/repo'), ['stable']);

  g = gitAnswers({});
  assert.deepEqual(await defaultBranches(g.exec, '/repo'), ['main', 'master']);
  assert.deepEqual(await defaultBranches(undefined, '/repo'), ['main', 'master']);
  // An exec that throws synchronously never escapes.
  assert.deepEqual(await defaultBranches(() => { throw new Error('boom'); }, '/repo'), ['main', 'master']);
});
