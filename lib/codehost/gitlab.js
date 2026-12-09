'use strict';
// GitLab adapter for the CodeHost boundary, read-only, through `glab api`
// against the documented REST endpoints (not `glab mr list`, whose JSON is
// undocumented and which lacks state and updated-since filters).
// exec(cmd, args[, opts]) resolves to stdout or rejects (lib/exec.js bounds every
// call and rejects a hung glab with code 'ETIMEDOUT'). Availability is checked
// lazily and once, so a command that never asks about merge requests never runs glab.
//
// jac never writes to the code host: the only "write" here is the review-request
// command string, which the user runs themselves.
//
// Everything below is built from GitLab's REST documentation, not recorded from a
// live instance (see the spec's "Unverified against a live site").

const { JacError } = require('../errors');
const { shellQuote } = require('../shell');
const {
  emptyChangeRequest, keysOf, parseRemote, refTools, assertProject, NOUNS, DEFAULT_HOSTS,
} = require('./core');

const STATES = { opened: 'open', locked: 'open', merged: 'merged', closed: 'closed' };
const REVIEW_STATES = { approved: 'approved', requested_changes: 'changes_requested', reviewed: 'reviewed' };
// `detailed_merge_status`; any other present value is a reason the merge is blocked
// (discussions_not_resolved, jira_association_missing, ...), kept as cr.mergeDetail.
const MERGE_STATES = { mergeable: 'clean', conflict: 'conflict', need_rebase: 'behind', checking: 'checking', unchecked: 'checking', preparing: 'checking' };
const PIPELINE_STATES = {
  success: 'success',
  failed: 'failure',
  canceled: 'failure',
  running: 'pending',
  pending: 'pending',
  created: 'pending',
  waiting_for_resource: 'pending',
  preparing: 'pending',
  scheduled: 'pending',
  manual: 'pending',
};

// `glab api --paginate` prints each page's JSON array in turn ("[...][...]"), so the
// output is a sequence of JSON values rather than one document.
function parseSequence(text) {
  const values = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[' || ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) values.push(JSON.parse(text.slice(start, i + 1)));
    } else if (depth === 0 && !/\s/.test(ch)) {
      throw new Error(`unexpected "${ch}" at position ${i}`);
    }
  }
  if (depth !== 0 || inString) throw new Error('unterminated JSON');
  return values;
}

// On the MR object `reviewers[].state` is the user's account state (active, blocked),
// not a review state, so it is ignored: review state comes only from the /reviewers
// endpoint under detail (withReviewerStates).
function reviewersOf(raw) {
  return (raw.reviewers || [])
    .filter((reviewer) => reviewer && reviewer.username)
    .map((reviewer) => ({ login: reviewer.username, state: 'requested' }));
}

// Per-reviewer state from GET .../merge_requests/:iid/reviewers ([{ user, state }]).
// The endpoint's states win; reviewers it names that the MR GET did not are appended.
function withReviewerStates(reviewers, entries) {
  const merged = reviewers.map((reviewer) => ({ ...reviewer }));
  for (const entry of entries || []) {
    const login = entry && entry.user && entry.user.username;
    if (!login) continue;
    const state = REVIEW_STATES[entry.state] || 'requested';
    const known = merged.find((reviewer) => reviewer.login === login);
    if (known) known.state = state;
    else merged.push({ login, state });
  }
  return merged;
}

function mergeabilityOf(status) {
  if (!status) return 'unknown';
  return MERGE_STATES[status] || 'blocked';
}

// Only the single-MR GET carries `head_pipeline` (null when there is none); the
// list API omits the key, so a list result cannot say anything about checks.
function checksOf(raw) {
  if (!('head_pipeline' in raw)) return 'unknown';
  if (!raw.head_pipeline) return 'none';
  return PIPELINE_STATES[raw.head_pipeline.status] || 'unknown';
}

// `changes_count` is a string, "1000+" when GitLab stopped counting.
function filesOf(changesCount) {
  const files = parseInt(changesCount, 10);
  return Number.isNaN(files) ? null : files;
}

// Ruling 11: without required approvals (no approvals_required on Free, or 0 when
// rules exist but require none) GitLab reports `approved: true` with nothing
// approved, so jac counts approvers instead. `required` is still reported as given.
function approvalOf(approvals) {
  const required = approvals.approvals_required ?? null;
  const approved = required === null || required === 0 ? (approvals.approved_by || []).length > 0 : Boolean(approvals.approved);
  return { approved, required, left: approvals.approvals_left ?? null };
}

// Counts +/- lines inside hunks. File headers (`--- a/x`, `+++ b/x`) can only come
// before the first `@@`, so a changed line whose content starts with "++" or "--"
// still counts.
function lineCountsOf(diffs) {
  let additions = 0;
  let deletions = 0;
  for (const entry of diffs) {
    if (!entry || entry.too_large || typeof entry.diff !== 'string') return null;
    let inHunk = false;
    for (const line of entry.diff.split('\n')) {
      if (line.startsWith('@@')) inHunk = true;
      else if (inHunk && line.startsWith('+')) additions += 1;
      else if (inHunk && line.startsWith('-')) deletions += 1;
    }
  }
  return { additions, deletions };
}

function pathsOf(diffs) {
  const paths = [];
  for (const entry of diffs) {
    for (const p of [entry && entry.old_path, entry && entry.new_path]) {
      if (p && !paths.includes(p)) paths.push(p);
    }
  }
  return paths;
}

// The Jira integration's settings that matter to jac, from
// GET projects/:id/integrations/jira. Integration-specific settings are
// believed to sit under `properties` (unverified live), so each key is read
// there first and at the top level second. `transitions` is null when neither
// carries a transition key: jac cannot tell whether GitLab moves issues.
function jiraIntegrationSettings(raw) {
  const top = raw && typeof raw === 'object' ? raw : {};
  const props = top.properties && typeof top.properties === 'object' ? top.properties : {};
  const pick = (key) => (Object.hasOwn(props, key) ? props[key] : Object.hasOwn(top, key) ? top[key] : undefined);
  const automatic = pick('jira_issue_transition_automatic');
  const ids = pick('jira_issue_transition_id');
  const transitions = automatic === undefined && ids === undefined ? null
    : automatic === true || (ids !== undefined && ids !== null && String(ids).trim() !== '');
  return {
    active: top.active !== false,
    commitEvents: pick('commit_events') === true,
    mergeRequestEvents: pick('merge_requests_events') === true,
    transitions,
  };
}

function createGitlabHost({ exec, host = DEFAULT_HOSTS.gitlab, projectKey } = {}) {
  const tools = refTools('gitlab', host);
  const noun = NOUNS.gitlab;
  const codeHost = {
    provider: 'gitlab',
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
  // The API path of a project. Its shape is checked before any glab call; the
  // host is always `--hostname <gated host>`, never part of the project.
  const projectPath = (project) => {
    assertProject('gitlab', project, 'the project', JacError);
    return `projects/${encodeURIComponent(project)}`;
  };
  const mrs = (project) => `${projectPath(project)}/merge_requests`;

  function normalize(raw, project) {
    const cr = emptyChangeRequest();
    Object.assign(cr, {
      provider: 'gitlab',
      host,
      project,
      id: raw.iid,
      url: tools.urlFor(project, raw.iid),
      title: raw.title || '',
      body: raw.description || '',
      author: { login: (raw.author && raw.author.username) || null },
      sourceBranch: raw.source_branch || '',
      targetBranch: raw.target_branch || '',
      state: STATES[raw.state] || null,
      draft: raw.draft === true,
      createdAt: raw.created_at || null,
      updatedAt: raw.updated_at || null,
      mergedAt: raw.merged_at || null,
      closedAt: raw.closed_at || null,
      labels: (raw.labels || []).map((label) => (typeof label === 'string' ? label : label && label.name)).filter(Boolean),
      reviewers: reviewersOf(raw),
      mergeability: mergeabilityOf(raw.detailed_merge_status),
      mergeDetail: raw.detailed_merge_status || null,
      checks: checksOf(raw),
      autoMerge: raw.merge_when_pipeline_succeeds === true,
    });
    // Only the single-MR GET carries changes_count; list results keep size null.
    if ('changes_count' in raw) cr.size = { files: filesOf(raw.changes_count), additions: null, deletions: null };
    cr.keys = projectKey ? keysOf(cr, projectKey) : [];
    return cr;
  }

  let checked = null;
  codeHost.available = () => {
    if (!checked) {
      checked = (async () => {
        if (typeof exec !== 'function') {
          codeHost.unavailableReason = 'glab is not configured';
          return false;
        }
        try {
          await exec('glab', ['auth', 'status', '--hostname', host]);
          return true;
        } catch (err) {
          if (err && err.code === 'ENOENT') codeHost.unavailableReason = 'glab is not installed';
          else if (err && err.code === 'ETIMEDOUT') codeHost.unavailableReason = 'glab timed out';
          else codeHost.unavailableReason = `glab is not authenticated for ${host} (run "glab auth login --hostname ${shellQuote(host)}")`;
          return false;
        }
      })();
    }
    return checked;
  };

  // One `glab api` read. `what` names the thing read, for the error message. Every
  // failure is a JacError; an exec failure keeps its `code` (ETIMEDOUT, exit code).
  async function api(path, what, { paginate = false } = {}) {
    if (!(await codeHost.available())) {
      const err = new JacError(`${noun.long}s unavailable: ${codeHost.unavailableReason}`);
      if (codeHost.unavailableReason === 'glab timed out') err.code = 'ETIMEDOUT';
      throw err;
    }
    const args = ['api', path, '--hostname', host];
    if (paginate) args.push('--paginate');
    let stdout;
    try {
      stdout = await exec('glab', args);
    } catch (err) {
      const wrapped = new JacError(`${what} could not be read: ${String((err && err.message) || err).split('\n')[0]}`);
      if (err && err.code !== undefined) wrapped.code = err.code;
      throw wrapped;
    }
    let values;
    try {
      values = parseSequence(String(stdout));
    } catch (err) {
      throw new JacError(`glab returned output jac could not read: ${err.message}`);
    }
    if (!values.length) throw new JacError('glab returned output jac could not read: empty');
    return paginate ? values.flat() : values[0];
  }

  const list = async (project, path) => (await api(path, `${noun.long}s in ${project}`, { paginate: true }))
    .map((raw) => normalize(raw, project));

  codeHost.whoami = async () => {
    const user = await api('user', `the signed-in ${host} user`);
    return user && user.username ? { login: user.username } : null;
  };
  codeHost.resolveProject = async (cwd) => {
    try {
      return parseRemote(await exec('git', ['remote', 'get-url', 'origin'], { cwd }));
    } catch {
      return null;
    }
  };
  codeHost.listOpen = async (project, { limit = 100 } = {}) =>
    (await list(project, `${mrs(project)}?state=opened&per_page=100`)).slice(0, limit);
  codeHost.listUpdatedSince = async (project, isoDate) =>
    list(project, `${mrs(project)}?state=all&updated_after=${isoDate}&per_page=100`);
  codeHost.forBranch = async (project, branch) =>
    list(project, `${mrs(project)}?state=opened&source_branch=${encodeURIComponent(branch)}`);
  // Project settings doctor reads (GitLab only): the Jira integration, whose
  // transition settings overlap jac's own status moves (spec section 9), and
  // the required approval count (tiers without approval rules report none).
  codeHost.jiraIntegration = async (project) =>
    jiraIntegrationSettings(await api(`${projectPath(project)}/integrations/jira`, `the Jira integration of ${project}`));
  codeHost.approvalsRequired = async (project) => {
    const settings = await api(`${projectPath(project)}/approvals`, `the approval settings of ${project}`);
    const required = settings && settings.approvals_before_merge;
    return Number.isInteger(required) ? required : null;
  };
  // Ruling 10: detail (approvals, reviewer states) and lineCounts (diffs, one extra call) are per call.
  codeHost.get = async (project, id, { detail = false, lineCounts = false } = {}) => {
    const base = `${mrs(project)}/${id}`;
    const what = `${tools.label(id)} in ${project}`;
    const [raw, approvals, reviewerStates, diffs] = await Promise.all([
      api(base, what),
      detail ? api(`${base}/approvals`, `approvals of ${what}`) : null,
      // Older self-managed versions may lack this endpoint: on any failure keep the
      // MR GET's reviewers (state `requested`) rather than failing the whole read.
      detail ? api(`${base}/reviewers`, `reviewers of ${what}`).catch(() => null) : null,
      // Same for diffs: on failure line counts and paths stay null and the read succeeds.
      lineCounts ? api(`${base}/diffs?per_page=100`, `diffs of ${what}`, { paginate: true }).catch(() => null) : null,
    ]);
    const cr = normalize(raw, project);
    if (approvals) cr.approval = approvalOf(approvals);
    if (Array.isArray(reviewerStates)) {
      cr.reviewers = withReviewerStates(cr.reviewers, reviewerStates);
      cr.reviewerStatesRead = true;
    }
    if (diffs) {
      const files = cr.size ? cr.size.files : null;
      // "1000+" or fewer diffs than files: the list is truncated, so counts and paths would be partial.
      const complete = files !== null && !/\+/.test(String(raw.changes_count)) && diffs.length >= files;
      if (complete) {
        const counts = lineCountsOf(diffs);
        if (counts) Object.assign(cr.size, counts);
        cr.paths = pathsOf(diffs);
      }
    }
    return cr;
  };

  return codeHost;
}

module.exports = { createGitlabHost, jiraIntegrationSettings };
