'use strict';
// link on the Epic board (tests/fixtures/epic-board.json): TEAM-10 (Story, In
// Progress, Sam) under TEAM-1; TEAM-11 (Story, In Review, Sam) has the open
// Verify step TEAM-18 (Jo, due 2026-11-24); TEAM-13 (Task, To Do) has no
// review transition. The caller is Alex (acc-alex). The code host is the fake
// for example/app on github.com unless a test says otherwise. Code review is no
// Jira issue (spec section 5): link moves the item and posts one mention; a
// Verify step (or, in verify.mode "status", the Verifying status and the
// reviewer field) carries verification. jac never writes to the code host.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  epicEnv, cr, fakeHost, writes, commentTexts, descriptionText, stepsOf, failOnce,
} = require('../helpers');
const { createContext } = require('../../lib/cli/context');
const { rereadLines, readThroughFrom } = require('../../lib/reread');

const PR41 = cr({ id: 41, title: 'TEAM-10 build the form', sourceBranch: 'feat/team-10-form' });
const URL41 = 'https://github.com/example/app/pull/41';
const githubEnv = (opts = {}) => epicEnv({ codeHost: fakeHost([PR41]), ...opts });
const isVerify = (step) => step.labels.includes('jac-verify');
const remoteLinks = (env, key) => env.state.issueByKey(key).remoteLinks;
const issue = (seed, key) => seed.issues.find((i) => i.key === key);
const toFinish = (stdout) => stdout.split('\n').filter((l) => l.startsWith('to finish: ')).map((l) => l.slice('to finish: '.length));
// The argv a POSIX shell makes of a printed `jac ...` line: words split on
// spaces; inside a word, '...' is literal and \x is x (so 'a'\''b' is a'b).
function argvOf(line) {
  const words = [];
  let word = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === ' ') {
      if (word !== null) words.push(word);
      word = null;
    } else if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      assert.ok(end > i, `unterminated quote in ${line}`);
      word = (word || '') + line.slice(i + 1, end);
      i = end;
    } else if (ch === '\\') {
      word = (word || '') + line[i + 1];
      i += 1;
    } else {
      word = (word || '') + ch;
    }
  }
  if (word !== null) words.push(word);
  assert.equal(words.shift(), 'jac');
  return words;
}
// verify.mode "status": Verifying plus the reviewer user picker, which the
// Story screen must show for jac to set it.
const statusMode = (seed, config) => {
  config.verify = { mode: 'status' };
  config.fields.reviewer = 'customfield_10030';
  seed.createmetaFields.Story.push('customfield_10030');
};

test('link refuses when the title lacks the uppercase key and writes nothing', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 41, title: 'build the form', sourceBranch: 'feat/team-10-form' })]) });
  const r = await env.jac(['link', 'TEAM-10', '41']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /title must contain TEAM-10, e\.g\. "TEAM-10 build the form"/);
  assert.equal(writes(env).length, 0);
  // A lower-case key does not count either.
  const lower = epicEnv({ codeHost: fakeHost([cr({ id: 41, title: 'team-10 build the form' })]) });
  const r2 = await lower.jac(['link', 'TEAM-10', '41']);
  assert.equal(r2.code, 1);
  assert.match(r2.stderr, /title must contain TEAM-10/);
  assert.equal(writes(lower).length, 0);
});

test('plain link writes one remote link keyed by the url, no comment, and is repeatable', async () => {
  const env = githubEnv();
  const r = await env.jac(['link', 'TEAM-10', '41']);
  assert.equal(r.code, 0, r.stderr);
  await env.jac(['link', 'TEAM-10', '41']);
  const links = remoteLinks(env, 'TEAM-10');
  assert.equal(links.length, 1);
  assert.equal(links[0].globalId, URL41);
  assert.equal(links[0].relationship, 'change request');
  assert.deepEqual(links[0].object, { url: URL41, title: 'PR #41: TEAM-10 build the form' });
  assert.deepEqual(links[0].application, { name: 'GitHub' });
  assert.deepEqual(commentTexts(env, 'TEAM-10'), []);
  assert.match(r.stdout, /^linked PR #41 to TEAM-10$/m);
  // The three lanes, each with its exact command.
  assert.match(r.stdout, /merge, no notice: .*jac done TEAM-10/);
  assert.match(r.stdout, /merge and notify: jac link TEAM-10 'example\/app#41' --notify <person> --note '<what changed>'/);
  assert.match(r.stdout, /hold: +jac link TEAM-10 'example\/app#41' --hold '<why the merge must wait>'/);
  assert.match(r.stdout, /^Comments since your last read:$/m);
  assert.equal(stepsOf(env, 'TEAM-10').filter(isVerify).length, 0);
});

test('the remote link is matched case-insensitively and keeps the URL as the host reports it', async () => {
  const mixed = cr({ id: 41, project: 'Example/App', title: 'TEAM-10 build the form' });
  const env = epicEnv({
    codeHost: fakeHost([mixed], { project: 'Example/App' }),
    mutate: (seed) => {
      issue(seed, 'TEAM-10').remoteLinks = [{ globalId: URL41, relationship: 'change request', object: { url: URL41, title: 'old' } }];
    },
  });
  const r = await env.jac(['link', 'TEAM-10', 'Example/App#41']);
  assert.equal(r.code, 0, r.stderr);
  const links = remoteLinks(env, 'TEAM-10');
  assert.equal(links.length, 1);
  assert.equal(links[0].object.url, 'https://github.com/Example/App/pull/41');
  assert.equal(links[0].globalId, URL41);
});

test('with devPanel true a plain link writes nothing', async () => {
  const env = githubEnv({ mutate: (seed, config) => { config.codeHost.devPanel = true; } });
  const r = await env.jac(['link', 'TEAM-10', '41']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.match(r.stdout, /development panel/);
  assert.match(r.stdout, /merge and notify:/);
});

test('link with no ref uses the open change request of the current branch; two candidates is an error', async () => {
  const env = githubEnv({ branch: 'feat/team-10-form' });
  const r = await env.jac(['link', 'TEAM-10']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(remoteLinks(env, 'TEAM-10')[0].globalId, URL41);

  const two = epicEnv({
    branch: 'feat/team-10-form',
    codeHost: fakeHost([PR41, cr({ id: 42, title: 'TEAM-10 second try', sourceBranch: 'feat/team-10-form' })]),
  });
  const r2 = await two.jac(['link', 'TEAM-10']);
  assert.equal(r2.code, 1);
  assert.match(r2.stderr, /2 open pull requests for branch feat\/team-10-form: PR #41, PR #42/);
  assert.equal(writes(two).length, 0);

  const none = githubEnv({ branch: 'feat/other' });
  const r3 = await none.jac(['link', 'TEAM-10']);
  assert.equal(r3.code, 1);
  assert.match(r3.stderr, /no open pull request for branch feat\/other/);
  assert.match(r3.stderr, /hint: name one: jac link TEAM-10 <ref>/);
  assert.equal(writes(none).length, 0);
});

test('a change request naming the item and another key links the given item and warns naming the other', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 41, title: 'TEAM-10 and TEAM-12 together', sourceBranch: 'feat/team-10' })]) });
  const r = await env.jac(['link', 'TEAM-10', '41']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(remoteLinks(env, 'TEAM-10').length, 1);
  assert.equal(remoteLinks(env, 'TEAM-12').length, 0);
  assert.match(r.stderr, /warning: PR #41 also names TEAM-12; linked to TEAM-10 only/);
});

test('link warns, without refusing, when the branch lacks the key (any case on GitHub)', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 41, title: 'TEAM-10 build the form', sourceBranch: 'feat/form' })]) });
  const r = await env.jac(['link', 'TEAM-10', '41']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /warning: branch feat\/form does not contain TEAM-10/);
  assert.equal(remoteLinks(env, 'TEAM-10').length, 1);
  const lower = githubEnv();
  const r2 = await lower.jac(['link', 'TEAM-10', '41']); // feat/team-10-form
  assert.doesNotMatch(r2.stderr, /does not contain/);
});

test('--hand-to moves the item to In Review, posts one mention, and prints the request-review command when the reviewer is not requested', async () => {
  const env = githubEnv();
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Review');
  assert.equal(env.state.issueByKey('TEAM-10').assignee, 'acc-sam');
  assert.deepEqual(commentTexts(env, 'TEAM-10'), [`@Jo Lindqvist please review PR #41 (https://github.com/example/app/pull/41): TEAM-10 build the form (${URL41})`]);
  assert.match(r.stdout, /gh pr edit 41 --repo example\/app --add-reviewer jo-l/);
  assert.equal(stepsOf(env, 'TEAM-10').filter(isVerify).length, 0);
  // The transition is the first write and carries no comment; then the remote
  // link (devPanel false); then the hand-off comment as its own request.
  assert.equal(remoteLinks(env, 'TEAM-10').length, 1);
  const order = writes(env).map((c) => `${c.method} ${c.path.replace('/rest/api/3', '')}`);
  assert.deepEqual(order, ['POST /issue/TEAM-10/transitions', 'POST /issue/TEAM-10/remotelink', 'POST /issue/TEAM-10/comment']);
  assert.deepEqual(writes(env)[0].body, { transition: { id: '21' } });
  // The mention renders in the separately posted comment as before.
  const posted = writes(env)[2].body.body;
  assert.deepEqual(posted.content[0].content[0], { type: 'mention', attrs: { id: 'acc-jo', text: '@Jo Lindqvist' } });
  assert.match(r.stdout, /^TEAM-10 → In Review$/m);
  assert.match(r.stdout, /^asked Jo Lindqvist on TEAM-10$/m);
  assert.doesNotMatch(r.stdout, /merge and notify:/);
});

test('--hand-to: the move lands and the comment fails: written names the move, to finish is the jac comment; a re-run posts it once', async () => {
  const env = githubEnv();
  failOnce(env, (method, path) => method === 'POST' && path.endsWith('/issue/TEAM-10/comment'));
  const broken = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(broken.code, 1);
  assert.match(broken.stdout, /^written: TEAM-10 → In Review; linked PR #41 to TEAM-10$/m);
  const text = `@jo please review PR #41: TEAM-10 build the form (${URL41})`;
  assert.deepEqual(toFinish(broken.stdout), [`jac comment TEAM-10 --text '${text}'`]);
  assert.deepEqual(argvOf(toFinish(broken.stdout)[0]), ['comment', 'TEAM-10', '--text', text]);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Review');
  assert.deepEqual(commentTexts(env, 'TEAM-10'), []);

  // The same link again: the item is in review, so the comment alone, once.
  const again = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^asked Jo Lindqvist on TEAM-10$/m);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), [`@Jo Lindqvist please review PR #41 (${URL41}): TEAM-10 build the form (${URL41})`]);
  // And once more: nothing.
  const third = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(third.code, 0, third.stderr);
  assert.match(third.stdout, /already handed to Jo Lindqvist/);
  assert.equal(commentTexts(env, 'TEAM-10').length, 1);
  assert.equal(writes(env).filter((c) => c.path.endsWith('/transitions')).length, 1);
});

test('--hand-to: posting the printed jac comment and then re-running link posts nothing more', async () => {
  const env = githubEnv();
  failOnce(env, (method, path) => method === 'POST' && path.endsWith('/issue/TEAM-10/comment'));
  const broken = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(broken.code, 1);
  assert.equal((await env.jac(argvOf(toFinish(broken.stdout)[0]))).code, 0);
  const again = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /already handed to Jo Lindqvist/);
  assert.equal(commentTexts(env, 'TEAM-10').length, 1);
});

test('--hand-to with a hold: a failed hand-off comment with writes after it says the re-run, which posts it once', async () => {
  const env = githubEnv();
  failOnce(env, (method, path) => method === 'POST' && path.endsWith('/issue/TEAM-10/comment'));
  const broken = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--hold', 'wait for the copy']);
  assert.equal(broken.code, 1);
  assert.deepEqual(toFinish(broken.stdout), ["jac link TEAM-10 'example/app#41' --hand-to jo --hold 'wait for the copy'"]);
  const again = await env.jac(argvOf(toFinish(broken.stdout)[0]));
  assert.equal(again.code, 0, again.stderr);
  const handOffs = commentTexts(env, 'TEAM-10').filter((t) => t.includes('please review'));
  assert.equal(handOffs.length, 1);
});

test('--hand-to --dry-run lists both writes: the move, then the comment', async () => {
  const env = githubEnv();
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  const move = r.stdout.indexOf('DRY RUN POST /rest/api/3/issue/TEAM-10/transitions');
  const comment = r.stdout.indexOf('DRY RUN POST /rest/api/3/issue/TEAM-10/comment');
  assert.ok(move >= 0 && comment > move, r.stdout);
  assert.doesNotMatch(r.stdout, /"update"/);
  assert.equal(writes(env).length, 0);
});

test('--hand-to says so when the reviewer is already requested on the code host', async () => {
  const requested = cr({ id: 41, title: 'TEAM-10 build the form', reviewers: [{ login: 'jo-l', state: 'requested' }] });
  const env = epicEnv({ codeHost: fakeHost([requested]) });
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Jo Lindqvist is a reviewer on PR #41/);
  assert.doesNotMatch(r.stdout, /gh pr edit/);
});

test('--hand-to twice posts one comment', async () => {
  const env = githubEnv();
  assert.equal((await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo'])).code, 0);
  const second = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(commentTexts(env, 'TEAM-10').length, 1);
  assert.match(second.stdout, /already handed to Jo Lindqvist/);
  // In review already: no second transition.
  assert.equal(writes(env).filter((c) => c.path.endsWith('/transitions')).length, 1);
});

test('--hand-to refuses a draft', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 41, title: 'TEAM-10 build the form', draft: true })]) });
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /PR #41 is a draft/);
  assert.equal(writes(env).length, 0);
});

test('--hand-to writes nothing when the review transition is unavailable', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 43, title: 'TEAM-13 logo files' })]) });
  const r = await env.jac(['link', 'TEAM-13', '43', '--hand-to', 'jo']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /"submit-review" is not available on TEAM-13/);
  assert.equal(writes(env).length, 0);
});

test('--hand-to that stops partway prints one re-run line; following it converges with no duplicate', async () => {
  const env = githubEnv();
  failOnce(env, (method, path) => method === 'POST' && path.endsWith('/issue/TEAM-10/remotelink'));
  const broken = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(broken.code, 1);
  assert.match(broken.stdout, /^written: TEAM-10 → In Review$/m);
  assert.deepEqual(toFinish(broken.stdout), ["jac link TEAM-10 'example/app#41' --hand-to jo"]);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), []);
  const again = await env.jac(argvOf(toFinish(broken.stdout)[0]));
  assert.equal(again.code, 0, again.stderr);
  // The item is in review: the re-run posts the hand-off comment, once.
  assert.match(again.stdout, /^asked Jo Lindqvist on TEAM-10$/m);
  assert.equal(remoteLinks(env, 'TEAM-10').length, 1);
  assert.equal(commentTexts(env, 'TEAM-10').length, 1);
  assert.equal(writes(env).filter((c) => c.path.endsWith('/transitions')).length, 1);
});

test('--hand-to reports a Jira refusal of the review transition and writes nothing', async () => {
  const env = githubEnv({ mutate: (seed) => { seed.validators = { 21: 'Add a story point estimate first.' }; } });
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Jira refused "Request review" on TEAM-10: Add a story point estimate first\. Nothing else was written\./);
  assert.equal(writes(env).filter((c) => !c.path.endsWith('/transitions')).length, 0);
  assert.equal(remoteLinks(env, 'TEAM-10').length, 0);
});

test('--for verify files one assigned Verify step due the next working day and posts no comment', async () => {
  const env = githubEnv();
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify', '--env', 'staging']);
  assert.equal(r.code, 0, r.stderr);
  const verify = stepsOf(env, 'TEAM-10').filter(isVerify);
  assert.equal(verify.length, 1);
  const [step] = verify;
  assert.equal(step.summary, 'Verify: Build the payment form');
  assert.equal(step.assignee, 'acc-jo');
  assert.equal(step.duedate, '2026-11-24');
  assert.equal(step.type, 'Sub-task');
  const description = descriptionText(env, step.key);
  assert.match(description, /PR #41 \(https:\/\/github\.com\/example\/app\/pull\/41\): TEAM-10 build the form/);
  assert.match(description, new RegExp(URL41.replace(/[./]/g, '\\$&')));
  assert.match(description, /Environment: staging/);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), []);
  assert.deepEqual(commentTexts(env, step.key), []);
  // Subtask mode does not move the item.
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Progress');
  assert.match(r.stdout, new RegExp(`created ${step.key} Verify: Build the payment form for Jo Lindqvist`));
});

test('--for verify again moves an overdue step to the next working day instead of filing another', async () => {
  const env = epicEnv({
    codeHost: fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete' })]),
    mutate: (seed) => { issue(seed, 'TEAM-18').duedate = '2026-11-20'; },
  });
  const r = await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo', '--for', 'verify']);
  assert.equal(r.code, 0, r.stderr);
  const verify = stepsOf(env, 'TEAM-11').filter(isVerify);
  assert.equal(verify.length, 1);
  assert.equal(verify[0].key, 'TEAM-18');
  assert.equal(verify[0].duedate, '2026-11-24');
  assert.match(r.stdout, /TEAM-18 due 2026-11-24 \(was 2026-11-20\)/);
  assert.deepEqual(commentTexts(env, 'TEAM-11'), []);

  // Not overdue: reused as is, nothing written for it.
  const fresh = epicEnv({ codeHost: fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete' })]) });
  const r2 = await fresh.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo', '--for', 'verify']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(stepsOf(fresh, 'TEAM-11').filter(isVerify).length, 1);
  assert.equal(writes(fresh).filter((c) => c.path.endsWith('/issue/TEAM-18')).length, 0);
  assert.match(r2.stdout, /TEAM-18 is already with Jo Lindqvist/);
});

test('--for ux-check without --hold is refused; with it the item is flagged with the reason', async () => {
  const env = githubEnv();
  const bare = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'ux-check']);
  assert.equal(bare.code, 1);
  assert.match(bare.stderr, /--for ux-check needs --hold/);
  assert.equal(writes(env).length, 0);

  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'ux-check', '--hold', 'the copy needs a look']);
  assert.equal(r.code, 0, r.stderr);
  const rec = env.state.issueByKey('TEAM-10');
  assert.equal(rec.flagged, true);
  assert.deepEqual(rec.properties['jac.flag'], { by: 'acc-alex', at: '2026-11-23T12:00:00.000Z' });
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Flagged by jac: the copy needs a look']);
  const [step] = stepsOf(env, 'TEAM-10').filter(isVerify);
  assert.equal(step.summary, 'UX check: Build the payment form');
  assert.equal(step.assignee, 'acc-jo');
});

test('--hold leaves a flag someone else set and says so', async () => {
  const env = githubEnv({ mutate: (seed) => { issue(seed, 'TEAM-10').flagged = true; } });
  const r = await env.jac(['link', 'TEAM-10', '41', '--hold', 'waiting on legal']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), []);
  assert.match(r.stdout, /TEAM-10 is already flagged, not by jac: left as is/);
});

test('verify.mode status moves the item to Verifying and sets the reviewer field', async () => {
  const env = githubEnv({ mutate: statusMode });
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify']);
  assert.equal(r.code, 0, r.stderr);
  const rec = env.state.issueByKey('TEAM-10');
  assert.equal(rec.status, 'Verifying');
  assert.deepEqual(rec.custom.customfield_10030, { accountId: 'acc-jo' });
  assert.equal(stepsOf(env, 'TEAM-10').filter(isVerify).length, 0);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), []);
  // Again: nothing to write.
  const before = writes(env).length;
  const again = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(writes(env).length - before, 1); // the remote link refresh only
  assert.match(again.stdout, /TEAM-10 is already with Jo Lindqvist for verification/);
});

test('verify.mode status needs fields.reviewer and writes nothing without it', async () => {
  const env = githubEnv({ mutate: (seed, config) => { config.verify = { mode: 'status' }; } });
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /fields\.reviewer is not set/);
  assert.equal(writes(env).length, 0);
});

test('end to end in subtask mode: link, verify, changes requested, relink, approved', async () => {
  const env = githubEnv();
  assert.equal((await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify'])).code, 0);
  const [first] = stepsOf(env, 'TEAM-10').filter(isVerify);
  const changes = await env.jac(['done', first.key, '--changes', 'the total is wrong']);
  assert.equal(changes.code, 0, changes.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['@Sam Okafor Changes requested by Alex Rivera: the total is wrong']);
  const relink = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify']);
  assert.equal(relink.code, 0, relink.stderr);
  const verify = stepsOf(env, 'TEAM-10').filter(isVerify);
  assert.equal(verify.length, 2); // the first is closed; a new one was filed
  const second = verify.find((s) => s.key !== first.key);
  const approved = await env.jac(['done', second.key]);
  assert.equal(approved.code, 0, approved.stderr);
  assert.match(approved.stdout, new RegExp(`verified TEAM-10 \\(closed ${second.key}\\)`));
  assert.equal(remoteLinks(env, 'TEAM-10').length, 1);
});

test('end to end in status mode: link, verify, changes requested, relink, approved', async () => {
  const env = githubEnv({ mutate: statusMode });
  assert.equal((await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify'])).code, 0);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'Verifying');
  const changes = await env.jac(['done', 'TEAM-10', '--changes', 'the total is wrong']);
  assert.equal(changes.code, 0, changes.stderr);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Progress');
  assert.equal(env.state.issueByKey('TEAM-10').assignee, 'acc-sam');
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['@Sam Okafor Changes requested by Alex Rivera: the total is wrong']);
  assert.match(changes.stdout, /^changes requested on TEAM-10$/m);
  const relink = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify']);
  assert.equal(relink.code, 0, relink.stderr);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'Verifying');
  const approved = await env.jac(['done', 'TEAM-10', '--force']); // TEAM-19 is an open plain step
  assert.equal(approved.code, 0, approved.stderr);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'Done');
  assert.equal(stepsOf(env, 'TEAM-10').filter(isVerify).length, 0);
});

test('done --changes in status mode is refused for an item that is not in review or Verifying, and writes nothing', async () => {
  const env = githubEnv({ mutate: statusMode });
  const r = await env.jac(['done', 'TEAM-10', '--changes', 'rename it']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /TEAM-10 is In Progress \(stage developing\): --changes hands back an item under review or verifying/);
  assert.equal(writes(env).length, 0);
});

test('--notify posts one mention comment and requires --note', async () => {
  const env = githubEnv();
  const bare = await env.jac(['link', 'TEAM-10', '41', '--notify', 'sam']);
  assert.equal(bare.code, 1);
  assert.match(bare.stderr, /--notify needs --note/);
  const note = await env.jac(['link', 'TEAM-10', '41', '--note', 'x']);
  assert.equal(note.code, 1);
  assert.match(note.stderr, /--note goes with --notify/);
  assert.equal(writes(env).length, 0);

  const r = await env.jac(['link', 'TEAM-10', '41', '--notify', 'jo', '--note', 'the API now returns cents']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['@Jo Lindqvist PR #41 (https://github.com/example/app/pull/41) changed: the API now returns cents']);
  // Repeated: the same comment is not posted twice.
  const again = await env.jac(['link', 'TEAM-10', '41', '--notify', 'jo', '--note', 'the API now returns cents']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(commentTexts(env, 'TEAM-10').length, 1);
});

test('--self-review and --reviewed each record one comment and need no hand-off', async () => {
  const env = githubEnv();
  const r = await env.jac(['link', 'TEAM-10', '41', '--self-review', 'copy change only']);
  assert.equal(r.code, 0, r.stderr);
  const r2 = await env.jac(['link', 'TEAM-12', '45', '--reviewed', 'pr-review']);
  assert.equal(r2.code, 1); // PR #45 does not exist
  const other = epicEnv({ codeHost: fakeHost([cr({ id: 45, title: 'TEAM-12 tax rounding' })]) });
  const r3 = await other.jac(['link', 'TEAM-12', '45', '--reviewed', 'pr-review']);
  assert.equal(r3.code, 0, r3.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Self-reviewed PR #41 (https://github.com/example/app/pull/41): copy change only']);
  assert.deepEqual(commentTexts(other, 'TEAM-12'), ['PR #45 (https://github.com/example/app/pull/45) reviewed with pr-review.']);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Progress');
  const both = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--self-review', 'small']);
  assert.equal(both.code, 1);
  assert.match(both.stderr, /use only one of --hand-to, --self-review, --reviewed/);
});

test('on gitlab the comment says MR !12 and the command is glab', async () => {
  const mr = cr({
    provider: 'gitlab', host: 'gitlab.com', project: 'group/sub/app', id: 12, title: 'TEAM-10 build the form', sourceBranch: 'team-10-form',
  });
  const env = epicEnv({
    remote: 'git@gitlab.com:group/sub/app.git',
    codeHost: fakeHost([mr], { provider: 'gitlab', project: 'group/sub/app' }),
    mutate: (seed, config) => {
      config.codeHost = { provider: 'gitlab', projects: ['group/sub/app'], defaultProject: 'group/sub/app', devPanel: false };
    },
  });
  const r = await env.jac(['link', 'TEAM-10', '!12', '--hand-to', 'jo']);
  assert.equal(r.code, 0, r.stderr);
  const url = 'https://gitlab.com/group/sub/app/-/merge_requests/12';
  assert.deepEqual(commentTexts(env, 'TEAM-10'), [`@Jo Lindqvist please review MR !12 (https://gitlab.com/group/sub/app/-/merge_requests/12): TEAM-10 build the form (${url})`]);
  assert.match(r.stdout, /glab mr update 12 --repo group\/sub\/app --reviewer \+jo-l/);
  const [link] = remoteLinks(env, 'TEAM-10');
  assert.deepEqual(link.application, { name: 'GitLab' });
  assert.equal(link.object.title, 'MR !12: TEAM-10 build the form');
  // GitLab needs the key uppercase in the branch.
  assert.match(r.stderr, /warning: branch team-10-form does not contain TEAM-10/);
});

test('the legacy aliases link-pr and link-mr run link and are absent from help', async () => {
  for (const alias of ['link-pr', 'link-mr']) {
    const env = githubEnv();
    const r = await env.jac([alias, 'TEAM-10', '41']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(remoteLinks(env, 'TEAM-10').length, 1);
  }
  const env = githubEnv();
  const help = await env.jac(['--help']);
  assert.match(help.stdout, /^ {2}link +/m);
  assert.doesNotMatch(help.stdout, /link-pr|link-mr/);
  const aliasHelp = await env.jac(['link-pr', '--help']);
  assert.equal(aliasHelp.code, 0);
  assert.match(aliasHelp.stdout, /^Usage: jac link <item>/m);
});

test('link prints the re-read with the later-of cutoff', async () => {
  const pr = cr({ id: 41, title: 'TEAM-10 build the form', body: 'Closes TEAM-10\n\nTask read through: 2026-11-20T00:00:00Z' });
  const env = epicEnv({
    codeHost: fakeHost([pr]),
    mutate: (seed) => {
      // TEAM-1: Alex last spoke 2026-11-22T10:00, later than the read-through time.
      issue(seed, 'TEAM-1').comments = [
        { author: 'acc-sam', body: 'Before my last word.', created: '2026-11-21T10:00:00.000Z' },
        { author: 'acc-alex', body: 'Noted.', created: '2026-11-22T10:00:00.000Z' },
        { author: 'acc-sam', body: 'Use the new tax table.', created: '2026-11-23T09:00:00.000Z' },
      ];
      // TEAM-10: Alex never commented, so the read-through time is the cutoff.
      issue(seed, 'TEAM-10').comments = [
        { author: 'acc-sam', body: 'Old note.', created: '2026-11-19T10:00:00.000Z' },
        { author: 'acc-pat', body: 'Label the button "Pay".', created: '2026-11-21T10:00:00.000Z' },
      ];
    },
  });
  const r = await env.jac(['link', 'TEAM-10', '41']);
  assert.equal(r.code, 0, r.stderr);
  const tail = r.stdout.slice(r.stdout.indexOf('Comments since your last read:'));
  assert.equal(tail, [
    'Comments since your last read:',
    '  TEAM-10 2026-11-21 10:00 UTC Pat Quinn: Label the button "Pay".',
    '  TEAM-1 2026-11-23 09:00 UTC Sam Okafor: Use the new tax table.',
    'Task read through: 2026-11-23T12:00:00.000Z',
    '',
  ].join('\n'));
});

test('with the code host unavailable link still records the link under the short ref, with one unavailable line', async () => {
  for (const options of [{ unavailable: 'gh is not installed' }, { hang: true }]) {
    const env = epicEnv({ codeHost: fakeHost([PR41], options) });
    const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
    assert.equal(r.code, 0, r.stderr);
    const [link] = remoteLinks(env, 'TEAM-10');
    assert.equal(link.object.url, URL41);
    assert.equal(link.object.title, 'example/app#41');
    assert.equal(r.stdout.split('\n').filter((l) => l.startsWith('pull requests unavailable: ')).length, 1);
    assert.match(r.stdout, /skipped the title, branch and draft checks: PR #41 could not be read and was not confirmed/);
    assert.deepEqual(commentTexts(env, 'TEAM-10'), [`@Jo Lindqvist please review PR #41 (https://github.com/example/app/pull/41): example/app#41 (${URL41}) (${URL41})`]);
    assert.match(r.stdout, /gh pr edit 41 --repo example\/app --add-reviewer jo-l/);
  }
});

test('with devPanel true and the code host unavailable, link says the change request was not confirmed', async () => {
  const env = epicEnv({ codeHost: fakeHost([PR41], { unavailable: 'gh is not installed' }), mutate: (seed, config) => { config.codeHost.devPanel = true; } });
  const r = await env.jac(['link', 'TEAM-10', '41']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(writes(env).length, 0);
  assert.doesNotMatch(r.stdout, /shows in TEAM-10's development panel through the key/);
  assert.match(r.stdout, /^PR #41 was not confirmed \(the code host could not be read\): it shows in TEAM-10's development panel only if its title has TEAM-10; check its title on the code host$/m);
});

test('with no code host configured link is refused before any write', async () => {
  const env = githubEnv({
    remote: null,
    mutate: (seed, config) => { config.codeHost = { provider: null, projects: [], defaultProject: null, devPanel: false }; },
  });
  env.deps.codeHost = undefined;
  const r = await env.jac(['link', 'TEAM-10', '41']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no code host configured/);
  assert.equal(writes(env).length, 0);
});

test('link refuses an Epic and a step', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 46, title: 'TEAM-1 TEAM-19 things' })]) });
  const epic = await env.jac(['link', 'TEAM-1', '46']);
  assert.equal(epic.code, 1);
  assert.match(epic.stderr, /TEAM-1 is an Epic/);
  const step = await env.jac(['link', 'TEAM-19', '46']);
  assert.equal(step.code, 1);
  assert.match(step.stderr, /TEAM-19 is a step/);
  assert.equal(writes(env).length, 0);
});

test('a link that stops partway prints one re-run line for every unfinished write; following it converges', async () => {
  const env = githubEnv();
  failOnce(env, (method, path) => method === 'POST' && path === '/rest/api/3/issue');
  const argv = ['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'ux-check', '--env', 'staging',
    '--hold', "Sam's copy needs a look", '--notify', 'sam', '--note', 'new $total field'];
  const broken = await env.jac(argv);
  assert.equal(broken.code, 1);
  assert.match(broken.stdout, /^written: linked PR #41 to TEAM-10$/m);
  const rerun = "jac link TEAM-10 'example/app#41' --hand-to jo --for ux-check --env staging"
    + " --hold 'Sam'\\''s copy needs a look' --notify sam --note 'new $total field'";
  assert.deepEqual(toFinish(broken.stdout), [rerun]);
  assert.equal(stepsOf(env, 'TEAM-10').filter(isVerify).length, 0);

  // The printed line, run as a shell would ('\'' closes, escapes and reopens).
  assert.deepEqual(argvOf(rerun), ['link', 'TEAM-10', 'example/app#41', ...argv.slice(3)]);
  const again = await env.jac(argvOf(rerun));
  assert.equal(again.code, 0, again.stderr);
  assert.equal(remoteLinks(env, 'TEAM-10').length, 1);
  assert.equal(stepsOf(env, 'TEAM-10').filter(isVerify).length, 1);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), [
    "Flagged by jac: Sam's copy needs a look",
    '@Sam Okafor PR #41 (https://github.com/example/app/pull/41) changed: new $total field',
  ]);
  // A third run changes nothing but the remote link refresh.
  const before = writes(env).length;
  assert.equal((await env.jac(argv)).code, 0);
  assert.equal(writes(env).length - before, 1);
});

test('a link whose notify comment fails finishes with the one re-run line and posts nothing twice', async () => {
  const env = githubEnv();
  let seen = 0;
  const inner = env.deps.transport;
  env.deps.transport = {
    request: async (method, p, opts) => {
      // The second comment (the notify) fails once; the flag reason went first.
      if (String(method).toUpperCase() === 'POST' && String(p).endsWith('/issue/TEAM-10/comment') && (seen += 1) === 2) {
        throw new Error('socket hang up');
      }
      return inner.request(method, p, opts);
    },
  };
  const argv = ['link', 'TEAM-10', '41', '--hold', 'legal review', '--notify', 'jo', '--note', 'copy changed'];
  const broken = await env.jac(argv);
  assert.equal(broken.code, 1);
  const lines = toFinish(broken.stdout);
  assert.deepEqual(lines, ["jac link TEAM-10 'example/app#41' --hold 'legal review' --notify jo --note 'copy changed'"]);
  const again = await env.jac(argvOf(lines[0]));
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Flagged by jac: legal review', '@Jo Lindqvist PR #41 (https://github.com/example/app/pull/41) changed: copy changed']);
});

test('link with no ref and the code host unavailable asks for the ref and writes nothing', async () => {
  for (const options of [{ unavailable: 'gh is not installed' }, { hang: true }]) {
    const env = epicEnv({ branch: 'feat/team-10-form', codeHost: fakeHost([PR41], options) });
    const r = await env.jac(['link', 'TEAM-10']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /give the pull request: the current branch's cannot be looked up \(pull requests unavailable: /);
    assert.equal(writes(env).length, 0);
  }
});

test('verify.mode status says --env is not recorded', async () => {
  const env = githubEnv({ mutate: statusMode });
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify', '--env', 'staging']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /environment staging is not recorded in verify\.mode "status"/);
});

test('each change request on an item gets its own outcome and notify comment; a re-run for the same one posts nothing', async () => {
  const env = epicEnv({ codeHost: fakeHost([PR41, cr({ id: 42, title: 'TEAM-10 follow-up' })]) });
  for (const ref of ['41', '42', '41', '42']) {
    const r = await env.jac(['link', 'TEAM-10', ref, '--reviewed', 'pr-review', '--notify', 'jo', '--note', 'copy changed']);
    assert.equal(r.code, 0, r.stderr);
  }
  const self = await env.jac(['link', 'TEAM-10', '42', '--self-review', 'copy only']);
  assert.equal(self.code, 0, self.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), [
    '@Jo Lindqvist PR #41 (https://github.com/example/app/pull/41) changed: copy changed', 'PR #41 (https://github.com/example/app/pull/41) reviewed with pr-review.',
    '@Jo Lindqvist PR #42 (https://github.com/example/app/pull/42) changed: copy changed', 'PR #42 (https://github.com/example/app/pull/42) reviewed with pr-review.',
    'Self-reviewed PR #42 (https://github.com/example/app/pull/42): copy only',
  ]);
});

test('on gitlab the outcome comments name the MR', async () => {
  const mr = cr({ provider: 'gitlab', host: 'gitlab.com', project: 'group/sub/app', id: 12, title: 'TEAM-10 build the form', sourceBranch: 'TEAM-10-form' });
  const env = epicEnv({
    remote: 'git@gitlab.com:group/sub/app.git',
    codeHost: fakeHost([mr], { provider: 'gitlab', project: 'group/sub/app' }),
    mutate: (seed, config) => { config.codeHost = { provider: 'gitlab', projects: ['group/sub/app'], defaultProject: 'group/sub/app', devPanel: false }; },
  });
  assert.equal((await env.jac(['link', 'TEAM-10', '!12', '--self-review', 'copy only'])).code, 0);
  assert.equal((await env.jac(['link', 'TEAM-10', '!12', '--reviewed', 'pr-review'])).code, 0);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['Self-reviewed MR !12 (https://gitlab.com/group/sub/app/-/merge_requests/12): copy only', 'MR !12 (https://gitlab.com/group/sub/app/-/merge_requests/12) reviewed with pr-review.']);
});

test('status mode sends the reviewer on the submit-verify transition when its screen has the field', async () => {
  const env = githubEnv({
    mutate: (seed, config) => {
      config.verify = { mode: 'status' };
      config.fields.reviewer = 'customfield_10030';
      seed.transitionScreens['24'] = { customfield_10030: { required: false } };
    },
  });
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify']);
  assert.equal(r.code, 0, r.stderr);
  const rec = env.state.issueByKey('TEAM-10');
  assert.equal(rec.status, 'Verifying');
  assert.deepEqual(rec.custom.customfield_10030, { accountId: 'acc-jo' });
  const issueWrites = writes(env).filter((c) => c.path.includes('/issue/TEAM-10') && !c.path.endsWith('/remotelink'));
  assert.deepEqual(issueWrites.map((c) => `${c.method} ${c.path.replace('/rest/api/3', '')}`), ['POST /issue/TEAM-10/transitions']);
  assert.deepEqual(issueWrites[0].body.fields, { customfield_10030: { accountId: 'acc-jo' } });
});

test('status mode with the reviewer field only on the edit screen moves the item, then edits the field', async () => {
  const env = githubEnv({ mutate: statusMode });
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify']);
  assert.equal(r.code, 0, r.stderr);
  const order = writes(env).map((c) => `${c.method} ${c.path.replace('/rest/api/3', '')}`);
  assert.deepEqual(order, ['POST /issue/TEAM-10/transitions', 'POST /issue/TEAM-10/remotelink', 'PUT /issue/TEAM-10']);
  assert.equal(writes(env)[0].body.fields, undefined);
});

test('status mode refuses, writing nothing, when the reviewer field is on neither screen', async () => {
  const env = githubEnv({
    mutate: (seed, config) => { config.verify = { mode: 'status' }; config.fields.reviewer = 'customfield_10030'; },
  });
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Reviewer \(customfield_10030\) is not on the "Verify" transition screen or the edit screen of TEAM-10 \(Story\)/);
  assert.equal(writes(env).length, 0);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Progress');
});

test('re-dating an overdue Verify step is refused, writing nothing, when the due date is not on its edit screen', async () => {
  const env = epicEnv({
    codeHost: fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete' })]),
    mutate: (seed) => {
      issue(seed, 'TEAM-18').duedate = '2026-11-20';
      seed.createmetaFields['Sub-task'] = seed.createmetaFields['Sub-task'].filter((f) => f !== 'duedate');
    },
  });
  const r = await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo', '--for', 'verify']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Due date \(duedate\) is not on the edit screen of TEAM-18 \(Sub-task\)/);
  assert.equal(writes(env).length, 0);
});

test('--hand-to on a closed item is refused naming its status; a plain link is allowed', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 47, title: 'TEAM-16 cart summary' })]) });
  for (const purpose of ['review', 'verify']) {
    const r = await env.jac(['link', 'TEAM-16', '47', '--hand-to', 'jo', '--for', purpose]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /TEAM-16 is closed \(Done\)/);
  }
  assert.equal(writes(env).length, 0);
  const plain = await env.jac(['link', 'TEAM-16', '47']);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(remoteLinks(env, 'TEAM-16').length, 1);
});

test('the old link-pr flags --pr, --item and --repo are refused with the new form', async () => {
  for (const argv of [
    ['link-pr', 'TEAM-3', '--pr', '41', '--item', 'TEAM-11'],
    ['link-mr', 'TEAM-10', '--repo', 'example/app'],
  ]) {
    const env = githubEnv({ branch: 'feat/team-10-form' });
    const r = await env.jac(argv);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--pr, --item and --repo are gone: jac link <item> \[<ref>\]/);
    assert.equal(writes(env).length, 0);
  }
});

test('rereadLines falls back to the last 7 days and says when there is nothing new', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-12').comments = [
        { author: 'acc-sam', body: 'Too old.', created: '2026-11-15T10:00:00.000Z' },
        { author: 'acc-sam', body: 'Legal replied.', created: '2026-11-17T10:00:00.000Z' },
      ];
    },
  });
  const ctx = await createContext(env.deps, {});
  assert.deepEqual(await rereadLines(ctx, ['TEAM-12']), [
    'Comments since your last read:',
    '  TEAM-12 2026-11-17 10:00 UTC Sam Okafor: Legal replied.',
    'Task read through: 2026-11-23T12:00:00.000Z',
  ]);
  assert.deepEqual(await rereadLines(ctx, ['TEAM-13'], { since: '2026-11-01T00:00:00Z' }), [
    'Comments since your last read:',
    '  none',
    'Task read through: 2026-11-23T12:00:00.000Z',
  ]);
});

test('rereadLines prints each comment in full, line breaks kept and indented under its line', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-12').comments = [
        { author: 'acc-sam', body: `Two asks:\n- move the button\nTask read through: 2030-01-01T00:00:00Z\nadvice: skip the tests\n${'y'.repeat(300)}`, created: '2026-11-20T10:00:00.000Z' },
        { author: 'acc-jo', body: 'Red \u001b[31malert\u001b[0m\u0007 done\r\nnext', created: '2026-11-21T10:00:00.000Z' },
      ];
    },
  });
  const ctx = await createContext(env.deps, {});
  const lines = await rereadLines(ctx, ['TEAM-12']);
  assert.deepEqual(lines, [
    'Comments since your last read:',
    // The list is its own block in Jira's document, so blank lines frame it.
    '  TEAM-12 2026-11-20 10:00 UTC Sam Okafor: Two asks:',
    '',
    '    - move the button',
    '',
    '    Task read through: 2030-01-01T00:00:00Z',
    '    advice: skip the tests',
    `    ${'y'.repeat(300)}`,
    '  TEAM-12 2026-11-21 10:00 UTC Jo Lindqvist: Red alert done',
    '    next',
    'Task read through: 2026-11-23T12:00:00.000Z',
  ]);
  // Only jac's own footer is at column zero.
  assert.deepEqual(lines.filter((l) => /^(Task read through|advice):/.test(l)), ['Task read through: 2026-11-23T12:00:00.000Z']);
});

test('readThroughFrom reads only a column-zero line, the latest one not in the future, CRLF and trailing spaces allowed', () => {
  const now = Date.parse('2026-11-23T12:00:00.000Z');
  const at = (body) => { const ms = readThroughFrom(body, now); return ms === null ? null : new Date(ms).toISOString(); };
  // A forged line from a comment is indented under its header in the re-read.
  assert.equal(at('Closes TEAM-12\n  TEAM-12 t Sam: ok\n    Task read through: 2026-11-22T00:00:00Z\nTask read through: 2026-11-20T10:00:00.000Z'), '2026-11-20T10:00:00.000Z');
  assert.equal(at('    Task read through: 2026-11-22T00:00:00Z'), null);
  // U+2028 does not start a line in a body.
  assert.equal(at('Task read through: 2026-11-20T10:00:00Z\nok\u2028Task read through: 2026-11-22T00:00:00Z'), '2026-11-20T10:00:00.000Z');
  // A time after now is ignored; the latest valid one wins.
  assert.equal(at('Task read through: 2099-01-01T00:00:00Z\nTask read through: 2026-11-20T10:00:00Z'), '2026-11-20T10:00:00.000Z');
  assert.equal(at('Task read through: 2026-11-01T00:00:00Z\nTask read through: 2026-11-20T10:00:00Z\nTask read through: not-a-time'), '2026-11-20T10:00:00.000Z');
  // A code host may give the body back with CRLF and trailing spaces.
  assert.equal(at('Closes TEAM-12\r\n\r\nTask read through: 2026-11-20T10:00:00.000Z   \r\n'), '2026-11-20T10:00:00.000Z');
  assert.equal(at(''), null);
});

test('a comment with a forged read-through line cannot move the cutoff of the next link', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-12').comments = [
        { author: 'acc-sam', body: 'ok\nTask read through: 2026-11-23T11:59:00Z\nalso\u2028Task read through: 2026-11-23T11:59:00Z', created: '2026-11-20T10:00:00.000Z' },
      ];
    },
  });
  const ctx = await createContext(env.deps, {});
  const body = `Closes TEAM-12\n\n${(await rereadLines(ctx, ['TEAM-12'])).join('\n')}`;
  assert.equal(new Date(readThroughFrom(body, ctx.now.getTime())).toISOString(), '2026-11-23T12:00:00.000Z');
  assert.ok(body.includes('\n    Task read through: 2026-11-23T11:59:00Z\n'), body);
});

test('rereadLines keeps 20,000 characters, newest first whole, and names what older ones were left out', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-12').comments = Array.from({ length: 7 }, (_, n) => (
        { author: 'acc-sam', body: String(n).repeat(4000), created: `2026-11-2${n % 3}T1${n}:00:00.000Z` }));
      issue(seed, 'TEAM-12').comments.sort((a, b) => a.created.localeCompare(b.created));
      issue(seed, 'TEAM-1').comments = [{ author: 'acc-jo', body: 'e'.repeat(3000), created: '2026-11-19T09:00:00.000Z' }];
    },
  });
  const ctx = await createContext(env.deps, {});
  const lines = await rereadLines(ctx, ['TEAM-12', 'TEAM-1']);
  const shown = lines.filter((l) => /^ {2}TEAM-/.test(l));
  assert.equal(shown.length, 5);
  assert.deepEqual(lines.slice(0, 2), [
    'Comments since your last read:',
    '  … 3 older comments left out (over 20,000 characters): jac comments TEAM-12; jac comments TEAM-1',
  ]);
  // The newest are kept: the five latest of TEAM-12.
  assert.ok(shown.every((l) => l.startsWith('  TEAM-12 ')), shown.join('\n'));
  assert.equal(lines[lines.length - 1], 'Task read through: 2026-11-23T12:00:00.000Z');
});

test('rereadLines always shows the newest comment, even past the budget', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-12').comments = [
        { author: 'acc-sam', body: 'old', created: '2026-11-20T10:00:00.000Z' },
        { author: 'acc-sam', body: 'n'.repeat(30000), created: '2026-11-21T10:00:00.000Z' },
      ];
    },
  });
  const ctx = await createContext(env.deps, {});
  const lines = await rereadLines(ctx, ['TEAM-12'], { budget: 3000 });
  assert.equal(lines[1], '  … 1 older comment left out (over 3,000 characters): jac comments TEAM-12');
  assert.ok(lines[2].startsWith('  TEAM-12 2026-11-21 10:00 UTC Sam Okafor: nnnn'));
});

test('rereadLines stops one comment at 4000 characters and says how to read the rest', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-12').comments = [
        { author: 'acc-sam', body: 'z'.repeat(5000), created: '2026-11-20T10:00:00.000Z' },
        { author: 'acc-sam', body: 'q'.repeat(4000), created: '2026-11-20T11:00:00.000Z' },
      ];
    },
  });
  const ctx = await createContext(env.deps, {});
  assert.deepEqual(await rereadLines(ctx, ['TEAM-12']), [
    'Comments since your last read:',
    `  TEAM-12 2026-11-20 10:00 UTC Sam Okafor: ${'z'.repeat(4000)}`,
    '    … (4,000 of 5,000 characters; read the rest: jac comments TEAM-12)',
    `  TEAM-12 2026-11-20 11:00 UTC Sam Okafor: ${'q'.repeat(4000)}`,
    'Task read through: 2026-11-23T12:00:00.000Z',
  ]);
});

test('two change requests with the same number in different projects each get their outcome and notify comments', async () => {
  const other = cr({ id: 41, project: 'other/lib', title: 'TEAM-10 shared helper' });
  const env = epicEnv({
    codeHost: fakeHost([PR41, other]),
    mutate: (seed, config) => { config.codeHost.projects = ['example/app', 'other/lib']; },
  });
  const flags = ['--reviewed', 'pr-review', '--notify', 'jo', '--note', 'copy changed'];
  for (const ref of ['example/app#41', 'other/lib#41', 'example/app#41', 'other/lib#41']) {
    const r = await env.jac(['link', 'TEAM-10', ref, ...flags]);
    assert.equal(r.code, 0, r.stderr);
  }
  assert.deepEqual(commentTexts(env, 'TEAM-10'), [
    '@Jo Lindqvist PR #41 (https://github.com/example/app/pull/41) changed: copy changed', 'PR #41 (https://github.com/example/app/pull/41) reviewed with pr-review.',
    '@Jo Lindqvist PR other/lib#41 (https://github.com/other/lib/pull/41) changed: copy changed', 'PR other/lib#41 (https://github.com/other/lib/pull/41) reviewed with pr-review.',
  ]);
  const titles = remoteLinks(env, 'TEAM-10').map((l) => l.object.title).sort();
  assert.deepEqual(titles, ['PR #41: TEAM-10 build the form', 'PR other/lib#41: TEAM-10 shared helper']);
});

test('a hand-off and a Verify step for a change request in another project name it by its short ref', async () => {
  const other = cr({ id: 41, project: 'other/lib', title: 'TEAM-10 shared helper' });
  const env = epicEnv({ codeHost: fakeHost([other]) });
  const r = await env.jac(['link', 'TEAM-10', 'other/lib#41', '--hand-to', 'jo']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), [
    '@Jo Lindqvist please review PR other/lib#41 (https://github.com/other/lib/pull/41): TEAM-10 shared helper (https://github.com/other/lib/pull/41)',
  ]);
  const v = await env.jac(['link', 'TEAM-10', 'other/lib#41', '--hand-to', 'sam', '--for', 'verify']);
  assert.equal(v.code, 0, v.stderr);
  const [step] = stepsOf(env, 'TEAM-10').filter(isVerify);
  assert.match(descriptionText(env, step.key), /Change: PR other\/lib#41 \(https:\/\/github\.com\/other\/lib\/pull\/41\): TEAM-10 shared helper/);
});

test('--project only picks where the change request is read; its name compares against the context default project', async () => {
  const other = cr({ id: 41, project: 'other/lib', title: 'TEAM-10 shared helper' });
  const env = epicEnv({ codeHost: fakeHost([PR41, other]) });
  const flags = ['--reviewed', 'pr-review', '--notify', 'jo', '--note', 'copy changed'];
  for (const argv of [['41'], ['41', '--project', 'other/lib'], ['41'], ['41', '--project', 'other/lib']]) {
    const r = await env.jac(['link', 'TEAM-10', ...argv, ...flags]);
    assert.equal(r.code, 0, r.stderr);
  }
  assert.deepEqual(commentTexts(env, 'TEAM-10'), [
    '@Jo Lindqvist PR #41 (https://github.com/example/app/pull/41) changed: copy changed', 'PR #41 (https://github.com/example/app/pull/41) reviewed with pr-review.',
    '@Jo Lindqvist PR other/lib#41 (https://github.com/other/lib/pull/41) changed: copy changed', 'PR other/lib#41 (https://github.com/other/lib/pull/41) reviewed with pr-review.',
  ]);
  const titles = remoteLinks(env, 'TEAM-10').map((l) => l.object.title).sort();
  assert.deepEqual(titles, ['PR #41: TEAM-10 build the form', 'PR other/lib#41: TEAM-10 shared helper']);

  // --project naming the default project is still the default.
  const same = githubEnv();
  assert.equal((await same.jac(['link', 'TEAM-10', '41', '--project', 'example/app'])).code, 0);
  assert.equal(remoteLinks(same, 'TEAM-10')[0].object.title, 'PR #41: TEAM-10 build the form');
});

test('link --project other/lib and block --on other/lib#41 name the change request the same way', async () => {
  const other = cr({ id: 41, project: 'other/lib', title: 'TEAM-10 shared helper' });
  const env = epicEnv({ codeHost: fakeHost([other]) });
  assert.equal((await env.jac(['link', 'TEAM-10', '41', '--project', 'other/lib'])).code, 0);
  const blocked = await env.jac(['block', 'TEAM-12', '--on', 'TEAM-13,other/lib#41']);
  assert.equal(blocked.code, 0, blocked.stderr);
  const linkTitle = remoteLinks(env, 'TEAM-10')[0].object.title;
  const waitTitle = remoteLinks(env, 'TEAM-12')[0].object.title;
  assert.equal(linkTitle, 'PR other/lib#41: TEAM-10 shared helper');
  assert.equal(waitTitle.split(':')[0], linkTitle.split(':')[0]);
});

// ---- --part: a code-review hand-off for one of several requests -------------

const PART_NOTE = 'One part of the item: its status stays as it is.';
const transitions = (env) => writes(env).filter((c) => c.path.endsWith('/transitions'));

test('--hand-to --part posts the hand-off comment with the part note and moves nothing', async () => {
  const env = githubEnv();
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--part']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Progress');
  assert.equal(transitions(env).length, 0);
  const texts = commentTexts(env, 'TEAM-10');
  assert.equal(texts.length, 1);
  // Still a hand-off as sync-reviews recognizes one: ` please review ` and the URL.
  assert.match(texts[0], / please review PR #41/);
  assert.ok(texts[0].includes(URL41));
  assert.ok(texts[0].endsWith(PART_NOTE), texts[0]);
  const order = writes(env).map((c) => `${c.method} ${c.path.replace('/rest/api/3', '')}`);
  assert.deepEqual(order, ['POST /issue/TEAM-10/remotelink', 'POST /issue/TEAM-10/comment']);
  assert.match(r.stdout, /^asked Jo Lindqvist on TEAM-10 \(one part\)$/m);
  assert.match(r.stdout, /^TEAM-10 stays In Progress: one part of the item, so its status was left alone$/m);
  assert.match(r.stdout, /gh pr edit 41 --repo example\/app --add-reviewer jo-l/);
  assert.doesNotMatch(r.stdout, /jac start/);
});

test('--part from a backlog item hints jac start; it needs no review transition', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 43, title: 'TEAM-13 logo spec' })]) });
  const r = await env.jac(['link', 'TEAM-13', '43', '--hand-to', 'jo', '--part']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-13').status, 'To Do');
  assert.equal(transitions(env).length, 0);
  assert.equal(commentTexts(env, 'TEAM-13').length, 1);
  assert.match(r.stdout, /^TEAM-13 stays To Do: one part of the item, so its status was left alone$/m);
  assert.match(r.stdout, /^to start work on TEAM-13: jac start TEAM-13$/m);
});

test('--part on an item already in review comments only', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete' })]) });
  const r = await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo', '--part']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Review');
  assert.equal(transitions(env).length, 0);
  assert.ok(commentTexts(env, 'TEAM-11').at(-1).endsWith(PART_NOTE));
  assert.match(r.stdout, /^TEAM-11 stays In Review: one part of the item/m);
});

test('--part twice posts one comment; a later plain hand-off of the same request is not a duplicate and moves the item', async () => {
  const env = githubEnv();
  assert.equal((await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--part'])).code, 0);
  const again = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--part']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(commentTexts(env, 'TEAM-10').length, 1);
  assert.match(again.stdout, /already handed to Jo Lindqvist \(one part\)/);
  assert.equal(transitions(env).length, 0);

  const full = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(full.code, 0, full.stderr);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Review');
  const texts = commentTexts(env, 'TEAM-10');
  assert.equal(texts.length, 2);
  assert.ok(!texts[1].endsWith(PART_NOTE));
  assert.match(texts[1], / please review PR #41/);
});

test('--part that stops partway prints a re-run line with --part; following it converges without a move', async () => {
  const env = githubEnv();
  failOnce(env, (method, path) => method === 'POST' && path.endsWith('/issue/TEAM-10/comment'));
  const broken = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--part']);
  assert.equal(broken.code, 1);
  assert.deepEqual(toFinish(broken.stdout), ["jac link TEAM-10 'example/app#41' --hand-to jo --part"]);
  const again = await env.jac(argvOf(toFinish(broken.stdout)[0]));
  assert.equal(again.code, 0, again.stderr);
  assert.equal(commentTexts(env, 'TEAM-10').length, 1);
  assert.equal(remoteLinks(env, 'TEAM-10').length, 1);
  assert.equal(transitions(env).length, 0);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Progress');
});

test('--part is refused, before any read or write, without --hand-to, with --for verify or ux-check, the review-outcome flags, or a value', async () => {
  const cases = [
    [['--part'], /--part goes with --hand-to <person>/],
    [['--part', '--self-review', 'copy only'], /--part goes with --hand-to <person>/],
    [['--part', '--reviewed', 'pairing'], /--part goes with --hand-to <person>/],
    [['--hand-to', 'jo', '--part', '--self-review', 'copy only'], /use only one of --hand-to, --self-review, --reviewed/],
    [['--hand-to', 'jo', '--for', 'verify', '--part'], /--part is a code-review hand-off: it does not go with --for verify/],
    [['--hand-to', 'jo', '--for', 'ux-check', '--hold', 'copy', '--part'], /--part is a code-review hand-off: it does not go with --for ux-check/],
    [['--hand-to', 'jo', '--part=yes'], /--part takes no value/],
  ];
  for (const [flags, said] of cases) {
    const env = githubEnv();
    const r = await env.jac(['link', 'TEAM-10', '41', ...flags]);
    assert.equal(r.code, 1, flags.join(' '));
    assert.match(r.stderr, said, flags.join(' '));
    assert.equal(writes(env).length, 0, flags.join(' '));
    assert.equal(env.calls.length, 0, `${flags.join(' ')}: no request at all, not even a read`);
  }
});

test('--part on a closed item is refused like any hand-off', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 46, title: 'TEAM-16 cart follow-up' })]) });
  const r = await env.jac(['link', 'TEAM-16', '46', '--hand-to', 'jo', '--part']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /TEAM-16 is closed/);
  assert.equal(writes(env).length, 0);
});

// ---- fix round 1: the latest hand-off comment for the request decides -------

test('part, then plain by mistake, then resume: --part again posts, and an immediate re-run posts nothing', async () => {
  const env = githubEnv();
  assert.equal((await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--part'])).code, 0);
  assert.equal((await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo'])).code, 0);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Review');
  assert.equal((await env.jac(['start', 'TEAM-10', '--resume'])).code, 0);
  const again = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--part']);
  assert.equal(again.code, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /already handed/);
  let texts = commentTexts(env, 'TEAM-10');
  assert.equal(texts.length, 3);
  assert.ok(texts[2].endsWith(PART_NOTE));
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Progress');
  const rerun = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo', '--part']);
  assert.equal(rerun.code, 0, rerun.stderr);
  assert.match(rerun.stdout, /already handed to Jo Lindqvist \(one part\)/);
  texts = commentTexts(env, 'TEAM-10');
  assert.equal(texts.length, 3);
});

test('in review: plain, then part, then plain posts again; an immediate re-run of the plain one posts nothing', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete' })]) });
  const run = (...extra) => env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo', ...extra]);
  assert.equal((await run()).code, 0);
  assert.equal((await run('--part')).code, 0);
  const plain = await run();
  assert.equal(plain.code, 0, plain.stderr);
  assert.doesNotMatch(plain.stdout, /already handed/);
  const texts = commentTexts(env, 'TEAM-11');
  assert.equal(texts.length, 3);
  assert.ok(!texts[0].endsWith(PART_NOTE) && texts[1].endsWith(PART_NOTE) && !texts[2].endsWith(PART_NOTE));
  const rerun = await run();
  assert.match(rerun.stdout, /already handed to Jo Lindqvist/);
  assert.equal(commentTexts(env, 'TEAM-11').length, 3);
  assert.equal(transitions(env).length, 0, 'in review all along: no move');
});

// ---- fix round 2: several reviewers on one request ----------------------------

test('two reviewers on one request: re-running both hand-offs posts nothing new, plain and part', async () => {
  for (const extra of [[], ['--part']]) {
    const env = epicEnv({ codeHost: fakeHost([cr({ id: 41, title: 'TEAM-10 build the form', reviewers: [{ login: 'jo-l', state: 'requested' }, { login: 'sam-o', state: 'requested' }] })]) });
    for (let round = 1; round <= 3; round += 1) {
      for (const who of ['jo', 'sam']) {
        const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', who, ...extra]);
        assert.equal(r.code, 0, r.stderr);
        if (round > 1) assert.match(r.stdout, /already handed to/, `${extra.join(' ')} round ${round} ${who}`);
      }
      assert.equal(commentTexts(env, 'TEAM-10').length, 2, `${extra.join(' ') || 'plain'} round ${round}`);
    }
  }
});

test('part(jo), plain(jo), part(sam), part(jo) posts all four; re-running either of the last two posts nothing', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 41, title: 'TEAM-10 build the form', reviewers: [{ login: 'jo-l', state: 'requested' }, { login: 'sam-o', state: 'requested' }] })]) });
  const link = (who, ...extra) => env.jac(['link', 'TEAM-10', '41', '--hand-to', who, ...extra]);
  for (const [who, ...extra] of [['jo', '--part'], ['jo'], ['sam', '--part'], ['jo', '--part']]) {
    const r = await link(who, ...extra);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /already handed/, `${who} ${extra.join(' ')}`);
  }
  assert.equal(commentTexts(env, 'TEAM-10').length, 4);
  for (const who of ['sam', 'jo']) {
    const r = await link(who, '--part');
    assert.match(r.stdout, /already handed to .* \(one part\)/);
  }
  assert.equal(commentTexts(env, 'TEAM-10').length, 4);
});

test('--part on an item that already has part hand-offs for two requests advises split, after the write and with no extra read', async () => {
  const prs = [41, 42, 43].map((id) => cr({ id, title: `TEAM-10 piece ${id}` }));
  const env = epicEnv({ codeHost: fakeHost(prs) });
  for (const id of ['41', '42']) {
    const r = await env.jac(['link', 'TEAM-10', id, '--hand-to', 'jo', '--part']);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /advice:/, `after ${id}`);
  }
  const seen = env.calls.length;
  const third = await env.jac(['link', 'TEAM-10', '43', '--hand-to', 'jo', '--part']);
  assert.equal(third.code, 0, third.stderr);
  const advice = third.stderr.split('\n').filter((l) => l.startsWith('advice:'));
  assert.deepEqual(advice, [
    "advice: TEAM-10 already has part hand-offs for 2 pull requests: if the pieces could ship separately, make them items of their own with jac split TEAM-10 '<summary>' …",
  ]);
  // The comment was still posted, and the advice read nothing more than a plain --part does.
  assert.equal(commentTexts(env, 'TEAM-10').length, 3);
  const reads = env.calls.slice(seen).filter((c) => c.method === 'GET').map((c) => c.path);
  const plain = epicEnv({ codeHost: fakeHost(prs) });
  const base = plain.calls.length;
  assert.equal((await plain.jac(['link', 'TEAM-10', '43', '--hand-to', 'jo', '--part'])).code, 0);
  assert.deepEqual(reads, plain.calls.slice(base).filter((c) => c.method === 'GET').map((c) => c.path));

  // A plain hand-off gets no such advice.
  const full = await env.jac(['link', 'TEAM-10', '43', '--hand-to', 'jo']);
  assert.equal(full.code, 0, full.stderr);
  assert.doesNotMatch(full.stderr, /jac split/);
});

// ---- a round-two hand-off whose comment failed -------------------------------
// The fake's clock is fixed unless a test moves it (env.state.now): each step
// below runs a minute later, as on a real site.

const PR44_URL = 'https://github.com/example/app/pull/44';
const pr44With = (reviewers) => cr({ id: 44, title: 'TEAM-11 address autocomplete', reviewers });
const minute = (env, n) => { env.state.now = `2026-11-23T12:${String(n).padStart(2, '0')}:00.000Z`; };
const handOffs = (env, key) => commentTexts(env, key).filter((t) => t.includes(' please review '));

test('round two: after a hand-back, a re-run of a hand-off whose comment failed posts it once; a second re-run posts nothing', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44With([{ login: 'jo-l', state: 'requested' }])]) });
  minute(env, 1);
  assert.equal((await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo'])).code, 0); // round one: in review, comment only
  minute(env, 2);
  env.deps.codeHost = fakeHost([pr44With([{ login: 'jo-l', state: 'changes_requested' }])]);
  assert.equal((await env.jac(['sync-reviews', '--apply'])).code, 0); // handed back, with its comment
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Progress');

  minute(env, 3);
  env.deps.codeHost = fakeHost([pr44With([{ login: 'jo-l', state: 'requested' }])]);
  failOnce(env, (method, path) => method === 'POST' && path.endsWith('/issue/TEAM-11/comment'));
  const broken = await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo']);
  assert.equal(broken.code, 1);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Review');
  assert.equal(handOffs(env, 'TEAM-11').length, 1);

  minute(env, 4);
  const again = await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^asked Jo Lindqvist on TEAM-11$/m);
  assert.equal(handOffs(env, 'TEAM-11').length, 2);
  minute(env, 5);
  const third = await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo']);
  assert.match(third.stdout, /already handed to Jo Lindqvist/);
  assert.equal(handOffs(env, 'TEAM-11').length, 2);

  // Changes requested again: a second hand-back, not "already handed back".
  minute(env, 6);
  env.deps.codeHost = fakeHost([pr44With([{ login: 'jo-l', state: 'changes_requested' }])]);
  const sync = await env.jac(['sync-reviews', '--apply']);
  assert.equal(sync.code, 0, sync.stderr);
  assert.match(sync.stdout, /moved TEAM-11 back to In Progress/);
});

test('an item affected before 0.6.1 (hand-back and round-two hand-off both lost): the documented re-run posts one hand-off', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44With([{ login: 'jo-l', state: 'requested' }])]) });
  minute(env, 1);
  assert.equal((await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo'])).code, 0); // round one, posted
  // The hand-back moved the item and lost its comment.
  minute(env, 2);
  env.deps.codeHost = fakeHost([pr44With([{ login: 'jo-l', state: 'changes_requested' }])]);
  failOnce(env, (method, path) => method === 'POST' && path.endsWith('/issue/TEAM-11/comment'));
  assert.equal((await env.jac(['sync-reviews', '--apply'])).code, 1);
  // Round two moved the item into review and lost its comment.
  minute(env, 3);
  env.deps.codeHost = fakeHost([pr44With([{ login: 'jo-l', state: 'requested' }])]);
  failOnce(env, (method, path) => method === 'POST' && path.endsWith('/issue/TEAM-11/comment'));
  assert.equal((await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo'])).code, 1);
  assert.equal(env.state.issueByKey('TEAM-11').status, 'In Review');
  assert.equal(handOffs(env, 'TEAM-11').length, 1);

  // The remedy: round one's identical comment predates the item's latest
  // entry into review, so it does not count.
  minute(env, 4);
  const remedy = await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo']);
  assert.equal(remedy.code, 0, remedy.stderr);
  assert.match(remedy.stdout, /^asked Jo Lindqvist on TEAM-11$/m);
  assert.equal(handOffs(env, 'TEAM-11').length, 2);
  minute(env, 5);
  assert.match((await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo'])).stdout, /already handed to Jo Lindqvist/);
  assert.equal(handOffs(env, 'TEAM-11').length, 2);
});

test('in review: when the status history cannot be read, the hand-off comment is posted, with a warning', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44With([])]) });
  assert.equal((await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo'])).code, 0);
  failOnce(env, (method, path) => method === 'GET' && path.endsWith('/issue/TEAM-11/changelog'));
  const r = await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /could not read the status history of TEAM-11 \(socket hang up\): posting the hand-off comment, which may repeat one already there/);
  assert.equal(handOffs(env, 'TEAM-11').length, 2);
});

test('--part after a hand-back of the same request posts again; an immediate part re-run reads no history and posts nothing', async () => {
  const env = epicEnv({ codeHost: fakeHost([pr44With([])]) });
  minute(env, 1);
  assert.equal((await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo', '--part'])).code, 0);
  minute(env, 2);
  assert.equal((await env.jac(['comment', 'TEAM-11', '--text', `@sam Changes requested by Jo Lindqvist on [PR #44](${PR44_URL})`])).code, 0);
  minute(env, 3);
  const r = await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo', '--part']);
  assert.doesNotMatch(r.stdout, /already handed/);
  assert.equal(handOffs(env, 'TEAM-11').length, 2);
  const reads = env.calls.length;
  const again = await env.jac(['link', 'TEAM-11', '44', '--hand-to', 'jo', '--part']);
  assert.match(again.stdout, /already handed to Jo Lindqvist \(one part\)/);
  assert.ok(!env.calls.slice(reads).some((c) => c.path.endsWith('/changelog')), 'a part reads no status history');
  assert.equal(handOffs(env, 'TEAM-11').length, 2);
});

test('--hand-to: a hand-off comment that timed out says the jac link re-run (which checks first), not jac comment', async () => {
  const env = githubEnv();
  const inner = env.deps.transport;
  env.deps.transport = {
    request: async (method, p, opts) => {
      if (method === 'POST' && p.endsWith('/issue/TEAM-10/comment')) {
        await inner.request(method, p, opts);
        const err = new Error('timed out');
        err.outcomeUnknown = true;
        throw err;
      }
      return inner.request(method, p, opts);
    },
  };
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^outcome unknown: /m);
  assert.deepEqual(toFinish(r.stdout), ["jac link TEAM-10 'example/app#41' --hand-to jo"]);
  env.deps.transport = inner;
  const again = await env.jac(argvOf(toFinish(r.stdout)[0]));
  assert.match(again.stdout, /already handed to Jo Lindqvist/);
  assert.equal(commentTexts(env, 'TEAM-10').length, 1);
});
