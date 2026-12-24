'use strict';
// done on a need and decide on a decision when the workflow reaches Done only
// from In Review (tests/fixtures/epic-board.json, Task workflow narrowed):
// To Do -> Start -> In Progress -> Request review -> In Review -> Done.
// TEAM-13 (need, To Do, Sam) blocks TEAM-17 (flagged); TEAM-14 and TEAM-20 are
// decisions in To Do; TEAM-12 is a work item (Task, In Progress).
const test = require('node:test');
const assert = require('node:assert/strict');
const { adfToText } = require('../../lib/adf');
const { epicEnv, writes, commentTexts, failOnce, cr, fakeHost } = require('../helpers');
const { pickTransition } = require('../../lib/model/stage');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);
const transitionPosts = (env, key) => writes(env).filter((c) => c.path.endsWith(`/issue/${key}/transitions`));
const statusOf = (env, key) => env.state.issueByKey(key).status;

const START = { id: '11', name: 'Start', to: 'In Progress' };
const REVIEW = { id: '21', name: 'Request review', to: 'In Review' };
const DONE = { id: '31', name: 'Done', to: 'Done' };
const BACK = { id: '23', name: 'Back to work', to: 'In Progress' };
const VERIFY = { id: '24', name: 'Verify', to: 'Verifying' };

// Done only from In Review (and Verifying), for Tasks.
function reviewOnly(seed, extra = {}) {
  seed.workflows.Task = {
    'To Do': [START],
    'In Progress': [REVIEW, VERIFY],
    'In Review': [VERIFY, BACK, DONE],
    Verifying: [BACK, DONE],
    Parked: [START],
    Done: [],
    ...extra,
  };
}

function restrictive({ status, mutate, codeHost } = {}) {
  return epicEnv({
    codeHost,
    mutate: (seed, config) => {
      reviewOnly(seed);
      if (status) for (const [key, s] of Object.entries(status)) issue(seed, key).status = s;
      if (mutate) mutate(seed, config);
    },
  });
}

test('done on a need in To Do goes by way of In Progress and In Review; the resolution rides on the close and the note is posted after it', async () => {
  const env = restrictive();
  const r = await env.jac(['done', 'TEAM-13', '--note', 'Sent the copy']);
  assert.equal(r.code, 0, r.stderr);
  const posts = transitionPosts(env, 'TEAM-13');
  assert.deepEqual(posts.map((p) => p.body.transition.id), ['11', '21', '31']);
  for (const p of posts.slice(0, 2)) {
    assert.equal(p.body.update, undefined);
    assert.equal(p.body.fields, undefined);
  }
  assert.deepEqual(posts[2].body.fields, { resolution: { id: '10000' } });
  assert.equal(posts[2].body.update, undefined);
  // The note is its own request, after the close.
  const own = writes(env).filter((c) => c.path.includes('/issue/TEAM-13/')).map((c) => c.path.replace('/rest/api/3', ''));
  assert.deepEqual(own.slice(-2), ['/issue/TEAM-13/transitions', '/issue/TEAM-13/comment']);
  assert.equal(statusOf(env, 'TEAM-13'), 'Done');
  assert.equal(env.state.issueByKey('TEAM-13').assignee, 'acc-sam');
  assert.match(r.stdout, /^done TEAM-13 \(by way of In Progress, In Review\)$/m);
  // The unblock ping comes once, after the close.
  const order = writes(env).map((c) => c.path.replace('/rest/api/3', ''));
  const lastMove = order.lastIndexOf('/issue/TEAM-13/transitions');
  const pings = order.map((p, i) => [p, i]).filter(([p]) => p === '/issue/TEAM-17/comment');
  assert.equal(pings.length, 1);
  assert.ok(pings[0][1] > lastMove);
  assert.deepEqual(commentTexts(env, 'TEAM-13'), ['Sent the copy']);
});

test('done on a need in In Progress goes by way of In Review; in In Review it is one request as before', async () => {
  const mid = restrictive({ status: { 'TEAM-13': 'In Progress' } });
  const r = await mid.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(transitionPosts(mid, 'TEAM-13').map((p) => p.body.transition.id), ['21', '31']);
  assert.match(r.stdout, /^done TEAM-13 \(by way of In Review\)$/m);

  const last = restrictive({ status: { 'TEAM-13': 'In Review' } });
  const direct = await last.jac(['done', 'TEAM-13']);
  assert.equal(direct.code, 0, direct.stderr);
  assert.deepEqual(transitionPosts(last, 'TEAM-13').map((p) => p.body.transition.id), ['31']);
  assert.match(direct.stdout, /^done TEAM-13$/m);
});

test('a workflow with a direct close keeps one request and no path', async () => {
  const env = epicEnv();
  const r = await env.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(transitionPosts(env, 'TEAM-13').map((p) => p.body.transition.id), ['31']);
  assert.match(r.stdout, /^done TEAM-13$/m);
});

test('decide on a decision in To Do goes by way of review; --wont-do rides on the close and Decided by is posted after it', async () => {
  const env = restrictive();
  const r = await env.jac(['decide', 'TEAM-14', '--by', 'sam', '--answer', 'Not this quarter', '--wont-do']);
  assert.equal(r.code, 0, r.stderr);
  const posts = transitionPosts(env, 'TEAM-14');
  assert.deepEqual(posts.map((p) => p.body.transition.id), ['11', '21', '31']);
  assert.equal(posts[0].body.update, undefined);
  assert.equal(posts[1].body.update, undefined);
  assert.deepEqual(posts[2].body.fields, { resolution: { id: '10001' } });
  assert.deepEqual(commentTexts(env, 'TEAM-14'), ['Decided by Sam Okafor: Not this quarter']);
  assert.match(r.stdout, /^decided TEAM-14 \(Won't Do; by way of In Progress, In Review\)$/m);

  const plain = restrictive({ status: { 'TEAM-20': 'In Progress' } });
  const p = await plain.jac(['decide', 'TEAM-20', '--by', 'sam', '--answer', 'Vendor A']);
  assert.equal(p.code, 0, p.stderr);
  assert.match(p.stdout, /^decided TEAM-20 \(Done; by way of In Review\)$/m);
});

test('the way round: the close lands and the note fails: written names every move and the close, to finish is the jac comment, exit 1', async () => {
  const env = restrictive();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-13/comment'));
  const r = await env.jac(['done', 'TEAM-13', '--note', 'Sent the copy']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: TEAM-13 → In Progress; TEAM-13 → In Review; closed TEAM-13$/m);
  assert.deepEqual(r.stdout.split('\n').filter((l) => l.startsWith('to finish: ')), ["to finish: jac comment TEAM-13 --text 'Sent the copy'"]);
  assert.match(r.stderr, /stopped partway: socket hang up/);
  assert.equal(statusOf(env, 'TEAM-13'), 'Done');
  assert.deepEqual(commentTexts(env, 'TEAM-13'), []);

  // A re-run finds it closed: the missing note is said, never posted.
  const again = await env.jac(['done', 'TEAM-13', '--note', 'Sent the copy']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^TEAM-13 is already closed \(Done\); the note was not posted: jac comment TEAM-13 --text 'Sent the copy'$/m);
  assert.deepEqual(commentTexts(env, 'TEAM-13'), []);
});

test('decide: the close lands and the answer fails: to finish is the jac comment; a re-run says the answer is missing', async () => {
  const env = epicEnv();
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-14/comment'));
  const r = await env.jac(['decide', 'TEAM-14', '--by', 'sam', '--answer', 'Vendor A']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: decided TEAM-14$/m);
  assert.match(r.stdout, /^to finish: jac comment TEAM-14 --text 'Decided by Sam Okafor: Vendor A'$/m);
  assert.equal(env.state.statusByRef(statusOf(env, 'TEAM-14')).category.key, 'done');
  const again = await env.jac(['decide', 'TEAM-14', '--by', 'sam', '--answer', 'Vendor A']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^TEAM-14 already decided \(Done\); the answer was not posted: jac comment TEAM-14 --text 'Decided by Sam Okafor: Vendor A'$/m);
  assert.deepEqual(commentTexts(env, 'TEAM-14'), []);
  // Once posted (by the printed command), the re-run is quiet.
  assert.equal((await env.jac(['comment', 'TEAM-14', '--text', 'Decided by Sam Okafor: Vendor A'])).code, 0);
  assert.match((await env.jac(['decide', 'TEAM-14', '--by', 'sam', '--answer', 'Vendor A'])).stdout, /^TEAM-14 already decided \(Done\)$/m);
});

test('a run that stops partway prints written and to finish, and the same command finishes the job', async () => {
  const env = restrictive();
  let posts = 0;
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-13/transitions') && (posts += 1) === 2);
  const r = await env.jac(['done', 'TEAM-13', '--note', 'Sent it']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: TEAM-13 → In Progress$/m);
  assert.match(r.stdout, /^to finish: jac done TEAM-13 --note 'Sent it'$/m);
  assert.match(r.stderr, /stopped partway/);
  assert.equal(statusOf(env, 'TEAM-13'), 'In Progress');
  assert.deepEqual(commentTexts(env, 'TEAM-13'), []);

  const again = await env.jac(['done', 'TEAM-13', '--note', 'Sent it']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^done TEAM-13 \(by way of In Review\)$/m);
  assert.equal(statusOf(env, 'TEAM-13'), 'Done');
  assert.deepEqual(commentTexts(env, 'TEAM-13'), ['Sent it']);
});

test('a decide that stops partway names the decide command to re-run', async () => {
  const env = restrictive();
  let posts = 0;
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-14/transitions') && (posts += 1) === 3);
  const r = await env.jac(['decide', 'TEAM-14', '--by', 'sam', '--answer', 'Option B']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: TEAM-14 → In Progress; TEAM-14 → In Review$/m);
  assert.match(r.stdout, /^to finish: jac decide TEAM-14 --by sam --answer 'Option B'$/m);
  assert.deepEqual(commentTexts(env, 'TEAM-14'), []);
});

test('no path to Done before any write: refused with the status, what is available and what to fix', async () => {
  const env = restrictive({
    mutate: (seed) => { reviewOnly(seed, { 'To Do': [{ id: '51', name: 'Park', to: 'Parked' }] }); },
  });
  const r = await env.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"close" is not available on TEAM-13 from To Do \(available: Park -> Parked\), and no configured move leads on/);
  assert.match(r.stderr, /hint: .*actions\.work\.submit-review.*actions\.work\.start.*move it in Jira/);
  assert.deepEqual(writes(env), []);
});

test('a work item that cannot close from its status is refused with a hint, never passed through review', async () => {
  const env = restrictive();
  const r = await env.jac(['done', 'TEAM-12']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"close" is not available on TEAM-12/);
  assert.match(r.stderr, /hint: the workflow has no transition from In Progress to Done; hand it to review with jac link TEAM-12 --hand-to <person>, or move it in Jira/);
  assert.deepEqual(writes(env), []);
});

test('unset actions, a missing resolution and a validator fail as before, before any write', async () => {
  const unset = restrictive({ mutate: (seed, config) => { delete config.actions.work.close; } });
  const a = await unset.jac(['done', 'TEAM-13']);
  assert.equal(a.code, 1);
  assert.match(a.stderr, /actions\.work\.close is not set/);
  assert.deepEqual(writes(unset), []);

  const validator = restrictive({ mutate: (seed) => { seed.validators = { 11: 'Only the reporter may start this.' }; } });
  const b = await validator.jac(['done', 'TEAM-13']);
  assert.equal(b.code, 1);
  assert.match(b.stderr, /Jira refused "Start" on TEAM-13: Only the reporter may start this\. Nothing else was written\./);
  assert.equal(statusOf(validator, 'TEAM-13'), 'To Do');
});

test('a dry run shows the first move, says the next depend on the workflow, and writes nothing', async () => {
  const env = restrictive();
  const r = await env.jac(['done', 'TEAM-13', '--note', 'x', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-13\/transitions/);
  assert.match(r.stdout, /"id": "11"/);
  assert.doesNotMatch(r.stdout, /"id": "21"|"id": "31"/);
  assert.match(r.stdout, /TEAM-13 cannot close from To Do: first to In Progress; the moves after that depend on the workflow \(read again after each move\)/);
  assert.match(r.stdout, /dry run: nothing was written/);
  assert.deepEqual(writes(env), []);
  assert.equal(statusOf(env, 'TEAM-13'), 'To Do');
});

test('the stale-copy guard refuses the first move and lets --allow-stale through every move', async () => {
  const stale = restrictive({ mutate: (seed, config) => { config.tool = { minVersion: '99.0.0' }; } });
  const r = await stale.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 3);
  assert.deepEqual(writes(stale), []);
  const allowed = await stale.jac(['done', 'TEAM-13', '--allow-stale']);
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.equal(statusOf(stale, 'TEAM-13'), 'Done');
});

test('a need left In Review by a partial run: next and sync-reviews --apply write nothing; next says it waits in review', async () => {
  const env = restrictive();
  let posts = 0;
  failOnce(env, (method, p) => method === 'POST' && p.endsWith('/issue/TEAM-13/transitions') && (posts += 1) === 3);
  assert.equal((await env.jac(['done', 'TEAM-13'])).code, 1);
  assert.equal(statusOf(env, 'TEAM-13'), 'In Review');
  const before = writes(env).length;
  const next = await env.jac(['next', '--for', 'sam']);
  assert.match(next.stdout, /TEAM-13 Need Logo files — Sam Okafor · waiting: in review/);
  const sync = await env.jac(['sync-reviews', '--apply']);
  assert.equal(sync.code, 0, sync.stderr);
  assert.equal(writes(env).length, before);
});


// ---- the way round never goes backwards, loops or guesses ----------------

const PARK = { id: '51', name: 'Park', to: 'Parked' };
const getTransitionCalls = (env, key) => env.calls.filter((c) => c.method === 'GET' && c.path.endsWith(`/issue/${key}/transitions`));
// Runs `after(env)` once, right after the first transition POST on `key` succeeds.
function afterFirstMove(env, key, after) {
  const inner = env.deps.transport;
  let done = false;
  env.deps.transport = {
    request: async (method, p, opts) => {
      const result = await inner.request(method, p, opts);
      if (!done && method === 'POST' && p.endsWith(`/issue/${key}/transitions`)) { done = true; after(env); }
      return result;
    },
  };
}

test('a dead end after a move says where the issue is now and that it must be moved in Jira; no re-run as to finish', async () => {
  const env = restrictive({ mutate: (seed) => { reviewOnly(seed, { 'In Progress': [PARK] }); } });
  const r = await env.jac(['done', 'TEAM-13', '--note', 'Sent']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: TEAM-13 → In Progress$/m);
  assert.match(r.stdout, /^TEAM-13 is now In Progress: no configured move leads on to Done; move it to Done in Jira, then post the note: jac comment TEAM-13 --text Sent$/m);
  assert.doesNotMatch(r.stdout, /to finish: jac done/);
  assert.deepEqual(transitionPosts(env, 'TEAM-13').map((p) => p.body.transition.id), ['11']);
  assert.deepEqual(commentTexts(env, 'TEAM-13'), []);
});

test('the status reported on a stop is read from Jira, not the move jac made', async () => {
  const env = restrictive();
  afterFirstMove(env, 'TEAM-13', (e) => { e.state.issueByKey('TEAM-13').status = 'Parked'; });
  const r = await env.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^TEAM-13 is now Parked: no configured move leads on to Done; move it to Done in Jira$/m);
  // Start would lead back to In Progress, already passed through: never taken.
  assert.deepEqual(transitionPosts(env, 'TEAM-13').map((p) => p.body.transition.id), ['11']);
});

test('never a move to the current status, never start once in review: refused with nothing written', async () => {
  // In Review offers Request review (to itself) and Back to work, no Done.
  const loop = restrictive({
    status: { 'TEAM-13': 'In Review' },
    mutate: (seed) => { reviewOnly(seed, { 'In Review': [REVIEW, VERIFY, BACK], Verifying: [BACK] }); },
  });
  const a = await loop.jac(['done', 'TEAM-13']);
  assert.equal(a.code, 1);
  assert.match(a.stderr, /"close" is not available on TEAM-13 from In Review .*no configured move leads on/);
  assert.deepEqual(writes(loop), []);
  // Done only from Verifying: going back to In Progress is never a way round.
  const back = restrictive({ status: { 'TEAM-13': 'In Review' }, mutate: (seed) => { reviewOnly(seed, { 'In Review': [VERIFY, BACK] }); } });
  const b = await back.jac(['done', 'TEAM-13']);
  assert.equal(b.code, 1);
  assert.deepEqual(writes(back), []);
});

test('a close hidden by a workflow condition fails as before, never goes round; a direct close reads transitions once', async () => {
  const env = restrictive({ mutate: (seed) => { reviewOnly(seed, { 'To Do': [START, { ...DONE, hidden: true }] }); } });
  const r = await env.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"close" is not available on TEAM-13 \(available: Start -> In Progress\)/);
  assert.match(r.stderr, /hint: .*condition/);
  assert.deepEqual(writes(env), []);
  assert.ok(getTransitionCalls(env, 'TEAM-13').some((c) => String(c.query.includeUnavailableTransitions) === 'true'));

  const direct = epicEnv();
  assert.equal((await direct.jac(['done', 'TEAM-13'])).code, 0);
  assert.equal(getTransitionCalls(direct, 'TEAM-13').length, 1);
  assert.ok(getTransitionCalls(direct, 'TEAM-13').every((c) => c.query.includeUnavailableTransitions === undefined));
});

test('an unavailable transition is never picked', () => {
  assert.equal(pickTransition([{ id: '31', to: { id: '10103' }, isAvailable: false }], '10103'), null);
  assert.equal(pickTransition([{ id: '31', to: { id: '10103' } }], '10103').id, '31');
});

test('the way round is refused before any write when the resolution it would send is not configured', async () => {
  const a = restrictive({ mutate: (seed, config) => { delete config.resolutions.done; } });
  const r = await a.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /resolutions\.done is not set/);
  assert.match(r.stderr, /hint: .*jac workflow discover --write/);
  assert.deepEqual(writes(a), []);
  const b = restrictive({ mutate: (seed, config) => { delete config.resolutions.wontDo; } });
  const w = await b.jac(['decide', 'TEAM-14', '--by', 'sam', '--answer', 'No', '--wont-do']);
  assert.equal(w.code, 1);
  assert.match(w.stderr, /resolutions\.wontDo is not set/);
  assert.deepEqual(writes(b), []);
});

test('a Jira refusal on a later move is explained, after the written record', async () => {
  const env = restrictive({ mutate: (seed) => { seed.validators = { 21: 'Reviews need a reviewer.' }; } });
  const r = await env.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: TEAM-13 → In Progress$/m);
  assert.match(r.stdout, /^TEAM-13 is now In Progress$/m);
  assert.match(r.stdout, /^to finish: jac done TEAM-13$/m);
  assert.match(r.stderr, /stopped partway: Jira refused "Request review" on TEAM-13: Reviews need a reviewer\./);
  assert.doesNotMatch(r.stderr, /Nothing else was written/);
});

test('steps closed by --force are in the written record when the first move is refused', async () => {
  const env = restrictive({
    mutate: (seed) => {
      seed.validators = { 11: 'Only the reporter may start this.' };
      seed.issues.push({ key: 'TEAM-90', type: 'Sub-task', summary: 'Crop the logo', status: 'To Do', parent: 'TEAM-13', labels: [], reporter: 'acc-alex', assignee: 'acc-sam' });
    },
  });
  const r = await env.jac(['done', 'TEAM-13', '--force', '--allow-stale', '--allow-outside']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^written: closed step TEAM-90$/m);
  assert.match(r.stdout, /^to finish: jac done TEAM-13 --force --allow-stale --allow-outside$/m);
  assert.match(r.stderr, /Jira refused "Start" on TEAM-13: Only the reporter may start this\./);
  assert.doesNotMatch(r.stderr, /Nothing else was written/);
});

test('a need named by an open pull request does not go round: refused, pointing at link --hand-to', async () => {
  const open = restrictive({ codeHost: fakeHost([cr({ id: 44, title: 'TEAM-13 logo files' })]) });
  const r = await open.jac(['done', 'TEAM-13']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /TEAM-13 is named by the open PR #44/);
  assert.match(r.stderr, /hint: .*jac link TEAM-13 --hand-to <person>/);
  assert.deepEqual(writes(open), []);
  // A draft does not count; in review the close is direct and the host is not asked.
  const draft = restrictive({ codeHost: fakeHost([cr({ id: 44, title: 'TEAM-13 logo files', draft: true })]) });
  assert.equal((await draft.jac(['done', 'TEAM-13'])).code, 0);
  const review = restrictive({ status: { 'TEAM-13': 'In Review' }, codeHost: fakeHost([cr({ id: 44, title: 'TEAM-13 logo files' })]) });
  assert.equal((await review.jac(['done', 'TEAM-13'])).code, 0);
  // An unreadable code host: one warning, then the way round.
  const down = restrictive({ codeHost: fakeHost([], { unavailable: 'gh is not installed' }) });
  const d = await down.jac(['done', 'TEAM-13']);
  assert.equal(d.code, 0, d.stderr);
  assert.equal(d.stderr.match(/^warning: /gm).length, 1);
  assert.match(d.stderr, /could not check for open pull requests naming TEAM-13: gh is not installed/);
});

test('closed by someone else on the way: already closed, exit 0, and the note to post', async () => {
  const env = restrictive();
  afterFirstMove(env, 'TEAM-13', (e) => { const rec = e.state.issueByKey('TEAM-13'); rec.status = 'Done'; rec.resolution = { id: '10000', name: 'Done' }; });
  const r = await env.jac(['done', 'TEAM-13', '--note', 'Sent']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^TEAM-13 is already closed \(Done\); the note was not posted: jac comment TEAM-13 --text Sent$/m);
  assert.deepEqual(commentTexts(env, 'TEAM-13'), []);
});

test('a close that timed out but went through is reported decided, not as a stop, with the answer to post', async () => {
  const env = restrictive();
  const inner = env.deps.transport;
  let n = 0;
  env.deps.transport = {
    request: async (method, p, opts) => {
      if (method === 'POST' && p.endsWith('/issue/TEAM-14/transitions') && (n += 1) === 3) {
        await inner.request(method, p, opts);
        const err = new Error('timed out');
        err.outcomeUnknown = true;
        throw err;
      }
      return inner.request(method, p, opts);
    },
  };
  const r = await env.jac(['decide', 'TEAM-14', '--by', 'sam', '--answer', "it's B", '--wont-do']);
  assert.equal(r.code, 0, r.stderr);
  // The answer is its own request after the close, so a close whose answer
  // timed out left it unposted: said, with the command, never posted by jac.
  const said = r.stdout.split('\n').find((l) => l.startsWith('TEAM-14 already decided'));
  assert.equal(said, `TEAM-14 already decided (Won't Do); the answer was not posted: jac comment TEAM-14 --text 'Decided by Sam Okafor: it'\\''s B'`);
  assert.doesNotMatch(r.stdout, /to finish/);
  assert.deepEqual(commentTexts(env, 'TEAM-14'), []);
});
