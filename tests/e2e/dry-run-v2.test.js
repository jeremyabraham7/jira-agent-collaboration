'use strict';
// Review Focus 4 on the Epic board: under --dry-run no write reaches the
// transport; reads (GET and the search POSTs) still do. Each ported command adds
// its entries here (the old dry-run.test.js went with drift, its last command).
//
// An entry is { argv, mutate?, codeHost?, before?, expect? }: `mutate(seed,
// config)` and `codeHost` go to epicEnv, `before(env)` runs (and may write)
// before the dry run, for entries that need a seeded wait or similar state,
// and each `expect` pattern must appear in the printed dry run.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { epicEnv, tmpDir, cr, fakeHost } = require('../helpers');

const READ_POSTS = new Set(['/rest/api/3/search/jql', '/rest/api/3/search/approximate-count']);
const file = path.join(tmpDir('jac-e2e-'), 'findings.md');
fs.writeFileSync(file, '# findings');
const withUpdates = (seed) => {
  seed.issues.find((i) => i.key === 'TEAM-1').comments = [
    { author: 'acc-alex', body: 'Updates (Alex Rivera)\n\n- 2026-11-20: Form wired', created: '2026-11-20T10:00:00.000Z' },
  ];
};
// TEAM-17's flag is jac's (issue property jac.flag), so clearing it is printed too.
const jacFlag17 = (seed) => {
  seed.issues.find((i) => i.key === 'TEAM-17').properties = { 'jac.flag': { by: 'acc-alex', at: '2026-11-19T10:00:00.000Z' } };
};
const PROPERTY_PUT = /DRY RUN PUT \/rest\/api\/3\/issue\/TEAM-10\/properties\/jac\.flag/;
const PROPERTY_DELETE = (key) => new RegExp(`DRY RUN DELETE /rest/api/3/issue/${key}/properties/jac\\.flag`);
// block on a change request reads it from the code host; unblock --from #57 needs a recorded wait.
const pr57 = () => fakeHost([cr({ id: 57, title: 'API change' })]);
const waitingOn57 = (seed) => {
  const ten = seed.issues.find((i) => i.key === 'TEAM-10');
  ten.remoteLinks = [{
    globalId: 'jac-wait:https://github.com/example/app/pull/57',
    relationship: 'waits on',
    object: { url: 'https://github.com/example/app/pull/57', title: 'PR #57: API change' },
  }];
  // ...and jac flagged it for that wait.
  ten.flagged = true;
  ten.properties = { 'jac.flag': { by: 'acc-alex', at: '2026-11-19T10:00:00.000Z' } };
};
// link reads PR #41 (and PR #44 for TEAM-11, whose Verify step TEAM-18 is overdue).
const pr41 = () => fakeHost([cr({ id: 41, title: 'TEAM-10 build the form', sourceBranch: 'feat/team-10-form' })]);
const pr44 = () => fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete' })]);
const overdue18 = (seed) => { seed.issues.find((i) => i.key === 'TEAM-18').duedate = '2026-11-20'; };
const statusMode = (seed, config) => {
  config.verify = { mode: 'status' };
  config.fields.reviewer = 'customfield_10030';
  seed.createmetaFields.Story.push('customfield_10030');
};
// drift --fix: the wait on #57 is over (merged), and TEAM-17 carries an orphan jac.flag mark.
const pr57Merged = () => fakeHost([cr({ id: 57, title: 'API change', state: 'merged' })]);
const orphan17 = (seed) => {
  waitingOn57(seed);
  const t17 = seed.issues.find((i) => i.key === 'TEAM-17');
  t17.flagged = false;
  t17.properties = { 'jac.flag': { by: 'acc-alex', at: '2026-11-19T10:00:00.000Z' } };
};
// sync-reviews --apply: PR #41 asks jo-l for a review while TEAM-10 is In Progress.
const pr41Requested = () => fakeHost([cr({ id: 41, title: 'TEAM-10 build the form', reviewers: [{ login: 'jo-l', state: 'requested' }] })]);
const BRIEF = 'Options\n- A: send on signup\n- B: send after a day\nRecommendation: B';

const ENTRIES = [
  { argv: ['add', 'TEAM-1', 'work', 'Build the form', '--assignee', 'sam', '--with', 'jo', '--release', '1.5'] },
  { argv: ['add', 'TEAM-1', 'need', 'Logo files', '--assignee', 'sam', '--notes', 'SVGs please', '--with', 'jo'] },
  { argv: ['add', 'TEAM-1', 'decision', 'Pick a font', '--with', 'sam', '--assignee', 'alex', '--notes', 'two options'] },
  { argv: ['add', 'TEAM-2', 'decision', 'Choose the sender', '--blocks-start', '--notes', BRIEF, '--asked-by', 'sam'] },
  { argv: ['assign', 'TEAM-15', '--to', 'sam'] },
  { argv: ['assign', 'TEAM-10', '--to', 'none'] },
  { argv: ['comment', 'TEAM-10', '--text', 'a comment'] },
  { argv: ['note', 'TEAM-1', '--text', 'an update'], mutate: withUpdates },
  { argv: ['note', 'TEAM-2', '--text', 'first update'] },
  { argv: ['attach', 'TEAM-10', file, '--summary', 'what I found'] },
  { argv: ['release', '1.5', 'TEAM-10', 'TEAM-13'] },
  { argv: ['done', 'TEAM-12', '--note', 'merged'] },
  { argv: ['done', 'TEAM-10', '--force'] },
  // done TEAM-13 unblocks TEAM-17 (jac's flag): the ping and the flag clear stay dry too.
  { argv: ['done', 'TEAM-13'], mutate: jacFlag17, expect: [PROPERTY_DELETE('TEAM-17')] },
  { argv: ['done', 'TEAM-18', '--note', 'checked'] },
  { argv: ['done', 'TEAM-18', '--changes', 'rename the field'] },
  { argv: ['decide', 'TEAM-14', '--by', 'alex', '--answer', 'Use the hosted checkout'] },
  { argv: ['decide', 'TEAM-20', '--by', 'alex', '--answer', 'Not needed', '--wont-do'] },
  { argv: ['block', 'TEAM-10', '--on', 'TEAM-13'], expect: [PROPERTY_PUT] },
  { argv: ['block', 'TEAM-10', '--on', 'TEAM-13,#57', '--reason', 'needs the API change'], codeHost: pr57(), expect: [PROPERTY_PUT] },
  { argv: ['unblock', 'TEAM-17', '--from', 'TEAM-13'], mutate: jacFlag17, expect: [PROPERTY_DELETE('TEAM-17')] },
  { argv: ['unblock', 'TEAM-10', '--from', '#57'], mutate: waitingOn57, codeHost: pr57(), expect: [PROPERTY_DELETE('TEAM-10')] },
  { argv: ['link', 'TEAM-10', '41'], codeHost: pr41(), expect: [/DRY RUN POST \/rest\/api\/3\/issue\/TEAM-10\/remotelink/] },
  { argv: ['link', 'TEAM-10', '41', '--hand-to', 'jo'], codeHost: pr41(), expect: [/DRY RUN POST \/rest\/api\/3\/issue\/TEAM-10\/transitions/] },
  { argv: ['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify', '--env', 'staging'], codeHost: pr41(), expect: [/DRY RUN POST \/rest\/api\/3\/issue\n/] },
  { argv: ['link', 'TEAM-11', '44', '--hand-to', 'jo', '--for', 'verify'], mutate: overdue18, codeHost: pr44(), expect: [/DRY RUN PUT \/rest\/api\/3\/issue\/TEAM-18\n/] },
  { argv: ['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'verify'], mutate: statusMode, codeHost: pr41(), expect: [/DRY RUN PUT \/rest\/api\/3\/issue\/TEAM-10\n/] },
  { argv: ['link', 'TEAM-10', '41', '--hand-to', 'jo', '--for', 'ux-check', '--hold', 'copy check'], codeHost: pr41(), expect: [PROPERTY_PUT] },
  { argv: ['link', 'TEAM-10', '41', '--notify', 'jo', '--note', 'cents now', '--self-review', 'copy only'], codeHost: pr41(), expect: [/DRY RUN POST \/rest\/api\/3\/issue\/TEAM-10\/comment/] },
  {
    argv: ['drift', '--fix'],
    mutate: orphan17,
    codeHost: pr57Merged(),
    expect: [/DRY RUN DELETE \/rest\/api\/3\/issue\/TEAM-10\/remotelink\//, PROPERTY_DELETE('TEAM-10'), PROPERTY_DELETE('TEAM-17')],
  },
  { argv: ['sync-reviews', '--apply'], codeHost: pr41Requested(), expect: [/DRY RUN POST \/rest\/api\/3\/issue\/TEAM-10\/transitions/] },
  { argv: ['done', 'TEAM-11', '--changes', 'the total is wrong'], mutate: (seed, config) => { statusMode(seed, config); seed.issues.find((i) => i.key === 'TEAM-11').status = 'Verifying'; } },
];

for (const entry of ENTRIES) {
  const { argv } = entry;
  test(`dry-run sends no write: ${argv.filter((a) => !a.startsWith('--')).slice(0, 3).join(' ')}`, async () => {
    const env = epicEnv({ mutate: entry.mutate, codeHost: entry.codeHost });
    if (entry.before) await entry.before(env);
    const seen = env.calls.length;
    const { code, stdout, stderr } = await env.jac([...argv, '--dry-run']);
    assert.equal(code, 0, stderr);
    for (const c of env.calls.slice(seen)) {
      const ok = c.method === 'GET' || (c.method === 'POST' && READ_POSTS.has(c.path));
      assert.ok(ok, `${argv[0]} leaked ${c.method} ${c.path}`);
    }
    assert.match(stdout, /DRY RUN (POST|PUT|DELETE)/);
    for (const pattern of entry.expect || []) assert.match(stdout, pattern);
  });
}
