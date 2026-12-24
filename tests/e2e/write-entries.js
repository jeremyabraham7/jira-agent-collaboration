'use strict';
// The write invocations of tests/e2e/dry-run.test.js, shared so every write
// command is held to the same table by other suites (the stale-copy guard
// sweep in tests/cli/main.test.js). Add every new write command here. Not a
// test file itself: bare `node --test` does not load it (no .test.js suffix);
// `node --test tests/e2e/` does, as a file with zero tests.
//
// An entry is { argv, mutate?, codeHost?, before?, expect?, reject? }: `mutate(seed,
// config)` and `codeHost` go to epicEnv, `before(env)` runs (and may write)
// before the run, for entries that need a seeded wait or similar state, and
// each `expect` pattern must appear in the printed dry run, each `reject`
// pattern must not.
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, cr, fakeHost } = require('../helpers');

// A move with a comment is two writes, the transition first, then the
// comment on its own (never `update.comment` on the transition).
const MOVE_THEN_COMMENT = (key) => new RegExp(`DRY RUN POST /rest/api/3/issue/${key}/transitions\\n[\\s\\S]*DRY RUN POST /rest/api/3/issue/${key}/comment\\n`);
const NO_UPDATE = /"update"/;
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
// Tasks reach Done only from In Review (done on a need, decide go round).
const reviewOnlyTasks = (seed) => {
  const flow = seed.workflows.Task;
  for (const from of ['To Do', 'In Progress', 'Parked']) flow[from] = flow[from].filter((t) => t.to !== 'Done');
};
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
// sync-reviews --apply hand-back: PR #44 asks for changes while TEAM-11 is In Review.
const pr44Changes = () => fakeHost([cr({ id: 44, title: 'TEAM-11 address autocomplete', reviewers: [{ login: 'jo-l', state: 'changes_requested' }] })]);
// split links each new item from the original with the site's "Issue split" type.
const splitLink = (seed, config) => {
  seed.linkTypes.push({ id: '10002', name: 'Issue split', inward: 'split from', outward: 'split to' });
  config.links.split = { id: '10002', name: 'Issue split' };
};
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
  // start TEAM-15 moves it and takes it (unassigned); TEAM-19 is a step.
  { argv: ['start', 'TEAM-15'], expect: [/DRY RUN POST \/rest\/api\/3\/issue\/TEAM-15\/transitions/, /DRY RUN PUT \/rest\/api\/3\/issue\/TEAM-15\/assignee/] },
  { argv: ['start', 'TEAM-19'], expect: [/DRY RUN POST \/rest\/api\/3\/issue\/TEAM-19\/transitions/] },
  // start --resume moves TEAM-11 back from In Review, with no comment.
  { argv: ['start', 'TEAM-11', '--resume'], expect: [/DRY RUN POST \/rest\/api\/3\/issue\/TEAM-11\/transitions/] },
  { argv: ['done', 'TEAM-12', '--note', 'merged'], expect: [MOVE_THEN_COMMENT('TEAM-12')], reject: [NO_UPDATE] },
  { argv: ['done', 'TEAM-10', '--force'] },
  // done TEAM-13 unblocks TEAM-17 (jac's flag): the ping and the flag clear stay dry too.
  { argv: ['done', 'TEAM-13'], mutate: jacFlag17, expect: [PROPERTY_DELETE('TEAM-17')] },
  { argv: ['done', 'TEAM-18', '--note', 'checked'] },
  { argv: ['done', 'TEAM-18', '--changes', 'rename the field'], expect: [/DRY RUN POST \/rest\/api\/3\/issue\/TEAM-18\/transitions/, MOVE_THEN_COMMENT('TEAM-11')], reject: [NO_UPDATE] },
  { argv: ['decide', 'TEAM-14', '--by', 'alex', '--answer', 'Use the hosted checkout'], expect: [MOVE_THEN_COMMENT('TEAM-14'), /Decided by Alex Rivera/], reject: [NO_UPDATE] },
  { argv: ['decide', 'TEAM-20', '--by', 'alex', '--answer', 'Not needed', '--wont-do'] },
  // A workflow that reaches Done only from In Review: done on a need and
  // decide show the first move only (the next depend on the workflow).
  { argv: ['done', 'TEAM-13', '--note', 'sent'], mutate: reviewOnlyTasks, expect: [/DRY RUN POST \/rest\/api\/3\/issue\/TEAM-13\/transitions/, /the moves after that depend on the workflow/], reject: [/"id": "31"/] },
  { argv: ['decide', 'TEAM-14', '--by', 'alex', '--answer', 'Hosted', '--wont-do'], mutate: reviewOnlyTasks, expect: [/the moves after that depend on the workflow/], reject: [/Decided by/] },
  { argv: ['block', 'TEAM-10', '--on', 'TEAM-13'], expect: [PROPERTY_PUT] },
  { argv: ['block', 'TEAM-10', '--on', 'TEAM-13,#57', '--reason', 'needs the API change'], codeHost: pr57(), expect: [PROPERTY_PUT] },
  { argv: ['unblock', 'TEAM-17', '--from', 'TEAM-13'], mutate: jacFlag17, expect: [PROPERTY_DELETE('TEAM-17')] },
  { argv: ['unblock', 'TEAM-10', '--from', '#57'], mutate: waitingOn57, codeHost: pr57(), expect: [PROPERTY_DELETE('TEAM-10')] },
  { argv: ['link', 'TEAM-10', '41'], codeHost: pr41(), expect: [/DRY RUN POST \/rest\/api\/3\/issue\/TEAM-10\/remotelink/] },
  { argv: ['link', 'TEAM-10', '41', '--hand-to', 'jo'], codeHost: pr41(), expect: [MOVE_THEN_COMMENT('TEAM-10'), /please review /], reject: [NO_UPDATE] },
  // One part of several: the hand-off comment alone, no transition.
  { argv: ['link', 'TEAM-10', '41', '--hand-to', 'jo', '--part'], codeHost: pr41(), expect: [/DRY RUN POST \/rest\/api\/3\/issue\/TEAM-10\/comment/], reject: [/\/transitions/] },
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
  // Hand-backs of an item in review: by hand (naming its one PR), and by sync-reviews.
  { argv: ['done', 'TEAM-11', '--changes', 'rename the field'], codeHost: pr44(), expect: [MOVE_THEN_COMMENT('TEAM-11')], reject: [NO_UPDATE] },
  { argv: ['sync-reviews', '--apply'], codeHost: pr44Changes(), expect: [MOVE_THEN_COMMENT('TEAM-11'), /Changes requested by Jo Lindqvist on /], reject: [NO_UPDATE] },
  { argv: ['done', 'TEAM-11', '--changes', 'the total is wrong'], mutate: (seed, config) => { statusMode(seed, config); seed.issues.find((i) => i.key === 'TEAM-11').status = 'Verifying'; } },
  // split: the new items, the split links, the order (Blocks links, no flag) and the rename.
  { argv: ['split', 'TEAM-10', 'Wallet buttons', 'Saved cards'], expect: [/DRY RUN POST \/rest\/api\/3\/issue\n/, /DRY RUN POST \/rest\/api\/3\/issue\/TEAM-10\/comment/] },
  { argv: ['split', 'TEAM-12', 'Round per line', '--in-order', '--assignee', 'jo'], mutate: splitLink, expect: [/DRY RUN POST \/rest\/api\/3\/issueLink/], reject: [/properties\/jac\.flag/] },
  { argv: ['split', 'TEAM-10', 'Wallet buttons', '--retitle', 'Card form'], expect: [/DRY RUN PUT \/rest\/api\/3\/issue\/TEAM-10\n/] },
];

module.exports = { ENTRIES, READ_POSTS };
