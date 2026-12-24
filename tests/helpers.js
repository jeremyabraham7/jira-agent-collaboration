'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeJira } = require('../lib/transport/fake');
const { run } = require('../lib/cli/main');
const { adfToText } = require('../lib/adf');
const { emptyChangeRequest, keysOf, refTools } = require('../lib/codehost/core');
const { createFakeCodeHost } = require('../lib/codehost/fake');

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

// A normalized ChangeRequest for the fake code host: GitHub example/app, open,
// by sam-o, then `overrides`; `url` and `keys` (project key TEAM) are computed
// when not given, because the code-host fake does not derive keys.
function cr(overrides = {}) {
  const made = {
    ...emptyChangeRequest(),
    provider: 'github', host: 'github.com', project: 'example/app', state: 'open',
    author: { login: 'sam-o' }, updatedAt: '2026-11-23T09:00:00.000Z',
    // As GitHub's list read gives them; a GitLab summary read would say false.
    reviewerStatesRead: true,
    ...overrides,
  };
  if (!Object.hasOwn(overrides, 'url')) made.url = refTools(made.provider, made.host).urlFor(made.project, made.id);
  if (!Object.hasOwn(overrides, 'keys')) made.keys = keysOf(made, 'TEAM');
  return made;
}

// The code-host fake for example/app with me = alex-r.
function fakeHost(changeRequests = [], options = {}) {
  return createFakeCodeHost({ project: 'example/app', me: { login: 'alex-r' }, changeRequests, ...options });
}

// Everything a command test needs: the epic-board fixture in a fake Jira,
// EPIC_CONFIG (after `mutate(seed, config)` on deep copies) in .jira-agent.json
// in a temp repo dir, a private cache dir, `git rev-parse` answering `branch`
// and `git remote get-url origin` answering `remote` (null makes either fail),
// and deps.codeHost = `codeHost` or an empty fakeHost. Dates are pinned:
// JAC_TODAY 2026-11-23. `jac(argv)` runs one command with fresh output streams.
function epicEnv({ branch = null, remote = 'git@github.com:example/app.git', env = {}, mutate, codeHost } = {}) {
  const seed = loadFixture('epic-board');
  const config = JSON.parse(JSON.stringify(EPIC_CONFIG));
  if (mutate) mutate(seed, config);
  const fake = createFakeJira(seed);
  const cwd = tmpDir('jac-repo-');
  const cacheDir = tmpDir('jac-cache-');
  fs.writeFileSync(path.join(cwd, '.jira-agent.json'), JSON.stringify(config));
  const io = capture();
  // `git remote get-url origin` answers `remote`; a bare `git remote` lists
  // origin when there is a remote; `git config` and `git symbolic-ref` (the
  // default-branch lookups) fail; anything else answers `branch`.
  const exec = (cmd, args, opts, cb) => {
    let answer = branch;
    if (cmd === 'git' && args[0] === 'remote') answer = args.length === 1 ? (remote === null ? null : 'origin') : remote;
    else if (cmd === 'git' && (args[0] === 'config' || args[0] === 'symbolic-ref')) answer = null;
    if (answer === null) cb(new Error('not a git repository'));
    else cb(null, `${answer}\n`, '');
  };
  const deps = {
    env: { JAC_TODAY: '2026-11-23', JAC_NOW: '2026-11-23T12:00:00.000Z', JAC_CACHE_DIR: cacheDir, ...env },
    cwd, stdout: io.stdout, stderr: io.stderr, transport: noTransitionComment(fake.transport), exec, codeHost: codeHost || fakeHost([]),
  };
  const result = { ...fake, io, deps, cwd, cacheDir, config };
  result.jac = async (argv) => {
    const out = capture();
    deps.stdout = out.stdout;
    deps.stderr = out.stderr;
    const code = await run(argv, deps);
    return { code, ...out.text() };
  };
  return result;
}

// Fails the test on any transition request that carries `update.comment`:
// Jira Cloud drops it on a transition without a screen (the fake drops it
// too), so jac must post a move's comment as its own request.
function noTransitionComment(transport) {
  return {
    request: async (method, p, opts) => {
      const body = opts && opts.body;
      if (/\/transitions$/.test(String(p).split('?')[0]) && body && body.update && Object.hasOwn(body.update, 'comment')) {
        throw new assert.AssertionError({ message: `update.comment sent on ${method} ${p}: post the comment with addComment after the move` });
      }
      return transport.request(method, p, opts);
    },
  };
}

// Makes the env's transport throw (like a dropped connection) on the first
// request `match(method, path)` accepts; later requests go through.
function failOnce(env, match) {
  const inner = env.deps.transport;
  let failed = false;
  env.deps.transport = {
    request: async (method, p, opts) => {
      if (!failed && match(String(method).toUpperCase(), String(p))) {
        failed = true;
        throw new Error('socket hang up');
      }
      return inner.request(method, p, opts);
    },
  };
}

const isWrite = (c) => c.method !== 'GET' && !c.path.endsWith('/search/jql');
// Every request the fake received that changes something (searches are reads).
const writes = (env) => env.calls.filter(isWrite);
const commentTexts = (env, key) => env.state.issueByKey(key).comments.map((c) => adfToText(c.body));
const descriptionText = (env, key) => adfToText(env.state.issueByKey(key).description);

// A stored fake record as a plain copy: account ids for people, the type by
// name, `start` from the start-date field, fixVersions as { id, name }.
function recordOf(env, rec) {
  const m = env.state;
  const startId = m.startDateId;
  return {
    key: rec.key, id: rec.id, type: m.typeOf(rec).name, typeId: rec.typeId, status: rec.status,
    parent: rec.parent, summary: rec.summary, labels: [...rec.labels],
    assignee: rec.assignee, reporter: rec.reporter, duedate: rec.duedate,
    start: (startId && rec.custom[startId]) || null,
    description: rec.description === null ? null : JSON.parse(JSON.stringify(rec.description)),
    fixVersions: rec.fixVersions.map((vid) => { const v = m.versionByRef({ id: vid }); return { id: v.id, name: v.name }; }),
    sprints: JSON.parse(JSON.stringify(rec.sprints)), watchers: [...rec.watchers],
    flagged: rec.flagged, resolution: rec.resolution ? { ...rec.resolution } : null,
  };
}

// The issue the last successful POST /issue made (see recordOf), or null.
function created(env) {
  const keys = env.state.created;
  return keys.length ? recordOf(env, env.state.issueByKey(keys[keys.length - 1])) : null;
}

// The sub-tasks under `key`, in key order (see recordOf).
function stepsOf(env, key) {
  const parent = env.state.issueByKey(key).key;
  return [...env.state.issues.values()]
    .filter((r) => r.parent === parent && env.state.typeOf(r).subtask)
    .sort((a, b) => Number(a.key.split('-').pop()) - Number(b.key.split('-').pop()))
    .map((r) => recordOf(env, r));
}

module.exports = {
  capture, tmpDir, loadFixture, EPIC_CONFIG, epicConfig,
  epicEnv, cr, fakeHost, failOnce, writes, commentTexts, descriptionText, created, stepsOf,
};
