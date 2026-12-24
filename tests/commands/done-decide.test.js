'use strict';
// done and decide on the Epic board (tests/fixtures/epic-board.json):
// TEAM-10 (Story, In Progress) has the open plain step TEAM-19; TEAM-11 (Story,
// In Review, Sam) has the open Verify step TEAM-18 (Jo); TEAM-12 (Task, In
// Progress) has no steps; TEAM-13 (need) blocks TEAM-17 (flagged); TEAM-14 and
// TEAM-20 are decisions; TEAM-16 is Done; TEAM-22 is the only item of TEAM-3.
// Work Done is transition 31 (resolution required); Sub-task Done is 41 (no screen).
const test = require('node:test');
const assert = require('node:assert/strict');
const { adfToText } = require('../../lib/adf');
const { epicEnv, writes, commentTexts, failOnce, cr, fakeHost } = require('../helpers');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);
const transitionPosts = (env, key) => writes(env).filter((c) => c.path.endsWith(`/issue/${key}/transitions`));
const categoryOf = (env, key) => env.state.statusByRef(env.state.issueByKey(key).status).category.key;
const writeOrder = (env) => writes(env).map((c) => `${c.method} ${c.path.replace('/rest/api/3', '')}`);
const commentPosts = (env, key) => writes(env).filter((c) => c.method === 'POST' && c.path.endsWith(`/issue/${key}/comment`));

test('done closes with the resolution on the transition, then posts the note as its own comment', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-10', '--note', 'merged', '--force']);
  assert.equal(r.code, 0, r.stderr);
  const posts = transitionPosts(env, 'TEAM-10');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { transition: { id: '31' }, fields: { resolution: { id: '10000' } } });
  assert.equal(env.state.issueByKey('TEAM-10').resolution.name, 'Done');
  assert.equal(categoryOf(env, 'TEAM-10'), 'done');
  // Two writes for the item, the close first; the note is read back from Jira.
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-19/transitions', 'POST /issue/TEAM-10/transitions', 'POST /issue/TEAM-10/comment']);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['merged']);
  assert.match(r.stdout, /^done TEAM-10$/m);
});

test('done: the close lands and the note fails: written names the close, to finish is the jac comment, exit 1', async () => {
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-12/comment'));
  const r = await env.jac(['done', 'TEAM-12', '--note', "it's merged"]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: closed TEAM-12$/m);
  assert.equal(r.stdout.split('\n').filter((l) => l.startsWith('to finish: ')).join('\n'), `to finish: jac comment TEAM-12 --text 'it'\\''s merged'`);
  assert.match(r.stderr, /stopped partway: socket hang up/);
  assert.equal(categoryOf(env, 'TEAM-12'), 'done');
  assert.deepEqual(commentTexts(env, 'TEAM-12'), []);

  // A re-run finds it closed: says the note is missing, posts nothing.
  const again = await env.jac(['done', 'TEAM-12', '--note', "it's merged"]);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^TEAM-12 is already closed \(Done\); the note was not posted: jac comment TEAM-12 --text 'it'\\''s merged'$/m);
  assert.deepEqual(commentTexts(env, 'TEAM-12'), []);
  // Posted with the printed command, a re-run is quiet.
  assert.equal((await env.jac(['comment', 'TEAM-12', '--text', "it's merged"])).code, 0);
  const third = await env.jac(['done', 'TEAM-12', '--note', "it's merged"]);
  assert.match(third.stdout, /^TEAM-12 is already closed \(Done\)$/m);
  assert.deepEqual(commentTexts(env, 'TEAM-12'), ["it's merged"]);
});

test('done: a note that timed out after the close keeps the outcome-unknown wording', async () => {
  const env = epicEnv();
  const inner = env.deps.transport;
  env.deps.transport = {
    request: async (method, p, opts) => {
      if (method === 'POST' && p.endsWith('/issue/TEAM-12/comment')) {
        const err = new Error('timed out');
        err.outcomeUnknown = true;
        throw err;
      }
      return inner.request(method, p, opts);
    },
  };
  const r = await env.jac(['done', 'TEAM-12', '--note', 'merged']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: closed TEAM-12$/m);
  assert.match(r.stdout, /^outcome unknown: the next write timed out/m);
  assert.match(r.stdout, /^to finish: jac comment TEAM-12 --text merged$/m);
});

test('done --dry-run lists both writes: the close, then the note', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-12', '--note', 'merged', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  const close = r.stdout.indexOf('DRY RUN POST /rest/api/3/issue/TEAM-12/transitions');
  const note = r.stdout.indexOf('DRY RUN POST /rest/api/3/issue/TEAM-12/comment');
  assert.ok(close >= 0 && note > close, r.stdout);
  assert.doesNotMatch(r.stdout, /"update"/);
  assert.equal(writes(env).length, 0);
});

test('done --force closes the open steps first, preflighted with the item', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-10', '--force']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-19/transitions', 'POST /issue/TEAM-10/transitions']);
  // The step's Done (41) has no screen: no resolution is sent, and no comment.
  assert.deepEqual(writes(env)[0].body, { transition: { id: '41' } });
  assert.equal(categoryOf(env, 'TEAM-19'), 'done');
  assert.match(r.stdout, /^closed step TEAM-19$/m);
});

test('done on an item with an open step is refused and names the step', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-11']);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /TEAM-18/);
  assert.match(r.stderr, /--force/);
  assert.equal(writes(env).length, 0);
});

test('done on an already closed item exits 0, writes nothing and still reports an open step', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      seed.issues.push({
        key: 'TEAM-23', type: 'Sub-task', summary: 'Update the help page', status: 'To Do', reporter: 'acc-alex',
        labels: [], created: '2026-11-02T10:00:00.000Z', updated: '2026-11-20T10:00:00.000Z', parent: 'TEAM-16', assignee: 'acc-jo',
      });
    },
  });
  const r = await env.jac(['done', 'TEAM-16', '--note', 'again']);
  assert.equal(r.code, 0, r.stderr);
  // The note is not on TEAM-16 from the caller: said, never posted on a closed issue.
  assert.match(r.stdout, /^TEAM-16 is already closed \(Done\); the note was not posted: jac comment TEAM-16 --text again$/m);
  assert.match(r.stdout, /^ {2}open step: TEAM-23 Update the help page — Jo Lindqvist$/m);
  assert.equal(writes(env).length, 0);
});

test('done reads the live status: an item closed since the board was cached is already closed', async () => {
  const env = epicEnv();
  assert.equal((await env.jac(['focus', 'TEAM-1'])).code, 0); // caches the board with TEAM-12 open
  const rec = env.state.issueByKey('TEAM-12');
  rec.status = 'Done';
  rec.resolution = { id: '10000', name: 'Done' };
  const r = await env.jac(['done', 'TEAM-12']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^TEAM-12 is already closed \(Done\)$/m);
  assert.equal(writes(env).length, 0);
});

test('a validator refusal names the transition and the issue and writes nothing else', async () => {
  const env = epicEnv({ mutate: (seed) => { seed.validators = { 31: 'All checklist items must be complete.' }; } });
  const r = await env.jac(['done', 'TEAM-12', '--note', 'x']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Jira refused "Done" on TEAM-12: All checklist items must be complete\. Nothing else was written\./);
  assert.equal(writes(env).length, 1); // the refused transition itself
  assert.deepEqual(commentTexts(env, 'TEAM-12'), []);
  assert.equal(categoryOf(env, 'TEAM-12'), 'indeterminate');
});

test('done refuses before any write when a step cannot close, naming it', async () => {
  // The Sub-task workflow loses Done from To Do; TEAM-10 itself could still close.
  const env = epicEnv({ mutate: (seed) => { seed.workflows['Sub-task']['To Do'] = seed.workflows['Sub-task']['To Do'].filter((t) => t.to !== 'Done'); } });
  const r = await env.jac(['done', 'TEAM-10', '--force']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"close" is not available on TEAM-19/);
  assert.equal(writes(env).length, 0);
});

test('done lists every transition it cannot resolve in one refusal', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      seed.workflows['Sub-task']['To Do'] = seed.workflows['Sub-task']['To Do'].filter((t) => t.to !== 'Done');
      seed.workflows.Story['In Progress'] = seed.workflows.Story['In Progress'].filter((t) => t.to !== 'Done');
    },
  });
  const r = await env.jac(['done', 'TEAM-10', '--force']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"close" is not available on TEAM-19 \(available: Start -> In Progress\); "close" is not available on TEAM-10/);
  assert.match(r.stderr, /nothing was written/);
  assert.equal(writes(env).length, 0);
});

// An item off the board (no parent Epic) with an open and a closed sub-task.
// It carries the scope label "team-a", configured here, so it is in scope
// (lib/scope.js) and done reaches it through findBoardIssue's Jira fallback.
const offBoard = (status = 'In Progress') => (seed, config) => {
  config.scope = { label: 'team-a' };
  const base = { reporter: 'acc-alex', labels: [], created: '2026-11-02T10:00:00.000Z', updated: '2026-11-20T10:00:00.000Z' };
  seed.issues.push(
    { ...base, labels: ['team-a'], key: 'TEAM-40', type: 'Story', summary: 'Loose story', status, assignee: 'acc-sam', ...(status === 'Done' ? { resolution: 'Done' } : {}) },
    { ...base, key: 'TEAM-41', type: 'Sub-task', parent: 'TEAM-40', summary: 'Wire the form', status: 'To Do', assignee: 'acc-jo' },
    { ...base, key: 'TEAM-42', type: 'Sub-task', parent: 'TEAM-40', summary: 'Old check', status: 'Done', resolution: 'Done' },
  );
};

test('done on an off-board item with an open sub-task is refused, and --force closes the step then the item', async () => {
  const env = epicEnv({ mutate: offBoard() });
  const r = await env.jac(['done', 'TEAM-40']);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /TEAM-40 has open steps: TEAM-41 \(Wire the form\)/);
  assert.doesNotMatch(r.stderr, /TEAM-42/);
  assert.match(r.stderr, /--force/);
  assert.equal(writes(env).length, 0);

  const forced = await env.jac(['done', 'TEAM-40', '--force']);
  assert.equal(forced.code, 0, forced.stderr);
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-41/transitions', 'POST /issue/TEAM-40/transitions']);
  // Both transitions were read before the first write.
  const order = env.calls.map((c) => `${c.method} ${c.path.replace('/rest/api/3', '').split('?')[0]}`);
  const firstWrite = order.indexOf('POST /issue/TEAM-41/transitions');
  assert.ok(order.indexOf('GET /issue/TEAM-40/transitions') < firstWrite, order.join('\n'));
  assert.ok(order.indexOf('GET /issue/TEAM-41/transitions') < firstWrite, order.join('\n'));
  assert.equal(categoryOf(env, 'TEAM-41'), 'done');
  assert.equal(categoryOf(env, 'TEAM-40'), 'done');
});

test('done on an already closed off-board item reports its open step', async () => {
  const env = epicEnv({ mutate: offBoard('Done') });
  const r = await env.jac(['done', 'TEAM-40']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^TEAM-40 is already closed \(Done\)$/m);
  assert.match(r.stdout, /^ {2}open step: TEAM-41 Wire the form — Jo Lindqvist$/m);
  assert.doesNotMatch(r.stdout, /TEAM-42/);
  assert.equal(writes(env).length, 0);
});

test('done refuses an Epic and a decision, and --changes on anything but a Verify step or an item under review', async () => {
  const env = epicEnv();
  const epic = await env.jac(['done', 'TEAM-1']);
  assert.equal(epic.code, 1);
  assert.match(epic.stderr, /TEAM-1 is an Epic.*never moves an Epic/);
  const decision = await env.jac(['done', 'TEAM-14']);
  assert.equal(decision.code, 1);
  assert.match(decision.stderr, /TEAM-14 is a decision: use decide/);
  const changes = await env.jac(['done', 'TEAM-12', '--changes', 'rename it']);
  assert.equal(changes.code, 1);
  assert.match(changes.stderr, /TEAM-12 is In Progress \(stage developing\): --changes hands back an item under review/);
  const plainStep = await env.jac(['done', 'TEAM-19', '--changes', 'rename it']);
  assert.equal(plainStep.code, 1);
  assert.match(plainStep.stderr, /TEAM-19 is a step: --changes hands back/);
  const epicChanges = await env.jac(['done', 'TEAM-1', '--changes', 'rename it']);
  assert.equal(epicChanges.code, 1);
  assert.match(epicChanges.stderr, /TEAM-1 is an Epic/);
  const bare = await env.jac(['done', 'TEAM-18', '--changes']);
  assert.equal(bare.code, 1);
  assert.match(bare.stderr, /--changes needs the text/);
  assert.equal(writes(env).length, 0);
});

test('done on a verify step closes it and mentions the item owner once', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-18']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(categoryOf(env, 'TEAM-18'), 'done');
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['@Sam Okafor Verified by Alex Rivera.']);
  assert.deepEqual(commentTexts(env, 'TEAM-18'), []);
  const mention = env.state.issueByKey('TEAM-11').comments[0].body.content[0].content[0];
  assert.deepEqual(mention, { type: 'mention', attrs: { id: 'acc-sam', text: '@Sam Okafor' } });
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Review');
  assert.match(r.stdout, /^verified TEAM-11 \(closed TEAM-18\)$/m);
});

test('done on a verify step adds the note to the one comment', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-18', '--note', 'checked on staging']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['@Sam Okafor Verified by Alex Rivera. checked on staging']);
  assert.equal(writes(env).filter((c) => c.path.includes('/comment')).length, 1);
  assert.equal(transitionPosts(env, 'TEAM-18')[0].body.update, undefined);
});

test('done --changes on a verify step closes it and moves the item back to developing', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-18', '--changes', 'rename the field']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(categoryOf(env, 'TEAM-18'), 'done');
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Progress');
  assert.equal(env.state.issueByKey('TEAM-11').assignee, 'acc-sam');
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['@Sam Okafor Changes requested by Alex Rivera: rename the field']);
  // The item's move, then the comment as its own request.
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-18/transitions', 'POST /issue/TEAM-11/transitions', 'POST /issue/TEAM-11/comment']);
  assert.equal(transitionPosts(env, 'TEAM-11')[0].body.update, undefined);
  assert.match(r.stdout, /^changes requested on TEAM-11 \(closed TEAM-18\)$/m);
});

test('done --changes on a verify step: the item moves and the comment fails, then a re-run says the hand-back is missing', async () => {
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-11/comment'));
  const r = await env.jac(['done', 'TEAM-18', '--changes', 'rename the field']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: closed TEAM-18; TEAM-11 → In Progress$/m);
  assert.match(r.stdout, /^to finish: jac comment TEAM-11 --text '@sam Changes requested by Alex Rivera: rename the field'$/m);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Progress');
  assert.deepEqual(commentTexts(env, 'TEAM-11'), []);

  const again = await env.jac(['done', 'TEAM-18', '--changes', 'rename the field']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^TEAM-18 is already closed \(Done\); the hand-back was not posted: jac comment TEAM-11 --text '@sam Changes requested by Alex Rivera: rename the field'$/m);
  assert.deepEqual(commentTexts(env, 'TEAM-11'), []);
});

test('done --changes preflights both transitions: if the item cannot go back, nothing is written', async () => {
  // In Review without "Back to work": request-changes is unavailable on TEAM-11.
  const env = epicEnv({
    mutate: (seed) => { seed.workflows.Story['In Review'] = seed.workflows.Story['In Review'].filter((t) => t.id !== '23'); },
  });
  const r = await env.jac(['done', 'TEAM-18', '--changes', 'rename the field']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"request-changes" is not available on TEAM-11/);
  assert.equal(writes(env).length, 0);
  assert.equal(categoryOf(env, 'TEAM-18'), 'new');
});

test('done --changes on a Verify step whose item is already in progress closes the step and hands back with the comment alone', async () => {
  // link --for verify does not move the item, so it may already be where request-changes would put it.
  const env = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-11').status = 'In Progress'; } });
  const r = await env.jac(['done', 'TEAM-18', '--changes', 'rename the field']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(categoryOf(env, 'TEAM-18'), 'done');
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Progress');
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['@Sam Okafor Changes requested by Alex Rivera: rename the field']);
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-18/transitions', 'POST /issue/TEAM-11/comment']);
});

test('done --changes that fails partway prints what was written and what is left', async () => {
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-11/transitions'));
  const r = await env.jac(['done', 'TEAM-18', '--changes', "rename the field, Sam's call"]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: closed TEAM-18$/m);
  assert.match(r.stdout, /^to finish: move TEAM-11 to In Progress in Jira \(transition "Back to work"\)$/m);
  assert.match(r.stdout, /^to finish: jac comment TEAM-11 --text '@sam Changes requested by Alex Rivera: rename the field, Sam'\\''s call'$/m);
  assert.match(r.stderr, /stopped partway: socket hang up/);
  assert.equal(categoryOf(env, 'TEAM-18'), 'done');
  assert.deepEqual(commentTexts(env, 'TEAM-11'), []);
});

test('done prints comments by others since my last read before closing', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-12').comments = [
        { author: 'acc-alex', body: 'Started on it', created: '2026-11-20T09:00:00.000Z' },
        { author: 'acc-sam', body: 'Please keep the old totals', created: '2026-11-21T10:00:00.000Z' },
      ];
      issue(seed, 'TEAM-1').comments = [{ author: 'acc-jo', body: 'Launch moved to Friday', created: '2026-11-22T08:00:00.000Z' }];
    },
  });
  const r = await env.jac(['done', 'TEAM-12']);
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.split('\n');
  const header = lines.indexOf('Comments since your last read:');
  assert.ok(header >= 0, r.stdout);
  assert.match(lines[header + 1], /TEAM-12 2026-11-21 10:00 UTC Sam Okafor: Please keep the old totals/);
  assert.match(lines[header + 2], /TEAM-1 2026-11-22 08:00 UTC Jo Lindqvist: Launch moved to Friday/);
  assert.ok(lines.indexOf('done TEAM-12') > header + 2, r.stdout);
});

// jac's flag carries the issue property jac.flag (Task 16, spec section 6):
// only such a flag is cleared, only when nothing blocks the issue any more, and
// clearing posts no comment (spec section 14). No comment text is read.
const JAC_FLAG = { 'jac.flag': { by: 'acc-alex', at: '2026-11-19T10:00:00.000Z' } };

test('closing the last blocker clears the jac flag and pings the blocked assignee', async () => {
  const env = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-17').properties = { ...JAC_FLAG }; } });
  const r = await env.jac(['done', 'TEAM-13', '--note', 'sent the SVGs']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-17'), ['@Sam Okafor Unblocked: TEAM-13 (Logo files) is done.']);
  assert.ok(!env.state.issueByKey('TEAM-17').flagged);
  assert.equal(env.state.issueByKey('TEAM-17').properties['jac.flag'], undefined);
  assert.match(r.stdout, /^unblocked: pinged TEAM-17$/m);
});

test('a flag a person set by hand stays when the blocker closes', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-17'), ['@Sam Okafor Unblocked: TEAM-13 (Logo files) is done.']);
  assert.ok(env.state.issueByKey('TEAM-17').flagged);
  assert.equal(writes(env).filter((c) => c.method === 'PUT' && c.path.endsWith('/issue/TEAM-17')).length, 0);
  assert.match(r.stdout, /^TEAM-17 stays flagged: the flag was not set by jac$/m);
});

test('the flag stays when the blocker closes while a wait remains', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-17').remoteLinks = [{
        globalId: 'jac-wait:https://github.com/example/app/pull/57',
        relationship: 'waits on',
        object: { url: 'https://github.com/example/app/pull/57', title: 'PR #57: API change' },
      }];
      issue(seed, 'TEAM-17').properties = { ...JAC_FLAG };
    },
  });
  const r = await env.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-17'), ['@Sam Okafor Unblocked: TEAM-13 (Logo files) is done.']);
  assert.ok(env.state.issueByKey('TEAM-17').flagged);
});

test('done on one of two open blockers pings nobody', async () => {
  const env = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-12').links = [{ type: 'Blocks', outward: 'TEAM-17' }]; } });
  const r = await env.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-17'), []);
  assert.doesNotMatch(r.stdout, /pinged/);
});

test('an assignee outside config.people is pinged by plain name', async () => {
  const env = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-17').assignee = 'acc-pat'; } });
  const r = await env.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  const [ping] = env.state.issueByKey('TEAM-17').comments;
  assert.equal(adfToText(ping.body), 'Pat Quinn Unblocked: TEAM-13 (Logo files) is done.');
  assert.doesNotMatch(JSON.stringify(ping.body), /"type":"mention"/);
});

test('a failing ping warns and does not fail the close', async () => {
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-17/comment'));
  const r = await env.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(categoryOf(env, 'TEAM-13'), 'done');
  assert.match(r.stderr, /could not ping TEAM-17: socket hang up/);
  assert.match(r.stdout, /^done TEAM-13$/m);
  assert.match(r.stdout, /^not pinged: TEAM-17$/m);
});

test('closing the last open item of an Epic suggests moving it and never moves it', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-22']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(categoryOf(env, 'TEAM-22'), 'done');
  assert.match(r.stdout, /^TEAM-3 has no open items left: move the Epic when it is finished \(jac never moves an Epic\)$/m);
  assert.equal(env.state.issueByKey('TEAM-3').status, 'To Do');
  assert.equal(transitionPosts(env, 'TEAM-3').length, 0);
  // An Epic with other open items gets no suggestion.
  const other = await env.jac(['done', 'TEAM-12']);
  assert.equal(other.code, 0, other.stderr);
  assert.doesNotMatch(other.stdout, /no open items left/);
});

test('done --dry-run prints the transition and sends nothing', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-12', '--note', 'merged', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-12\/transitions/);
  assert.equal(writes(env).length, 0);
  assert.equal(categoryOf(env, 'TEAM-12'), 'indeterminate');
});

test('decide records the answer, resolves Done, and --wont-do resolves with resolutions.wontDo', async () => {
  const env = epicEnv();
  const r = await env.jac(['decide', 'TEAM-14', '--by', 'sam', '--answer', 'Use the hosted checkout']);
  assert.equal(r.code, 0, r.stderr);
  const posts = transitionPosts(env, 'TEAM-14');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body.fields, { resolution: { id: '10000' } });
  assert.equal(posts[0].body.update, undefined);
  // The close, then the answer as its own comment, read back from Jira.
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-14/transitions', 'POST /issue/TEAM-14/comment']);
  assert.deepEqual(commentTexts(env, 'TEAM-14'), ['Decided by Sam Okafor: Use the hosted checkout']);
  assert.equal(env.state.issueByKey('TEAM-14').resolution.name, 'Done');
  assert.equal(categoryOf(env, 'TEAM-14'), 'done');
  assert.match(r.stdout, /^decided TEAM-14 \(Done\)$/m);

  const wont = await env.jac(['decide', 'TEAM-20', '--by', 'alex', '--answer', 'Not needed for launch', '--wont-do']);
  assert.equal(wont.code, 0, wont.stderr);
  assert.deepEqual(transitionPosts(env, 'TEAM-20')[0].body.fields, { resolution: { id: '10001' } });
  assert.equal(env.state.issueByKey('TEAM-20').resolution.name, "Won't Do");
  assert.deepEqual(commentTexts(env, 'TEAM-20'), ['Decided by Alex Rivera: Not needed for launch']);
  assert.match(wont.stdout, /^decided TEAM-20 \(Won't Do\)$/m);
  // TEAM-20 blocked the start of the Epic TEAM-2: its assignee is pinged, its status untouched.
  assert.deepEqual(commentTexts(env, 'TEAM-2'), ['@Sam Okafor Unblocked: TEAM-20 (Choose the email vendor) is done.']);
  assert.equal(env.state.issueByKey('TEAM-2').status, 'To Do');
  // The decision lives in status, resolution and comment: no description or field edit.
  assert.equal(writes(env).filter((c) => c.method === 'PUT').length, 0);
});

test('decide prints the re-read before closing', async () => {
  const env = epicEnv({
    mutate: (seed) => { issue(seed, 'TEAM-14').comments = [{ author: 'acc-pat', body: 'I prefer option A', created: '2026-11-22T10:00:00.000Z' }]; },
  });
  const r = await env.jac(['decide', 'TEAM-14', '--by', 'alex', '--answer', 'Option B']);
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.split('\n');
  const said = lines.findIndex((l) => /TEAM-14 2026-11-22 10:00 UTC Pat Quinn: I prefer option A/.test(l));
  assert.ok(said > 0, r.stdout);
  assert.ok(lines.indexOf('decided TEAM-14 (Done)') > said, r.stdout);
});

test('decide on a non-decision is an error; on a closed decision it exits 0', async () => {
  const env = epicEnv({ mutate: (seed) => { Object.assign(issue(seed, 'TEAM-14'), { status: 'Done', resolution: "Won't Do" }); } });
  const work = await env.jac(['decide', 'TEAM-10', '--by', 'alex', '--answer', 'x']);
  assert.equal(work.code, 1);
  assert.match(work.stderr, /TEAM-10 is not a decision \(kind: work\)/);
  const closed = await env.jac(['decide', 'TEAM-14', '--by', 'alex', '--answer', 'x']);
  assert.equal(closed.code, 0, closed.stderr);
  // No `Decided by` comment from the caller with this answer: said, not posted.
  assert.match(closed.stdout, /^TEAM-14 already decided \(Won't Do\); the answer was not posted: jac comment TEAM-14 --text 'Decided by Alex Rivera: x'$/m);
  const missing = await env.jac(['decide', 'TEAM-20', '--answer', 'x']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--by/);
  assert.equal(writes(env).length, 0);
});

test('decide refusal by a validator names the transition and writes nothing else', async () => {
  const env = epicEnv({ mutate: (seed) => { seed.validators = { 31: 'A decision needs an approver.' }; } });
  const r = await env.jac(['decide', 'TEAM-14', '--by', 'alex', '--answer', 'B']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Jira refused "Done" on TEAM-14: A decision needs an approver\. Nothing else was written\./);
  assert.deepEqual(commentTexts(env, 'TEAM-14'), []);
});

test('done, decide and steps.js read the Epic board only', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const name of ['done.js', 'decide.js', 'steps.js']) {
    const src = fs.readFileSync(path.join(__dirname, '../../lib/commands', name), 'utf8');
    for (const banned of [/snapshot\(/, /\bfindIssue\b/, /model\/meta/, /model\/workflow/, /ctx\.gh\b/, /require\('\.\/review'\)/, /setDescription/]) {
      assert.doesNotMatch(src, banned, `${name} uses ${banned}`);
    }
  }
});

// ---- hand-back of an item in review (done <item> --changes) ---------------------
// TEAM-11 is In Review (stage in-review), owned by Sam, with the open Verify step
// TEAM-18 (Jo). request-changes goes to In Progress ("Back to work", 23).

test('done <item in review> --changes moves it back with one comment mentioning the owner; the Verify step stays open', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-11', '--changes', 'rename the field']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Progress');
  assert.equal(env.state.issueByKey('TEAM-11').assignee, 'acc-sam', 'never reassigned');
  assert.equal(categoryOf(env, 'TEAM-18'), 'new', 'the open Verify step is left alone');
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['@Sam Okafor Changes requested by Alex Rivera: rename the field']);
  // Two requests, the move first: the comment is its own request.
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-11/transitions', 'POST /issue/TEAM-11/comment']);
  assert.equal(transitionPosts(env, 'TEAM-11')[0].body.transition.id, '23');
  assert.match(r.stdout, /^changes requested on TEAM-11$/m);
  assert.doesNotMatch(r.stdout, /done TEAM-11/);
});

test('done <item in review> --changes names its one open pull request, as the hand-off comment does', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 41, title: 'TEAM-11 address autocomplete' }), cr({ id: 50, title: 'TEAM-12 tax' })]) });
  const r = await env.jac(['done', 'TEAM-11', '--changes', 'rename the field', '--note', 'see the thread']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['@Sam Okafor Changes requested by Alex Rivera on PR #41 (https://github.com/example/app/pull/41): rename the field see the thread']);
  // `PR #41` is a link and the owner a mention in the separately posted
  // comment (lib/adf.js), so the text read back shows its URL.
  const posted = commentPosts(env, 'TEAM-11')[0].body.body;
  assert.match(JSON.stringify(posted), /"href":"https:\/\/github.com\/example\/app\/pull\/41"/);
  assert.deepEqual(posted.content[0].content[0], { type: 'mention', attrs: { id: 'acc-sam', text: '@Sam Okafor' } });
});

test('done <item in review> --changes names no pull request when two are open or the code host cannot be read', async () => {
  const two = epicEnv({ codeHost: fakeHost([cr({ id: 41, title: 'TEAM-11 address autocomplete' }), cr({ id: 42, title: 'TEAM-11 styles' })]) });
  assert.equal((await two.jac(['done', 'TEAM-11', '--changes', 'rename the field'])).code, 0);
  assert.deepEqual(commentTexts(two, 'TEAM-11'), ['@Sam Okafor Changes requested by Alex Rivera: rename the field']);

  const down = epicEnv({ codeHost: fakeHost([cr({ id: 41, title: 'TEAM-11 address autocomplete' })], { unavailable: 'gh is not installed' }) });
  const r = await down.jac(['done', 'TEAM-11', '--changes', 'rename the field']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(down.state.issueByKey('TEAM-11').status, 'In Progress');
  assert.deepEqual(commentTexts(down, 'TEAM-11'), ['@Sam Okafor Changes requested by Alex Rivera: rename the field']);

  // A read that fails after available() said yes is the same: no name, no failure.
  const flaky = fakeHost([cr({ id: 41, title: 'TEAM-11 address autocomplete' })]);
  flaky.listOpen = async () => { throw new Error('HTTP 502'); };
  const env = epicEnv({ codeHost: flaky });
  const r2 = await env.jac(['done', 'TEAM-11', '--changes', 'rename the field']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['@Sam Okafor Changes requested by Alex Rivera: rename the field']);
});

test('done --changes on an item that is not under review is refused with its stage, and writes nothing', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-12', '--changes', 'rename it']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /TEAM-12 is In Progress \(stage developing\): --changes hands back an item under review/);
  const backlog = await env.jac(['done', 'TEAM-13', '--changes', 'rename it']);
  assert.equal(backlog.code, 1);
  assert.match(backlog.stderr, /TEAM-13 is To Do \(stage backlog\)/);
  assert.equal(writes(env).length, 0);
});

test('done <item in Verifying> --changes in step mode is refused: the Verify step hands back there', async () => {
  const env = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-11').status = 'Verifying'; } });
  const r = await env.jac(['done', 'TEAM-11', '--changes', 'rename it']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /TEAM-11 is Verifying \(stage verifying\)/);
  assert.match(r.stderr, /Verify step/);
  assert.equal(writes(env).length, 0);
});

test('done <item in review> --changes when the item already sits where request-changes goes: the comment alone', async () => {
  const env = epicEnv({ mutate: (seed, config) => { config.actions.work['request-changes'] = '10102'; } });
  const r = await env.jac(['done', 'TEAM-11', '--changes', 'rename the field']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Review');
  assert.deepEqual(writeOrder(env), ['POST /issue/TEAM-11/comment']);
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['@Sam Okafor Changes requested by Alex Rivera: rename the field']);
});

test('done <item in review> --changes on my own item is allowed', async () => {
  const env = epicEnv({ mutate: (seed) => { issue(seed, 'TEAM-11').assignee = 'acc-alex'; } });
  const r = await env.jac(['done', 'TEAM-11', '--changes', 'rename the field']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Progress');
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['@Alex Rivera Changes requested by Alex Rivera: rename the field']);
});

test('done <item in review> --changes --dry-run sends nothing', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-11', '--changes', 'rename the field', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stdout, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-11\/transitions/);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Review');
});

test('done <item in review> --changes with request-changes unset gives the workflow discover hint', async () => {
  const env = epicEnv({ mutate: (seed, config) => { delete config.actions.work['request-changes']; } });
  const r = await env.jac(['done', 'TEAM-11', '--changes', 'rename the field']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /actions\.work\.request-changes is not set/);
  assert.match(r.stderr, /jac workflow discover --write/);
  assert.equal(writes(env).length, 0);
});

test('a verifier with an open Verify step on the item is sent to the step, before any write (dry run too)', async () => {
  for (const dry of [false, true]) {
    const env = epicEnv();
    env.state.me = 'acc-jo'; // Jo holds TEAM-18, the open Verify step on TEAM-11
    const r = await env.jac(['done', 'TEAM-11', '--changes', 'total wrong', ...(dry ? ['--dry-run'] : [])]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /TEAM-11 has your open Verify step TEAM-18/);
    assert.match(r.stderr, /jac done TEAM-18 --changes "…"/);
    assert.doesNotMatch(r.stdout, /DRY RUN/);
    assert.equal(writes(env).length, 0);
    assert.equal(env.state.issueByKey('TEAM-11').status, 'In Review');
  }
  // Alex, with no Verify step on the item, hands back as designed.
  const env = epicEnv();
  assert.equal((await env.jac(['done', 'TEAM-11', '--changes', 'total wrong'])).code, 0);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Progress');
});

// ---- fix round 1: re-runs after a failed hand-back comment ---------------------

test('done <item> --changes after the move landed and the comment failed: the refusal hint gives the jac comment', async () => {
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-11/comment'));
  assert.equal((await env.jac(['done', 'TEAM-11', '--changes', 'rename the field'])).code, 1);
  const again = await env.jac(['done', 'TEAM-11', '--changes', 'rename the field']);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /TEAM-11 is In Progress \(stage developing\)/);
  assert.match(again.stderr, /the hand-back was not posted: jac comment TEAM-11 --text '@sam Changes requested by Alex Rivera: rename the field'/);
  // Once posted, the refusal has no such hint.
  assert.equal((await env.jac(['comment', 'TEAM-11', '--text', '@sam Changes requested by Alex Rivera: rename the field'])).code, 0);
  const third = await env.jac(['done', 'TEAM-11', '--changes', 'rename the field']);
  assert.doesNotMatch(third.stderr, /not posted/);
  assert.equal(commentTexts(env, 'TEAM-11').length, 1);
});

test('a closed Verify step re-run with no flags says when its Verified by comment is missing', async () => {
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-11/comment'));
  const r = await env.jac(['done', 'TEAM-18']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^to finish: jac comment TEAM-11 --text '@sam Verified by Alex Rivera\.'$/m);
  const again = await env.jac(['done', 'TEAM-18']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^TEAM-18 is already closed \(Done\); the hand-back was not posted: jac comment TEAM-11 --text '@sam Verified by Alex Rivera\.'$/m);
  assert.equal((await env.jac(['comment', 'TEAM-11', '--text', '@sam Verified by Alex Rivera.'])).code, 0);
  assert.match((await env.jac(['done', 'TEAM-18'])).stdout, /^TEAM-18 is already closed \(Done\)$/m);
});

test('done <Verify step> --changes: the step closed and the move back failed: the move comes before the comment, on the run and on the re-run', async () => {
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-11/transitions'));
  const r = await env.jac(['done', 'TEAM-18', '--changes', 'rename the field']);
  assert.equal(r.code, 1);
  const finish = r.stdout.split('\n').filter((l) => l.startsWith('to finish: '));
  assert.deepEqual(finish, [
    'to finish: move TEAM-11 to In Progress in Jira (transition "Back to work")',
    "to finish: jac comment TEAM-11 --text '@sam Changes requested by Alex Rivera: rename the field'",
  ]);
  const again = await env.jac(['done', 'TEAM-18', '--changes', 'rename the field']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^TEAM-18 is already closed \(Done\); TEAM-11 was not moved back and the hand-back was not posted: move TEAM-11 to In Progress in Jira, then jac comment TEAM-11 --text '@sam Changes requested by Alex Rivera: rename the field'$/m);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Review');
  assert.deepEqual(commentTexts(env, 'TEAM-11'), []);
});

test('decide on a decision decided with another answer: says who decided it and that this answer was not recorded', async () => {
  const env = epicEnv();
  assert.equal((await env.jac(['decide', 'TEAM-14', '--by', 'sam', '--answer', 'Vendor A'])).code, 0);
  const other = await env.jac(['decide', 'TEAM-14', '--by', 'alex', '--answer', 'Vendor B']);
  assert.equal(other.code, 0, other.stderr);
  assert.match(other.stdout, /^TEAM-14 already decided \(Done\) by Sam Okafor, per its Decided by comment; this answer was not recorded$/m);
  assert.doesNotMatch(other.stdout, /jac comment/);
  assert.match((await env.jac(['decide', 'TEAM-14', '--by', 'sam', '--answer', 'Vendor A'])).stdout, /^TEAM-14 already decided \(Done\)$/m);
  assert.deepEqual(commentTexts(env, 'TEAM-14'), ['Decided by Sam Okafor: Vendor A']);
});
