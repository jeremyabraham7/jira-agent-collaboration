'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadBoard, toIssue, invalidateBoard, boardCacheFile } = require('../../lib/model/board');
const { createContext } = require('../../lib/cli/context');
const { epicEnv, epicConfig, EPIC_CONFIG } = require('../helpers');

const searches = (env) => env.calls.filter((c) => c.path.endsWith('/search/jql'));
const ctxOf = async (env, flags = {}) => createContext(env.deps, flags);
const boardOf = async (options = {}) => {
  const env = epicEnv(options);
  const ctx = await ctxOf(env);
  return { env, ctx, board: await loadBoard(ctx) };
};

test('the board is Epics > items > steps with kinds and stages', async () => {
  const { board } = await boardOf();
  const launch = board.initiatives.find((i) => i.name === 'Launch');
  assert.deepEqual(board.initiatives.map((i) => i.name), ['Launch', 'Platform']);
  assert.deepEqual(launch.focuses.map((f) => f.key), ['TEAM-1', 'TEAM-2']);
  const t11 = board.byKey['TEAM-11'];
  assert.equal(t11.kind, 'work'); assert.equal(t11.stage, 'in-review'); assert.equal(t11.focusKey, 'TEAM-1');
  assert.deepEqual(t11.steps.map((s) => [s.key, s.kind]), [['TEAM-18', 'verify']]);
  assert.equal(board.byKey['TEAM-13'].kind, 'need'); assert.equal(board.byKey['TEAM-14'].kind, 'decision');
  assert.deepEqual(board.byKey['TEAM-10'].steps.map((s) => [s.key, s.kind]), [['TEAM-19', 'step']]);

  const t1 = board.byKey['TEAM-1'];
  assert.equal(t1, launch.focuses[0]);
  assert.equal(t1.initiative, 'Launch');
  assert.deepEqual(t1.items.map((i) => i.key), ['TEAM-10', 'TEAM-11', 'TEAM-12', 'TEAM-13', 'TEAM-14', 'TEAM-15', 'TEAM-16', 'TEAM-17']);
  assert.equal(t1.items[1], t11);
  assert.equal(t11.initiative, 'Launch');
  assert.equal(board.byKey['TEAM-22'].focusKey, 'TEAM-3');
  assert.equal(board.byKey['TEAM-22'].initiative, 'Platform');
  assert.equal(board.byKey['TEAM-18'], t11.steps[0]);
  assert.equal(board.fetchedAt, '2026-11-23T12:00:00.000Z');

  assert.deepEqual(board.focuses().map((f) => f.key), ['TEAM-1', 'TEAM-2', 'TEAM-3']);
  assert.deepEqual(board.items().map((i) => i.key), ['TEAM-10', 'TEAM-11', 'TEAM-12', 'TEAM-13', 'TEAM-14', 'TEAM-15', 'TEAM-16', 'TEAM-17', 'TEAM-20', 'TEAM-21', 'TEAM-22']);
  assert.deepEqual(board.steps().map((s) => s.key), ['TEAM-19', 'TEAM-18']);
});

test('issue identity, type, status and links come from ids in the fields', async () => {
  const { board } = await boardOf();
  const t12 = board.byKey['TEAM-12'];
  assert.equal(t12.typeId, '10003'); assert.equal(t12.issueType, 'Task'); assert.equal(t12.isSubtask, false);
  assert.equal(t12.statusId, '10101'); assert.equal(t12.status, 'In Progress'); assert.equal(t12.statusCategory, 'indeterminate');
  assert.equal(t12.open, true); assert.equal(t12.parentKey, 'TEAM-1'); assert.equal(typeof t12.id, 'string');
  assert.deepEqual(t12.assignee, { accountId: 'acc-sam', displayName: 'Sam Okafor' });
  assert.equal(board.byKey['TEAM-18'].isSubtask, true);
  assert.equal(board.byKey['TEAM-18'].typeId, '10004');
  assert.equal(board.byKey['TEAM-16'].open, false);
  assert.equal(board.byKey['TEAM-16'].statusChangedAt, '2026-11-18T10:00:00.000Z');
  assert.equal(board.byKey['TEAM-17'].flagged, true);
  assert.equal(board.byKey['TEAM-10'].flagged, false);
  assert.equal(board.byKey['TEAM-15'].assignee, null);
  assert.deepEqual(board.byKey['TEAM-15'].labels, ['later']);
  assert.equal(board.byKey['TEAM-1'].descriptionText, 'Rebuild the checkout flow.');
  assert.equal(board.byKey['TEAM-1'].typeId, '10001');
  assert.equal(board.byKey['TEAM-1'].parentKey, null);
  assert.equal(board.byKey['TEAM-10'].reviewer, null);

  const [blocks] = board.byKey['TEAM-17'].links;
  assert.equal(blocks.typeId, '10000'); assert.equal(blocks.type, 'Blocks'); assert.equal(blocks.direction, 'inward');
  assert.equal(blocks.key, 'TEAM-13'); assert.equal(blocks.statusId, '10100'); assert.equal(blocks.statusCategory, 'new');
  assert.deepEqual(board.byKey['TEAM-13'].links.map((l) => [l.key, l.direction]), [['TEAM-17', 'outward']]);
});

test('sprints, releases, start date and resolution come from fields', async () => {
  const { board } = await boardOf();
  assert.deepEqual(board.byKey['TEAM-12'].sprints.map((s) => [s.name, s.state]), [['Sprint 7', 'closed']]);
  assert.deepEqual(board.byKey['TEAM-12'].sprints[0], { id: 7, name: 'Sprint 7', state: 'closed', endDate: '2026-11-20T17:00:00.000Z' });
  assert.deepEqual(board.byKey['TEAM-10'].sprints.map((s) => s.name), ['Sprint 8']);
  assert.equal(board.byKey['TEAM-12'].releases[0].name, '1.4');
  assert.deepEqual(board.byKey['TEAM-12'].releases, [{ id: '10200', name: '1.4', released: false, releaseDate: '2026-11-20' }]);
  assert.deepEqual(board.byKey['TEAM-10'].releases, []);
  assert.equal(board.byKey['TEAM-2'].start, '2026-11-27'); assert.equal(board.byKey['TEAM-16'].resolution, 'Done');
  assert.equal(board.byKey['TEAM-10'].start, null); assert.equal(board.byKey['TEAM-10'].resolution, null);
  assert.equal(board.byKey['TEAM-1'].due, '2026-12-04');
});

test('three searches: Epics by key, every child of the Epics, sub-tasks under the items', async () => {
  const { env } = await boardOf();
  const s = searches(env);
  assert.equal(s.length, 3);
  assert.equal(s[0].body.jql, 'key in ("TEAM-1", "TEAM-2", "TEAM-3")');
  // No issue-type filter: a type the config does not list is still an item.
  assert.equal(s[1].body.jql, 'parent in ("TEAM-1", "TEAM-2", "TEAM-3")');
  assert.match(s[2].body.jql, /^parent in \("TEAM-10", "TEAM-11", .*"TEAM-22"\)$/);
  const fields = s[1].body.fields;
  for (const f of ['summary', 'status', 'issuetype', 'parent', 'assignee', 'reporter', 'labels', 'duedate', 'created', 'updated', 'statuscategorychangedate', 'description', 'issuelinks', 'resolution', 'fixVersions', 'customfield_10015', 'customfield_10021', 'customfield_10020']) {
    assert.ok(fields.includes(f), `fields include ${f}`);
  }
});

test('steps are fetched in chunks of 50', async () => {
  const { env } = await boardOf({
    mutate: (seed) => {
      for (let n = 100; n < 151; n++) {
        seed.issues.push({ key: `TEAM-${n}`, type: 'Story', summary: `Filler ${n}`, status: 'To Do', reporter: 'acc-alex', labels: [], parent: 'TEAM-3' });
      }
    },
  });
  const s = searches(env);
  assert.equal(s.length, 4); // 11 + 51 items -> two sub-task searches
  const counts = s.slice(2).map((c) => c.body.jql.match(/"TEAM-\d+"/g).length);
  assert.deepEqual(counts, [50, 12]);
});

test('an issue of a type the config does not list is an item of kind other, and sub-tasks stay steps', async () => {
  const { board } = await boardOf({
    mutate: (seed) => {
      seed.issueTypes.push({ id: '10777', name: 'Spike', subtask: false, hierarchyLevel: 0 });
      seed.issues.push({ key: 'TEAM-150', type: 'Spike', summary: 'Try a search engine', status: 'Parked', reporter: 'acc-alex', labels: [], parent: 'TEAM-3', assignee: 'acc-pat' });
      seed.issues.push({ key: 'TEAM-151', type: 'Spike', summary: 'Try a mail engine', status: 'In Review', reporter: 'acc-alex', labels: [], parent: 'TEAM-2' });
      // A sub-task carrying a kind label is still a step of its item (Task 8 note).
      seed.issues.push({ key: 'TEAM-152', type: 'Sub-task', summary: 'Ask for the tax table', status: 'To Do', reporter: 'acc-alex', labels: ['jac-need'], parent: 'TEAM-12' });
    },
  });
  const spike = board.byKey['TEAM-150'];
  assert.equal(spike.kind, 'other'); assert.equal(spike.issueType, 'Spike'); assert.equal(spike.typeId, '10777');
  assert.equal(spike.parentKey, 'TEAM-3'); assert.equal(spike.focusKey, 'TEAM-3'); assert.equal(spike.initiative, 'Platform');
  assert.equal(spike.stage, 'developing'); // Parked is unmapped: from its category
  assert.equal(spike.assignee.displayName, 'Pat Quinn');
  assert.ok(board.byKey['TEAM-3'].items.includes(spike));
  assert.equal(board.byKey['TEAM-151'].stage, 'in-review'); // mapped status
  assert.equal(board.byKey['TEAM-151'].kind, 'other');

  const labeled = board.byKey['TEAM-152'];
  assert.equal(labeled.kind, 'step');
  assert.equal(Object.hasOwn(labeled, 'steps'), false);
  assert.deepEqual(board.byKey['TEAM-12'].steps.map((s) => s.key), ['TEAM-152']);

  const itemKeys = board.items().map((i) => i.key);
  for (const sub of ['TEAM-18', 'TEAM-19', 'TEAM-152']) assert.equal(itemKeys.includes(sub), false, `${sub} is not an item`);
  assert.deepEqual(board.steps().map((s) => s.key).sort(), ['TEAM-152', 'TEAM-18', 'TEAM-19']);
  assert.equal(new Set(itemKeys).size, itemKeys.length);
});

test('an unmapped status, an unknown assignee and a missing sprint field do not throw', async () => {
  const { board } = await boardOf();
  assert.equal(board.byKey['TEAM-22'].stage, 'developing');
  assert.equal(board.byKey['TEAM-22'].status, 'Parked');
  assert.equal(board.byKey['TEAM-21'].assignee.displayName, 'Pat Quinn');
  assert.equal(board.byKey['TEAM-21'].assignee.accountId, 'acc-pat');

  const env = epicEnv({ mutate: (seed, config) => { config.fields = { ...EPIC_CONFIG.fields, sprint: null }; } });
  const noSprint = await loadBoard(await ctxOf(env), { fresh: true });
  assert.deepEqual(noSprint.byKey['TEAM-10'].sprints, []);
  assert.ok(!searches(env)[1].body.fields.includes('customfield_10020'));
});

test('an issue type the config does not know is kind other on the board, not an error', async () => {
  // Bug is fetched as the task type but is not a work type and has no kind label.
  const { board } = await boardOf({
    mutate: (seed, config) => {
      config.types.work = [{ id: '10002', name: 'Story' }, { id: '10003', name: 'Task' }];
      config.types.task = { id: '10005', name: 'Bug' };
    },
  });
  assert.equal(board.byKey['TEAM-15'].kind, 'other');
  assert.equal(board.byKey['TEAM-15'].issueType, 'Bug');
  assert.equal(board.byKey['TEAM-1'].kind, 'other'); // an Epic is no kind
});

test('toIssue renders a bare or unfamiliar issue instead of throwing', () => {
  const config = epicConfig();
  const bare = toIssue({ key: 'TEAM-99', id: '99' }, config);
  assert.equal(bare.key, 'TEAM-99'); assert.equal(bare.kind, 'other'); assert.equal(bare.stage, 'backlog');
  assert.equal(bare.open, true); assert.equal(bare.summary, ''); assert.equal(bare.typeId, null);
  assert.deepEqual([bare.sprints, bare.releases, bare.labels, bare.links], [[], [], [], []]);
  assert.equal(bare.assignee, null); assert.equal(bare.due, null); assert.equal(bare.resolution, null); assert.equal(bare.reviewer, null);

  const odd = toIssue({
    key: 'TEAM-98', id: '98',
    fields: {
      summary: 'Spike: try a thing',
      issuetype: { id: '10777', name: 'Spike', subtask: false },
      status: { id: '10888', name: 'Waiting for Godot', statusCategory: { key: 'indeterminate' } },
      assignee: { accountId: 'acc-zz' },
      customfield_10020: ['com.atlassian.greenhopper.service.sprint.Sprint@1[id=7,name=Sprint 7]', null, { id: 8, name: 'Sprint 8', state: 'active', endDate: '2026-12-04T17:00:00.000Z', goal: 'x' }],
      customfield_10015: '2026-11-27T00:00:00.000+0000',
      fixVersions: [{ id: 10201, name: '1.5' }],
      issuelinks: [{ id: '1' }, { id: '2', type: { id: 10001, name: 'Relates' }, outwardIssue: { key: 'TEAM-1' } }],
    },
  }, config);
  assert.equal(odd.kind, 'other'); assert.equal(odd.stage, 'developing'); assert.equal(odd.statusId, '10888');
  assert.deepEqual(odd.assignee, { accountId: 'acc-zz', displayName: 'acc-zz' });
  assert.deepEqual(odd.sprints, [{ id: 8, name: 'Sprint 8', state: 'active', endDate: '2026-12-04T17:00:00.000Z' }]);
  assert.equal(odd.start, '2026-11-27');
  assert.deepEqual(odd.releases, [{ id: '10201', name: '1.5', released: false, releaseDate: null }]);
  assert.deepEqual(odd.links.map((l) => [l.key, l.typeId, l.type, l.statusCategory]), [['TEAM-1', '10001', 'Relates', 'new']]);

  const subtaskOfEpic = toIssue({ key: 'TEAM-97', fields: { issuetype: { id: '10004', subtask: true }, labels: [] } }, config);
  assert.equal(subtaskOfEpic.kind, 'other');
  const step = toIssue({ key: 'TEAM-96', fields: { issuetype: { id: '10004', subtask: true }, labels: [] } }, config, { parentIsItem: true });
  assert.equal(step.kind, 'step');
});

test('the reviewer field is read when configured and null otherwise', async () => {
  const config = epicConfig({ fields: { ...EPIC_CONFIG.fields, reviewer: 'customfield_10030' } });
  const raw = { key: 'TEAM-11', fields: { customfield_10030: { accountId: 'acc-jo', displayName: 'Jo Lindqvist' } } };
  assert.deepEqual(toIssue(raw, config).reviewer, { accountId: 'acc-jo', displayName: 'Jo Lindqvist' });
  assert.equal(toIssue(raw, epicConfig()).reviewer, null);
  assert.equal(toIssue({ key: 'TEAM-11', fields: { customfield_10030: null } }, config).reviewer, null);

  const { env } = await boardOf({ mutate: (seed, cfg) => { cfg.fields.reviewer = 'customfield_10030'; } });
  assert.ok(searches(env)[1].body.fields.includes('customfield_10030'));
});

test('descriptions are never parsed for facts', async () => {
  const { board } = await boardOf({
    mutate: (seed) => {
      const t13 = seed.issues.find((i) => i.key === 'TEAM-13');
      t13.description = 'Due: 2030-01-01\nAsked by Sam Okafor, 2026-11-01.';
      const t10 = seed.issues.find((i) => i.key === 'TEAM-10');
      t10.description = 'Due: 2030-01-01\nOpens: 2029-01-01';
    },
  });
  assert.equal(board.byKey['TEAM-13'].due, '2026-11-20'); assert.equal(board.byKey['TEAM-13'].reporter.accountId, 'acc-alex');
  assert.equal(board.byKey['TEAM-10'].due, null); assert.equal(board.byKey['TEAM-10'].start, null);
  assert.match(board.byKey['TEAM-13'].descriptionText, /Due: 2030-01-01/);
  assert.equal(Object.hasOwn(board.byKey['TEAM-13'], 'meta'), false);
});

test('an initiative Epic missing from Jira is left out without an error', async () => {
  const { board } = await boardOf({ mutate: (seed, config) => { config.initiatives.Platform.epics = ['TEAM-3', 'TEAM-404']; } });
  const platform = board.initiatives.find((i) => i.name === 'Platform');
  assert.deepEqual(platform.focuses.map((f) => f.key), ['TEAM-3']);
  assert.equal(board.byKey['TEAM-404'], undefined);
});

test('the cache is reused within cacheMinutes and dropped on a config change or invalidate', async () => {
  const env = epicEnv();
  const ctx = await ctxOf(env);
  const first = await loadBoard(ctx);
  const file = boardCacheFile(ctx.config, env.cacheDir);
  assert.match(file, /jac-fake\.atlassian\.net-TEAM-board\.json$/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(searches(env).length, 3);

  // Within cacheMinutes: no request, and the reloaded tree is wired up again.
  const cached = await loadBoard(ctx);
  assert.equal(searches(env).length, 3);
  assert.notEqual(cached, first);
  assert.equal(cached.byKey['TEAM-11'], cached.byKey['TEAM-1'].items[1]);
  assert.equal(cached.byKey['TEAM-18'], cached.byKey['TEAM-11'].steps[0]);
  assert.deepEqual(cached.items().map((i) => i.key), first.items().map((i) => i.key));
  assert.deepEqual(cached.byKey['TEAM-12'], first.byKey['TEAM-12']);

  // --fresh skips the cache.
  await loadBoard(ctx, { fresh: true });
  assert.equal(searches(env).length, 6);

  // Past cacheMinutes the cache is stale.
  await loadBoard({ ...ctx, now: new Date(ctx.now.getTime() + 6 * 60000) });
  assert.equal(searches(env).length, 9);

  // A config change (any key) drops it.
  await loadBoard({ ...ctx, config: { ...ctx.config, labels: { ...ctx.config.labels, later: 'someday' } } });
  assert.equal(searches(env).length, 12);
  await loadBoard(ctx); // the original config wrote over it again
  assert.equal(searches(env).length, 15);
  await loadBoard(ctx);
  assert.equal(searches(env).length, 15);

  invalidateBoard(ctx.config, { cacheDir: env.cacheDir });
  assert.equal(fs.existsSync(file), false);
  await loadBoard(ctx);
  assert.equal(searches(env).length, 18);
  assert.doesNotThrow(() => invalidateBoard(ctx.config, { cacheDir: '/nonexistent-dir' }));
});

test('a corrupt board cache file is ignored and the board is read from Jira', async () => {
  const env = epicEnv();
  const ctx = await ctxOf(env);
  fs.writeFileSync(boardCacheFile(ctx.config, env.cacheDir), '{not json');
  const board = await loadBoard(ctx);
  assert.equal(board.byKey['TEAM-11'].key, 'TEAM-11');
  assert.equal(searches(env).length, 3);
});

test('ctx.board memoizes per process, honors --fresh, and ctx.invalidate clears the board cache', async () => {
  const env = epicEnv();
  const ctx = await ctxOf(env);
  const a = await ctx.board();
  assert.equal(await ctx.board(), a);
  assert.equal(searches(env).length, 3);
  const b = await ctx.board({ fresh: true });
  assert.notEqual(b, a);
  assert.equal(searches(env).length, 6);

  // --fresh as a flag bypasses the disk cache on the first load.
  const freshCtx = await ctxOf(env, { fresh: true });
  await freshCtx.board();
  assert.equal(searches(env).length, 9);

  const boardFile = boardCacheFile(ctx.config, env.cacheDir);
  assert.equal(fs.existsSync(boardFile), true);
  ctx.invalidate();
  assert.equal(fs.existsSync(boardFile), false);
  const c = await ctx.board();
  assert.notEqual(c, b);
  assert.equal(searches(env).length, 12);

  // A dry run keeps the cache.
  const dry = await ctxOf(env, { 'dry-run': true });
  await dry.board();
  dry.invalidate();
  assert.equal(fs.existsSync(boardFile), true);
});
