'use strict';
// Shared by the PR-flow tests: a gh double, a jac runner that can run several
// commands against one board, and write/comment readers.

const { run } = require('../../lib/cli/main');
const { createGithub } = require('../../lib/github');
const { adfToText } = require('../../lib/adf');
const { boardEnv, capture } = require('../helpers');

const PR41 = {
  number: 41,
  title: 'feat(checkout): build the form',
  url: 'https://github.com/example/app/pull/41',
  author: { login: 'sam-o' },
  state: 'OPEN',
  isDraft: false,
  body: 'Closes TEAM-11',
  headRefName: 'feat/team-11-form',
};

// A gh whose `pr view` answers from `prs` and `pr list` with `list`; prs null
// fails like a missing CLI. `seen` records each gh argument list.
function fakeGh({ prs = [PR41], list = [], seen = [] } = {}) {
  return createGithub({
    exec: async (cmd, args) => {
      seen.push(args);
      if (prs === null) throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
      if (args[0] === 'auth') return 'ok';
      if (args[1] === 'list') return JSON.stringify(list);
      const pr = prs.find((p) => p.number === Number(args[2]));
      if (!pr) throw new Error(`no pull request ${args[2]}`);
      return JSON.stringify(pr);
    },
  });
}

// A board plus a runner; each call gets fresh stdout/stderr.
function board({ gh = fakeGh(), ...opts } = {}) {
  const env = boardEnv(opts);
  env.deps.gh = gh;
  env.jac = async (argv) => {
    const io = capture();
    env.deps.stdout = io.stdout;
    env.deps.stderr = io.stderr;
    const code = await run(argv, env.deps);
    return { code, ...io.text() };
  };
  return env;
}

// Makes the board's transport throw (like a dropped connection) on the first
// request `match(method, path)` accepts; later requests go through.
function failOnce(env, match) {
  const inner = env.deps.transport;
  let failed = false;
  env.deps.transport = {
    request: async (method, path, opts) => {
      if (!failed && match(String(method).toUpperCase(), String(path))) {
        failed = true;
        throw new Error('socket hang up');
      }
      return inner.request(method, path, opts);
    },
  };
}

const isWrite = (c) => c.method !== 'GET' && !c.path.endsWith('/search/jql');
const writes = (env) => env.calls.filter(isWrite);
const commentTexts = (env, key) => env.state.issueByKey(key).comments.map((c) => adfToText(c.body));
const descriptionText = (env, key) => adfToText(env.state.issueByKey(key).description);
const issue = (seed, key) => seed.issues.find((i) => i.key === key);
const reviewsFor = (env, accountId) => [...env.state.issues.values()]
  .filter((r) => r.summary.startsWith('Review:') && r.assignee === accountId);

module.exports = { PR41, fakeGh, board, failOnce, writes, commentTexts, descriptionText, issue, reviewsFor };
