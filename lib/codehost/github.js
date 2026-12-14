'use strict';
// GitHub adapter for the CodeHost boundary, read-only, through the `gh` CLI.
// exec(cmd, args[, opts]) resolves to stdout or rejects (lib/exec.js bounds every
// call and rejects a hung gh with code 'ETIMEDOUT'). Availability is checked
// lazily and once, so a command that never asks about pull requests never runs gh.
//
// jac never writes to the code host: the only "write" here is the review-request
// command string, which the user runs themselves.

const { JacError } = require('../errors');
const {
  emptyChangeRequest, keysOf, parseRemote, refTools, assertProject, NOUNS, DEFAULT_HOSTS,
} = require('./core');

const SUMMARY = 'number,title,url,body,author,headRefName,baseRefName,state,isDraft,createdAt,updatedAt,mergedAt,closedAt,labels,reviewRequests,latestReviews,reviewDecision';
// `files` feeds ChangeRequest.paths (sensitive-path drift); gh returns at most 100.
const DETAIL = `${SUMMARY},mergeable,mergeStateStatus,statusCheckRollup,autoMergeRequest,additions,deletions,changedFiles,files`;

const STATES = { OPEN: 'open', MERGED: 'merged', CLOSED: 'closed' };
const REVIEW_STATES = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes_requested' };
const MERGE_STATES = { BEHIND: 'behind', BLOCKED: 'blocked', CLEAN: 'clean', HAS_HOOKS: 'clean', UNSTABLE: 'clean', DIRTY: 'conflict', UNKNOWN: 'checking' };
const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED']);
const PENDING = new Set(['PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED', 'WAITING', 'REQUESTED']);

// gh reports an unset timestamp as null (older versions: year 0001).
const time = (value) => (value && !String(value).startsWith('0001') ? value : null);

function reviewersOf(raw) {
  const byLogin = new Map();
  for (const req of raw.reviewRequests || []) {
    const login = req && (req.login || req.slug || req.name);
    if (login) byLogin.set(login, 'requested');
  }
  // reviewRequests holds only pending requests: GitHub drops a reviewer's
  // request when they submit a review and adds it back when the author
  // re-requests. A login in both lists was asked again after its latest review,
  // so the request stands; latestReviews gives everyone else's state.
  for (const review of raw.latestReviews || []) {
    const login = review && review.author && review.author.login;
    if (login && !byLogin.has(login)) byLogin.set(login, REVIEW_STATES[review.state] || 'reviewed');
  }
  return [...byLogin].map(([login, state]) => ({ login, state }));
}

function mergeabilityOf(raw) {
  if (raw.mergeable === 'CONFLICTING') return 'conflict';
  if (raw.mergeStateStatus) return MERGE_STATES[raw.mergeStateStatus] || 'unknown';
  return raw.mergeable === 'UNKNOWN' ? 'checking' : 'unknown';
}

function checksOf(rollup) {
  if (!Array.isArray(rollup)) return 'unknown';
  if (!rollup.length) return 'none';
  // CheckRun: conclusion once completed, else status. StatusContext: state.
  const tokens = rollup.map((entry) => String((entry && (entry.conclusion || entry.status || entry.state)) || 'PENDING').toUpperCase());
  if (tokens.some((t) => FAILED.has(t))) return 'failure';
  if (tokens.some((t) => PENDING.has(t))) return 'pending';
  return 'success';
}

function createGithubHost({ exec, host = DEFAULT_HOSTS.github, projectKey } = {}) {
  const tools = refTools('github', host);
  const noun = NOUNS.github;
  const codeHost = {
    provider: 'github',
    host,
    noun,
    unavailableReason: null,
    parseRef: tools.parseRef,
    urlFor: tools.urlFor,
    shortRef: tools.shortRef,
    label: tools.label,
    nameOf: tools.nameOf,
    requestReviewCommand: tools.requestReviewCommand,
    foreignHost: tools.foreignHost,
  };
  // gh reads `--repo [HOST/]OWNER/REPO`: the project must be exactly
  // owner/repo, and the host is only this adapter's (gated) host.
  const repoArg = (project) => {
    assertProject('github', project, 'the project', JacError);
    return host === DEFAULT_HOSTS.github ? project : `${host}/${project}`;
  };
  const gh = (args) => exec('gh', args);

  function normalize(raw, project, detail) {
    const cr = emptyChangeRequest();
    const files = Array.isArray(raw.files) ? raw.files : null;
    Object.assign(cr, {
      provider: 'github',
      host,
      project,
      id: raw.number,
      url: tools.urlFor(project, raw.number),
      title: raw.title || '',
      body: raw.body || '',
      author: { login: (raw.author && raw.author.login) || null },
      sourceBranch: raw.headRefName || '',
      targetBranch: raw.baseRefName || '',
      state: STATES[raw.state] || null,
      draft: Boolean(raw.isDraft),
      createdAt: time(raw.createdAt),
      updatedAt: time(raw.updatedAt),
      mergedAt: time(raw.mergedAt),
      closedAt: time(raw.closedAt),
      labels: (raw.labels || []).map((label) => label.name),
      reviewers: reviewersOf(raw),
      // Every gh read asks for reviewRequests and latestReviews (SUMMARY).
      reviewerStatesRead: true,
      approval: raw.reviewDecision ? { approved: raw.reviewDecision === 'APPROVED', required: null, left: null } : null,
      mergeability: mergeabilityOf(raw),
      checks: checksOf(raw.statusCheckRollup),
      autoMerge: Boolean(raw.autoMergeRequest),
    });
    if (detail) {
      cr.size = { files: raw.changedFiles, additions: raw.additions, deletions: raw.deletions };
      // gh returns at most 100 files; a truncated list would hide sensitive paths.
      if (files && files.length >= (raw.changedFiles || 0)) cr.paths = files.map((file) => file.path);
    }
    cr.keys = projectKey ? keysOf(cr, projectKey) : [];
    return cr;
  }

  let checked = null;
  codeHost.available = () => {
    if (!checked) {
      checked = (async () => {
        if (typeof exec !== 'function') {
          codeHost.unavailableReason = 'gh is not configured';
          return false;
        }
        try {
          await gh(['auth', 'status', '--hostname', host]);
          return true;
        } catch (err) {
          if (err && err.code === 'ENOENT') codeHost.unavailableReason = 'gh is not installed';
          else if (err && err.code === 'ETIMEDOUT') codeHost.unavailableReason = 'gh timed out';
          else codeHost.unavailableReason = `gh is not authenticated for ${host} (run "gh auth login")`;
          return false;
        }
      })();
    }
    return checked;
  };

  async function read(args) {
    if (!(await codeHost.available())) {
      const err = new JacError(`${noun.long}s unavailable: ${codeHost.unavailableReason}`);
      if (codeHost.unavailableReason === 'gh timed out') err.code = 'ETIMEDOUT';
      throw err;
    }
    return gh(args);
  }
  const parse = (stdout) => {
    try {
      return JSON.parse(stdout);
    } catch (err) {
      throw new JacError(`gh returned output jac could not read: ${err.message}`);
    }
  };
  const list = async (project, args) => (parse(await read(args)) || []).map((raw) => normalize(raw, project, false));

  codeHost.whoami = async () => {
    const user = parse(await read(['api', 'user', '--hostname', host]));
    return user && user.login ? { login: user.login } : null;
  };
  codeHost.resolveProject = async (cwd) => {
    try {
      return parseRemote(await exec('git', ['remote', 'get-url', 'origin'], { cwd }));
    } catch {
      return null;
    }
  };
  codeHost.listOpen = async (project, { limit = 100 } = {}) => list(project,
    ['pr', 'list', '--repo', repoArg(project), '--state', 'open', '--limit', String(limit), '--json', SUMMARY]);
  codeHost.listUpdatedSince = async (project, isoDate) => list(project,
    ['pr', 'list', '--repo', repoArg(project), '--state', 'all', '--search', `updated:>=${isoDate}`, '--limit', '100', '--json', SUMMARY]);
  codeHost.forBranch = async (project, branch) => list(project,
    ['pr', 'list', '--repo', repoArg(project), '--head', branch, '--state', 'open', '--json', SUMMARY]);
  // `lineCounts` is a GitLab concern (its list API has no sizes); gh always returns them with detail.
  codeHost.get = async (project, id, { detail = false } = {}) => {
    let stdout;
    try {
      stdout = await read(['pr', 'view', String(id), '--repo', repoArg(project), '--json', detail ? DETAIL : SUMMARY]);
    } catch (err) {
      if (err instanceof JacError) throw err;
      const wrapped = new JacError(`${tools.label(id)} could not be read in ${project}: ${String(err.message || err).split('\n')[0]}`);
      if (err && err.code === 'ETIMEDOUT') wrapped.code = 'ETIMEDOUT';
      throw wrapped;
    }
    return normalize(parse(stdout), project, detail);
  };

  return codeHost;
}

module.exports = { createGithubHost, SUMMARY, DETAIL };
