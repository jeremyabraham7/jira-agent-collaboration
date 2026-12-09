'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { stageOf, pickTransition, resolveAction, explainRefusal } = require('../../lib/model/stage');
const { JacError, JiraError } = require('../../lib/errors');
const { createFakeJira } = require('../../lib/transport/fake');
const { createJira } = require('../../lib/jira/api');
const { epicConfig, loadFixture } = require('../helpers');

function make(mutate) {
  const seed = loadFixture('epic-board');
  if (mutate) mutate(seed);
  const fake = createFakeJira(seed);
  return { ...fake, jira: createJira(fake.transport, epicConfig()) };
}
const writesOf = (calls) => calls.filter((c) => c.method !== 'GET' && !c.path.endsWith('/search/jql'));
const statusOf = async (jira, key) => (await jira.getIssue(key, { fields: ['status'] })).fields.status.id;

test('stageOf uses the status id map, then the category', () => {
  assert.equal(stageOf({ statusId: '10102', statusCategory: 'indeterminate' }, epicConfig()), 'in-review');
  assert.equal(stageOf({ statusId: '10199', statusCategory: 'indeterminate' }, epicConfig()), 'developing');
  assert.equal(stageOf({ statusId: '10199', statusCategory: 'new' }, epicConfig()), 'backlog');
});

test('stageOf never throws on a status the config does not know', () => {
  const c = epicConfig();
  assert.equal(stageOf({ statusId: '10199', statusCategory: 'done' }, c), 'done');
  assert.equal(stageOf({ statusId: '10199', statusCategory: { key: 'indeterminate' } }, c), 'developing');
  assert.equal(stageOf({ statusId: 10102, statusCategory: 'indeterminate' }, c), 'in-review');
  assert.equal(stageOf({ statusId: '10199' }, c), 'backlog');
  assert.equal(stageOf({}, {}), 'backlog');
  // A mapped status whose stage is null takes its category's stage.
  const unstaged = epicConfig({ statuses: { 10104: { name: 'Verifying', category: 'indeterminate', stage: null } } });
  assert.equal(stageOf({ statusId: '10104', statusCategory: 'indeterminate' }, unstaged), 'developing');
});

test('pickTransition matches the target status id as a string', () => {
  const list = [
    { id: '21', name: 'Request review', to: { id: '10102', name: 'In Review' } },
    { id: '31', name: 'Done', to: { id: 10103, name: 'Done' } },
  ];
  assert.equal(pickTransition(list, '10103').id, '31');
  assert.equal(pickTransition(list, 10102).id, '21');
  assert.equal(pickTransition(list, 'In Review'), null);
  assert.equal(pickTransition(list, null), null);
  assert.equal(pickTransition(null, '10102'), null);
});

test('resolveAction adds the resolution when the close screen has it', async () => {
  const { jira, calls } = make();
  const r = await resolveAction(jira, 'TEAM-10', 'work', 'close', epicConfig());
  assert.equal(r.transition.to.id, '10103');
  assert.deepEqual(r.fields, { resolution: { id: epicConfig().resolutions.done } });
  assert.equal(r.error, null);
  assert.equal(calls[0].query.expand, 'transitions.fields');
  assert.equal(writesOf(calls).length, 0);
});

test('resolveAction sends Won\'t Do for wontDo, and no resolution when the screen has none', async () => {
  const { jira } = make();
  const wont = await resolveAction(jira, 'TEAM-14', 'work', 'close', epicConfig(), { wontDo: true });
  assert.deepEqual(wont.fields, { resolution: { id: '10001' } });
  const step = await resolveAction(jira, 'TEAM-19', 'step', 'close', epicConfig());
  assert.equal(step.transition.id, '41');
  assert.deepEqual(step.fields, {});
  const start = await resolveAction(jira, 'TEAM-15', 'work', 'start', epicConfig());
  assert.equal(start.transition.id, '11');
  assert.deepEqual(start.fields, {});
});

test('resolveAction reports an unset resolution instead of sending a doomed transition', async () => {
  const { jira, calls } = make();
  const r = await resolveAction(jira, 'TEAM-10', 'work', 'close', epicConfig({ resolutions: { done: null, wontDo: null } }));
  assert.equal(r.transition, null); assert.match(r.error, /resolutions\.done/);
  assert.match(r.error, /"Done"/); assert.match(r.error, /TEAM-10/);
  const w = await resolveAction(jira, 'TEAM-14', 'work', 'close', epicConfig({ resolutions: { done: '10000', wontDo: null } }), { wontDo: true });
  assert.equal(w.transition, null); assert.match(w.error, /resolutions\.wontDo/);
  assert.equal(writesOf(calls).length, 0);
});

test('resolveAction reports an unset action', async () => {
  const { jira, calls } = make();
  const c = epicConfig({ actions: { work: { close: null }, step: {} } });
  const r = await resolveAction(jira, 'TEAM-10', 'work', 'close', c);
  assert.equal(r.transition, null);
  assert.equal(r.error, 'actions.work.close is not set in .jira-agent.json');
  assert.equal(calls.length, 0);
});

test('resolveAction names the action and the available transitions when none matches', async () => {
  const { jira, calls } = make();
  // To Do has no "Request review" transition.
  const r = await resolveAction(jira, 'TEAM-15', 'work', 'submit-review', epicConfig());
  assert.equal(r.transition, null);
  assert.deepEqual(r.fields, {});
  assert.equal(r.error, '"submit-review" is not available on TEAM-15 (available: Start -> In Progress, Done -> Done)');
  // Done has no transitions at all.
  const done = await resolveAction(jira, 'TEAM-16', 'work', 'close', epicConfig());
  assert.equal(done.error, '"close" is not available on TEAM-16 (available: none)');
  assert.equal(writesOf(calls).length, 0);
});

test('a close hidden by a workflow condition is reported before any write', async () => {
  // A condition removes the transition from the list Jira returns.
  const { jira, calls } = make((seed) => {
    seed.workflows.Story['In Progress'] = seed.workflows.Story['In Progress'].filter((t) => t.id !== '31');
  });
  const r = await resolveAction(jira, 'TEAM-10', 'work', 'close', epicConfig());
  assert.equal(r.transition, null);
  assert.equal(r.error, '"close" is not available on TEAM-10 (available: Request review -> In Review, Verify -> Verifying)');
  assert.equal(writesOf(calls).length, 0);
});

test('doTransition sends fields and the comment in one request', async () => {
  const { jira, calls } = make();
  const r = await resolveAction(jira, 'TEAM-10', 'work', 'close', epicConfig());
  await jira.doTransition('TEAM-10', r.transition.id, { commentMd: 'Shipped.', fields: r.fields });
  const posts = writesOf(calls);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].method, 'POST');
  assert.equal(posts[0].path, '/rest/api/3/issue/TEAM-10/transitions');
  assert.deepEqual(posts[0].body.transition, { id: '31' });
  assert.deepEqual(posts[0].body.fields, { resolution: { id: '10000' } });
  assert.equal(posts[0].body.update.comment[0].add.body.type, 'doc');
  assert.equal(await statusOf(jira, 'TEAM-10'), '10103');
});

test('Jira refusing a close for a validator writes nothing else and names the transition and the issue', async () => {
  const { jira, calls, state } = make();
  state.validators['31'] = 'All checklist items must be complete.';
  const r = await resolveAction(jira, 'TEAM-12', 'work', 'close', epicConfig());
  let refusal;
  try {
    await jira.doTransition('TEAM-12', r.transition.id, { commentMd: 'Shipped.', fields: r.fields });
  } catch (err) {
    refusal = explainRefusal(err, { key: 'TEAM-12', transition: r.transition });
  }
  assert.ok(refusal instanceof JacError);
  assert.equal(refusal.message, 'Jira refused "Done" on TEAM-12: All checklist items must be complete. Nothing else was written.');
  assert.equal(writesOf(calls).length, 1);
  assert.equal(await statusOf(jira, 'TEAM-12'), '10101');
  assert.equal((await jira.listComments('TEAM-12')).length, 0);
});

test('Jira refusing a close for a missing resolution names resolutions.done', async () => {
  const { jira } = make();
  const r = await resolveAction(jira, 'TEAM-10', 'work', 'close', epicConfig());
  let refusal;
  try {
    await jira.doTransition('TEAM-10', r.transition.id, { commentMd: 'Shipped.' });
  } catch (err) {
    refusal = explainRefusal(err, { key: 'TEAM-10', transition: r.transition });
  }
  assert.ok(refusal instanceof JacError);
  assert.match(refusal.message, /^Jira refused "Done" on TEAM-10: resolution: Resolution is required\. Nothing else was written\.$/);
  assert.match(refusal.hint, /resolutions\.done/);
  assert.equal(await statusOf(jira, 'TEAM-10'), '10101');
  assert.equal((await jira.listComments('TEAM-10')).length, 0);
});

test('explainRefusal names the transition, the issue and Jira\'s messages', () => {
  const e = explainRefusal(new JiraError(400, 'All checklist items must be complete.'), { key: 'TEAM-12', transition: { name: 'Done' } });
  assert.equal(e.message, 'Jira refused "Done" on TEAM-12: All checklist items must be complete. Nothing else was written.');
  assert.ok(e instanceof JacError);
  const bare = explainRefusal(new JiraError(400, 'Not allowed'), { key: 'TEAM-12', transition: { name: 'Done' } });
  assert.equal(bare.message, 'Jira refused "Done" on TEAM-12: Not allowed. Nothing else was written.');
});

test('explainRefusal returns an error that is not a Jira refusal unchanged', () => {
  const net = new Error('socket hang up');
  assert.equal(explainRefusal(net, { key: 'TEAM-12', transition: { name: 'Done' } }), net);
  const auth = new JiraError(401, 'authentication failed');
  assert.equal(explainRefusal(auth, { key: 'TEAM-12', transition: { name: 'Done' } }), auth);
});
