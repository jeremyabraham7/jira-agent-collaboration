'use strict';
// Scope (lib/scope.js): the write commands act only on issues in scope (on the
// board, or carrying scope.label in the configured project, or a sub-task of
// such an issue); anything else is refused with override --allow-outside,
// before any write and under --dry-run too.
//
// Extra seed (scopeSeed): TEAM-90 an Epic no initiative lists, TEAM-91 a Story
// under it, TEAM-92 a sub-task of TEAM-91; TEAM-30 a loose Task; TEAM-31 a
// loose Task labeled "team-a" with the sub-task TEAM-32; OPS-5 an issue of
// another project that also carries "team-a".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { epicEnv, tmpDir, cr, fakeHost, writes, commentTexts, created, stepsOf } = require('./helpers');
const { RefusalError } = require('../lib/errors');
const { createContext } = require('../lib/cli/context');
const { assertInScope, scopeOf } = require('../lib/scope');

const base = { reporter: 'acc-alex', created: '2026-11-02T10:00:00.000Z', updated: '2026-11-20T10:00:00.000Z', assignee: 'acc-sam' };
const scopeSeed = (seed) => {
  seed.issues.push(
    { ...base, key: 'TEAM-90', type: 'Epic', summary: 'Another team\'s Epic', status: 'To Do', labels: [] },
    { ...base, key: 'TEAM-91', type: 'Story', parent: 'TEAM-90', summary: 'Their story', status: 'In Progress', labels: [] },
    { ...base, key: 'TEAM-92', type: 'Sub-task', parent: 'TEAM-91', summary: 'Their step', status: 'To Do', labels: [] },
    { ...base, key: 'TEAM-30', type: 'Task', summary: 'Loose task', status: 'In Progress', labels: [] },
    { ...base, key: 'TEAM-31', type: 'Task', summary: 'Labeled task', status: 'In Progress', labels: ['team-a'] },
    { ...base, key: 'TEAM-32', type: 'Sub-task', parent: 'TEAM-31', summary: 'Labeled step', status: 'To Do', labels: [] },
    { ...base, key: 'OPS-5', type: 'Task', summary: 'Other project task', status: 'In Progress', labels: ['team-a'] },
  );
};
const withLabel = (label = 'team-a') => (seed, config) => { config.scope = { label }; };
const both = (...fns) => (seed, config) => { for (const fn of fns) fn(seed, config); };
const issueOf = (seed, key) => seed.issues.find((i) => i.key === key);

const file = path.join(tmpDir('jac-scope-'), 'notes.md');
fs.writeFileSync(file, '# notes');

// Every write command that names an existing issue: its argv for a key, and
// what the target needs to be a valid target of that command.
const COMMANDS = {
  assign: { argv: (k) => ['assign', k, '--to', 'jo'] },
  comment: { argv: (k) => ['comment', k, '--text', 'hello there'] },
  attach: { argv: (k) => ['attach', k, file, '--summary', 'what I found'] },
  release: { argv: (k) => ['release', '1.5', k] },
  done: { argv: (k) => ['done', k, '--force'] },
  decide: {
    argv: (k) => ['decide', k, '--by', 'alex', '--answer', 'Yes'],
    prep: (seed, k) => { const i = issueOf(seed, k); if (i) i.labels.push('jac-decision'); },
  },
  block: { argv: (k) => ['block', k, '--on', 'TEAM-13'] },
  unblock: {
    argv: (k) => ['unblock', k, '--from', 'TEAM-12'],
    prep: (seed, k) => { issueOf(seed, 'TEAM-12').links = [{ type: 'Blocks', outward: k }]; },
  },
  link: {
    argv: (k) => ['link', k, '41'],
    codeHost: (k) => fakeHost([cr({ id: 41, title: `${k} the change` })]),
  },
};

function envFor(name, key, extra) {
  const spec = COMMANDS[name];
  return epicEnv({
    codeHost: spec.codeHost ? spec.codeHost(key) : undefined,
    mutate: (seed, config) => {
      scopeSeed(seed);
      if (spec.prep) spec.prep(seed, key);
      if (extra) extra(seed, config);
    },
  });
}

const OUTSIDE = [
  { key: 'TEAM-30', why: 'off the board, same project, no scope label configured', mutate: null, reason: /TEAM-30 is outside this board's scope: it is not under a configured Epic/ },
  { key: 'TEAM-91', why: 'under an Epic no initiative lists', mutate: null, reason: /TEAM-91 is outside this board's scope: it is not under a configured Epic/ },
  { key: 'TEAM-30', why: 'scope label configured but absent', mutate: withLabel(), reason: /TEAM-30 is outside this board's scope: it is not under a configured Epic and does not carry the label "team-a"/ },
  { key: 'OPS-5', why: 'another project (even with the label)', mutate: withLabel(), reason: /OPS-5 is outside this board's scope: it is in project OPS, not TEAM/ },
];

for (const name of Object.keys(COMMANDS)) {
  for (const { key, why, mutate, reason } of OUTSIDE) {
    test(`${name} refuses ${key} (${why}) with --allow-outside named and zero writes, dry run too`, async () => {
      for (const dry of [false, true]) {
        const env = envFor(name, key, mutate);
        const argv = [...COMMANDS[name].argv(key), ...(dry ? ['--dry-run'] : [])];
        const r = await env.jac(argv);
        assert.equal(r.code, 3, `${argv.join(' ')}: ${r.stdout}${r.stderr}`);
        assert.match(r.stderr, reason);
        assert.match(r.stderr, /\(override: --allow-outside\)$/m);
        assert.match(r.stderr, /^hint: /m);
        assert.doesNotMatch(r.stdout, /DRY RUN/);
        assert.equal(writes(env).length, 0, writes(env).map((c) => `${c.method} ${c.path}`).join('\n'));
      }
    });
  }

  test(`${name} --allow-outside writes to an outside issue as before`, async () => {
    const env = envFor(name, 'TEAM-30');
    const r = await env.jac([...COMMANDS[name].argv('TEAM-30'), '--allow-outside']);
    assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
    assert.ok(writes(env).length > 0, 'wrote nothing');
  });

  test(`${name} writes to an issue that carries the scope label`, async () => {
    const env = envFor(name, 'TEAM-31', withLabel());
    const r = await env.jac(COMMANDS[name].argv('TEAM-31'));
    assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
    assert.ok(writes(env).length > 0, 'wrote nothing');
  });
}

// release refuses a step and decide a non-decision, so the sub-task case covers the rest.
for (const name of ['assign', 'comment', 'attach', 'done']) {
  test(`${name} writes to a sub-task whose parent carries the scope label`, async () => {
    const env = envFor(name, 'TEAM-32', withLabel());
    const r = await env.jac(COMMANDS[name].argv('TEAM-32'));
    assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
    assert.ok(writes(env).length > 0, 'wrote nothing');
  });

  test(`${name} refuses a sub-task under an Epic no initiative lists`, async () => {
    const env = envFor(name, 'TEAM-92', withLabel());
    const r = await env.jac(COMMANDS[name].argv('TEAM-92'));
    assert.equal(r.code, 3, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /TEAM-92 is outside this board's scope: neither it nor its parent TEAM-91 is under a configured Epic/);
    assert.match(r.stderr, /hint: list its Epic \(TEAM-90\) under an initiative in \.jira-agent\.json, or add the label "team-a" to TEAM-91/);
    assert.equal(writes(env).length, 0);
  });
}

test('release with one outside key among board keys writes nothing and names every outside key', async () => {
  for (const dry of [false, true]) {
    const env = epicEnv({ mutate: scopeSeed });
    const r = await env.jac(['release', '1.5', 'TEAM-10', 'TEAM-30', 'TEAM-13', 'TEAM-91', ...(dry ? ['--dry-run'] : [])]);
    assert.equal(r.code, 3, r.stderr);
    assert.match(r.stderr, /refused: TEAM-30, TEAM-91 are outside this board's scope/);
    assert.match(r.stderr, /\(override: --allow-outside\)/);
    assert.equal(writes(env).length, 0);
  }
});

test('the hint names the scope label only when one is configured', async () => {
  const plain = epicEnv({ mutate: scopeSeed });
  const r = await plain.jac(['comment', 'TEAM-91', '--text', 'x']);
  assert.match(r.stderr, /^hint: list its Epic \(TEAM-90\) under an initiative in \.jira-agent\.json$/m);
  const labeled = epicEnv({ mutate: both(scopeSeed, withLabel()) });
  const l = await labeled.jac(['comment', 'TEAM-30', '--text', 'x']);
  assert.match(l.stderr, /^hint: list its Epic under an initiative in \.jira-agent\.json, or add the label "team-a" to TEAM-30$/m);
});

test('an item under a configured Epic that the cached board does not hold yet is in scope', async () => {
  const env = epicEnv({ mutate: scopeSeed });
  await env.jac(['next']); // caches the board
  env.state.addIssueRecord({ ...base, key: 'TEAM-60', type: 'Task', parent: 'TEAM-1', summary: 'Made elsewhere', status: 'To Do', labels: [] });
  const r = await env.jac(['comment', 'TEAM-60', '--text', 'picked up']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-60'), ['picked up']);
});

test('scopeOf and assertInScope: board, label, parent and project rules', async () => {
  const env = epicEnv({ mutate: both(scopeSeed, withLabel()) });
  const ctx = await createContext(env.deps, {});
  const { findBoardIssue } = require('../lib/commands/lookup');
  const of = async (key) => scopeOf(ctx, await findBoardIssue(ctx, key));
  assert.equal((await of('TEAM-10')).inScope, true);
  assert.equal((await of('TEAM-19')).inScope, true);
  assert.equal((await of('TEAM-1')).inScope, true);
  assert.equal((await of('TEAM-31')).inScope, true);
  assert.equal((await of('TEAM-32')).inScope, true);
  assert.equal((await of('TEAM-30')).inScope, false);
  assert.equal((await of('TEAM-90')).inScope, false);
  assert.equal((await of('OPS-5')).inScope, false);
  await assert.rejects(assertInScope(ctx, await findBoardIssue(ctx, 'TEAM-30')), (e) => e instanceof RefusalError && e.override === 'allow-outside');
  const allowed = await createContext(env.deps, { 'allow-outside': true });
  await assertInScope(allowed, await findBoardIssue(allowed, 'TEAM-30'));
});

// ---- add and note: the focus comes from the board only ----------------------

test('add and note cannot target an Epic outside the configured initiatives', async () => {
  for (const argv of [['add', 'TEAM-90', 'work', 'Sneak in'], ['note', 'TEAM-90', '--text', 'an update']]) {
    const env = epicEnv({ mutate: scopeSeed });
    const r = await env.jac(argv);
    assert.notEqual(r.code, 0, argv.join(' '));
    assert.equal(writes(env).length, 0, argv.join(' '));
  }
});

// ---- block: the blocker may be outside --------------------------------------

test('block on an outside blocker links it and says the link also shows on that issue', async () => {
  const env = epicEnv({ mutate: scopeSeed });
  const r = await env.jac(['block', 'TEAM-10', '--on', 'TEAM-91']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^TEAM-91 is outside this board's scope: the "Blocks" link will also appear on TEAM-91$/m);
  assert.match(r.stdout, /TEAM-10: blocked by TEAM-91/);
  const dry = epicEnv({ mutate: scopeSeed });
  const d = await dry.jac(['block', 'TEAM-10', '--on', 'TEAM-91', '--dry-run']);
  assert.equal(d.code, 0, d.stderr);
  assert.match(d.stdout, /the "Blocks" link will also appear on TEAM-91/);
  // An in-scope blocker says nothing of the kind.
  const inside = epicEnv({ mutate: scopeSeed });
  const i = await inside.jac(['block', 'TEAM-10', '--on', 'TEAM-13']);
  assert.doesNotMatch(i.stdout, /will also appear/);
});

// ---- the Unblocked ping -----------------------------------------------------

// TEAM-12 (open Task on the board) blocks `key` and nothing else blocks it;
// `key` carries jac's flag.
const blocksFrom12 = (key) => (seed) => {
  scopeSeed(seed);
  issueOf(seed, 'TEAM-12').links = [{ type: 'Blocks', outward: key }];
  const target = issueOf(seed, key);
  target.flagged = true;
  target.properties = { 'jac.flag': { by: 'acc-alex', at: '2026-11-19T10:00:00.000Z' } };
};
const PING_TEXT = '@sam Unblocked: TEAM-12 (Tax rounding) is done.';
// As Jira stores it: the mention renders as the person's name.
const PING_STORED = '@Sam Okafor Unblocked: TEAM-12 (Tax rounding) is done.';

test('closing an item does not ping or unflag a blocked issue outside scope, and prints the text instead', async () => {
  const env = epicEnv({ mutate: blocksFrom12('TEAM-91') });
  const r = await env.jac(['done', 'TEAM-12']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-91'), []);
  assert.equal(env.state.issueByKey('TEAM-91').flagged, true);
  assert.ok(env.state.issueByKey('TEAM-91').properties['jac.flag']);
  assert.equal(writes(env).filter((c) => c.path.includes('TEAM-91')).length, 0);
  assert.match(r.stdout, new RegExp(`^not pinged: TEAM-91 is outside this board's scope; the comment jac would have posted: ${PING_TEXT.replace(/[()]/g, '\\$&')}$`, 'm'));
  assert.doesNotMatch(r.stdout, /unblocked: pinged/);
});

test('decide also leaves an outside blocked issue alone', async () => {
  const env = epicEnv({ mutate: (seed) => { blocksFrom12('TEAM-91')(seed); issueOf(seed, 'TEAM-12').labels = ['jac-decision']; } });
  const r = await env.jac(['decide', 'TEAM-12', '--by', 'alex', '--answer', 'Round half up']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-91'), []);
  assert.match(r.stdout, /^not pinged: TEAM-91 is outside this board's scope; the comment jac would have posted: /m);
});

test('an in-scope blocked issue is pinged and unflagged as before', async () => {
  const env = epicEnv({ mutate: both(blocksFrom12('TEAM-31'), withLabel()) });
  const r = await env.jac(['done', 'TEAM-12']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-31'), [PING_STORED]);
  assert.equal(env.state.issueByKey('TEAM-31').flagged, false);
  assert.match(r.stdout, /unblocked: pinged TEAM-31/);
});

test('--allow-outside pings and unflags an outside blocked issue as before', async () => {
  const env = epicEnv({ mutate: blocksFrom12('TEAM-91') });
  const r = await env.jac(['done', 'TEAM-12', '--allow-outside']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-91'), [PING_STORED]);
  assert.equal(env.state.issueByKey('TEAM-91').flagged, false);
  assert.doesNotMatch(r.stdout, /not pinged/);
});

// ---- the scope label on every issue jac creates -----------------------------

test('add stamps the scope label on every kind, beside the kind label', async () => {
  const cases = [
    [['work', 'Build the form'], ['team-a']],
    [['work', 'Polish later', '--later'], ['later', 'team-a']],
    [['need', 'Logo files', '--assignee', 'sam'], ['jac-need', 'team-a']],
    [['decision', 'Pick a font', '--assignee', 'alex'], ['jac-decision', 'team-a']],
  ];
  for (const [rest, labels] of cases) {
    const env = epicEnv({ mutate: withLabel() });
    const r = await env.jac(['add', 'TEAM-1', ...rest]);
    assert.equal(r.code, 0, `${rest.join(' ')}: ${r.stderr}`);
    assert.deepEqual(created(env).labels, labels, rest.join(' '));
  }
  // Without a scope label a work item still gets no label.
  const plain = epicEnv();
  await plain.jac(['add', 'TEAM-1', 'work', 'Build the form']);
  assert.deepEqual(created(plain).labels, []);
});

test('the Verify step link creates carries the scope label', async () => {
  const env = epicEnv({ mutate: withLabel(), codeHost: fakeHost([cr({ id: 41, title: 'TEAM-10 build the form' })]) });
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify', '--env', 'staging']);
  assert.equal(r.code, 0, r.stderr);
  const verify = stepsOf(env, 'TEAM-10').find((s) => s.labels.includes('jac-verify'));
  assert.deepEqual(verify.labels, ['jac-verify', 'team-a']);
});

test('--field and createDefaults still cannot set labels; the refusal names the scope label', async () => {
  const env = epicEnv({ mutate: withLabel() });
  const r = await env.jac(['add', 'TEAM-1', 'work', 'x', '--field', 'labels=["team-b"]']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--field labels: jac sets labels itself \(from the kind, --later and scope\.label\)/);
  assert.equal(writes(env).length, 0);
});

test('jac never edits the labels of an existing issue, scope label or not', async () => {
  const env = epicEnv({ mutate: both(scopeSeed, withLabel()) });
  for (const argv of [['assign', 'TEAM-10', '--to', 'jo'], ['comment', 'TEAM-10', '--text', 'x'], ['done', 'TEAM-12'], ['release', '1.5', 'TEAM-10']]) {
    const r = await env.jac(argv);
    assert.equal(r.code, 0, `${argv.join(' ')}: ${r.stderr}`);
  }
  for (const call of writes(env)) {
    assert.doesNotMatch(JSON.stringify(call.body || {}), /"labels"/, `${call.method} ${call.path}`);
  }
  assert.deepEqual(env.state.issueByKey('TEAM-10').labels, []);
});

// ---- fix round 1 --------------------------------------------------------------

// TEAM-93: a Verify step (labeled jac-verify and team-a, as jac creates one
// with scope.label set) under TEAM-91, an item under an unlisted Epic. The
// step is in scope by its label; its parent item is not.
const labeledVerifyUnderOutside = (status = 'In Progress') => (seed, config) => {
  scopeSeed(seed);
  config.scope = { label: 'team-a' };
  issueOf(seed, 'TEAM-91').status = status;
  seed.issues.push({ ...base, key: 'TEAM-93', type: 'Sub-task', parent: 'TEAM-91', summary: 'Verify their story', status: 'To Do', labels: ['jac-verify', 'team-a'], assignee: 'acc-alex' });
};

test('done on an in-scope Verify step refuses when its parent item is outside, plain and --changes, with zero writes', async () => {
  for (const [argv, status] of [[['done', 'TEAM-93'], 'In Progress'], [['done', 'TEAM-93', '--changes', 'rename it'], 'In Review']]) {
    for (const dry of [false, true]) {
      const env = epicEnv({ mutate: labeledVerifyUnderOutside(status) });
      const r = await env.jac([...argv, ...(dry ? ['--dry-run'] : [])]);
      assert.equal(r.code, 3, `${argv.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /^refused: TEAM-91 is outside this board's scope: it is not under a configured Epic and does not carry the label "team-a" \(override: --allow-outside\)$/m);
      assert.doesNotMatch(r.stdout, /DRY RUN/);
      assert.equal(writes(env).length, 0, writes(env).map((c) => `${c.method} ${c.path}`).join('\n'));
    }
  }
});

test('done --allow-outside on that Verify step closes it and hands back on the outside item', async () => {
  const plain = epicEnv({ mutate: labeledVerifyUnderOutside() });
  const r = await plain.jac(['done', 'TEAM-93', '--allow-outside']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /verified TEAM-91 \(closed TEAM-93\)/);
  assert.equal(commentTexts(plain, 'TEAM-91').length, 1);

  const changes = epicEnv({ mutate: labeledVerifyUnderOutside('In Review') });
  const c = await changes.jac(['done', 'TEAM-93', '--changes', 'rename it', '--allow-outside']);
  assert.equal(c.code, 0, c.stderr);
  assert.ok(writes(changes).some((w) => w.path.endsWith('/issue/TEAM-91/transitions')));
});

test('a sub-task whose parent cannot be read is refused, naming the parent, with --allow-outside', async () => {
  const env = epicEnv({ mutate: both(scopeSeed, withLabel()) });
  const { JiraError } = require('../lib/errors');
  const inner = env.deps.transport;
  env.deps.transport = {
    request: async (method, p, opts) => {
      if (String(method).toUpperCase() === 'GET' && /\/issue\/TEAM-91$/.test(String(p))) throw new JiraError(404, 'Issue does not exist or you do not have permission to see it.');
      return inner.request(method, p, opts);
    },
  };
  const r = await env.jac(['comment', 'TEAM-92', '--text', 'x']);
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /^refused: TEAM-92 is outside this board's scope: its parent TEAM-91 could not be read to check scope \(Issue does not exist/m);
  assert.match(r.stderr, /\(override: --allow-outside\)$/m);
  assert.equal(writes(env).length, 0);
});

test('the multi-key release refusal hint matches the single-key one: the label when set, and another project', async () => {
  const labeled = epicEnv({ mutate: both(scopeSeed, withLabel()) });
  const r = await labeled.jac(['release', '1.5', 'TEAM-30', 'TEAM-91']);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /^hint: list their Epics under an initiative in \.jira-agent\.json, or add the label "team-a" to them$/m);
  const plain = epicEnv({ mutate: scopeSeed });
  const p = await plain.jac(['release', '1.5', 'TEAM-30', 'OPS-5']);
  assert.equal(p.code, 3);
  assert.match(p.stderr, /^hint: list their Epics under an initiative in \.jira-agent\.json; jac writes only to TEAM issues \(OPS-5 is in another project\)$/m);
  assert.equal(writes(labeled).length + writes(plain).length, 0);
});

test('release on an outside sub-task is refused for scope before the step rule', async () => {
  const env = epicEnv({ mutate: scopeSeed });
  const r = await env.jac(['release', '1.5', 'TEAM-92']);
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /TEAM-92 is outside this board's scope/);
  assert.doesNotMatch(r.stderr, /is a step under/);
});

test('an item under a configured Epic is in scope even when its key is in another project', async () => {
  const env = epicEnv({ mutate: scopeSeed });
  const ctx = await createContext(env.deps, {});
  assert.equal((await scopeOf(ctx, { key: 'OPS-7', parentKey: 'TEAM-1', isSubtask: false, labels: [] })).inScope, true);
  assert.equal((await scopeOf(ctx, { key: 'OPS-8', parentKey: 'OPS-1', isSubtask: false, labels: [] })).inScope, false);
});

test('done <item in review> --changes on an item outside scope is refused with zero writes; --allow-outside hands it back', async () => {
  // TEAM-93 (its Verify step) goes to Jo: a caller holding the step is sent to it instead.
  const outside = (seed, config) => {
    labeledVerifyUnderOutside('In Review')(seed, config);
    seed.issues.find((i) => i.key === 'TEAM-93').assignee = 'acc-jo';
  };
  const env = epicEnv({ mutate: outside });
  const r = await env.jac(['done', 'TEAM-91', '--changes', 'rename it']);
  assert.equal(r.code, 3, r.stdout + r.stderr);
  assert.match(r.stderr, /^refused: TEAM-91 is outside this board's scope/m);
  assert.equal(writes(env).length, 0);
  const allowed = epicEnv({ mutate: outside });
  const a = await allowed.jac(['done', 'TEAM-91', '--changes', 'rename it', '--allow-outside']);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(allowed.state.issueByKey('TEAM-91').status, 'In Progress');
});
