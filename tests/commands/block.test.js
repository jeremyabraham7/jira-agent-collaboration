'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('../../lib/cli/main');
const { adfToText } = require('../../lib/adf');
const { boardEnv } = require('../helpers');

async function jac(argv, opts) {
  const env = boardEnv(opts);
  if (opts && opts.noFlagField) {
    const file = path.join(env.cwd, '.jira-agent.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.fields.flagged = null;
    fs.writeFileSync(file, JSON.stringify(cfg));
  }
  const code = await run(argv, env.deps);
  return { code, env, ...env.io.text() };
}
const commentTexts = (env, key) => env.state.issueByKey(key).comments.map((c) => adfToText(c.body));
const issueLinks = (env, key) => env.state.renderIssue(env.state.issueByKey(key)).fields.issuelinks;
const descriptionOf = (env, key) => adfToText(env.state.renderIssue(env.state.issueByKey(key)).fields.description);
const linkPosts = (env) => env.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/issueLink'));
const puts = (env) => env.calls.filter((c) => c.method === 'PUT');
// This board's Sub-task workflow only closes from In Progress; open it up from To Do.
const closableFromTodo = (seed) => {
  seed.workflows['Sub-task']['To Do'].push({ id: '31', name: 'Done', to: 'Done' });
};
const addInward = (key, type, from) => (seed) => {
  seed.issues.find((i) => i.key === key).links.push({ type, inward: from });
};

test('block creates Blocks links blocker->blocked and flags on first blocker', async () => {
  const r = await jac(['block', 'TEAM-9', '--on', 'TEAM-10,TEAM-13']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(linkPosts(r.env).length, 2);
  const inward = issueLinks(r.env, 'TEAM-9').filter((l) => l.inwardIssue).map((l) => l.inwardIssue.key).sort();
  assert.deepEqual(inward, ['TEAM-10', 'TEAM-13']);
  assert.equal(r.env.state.issueByKey('TEAM-9').flagged, true);
  assert.deepEqual(commentTexts(r.env, 'TEAM-9'), ['Flagged by jac: blocked by TEAM-10, TEAM-13']);
});

test('block on an already blocked item adds the link without flagging again', async () => {
  const r = await jac(['block', 'TEAM-15', '--on', 'TEAM-10']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(linkPosts(r.env).length, 1);
  assert.deepEqual(commentTexts(r.env, 'TEAM-15'), []);
  assert.equal(puts(r.env).length, 0);
});

test('block --on-pr adds one Waiting on PR line (idempotent)', async () => {
  const env = boardEnv();
  assert.equal(await run(['block', 'TEAM-9', '--on-pr', '57'], env.deps), 0, env.io.text().stderr);
  assert.equal(await run(['block', 'TEAM-9', '--on-pr', '57'], env.deps), 0, env.io.text().stderr);
  const text = descriptionOf(env, 'TEAM-9');
  assert.equal(text.split('Waiting on PR: https://github.com/example/app/pull/57').length - 1, 1, text);
  assert.equal(puts(env).length, 1);
  assert.equal(env.state.issueByKey('TEAM-9').flagged, false);
});

// A description a person wrote in the Jira editor: a meta line, a smart link,
// a table and an image. None of it survives a text round trip.
const RICH = {
  version: 1,
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'With: Alex Rivera' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Spec: ' }, { type: 'inlineCard', attrs: { url: 'https://example.com/spec' } }] },
    { type: 'table', attrs: { isNumberColumnEnabled: false, layout: 'default' }, content: [{ type: 'tableRow', content: [{ type: 'tableCell', attrs: {}, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'cell', marks: [{ type: 'em' }] }] }] }] }] },
    { type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { id: 'abc-123', type: 'file', collection: 'jira-1-attachments', width: 640, height: 480 } }] },
  ],
};

test('block --on-pr inserts one paragraph and leaves every other node byte-for-byte', async () => {
  const env = boardEnv();
  env.state.issueByKey('TEAM-9').description = JSON.parse(JSON.stringify(RICH));
  assert.equal(await run(['block', 'TEAM-9', '--on-pr', '57'], env.deps), 0, env.io.text().stderr);
  const after = JSON.parse(JSON.stringify(env.state.issueByKey('TEAM-9').description));
  assert.equal(after.content.length, RICH.content.length + 1);
  const [inserted] = after.content.splice(1, 1);
  assert.equal(adfToText({ type: 'doc', content: [inserted] }), 'Waiting on PR: https://github.com/example/app/pull/57');
  assert.equal(JSON.stringify(after), JSON.stringify(RICH));
  // The UI-pasted smart link form is read back as a Waiting on PR line.
  assert.match(descriptionOf(env, 'TEAM-9'), /Waiting on PR: https:\/\/github\.com\/example\/app\/pull\/57/);
});

test('block --on-pr recognizes a Waiting on PR line pasted as a smart link', async () => {
  const env = boardEnv();
  env.state.issueByKey('TEAM-9').description = {
    version: 1,
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Waiting on PR: ' }, { type: 'inlineCard', attrs: { url: 'https://github.com/example/app/pull/57' } }] }],
  };
  assert.equal(await run(['block', 'TEAM-9', '--on-pr', '57'], env.deps), 0, env.io.text().stderr);
  assert.equal(puts(env).length, 0);
  assert.match(env.io.text().stdout, /already up to date/);
});

test('block leaves a flag a person set by hand alone (no setFlag, no jac marker)', async () => {
  const r = await jac(['block', 'TEAM-9', '--on', 'TEAM-10'], {
    mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-9').flagged = true; },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(puts(r.env).length, 0);
  assert.deepEqual(commentTexts(r.env, 'TEAM-9'), []);
  assert.equal(r.env.state.issueByKey('TEAM-9').flagged, true);
});

test('block --on-pr honors --repo', async () => {
  const r = await jac(['block', 'TEAM-9', '--on-pr', '8', '--repo', 'other/lib']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(descriptionOf(r.env, 'TEAM-9'), /Waiting on PR: https:\/\/github\.com\/other\/lib\/pull\/8/);
});

test('block needs --on or --on-pr, and refuses blocking itself', async () => {
  let r = await jac(['block', 'TEAM-9']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--on/);
  r = await jac(['block', 'TEAM-9', '--on', 'TEAM-9']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /itself/);
  assert.equal(linkPosts(r.env).length, 0);
});

test('done on a blocker pings the blocked item assignee with a mention and clears the jac flag', async () => {
  const env = boardEnv({ mutate: closableFromTodo });
  assert.equal(await run(['block', 'TEAM-9', '--on', 'TEAM-16'], env.deps), 0, env.io.text().stderr);
  assert.equal(env.state.issueByKey('TEAM-9').flagged, true);
  assert.equal(await run(['done', 'TEAM-16', '--note', 'creds received'], env.deps), 0, env.io.text().stderr);
  const comments = env.state.issueByKey('TEAM-9').comments;
  const ping = comments[comments.length - 2];
  assert.equal(adfToText(ping.body), '@Alex Rivera Unblocked: TEAM-16 (Need: API credentials from vendor) is done.');
  assert.match(JSON.stringify(ping.body), /"type":"mention"/);
  assert.match(JSON.stringify(ping.body), /acc-alex/);
  assert.equal(adfToText(comments[comments.length - 1].body), 'Flag cleared by jac');
  assert.equal(env.state.issueByKey('TEAM-9').flagged, false);
  // TEAM-15 (seeded block, flag not set by jac) is pinged as well.
  assert.match(commentTexts(env, 'TEAM-15').join('\n'), /Unblocked: TEAM-16/);
  assert.match(env.io.text().stdout, /pinged/);
});

test('done on one of two blockers pings nobody', async () => {
  const r = await jac(['done', 'TEAM-16', '--note', 'x'], {
    mutate: (seed) => { closableFromTodo(seed); addInward('TEAM-15', 'Blocks', 'TEAM-10')(seed); },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(commentTexts(r.env, 'TEAM-15'), []);
  assert.doesNotMatch(r.stdout, /pinged/);
});

test('a manually set flag is not cleared', async () => {
  const r = await jac(['done', 'TEAM-16', '--note', 'x'], {
    mutate: (seed) => {
      closableFromTodo(seed);
      seed.issues.find((i) => i.key === 'TEAM-15').flagged = true;
    },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.env.state.issueByKey('TEAM-15').flagged, true);
  assert.match(commentTexts(r.env, 'TEAM-15').join('\n'), /Unblocked: TEAM-16/);
  assert.doesNotMatch(commentTexts(r.env, 'TEAM-15').join('\n'), /Flag cleared/);
});

test('an assignee outside config.people is pinged by plain name', async () => {
  const r = await jac(['done', 'TEAM-16', '--note', 'x'], {
    mutate: (seed) => {
      closableFromTodo(seed);
      seed.issues.find((i) => i.key === 'TEAM-15').assignee = 'acc-pat';
    },
  });
  assert.equal(r.code, 0, r.stderr);
  const [ping] = r.env.state.issueByKey('TEAM-15').comments;
  assert.equal(adfToText(ping.body), 'Pat Quinn Unblocked: TEAM-16 (Need: API credentials from vendor) is done.');
  assert.doesNotMatch(JSON.stringify(ping.body), /"type":"mention"/);
});

test('a failing ping warns and does not fail the close', async () => {
  const env = boardEnv({ mutate: closableFromTodo });
  const real = env.deps.transport;
  env.deps.transport = {
    ...real,
    request: (method, route, opts) => (method === 'POST' && route.endsWith('/issue/TEAM-15/comment')
      ? Promise.reject(new Error('boom'))
      : real.request(method, route, opts)),
  };
  const code = await run(['done', 'TEAM-16', '--note', 'x'], env.deps);
  const { stdout, stderr } = env.io.text();
  assert.equal(code, 0, stderr);
  assert.equal(env.state.issueByKey('TEAM-16').status, 'Done');
  assert.match(stderr, /could not ping TEAM-15/);
  assert.match(stdout, /done TEAM-16/);
});

test('decide on a blocker pings too', async () => {
  const r = await jac(['decide', 'TEAM-7', '--by', 'alex', '--answer', 'ship it'], {
    mutate: (seed) => { closableFromTodo(seed); addInward('TEAM-9', 'Blocks', 'TEAM-7')(seed); },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.match(commentTexts(r.env, 'TEAM-9').join('\n'), /Unblocked: TEAM-7/);
});

test('no flagged field configured -> links only, one warning', async () => {
  const r = await jac(['block', 'TEAM-9', '--on', 'TEAM-10,TEAM-13'], { noFlagField: true });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr.split('no Flagged field configured').length - 1, 1, r.stderr);
  assert.match(r.stderr, /run jac workflow discover/);
  assert.equal(linkPosts(r.env).length, 2);
  assert.equal(puts(r.env).length, 0);
  assert.deepEqual(commentTexts(r.env, 'TEAM-9'), []);
});

test('unblock removes the link and clears the jac flag when none remain', async () => {
  const env = boardEnv();
  assert.equal(await run(['block', 'TEAM-9', '--on', 'TEAM-10'], env.deps), 0, env.io.text().stderr);
  assert.equal(await run(['unblock', 'TEAM-9', '--from', 'TEAM-10'], env.deps), 0, env.io.text().stderr);
  assert.deepEqual(issueLinks(env, 'TEAM-9'), []);
  assert.equal(env.state.issueByKey('TEAM-9').flagged, false);
  assert.equal(commentTexts(env, 'TEAM-9').pop(), 'Flag cleared by jac');
});

test('unblock leaves a manual flag alone, and refuses a link that is not there', async () => {
  let r = await jac(['unblock', 'TEAM-15', '--from', 'TEAM-16'], {
    mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-15').flagged = true; },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.env.state.issueByKey('TEAM-15').flagged, true);
  assert.deepEqual(issueLinks(r.env, 'TEAM-15'), []);
  r = await jac(['unblock', 'TEAM-15', '--from', 'TEAM-10']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not blocked by TEAM-10/);
});

test('unblock refuses without --from', async () => {
  const r = await jac(['unblock', 'TEAM-15']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--from/);
});
