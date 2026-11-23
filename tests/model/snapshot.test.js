'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadSnapshot, toItem, invalidateSnapshot, parseJiraTime } = require('../../lib/model/snapshot');
const { initiativeForBranch, resolveFocus, isInMotion } = require('../../lib/model/initiative');
const { createContext } = require('../../lib/cli/context');
const { JacError } = require('../../lib/errors');
const { boardEnv, boardConfig } = require('../helpers');

const ctxFor = (env, flags = {}) => createContext(env.deps, flags);

test('parseJiraTime reads +0000, +00:00 and Z forms and returns null for bad input', () => {
  const expected = Date.UTC(2026, 10, 23, 10, 0, 0);
  assert.equal(parseJiraTime('2026-11-23T10:00:00.000+0000'), expected);
  assert.equal(parseJiraTime('2026-11-23T10:00:00.000Z'), expected);
  assert.equal(parseJiraTime('2026-11-23T10:00:00.000+00:00'), expected);
  assert.equal(parseJiraTime('2026-11-23T12:00:00.000+0200'), expected);
  assert.equal(parseJiraTime('2026-11-23T05:00:00.000-0500'), expected);
  assert.equal(parseJiraTime('2026-11-23'), Date.UTC(2026, 10, 23));
  for (const bad of ['', 'nope', null, undefined, 42]) assert.equal(parseJiraTime(bad), null);
});

test('snapshot groups focuses under initiatives and items under focuses', async () => {
  const env = boardEnv();
  const snap = await (await ctxFor(env)).snapshot();
  assert.deepEqual(snap.initiatives.map((i) => [i.name, i.epicKey]), [['Launch', 'TEAM-1'], ['Platform', 'TEAM-2']]);
  assert.deepEqual(snap.initiatives[0].focuses.map((f) => f.key), ['TEAM-3', 'TEAM-4']);
  assert.deepEqual(snap.initiatives[1].focuses.map((f) => f.key), ['TEAM-5', 'TEAM-6']);
  assert.equal(snap.initiatives[0].epic.summary, 'Launch');
  const checkout = snap.byKey['TEAM-3'];
  assert.equal(checkout.initiative, 'Launch');
  assert.equal(checkout.epicKey, 'TEAM-1');
  assert.equal(checkout.stage, 'developing');
  assert.deepEqual(checkout.items.map((i) => i.key), ['TEAM-7', 'TEAM-8', 'TEAM-9', 'TEAM-10', 'TEAM-11', 'TEAM-12', 'TEAM-13', 'TEAM-14', 'TEAM-15', 'TEAM-16', 'TEAM-17']);
  assert.equal(snap.byKey['TEAM-7'], checkout.items[0]);
  assert.equal(snap.byKey['TEAM-7'].kind, 'decide');
  assert.equal(snap.byKey['TEAM-7'].parentKey, 'TEAM-3');
  assert.deepEqual(snap.other, []);
  // One search for the epics, one for the focuses, one for the items (4 focuses < 50).
  const searches = env.calls.filter((c) => c.path.endsWith('/search/jql'));
  assert.equal(searches.length, 3);
  assert.match(searches[1].body.jql, /^parent in \("TEAM-1", "TEAM-2"\) AND type in \("Task", "Bug"\)$/);
  assert.match(searches[2].body.jql, /^parent in \("TEAM-3", "TEAM-4", "TEAM-5", "TEAM-6"\)$/);
  assert.match(searches[2].body.fields.join(','), /customfield_10021/);
});

test('focus-level issues of types outside config.hierarchy.focus are dropped', async () => {
  const env = boardEnv({ mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-4').type = 'Epic'; seed.issues.find((i) => i.key === 'TEAM-4').parent = undefined; } });
  const snap = await (await ctxFor(env)).snapshot();
  assert.deepEqual(snap.initiatives[0].focuses.map((f) => f.key), ['TEAM-3']);
});

test('snapshot caches for cacheMinutes and --fresh bypasses', async () => {
  const env = boardEnv();
  const first = await (await ctxFor(env)).snapshot();
  const calls = env.calls.length;
  assert.ok(fs.existsSync(path.join(env.cacheDir, 'jac-fake.atlassian.net-TEAM-snapshot.json')));

  const again = await (await ctxFor(env)).snapshot();
  assert.equal(env.calls.filter((c) => c.path.endsWith('/search/jql')).length, 3, 'no new searches');
  assert.equal(again.byKey['TEAM-7'].summary, first.byKey['TEAM-7'].summary);
  assert.equal(again.byKey['TEAM-7'], again.initiatives[0].focuses[0].items[0], 'byKey is rebuilt from the same objects');
  assert.ok(env.calls.length === calls + 1, 'only the myself() call of the new context');

  const fresh = await (await ctxFor(env, { fresh: true })).snapshot();
  assert.equal(env.calls.filter((c) => c.path.endsWith('/search/jql')).length, 6);
  assert.equal(fresh.byKey['TEAM-3'].key, 'TEAM-3');

  const later = boardEnv({ env: { JAC_NOW: '2026-11-23T12:06:00.000Z' } });
  fs.cpSync(env.cacheDir, later.cacheDir, { recursive: true });
  await (await ctxFor(later)).snapshot();
  assert.equal(later.calls.filter((c) => c.path.endsWith('/search/jql')).length, 3, 'a stale cache is refetched');
});

test('the snapshot cache is private (0600) and a config edit makes it stale', async () => {
  const env = boardEnv();
  await (await ctxFor(env)).snapshot();
  const file = path.join(env.cacheDir, 'jac-fake.atlassian.net-TEAM-snapshot.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const cfgFile = path.join(env.cwd, '.jira-agent.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  cfg.initiatives.Launch.branches.push('feat/new-*');
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const before = env.calls.filter((c) => c.path.endsWith('/search/jql')).length;
  await (await ctxFor(env)).snapshot();
  assert.equal(env.calls.filter((c) => c.path.endsWith('/search/jql')).length, before + 3, 'refetched after the config changed');
});

test('invalidate deletes the cache; a dry run leaves it alone', async () => {
  const env = boardEnv();
  const ctx = await ctxFor(env);
  await ctx.snapshot();
  const file = path.join(env.cacheDir, 'jac-fake.atlassian.net-TEAM-snapshot.json');
  const dry = await ctxFor(env, { 'dry-run': true });
  dry.invalidate();
  assert.ok(fs.existsSync(file));
  ctx.invalidate();
  assert.ok(!fs.existsSync(file));
  invalidateSnapshot(ctx.config, { cacheDir: env.cacheDir }); // already gone: no throw
});

test('a corrupt cache file is ignored', async () => {
  const env = boardEnv();
  fs.writeFileSync(path.join(env.cacheDir, 'jac-fake.atlassian.net-TEAM-snapshot.json'), '{not json');
  const snap = await (await ctxFor(env)).snapshot();
  assert.equal(snap.byKey['TEAM-3'].key, 'TEAM-3');
});

test('items chunk the focus keys by 50', async () => {
  const env = boardEnv({
    mutate: (seed) => {
      for (let n = 100; n < 160; n += 1) seed.issues.push({ key: `TEAM-${n}`, type: 'Task', summary: `Bulk focus ${n}`, status: 'To Do', parent: 'TEAM-1' });
    },
  });
  const snap = await (await ctxFor(env)).snapshot();
  assert.equal(snap.initiatives[0].focuses.length, 62);
  const searches = env.calls.filter((c) => c.path.endsWith('/search/jql'));
  assert.equal(searches.length, 4);
  assert.equal(snap.byKey['TEAM-7'].parentKey, 'TEAM-3');
});

test('toItem maps the board fixture shapes', async () => {
  const snap = await (await ctxFor(boardEnv())).snapshot();
  const decide = snap.byKey['TEAM-7'];
  assert.equal(decide.name, 'Which payment providers at launch');
  assert.deepEqual(decide.assignee, { accountId: 'acc-alex', displayName: 'Alex Rivera' });
  assert.equal(decide.due, '2026-11-26');
  assert.deepEqual(decide.meta.with, ['sam', 'Pat Quinn']);
  assert.equal(decide.meta.opens, '2026-11-24');
  assert.equal(decide.statusCategory, 'new');
  assert.equal(decide.open, true);
  assert.equal(snap.byKey['TEAM-17'].open, false);
  assert.equal(snap.byKey['TEAM-17'].stage, 'done');
  assert.equal(snap.byKey['TEAM-10'].flagged, true);
  assert.equal(snap.byKey['TEAM-9'].flagged, false);
  const dev = snap.byKey['TEAM-11'];
  assert.deepEqual(dev.links.map((l) => [l.type, l.direction, l.key, l.status]), [['Relates', 'outward', 'TEAM-12', 'To Do']]);
  assert.equal(dev.links[0].statusCategory, 'new');
  const blocked = snap.byKey['TEAM-15'].links[0];
  assert.deepEqual([blocked.type, blocked.direction, blocked.phrase, blocked.key], ['Blocks', 'inward', 'is blocked by', 'TEAM-16']);
  assert.equal(snap.byKey['TEAM-12'].meta.pr.number, 41);
});

test('toItem tolerates missing description, unknown assignee, unprefixed summary', async () => {
  const snap = await (await ctxFor(boardEnv())).snapshot();
  const faq = snap.byKey['TEAM-14'];
  assert.equal(faq.kind, 'other');
  assert.equal(faq.name, 'Update the FAQ');
  assert.equal(faq.assignee, null);
  assert.equal(faq.descriptionText, '');
  assert.deepEqual(faq.meta.with, []);
  const pat = snap.byKey['TEAM-19'];
  assert.deepEqual(pat.assignee, { accountId: 'acc-pat', displayName: 'Pat Quinn' });

  const bare = toItem({ id: '1', key: 'TEAM-99', fields: {} }, boardConfig());
  assert.equal(bare.kind, 'other');
  assert.equal(bare.summary, '');
  assert.equal(bare.assignee, null);
  assert.equal(bare.open, true);
  assert.deepEqual(bare.links, []);
  assert.deepEqual(bare.labels, []);
});

test('initiativeForBranch matches globs', () => {
  const config = boardConfig();
  assert.equal(initiativeForBranch('feat/launch-checkout', config), 'Launch');
  assert.equal(initiativeForBranch('feat/platform/search', config), 'Platform');
  assert.equal(initiativeForBranch('feat/other', config), null);
  assert.equal(initiativeForBranch(null, config), null);
  assert.equal(initiativeForBranch('xfeat/launch-a', config), null, 'anchored');
  const dots = boardConfig({ initiatives: { A: { epic: 'TEAM-1', branches: ['rel.1*'] } } });
  assert.equal(initiativeForBranch('rel.1x', dots), 'A');
  assert.equal(initiativeForBranch('relx1x', dots), null, 'regex characters are literal');
});

test('resolveFocus: key, unique fuzzy, ambiguous error, no-match error', async () => {
  const snap = await (await ctxFor(boardEnv())).snapshot();
  assert.equal(resolveFocus(snap, 'TEAM-3').key, 'TEAM-3');
  assert.equal(resolveFocus(snap, 'team-5').key, 'TEAM-5');
  assert.equal(resolveFocus(snap, 'checkout').key, 'TEAM-3');
  assert.equal(resolveFocus(snap, 'SEARCH IND', { initiative: 'Platform' }).key, 'TEAM-5');

  assert.throws(() => resolveFocus(snap, 'in'), (e) => e instanceof JacError && /ambiguous/i.test(e.message) && /TEAM-4/.test(e.message) && /TEAM-5/.test(e.message));
  // Scoped to one initiative the same token is unique ("Audit logging" vs "Search indexing": both hold "in").
  assert.throws(() => resolveFocus(snap, 'in', { initiative: 'Platform' }), /ambiguous/i);
  assert.equal(resolveFocus(snap, 'onboarding', { initiative: 'Launch' }).key, 'TEAM-4');
  assert.throws(() => resolveFocus(snap, 'onboarding', { initiative: 'Platform' }), /no focus matches/i);

  assert.throws(() => resolveFocus(snap, 'zzz'), (e) => e instanceof JacError && /no focus matches "zzz"/i.test(e.message) && /TEAM-3/.test(e.message));
  assert.throws(() => resolveFocus(snap, 'TEAM-7'), /not a focus/i);
  assert.throws(() => resolveFocus(snap, 'x', { initiative: 'Nope' }), /unknown initiative "Nope".*Launch, Platform/);
  assert.throws(() => resolveFocus(snap, ''), JacError);
});

test('resolveFocus: an exact summary match beats longer substring matches', async () => {
  const env = boardEnv({ mutate: (seed) => seed.issues.push({ key: 'TEAM-30', type: 'Task', summary: 'Search', status: 'To Do', parent: 'TEAM-2' }) });
  const snap = await (await ctxFor(env)).snapshot();
  assert.equal(resolveFocus(snap, 'search').key, 'TEAM-30');
  assert.throws(() => resolveFocus(snap, 'sear'), /ambiguous/i);
});

test('isInMotion: developing stages or an open assigned Dev item', async () => {
  const config = boardConfig();
  const snap = await (await ctxFor(boardEnv())).snapshot();
  assert.equal(isInMotion(snap.byKey['TEAM-3'], config), true, 'developing');
  assert.equal(isInMotion(snap.byKey['TEAM-5'], config), true, 'in-review');
  assert.equal(isInMotion(snap.byKey['TEAM-6'], config), true, 'testing');
  // TEAM-4 is in backlog; its only Dev item is assigned to Pat and open.
  assert.equal(isInMotion(snap.byKey['TEAM-4'], config), true, 'open assigned Dev item');
  const idle = { stage: 'backlog', items: [{ kind: 'dev', open: false, assignee: { accountId: 'x' } }, { kind: 'dev', open: true, assignee: null }, { kind: 'need', open: true, assignee: { accountId: 'x' } }] };
  assert.equal(isInMotion(idle, config), false);
});

test('createContext: me, today, now, branch, dry-run and credentials', async () => {
  const env = boardEnv({ branch: 'feat/launch-x' });
  const ctx = await ctxFor(env);
  assert.deepEqual([ctx.me.accountId, ctx.me.displayName], ['acc-alex', 'Alex Rivera']);
  assert.equal(ctx.today, '2026-11-23');
  assert.equal(ctx.now.toISOString(), '2026-11-23T12:00:00.000Z');
  assert.equal(ctx.branch, 'feat/launch-x');
  assert.equal(ctx.dryRun, false);
  assert.equal(ctx.config.project.key, 'TEAM');
  ctx.out('hello');
  ctx.warn('careful');
  assert.deepEqual(env.io.text(), { stdout: 'hello\n', stderr: 'warning: careful\n' });

  assert.equal((await ctxFor(boardEnv({ branch: null }))).branch, null);
  assert.equal((await ctxFor(boardEnv({ branch: 'HEAD' }))).branch, null, 'detached HEAD is no branch');

  const dry = await ctxFor(env, { 'dry-run': true });
  assert.equal(dry.dryRun, true);
  await dry.jira.addComment('TEAM-3', 'hi');
  assert.match(env.io.text().stdout, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-3\/comment/);
  assert.ok(!env.calls.some((c) => c.method === 'POST' && c.path.endsWith('/comment')), 'nothing was sent');

  const local = boardEnv({ env: { JAC_TODAY: undefined, JAC_NOW: undefined } });
  const real = await ctxFor(local);
  assert.match(real.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Math.abs(real.now.getTime() - Date.now()) < 60000);
});

test('createContext without an injected transport loads credentials', async () => {
  const env = boardEnv();
  delete env.deps.transport;
  await assert.rejects(createContext({ ...env.deps, home: env.cwd }, {}), /no Jira credentials/);
});
