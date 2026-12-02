'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A pair of writable streams that record what was written.
function capture() {
  const out = [];
  const err = [];
  return {
    stdout: { write: (s) => { out.push(String(s)); return true; } },
    stderr: { write: (s) => { err.push(String(s)); return true; } },
    text: () => ({ stdout: out.join(''), stderr: err.join('') }),
  };
}

function tmpDir(prefix = 'jac-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// A deep copy of tests/fixtures/<name>.json, safe to mutate.
function loadFixture(name) {
  const file = path.join(__dirname, 'fixtures', `${name}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// The jac config that matches tests/fixtures/team-board.json (see its _notes).
const BOARD_CONFIG = {
  site: 'fake.atlassian.net',
  project: { key: 'TEAM', id: '10000' },
  hierarchy: { initiative: 'Epic', focus: ['Task', 'Bug'], item: 'Sub-task' },
  issueTypeIds: { Epic: '10001', Task: '10002', Bug: '10003', 'Sub-task': '10004' },
  initiatives: {
    Launch: { epic: 'TEAM-1', branches: ['feat/launch-*'] },
    Platform: { epic: 'TEAM-2', branches: ['feat/platform/*'] },
  },
  stages: {
    backlog: ['To Do'], developing: ['In Progress'], 'in-review': ['In Review'], testing: ['Testing'], done: ['Done'],
  },
  actions: {
    item: { start: 'Start', 'submit-review': 'Request review', 'request-changes': 'Back to work', approve: 'Done', close: 'Done' },
    focus: { start: 'Start', close: 'Done', 'submit-review': 'Request review' },
  },
  people: {
    alex: { accountId: 'acc-alex', name: 'Alex Rivera', github: 'alex-r' },
    sam: { accountId: 'acc-sam', name: 'Sam Okafor', github: 'sam-o' },
    jo: { accountId: 'acc-jo', name: 'Jo Lindqvist', github: 'jo-l' },
  },
  fields: { flagged: 'customfield_10021', startDate: 'customfield_10015' },
  github: { repos: ['example/app'], defaultRepo: 'example/app' },
};

// A normalized board config (deep copy), optionally overlaid with `extra`.
function boardConfig(extra) {
  const { normalizeConfig } = require('./../lib/config');
  return normalizeConfig({ ...JSON.parse(JSON.stringify(BOARD_CONFIG)), ...(extra || {}) });
}

// The v2 (Jira-native) config: types, statuses and transitions by id. Ids match
// the Epic-based fixture the new model's tests use.
const EPIC_CONFIG = {
  site: 'fake.atlassian.net',
  project: { key: 'TEAM', id: '10000' },
  types: {
    focus: { id: '10001', name: 'Epic' },
    work: [{ id: '10002', name: 'Story' }, { id: '10003', name: 'Task' }, { id: '10005', name: 'Bug' }],
    task: { id: '10003', name: 'Task' }, decision: null, step: { id: '10004', name: 'Sub-task' },
  },
  initiatives: {
    Launch: { epics: ['TEAM-1', 'TEAM-2'], branches: ['feat/launch-*'] },
    Platform: { epics: ['TEAM-3'], branches: ['feat/platform/*'] },
  },
  statuses: {
    10100: { name: 'To Do', category: 'new', stage: 'backlog' },
    10101: { name: 'In Progress', category: 'indeterminate', stage: 'developing' },
    10102: { name: 'In Review', category: 'indeterminate', stage: 'in-review' },
    10104: { name: 'Verifying', category: 'indeterminate', stage: 'verifying' },
    10103: { name: 'Done', category: 'done', stage: 'done' },
  },
  actions: {
    work: { start: '10101', 'submit-review': '10102', 'submit-verify': '10104', 'request-changes': '10101', close: '10103' },
    step: { start: '10101', close: '10103' },
  },
  resolutions: { done: '10000', wontDo: '10001' },
  links: { blocks: { id: '10000', name: 'Blocks' } },
  fields: { flagged: 'customfield_10021', startDate: 'customfield_10015', sprint: 'customfield_10020', reviewer: null },
  people: {
    alex: { accountId: 'acc-alex', name: 'Alex Rivera', login: 'alex-r' },
    sam: { accountId: 'acc-sam', name: 'Sam Okafor', login: 'sam-o' },
    jo: { accountId: 'acc-jo', name: 'Jo Lindqvist', login: 'jo-l' },
  },
  codeHost: { provider: 'github', projects: ['example/app'], defaultProject: 'example/app', devPanel: false },
};

// A normalized v2 config (deep copy), optionally overlaid with `extra`: each
// top-level key of `extra` replaces EPIC_CONFIG's before defaults are filled.
function epicConfig(extra) {
  const { normalizeConfig } = require('./../lib/config');
  return normalizeConfig({ ...JSON.parse(JSON.stringify(EPIC_CONFIG)), ...(extra || {}) });
}

// Everything a command test needs: the board in a fake Jira, a temp repo dir
// holding .jira-agent.json, a private snapshot cache dir and a deps object for
// run()/createContext(). `branch` is what the stubbed `git rev-parse` answers
// (null makes it fail). Dates are pinned: JAC_TODAY 2026-11-23.
function boardEnv({ branch = null, env = {}, mutate } = {}) {
  const { createFakeJira } = require('./../lib/transport/fake');
  const seed = loadFixture('team-board');
  if (mutate) mutate(seed);
  const fake = createFakeJira(seed);
  const cwd = tmpDir('jac-repo-');
  const cacheDir = tmpDir('jac-cache-');
  fs.writeFileSync(path.join(cwd, '.jira-agent.json'), JSON.stringify(BOARD_CONFIG));
  const io = capture();
  const exec = (cmd, args, opts, cb) => {
    if (branch === null) cb(new Error('not a git repository'));
    else cb(null, `${branch}\n`, '');
  };
  const deps = {
    env: { JAC_TODAY: '2026-11-23', JAC_NOW: '2026-11-23T12:00:00.000Z', JAC_CACHE_DIR: cacheDir, ...env },
    cwd, stdout: io.stdout, stderr: io.stderr, transport: fake.transport, exec,
  };
  return { ...fake, io, deps, cwd, cacheDir };
}

module.exports = { capture, tmpDir, loadFixture, BOARD_CONFIG, boardConfig, boardEnv, EPIC_CONFIG, epicConfig };
