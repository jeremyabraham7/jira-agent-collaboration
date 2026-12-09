'use strict';
// Provider-neutral pieces of the code-host boundary (spec section 9): the
// normalized ChangeRequest shape, key extraction, remote parsing, provider
// detection, and the reference/URL tools both adapters and the fake share.
// Nothing here runs a CLI.

const { shellQuote } = require('../shell');

const NOUNS = Object.freeze({
  github: Object.freeze({ short: 'PR', long: 'pull request' }),
  gitlab: Object.freeze({ short: 'MR', long: 'merge request' }),
});

const DEFAULT_HOSTS = Object.freeze({ github: 'github.com', gitlab: 'gitlab.com' });

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Item keys of the project named in a change request's title, then its source
// branch: matched in any case, uppercased, first-seen order, no duplicates.
// The body is never read (spec section 7: no prose is searched).
function keysOf({ title, sourceBranch } = {}, projectKey) {
  const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(projectKey)}-\\d+(?![A-Za-z0-9])`, 'gi');
  const keys = [];
  for (const text of [title, sourceBranch]) {
    for (const match of String(text || '').match(re) || []) {
      const key = match.toUpperCase();
      if (!keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

// One path segment of a code-host project: letters, digits, `_`, `.` and `-`,
// not starting with `-` (it would read as a CLI option). No `:`, no scheme, no
// host form: the host a CLI talks to comes only from the gated codeHost.host
// (lib/codehost/index.js), never from a project string.
const SEGMENT = '[A-Za-z0-9_.][A-Za-z0-9_.-]*';
const PROJECT_PATH = new RegExp(`^${SEGMENT}(?:/${SEGMENT})+$`);
const dotSegment = (project) => String(project).split('/').some((seg) => seg === '.' || seg === '..');

function projectFromPath(path) {
  const project = path.replace(/\/+$/, '').replace(/\.git$/, '');
  return PROJECT_PATH.test(project) && !dotSegment(project) ? project : null;
}

// The project shape per provider: GitHub exactly `owner/repo`; GitLab two or
// more segments (nested groups). With no provider (not known yet), the common
// rule: two or more segments.
const PROJECT_SHAPE = {
  github: new RegExp(`^${SEGMENT}/${SEGMENT}$`),
  gitlab: PROJECT_PATH,
};
const PROJECT_FORM = { github: 'owner/repo', gitlab: 'group/project or group/sub/project' };

function isProject(provider, project) {
  const shape = PROJECT_SHAPE[provider] || PROJECT_PATH;
  return typeof project === 'string' && shape.test(project) && !dotSegment(project);
}

// The message for a value that is not a project of `provider` (null: common rule).
function notAProject(provider, what, project) {
  return `${what} is ${JSON.stringify(project)}; expected a ${provider ? `${provider === 'github' ? 'GitHub' : 'GitLab'} ` : ''}project path `
    + `such as ${PROJECT_FORM[provider] || 'owner/repo'} (no scheme or host: the host is codeHost.host)`;
}

// Throws a JacError (`Err` to choose the class) unless `project` has the
// provider's shape. Adapters call it before any CLI runs.
function assertProject(provider, project, what = 'the project', Err = Error) {
  if (!isProject(provider, project)) throw new Err(notAProject(provider, what, project));
}

// { host, project } from a git remote URL, or null. Every path segment is kept
// so nested GitLab groups survive (git@h:group/sub/app.git -> group/sub/app).
function parseRemote(url) {
  const text = String(url || '').trim();
  let host = null;
  let path = null;
  const withScheme = text.match(/^(?:ssh|git|https?):\/\/(?:[^@/\s]+@)?([^:/\s]+)(?::\d+)?\/(\S+)$/i);
  const scpLike = text.match(/^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(\S+)$/);
  if (withScheme) [, host, path] = withScheme;
  else if (scpLike) [, host, path] = scpLike;
  else return null;
  const project = projectFromPath(path);
  return project ? { host: host.toLowerCase(), project } : null;
}

// 'github' | 'gitlab' for the two public hosts; anything else must be configured.
function detectProvider(host) {
  const h = String(host || '').toLowerCase();
  if (h === DEFAULT_HOSTS.github) return 'github';
  if (h === DEFAULT_HOSTS.gitlab) return 'gitlab';
  return null;
}

// Every field of the normalized ChangeRequest at its empty value. `paths` is
// the changed file list (pre-flight ruling 9), null when the adapter did not read it.
function emptyChangeRequest() {
  return {
    provider: null,
    host: null,
    project: null,
    id: null,
    url: null,
    title: '',
    body: '',
    author: { login: null },
    sourceBranch: '',
    targetBranch: '',
    state: null, // 'open' | 'merged' | 'closed'
    draft: false,
    createdAt: null,
    updatedAt: null,
    mergedAt: null,
    closedAt: null,
    labels: [],
    reviewers: [], // { login, state: 'requested' | 'approved' | 'changes_requested' | 'reviewed' }
    // Whether reviewers[].state was read from the host. GitLab's MR object says
    // `requested` for every reviewer; only its /reviewers endpoint (detail) has states.
    reviewerStatesRead: false,
    approval: null, // { approved, required, left }
    mergeability: 'unknown', // clean | conflict | behind | blocked | checking | unknown
    checks: 'unknown', // success | failure | pending | none | unknown
    autoMerge: false,
    size: null, // { files, additions, deletions }
    keys: [],
    paths: null,
  };
}

function assertProvider(provider) {
  if (!NOUNS[provider]) throw new Error(`unknown code host provider "${provider}"`);
}

const SHAPES = {
  github: {
    sigil: '#',
    urlPath: '/pull/',
    // Exactly owner/repo.
    project: `${SEGMENT}/${SEGMENT}`, // PROJECT_SHAPE.github, unanchored
    cli: (repo, id, login) => `gh pr edit ${shellQuote(id)} --repo ${shellQuote(repo)} --add-reviewer ${shellQuote(login)}`,
    repoFlag: (host, project) => (host === DEFAULT_HOSTS.github ? project : `${host}/${project}`),
  },
  gitlab: {
    sigil: '!',
    urlPath: '/-/merge_requests/',
    project: `${SEGMENT}(?:/${SEGMENT})+`,
    // In glab, `--reviewer +<login>` adds a reviewer; without the `+` it
    // replaces every existing reviewer.
    cli: (repo, id, login) => `glab mr update ${shellQuote(id)} --repo ${shellQuote(repo)} --reviewer ${shellQuote(`+${login}`)}`,
    repoFlag: (host, project) => (host === DEFAULT_HOSTS.gitlab ? project : `https://${host}/${project}`),
  },
};

// parseRef / urlFor / shortRef / label / nameOf / requestReviewCommand for one provider
// and host, shared by both adapters and the fake.
function refTools(provider, host) {
  assertProvider(provider);
  const shape = SHAPES[provider];
  const noun = NOUNS[provider];
  const urlRe = new RegExp(`^https?://([^/\\s]+)/(${shape.project})${escapeRegExp(shape.urlPath)}(\\d+)(?:[/?#]\\S*)?$`, 'i');
  // Both sigils are accepted on both providers: the id is a change request either way.
  const shortRe = new RegExp(`^(${shape.project})[#!](\\d+)$`);
  const bareRe = /^[#!]?(\d+)$/;

  const urlFor = (project, id) => `https://${host}/${project}${shape.urlPath}${id}`;
  const shortRef = (project, id) => `${project}${shape.sigil}${id}`;
  const label = (id) => `${noun.short} ${shape.sigil}${id}`;
  // Every parsed project has this provider's shape (a bad defaultProject or
  // --project parses nothing), and its host is this adapter's gated host.
  const ref = (project, id) => (isProject(provider, project)
    ? { host, project, id: Number(id), url: urlFor(project, Number(id)) }
    : null);

  // { host, project, id, url } for a URL on this host, "project#12"/"project!12",
  // or a bare "12"/"#12"/"!12" with a defaultProject; null for anything else.
  function parseRef(text, { defaultProject } = {}) {
    const s = String(text == null ? '' : text).trim();
    let m = s.match(urlRe);
    if (m) return m[1].toLowerCase() === String(host).toLowerCase() ? ref(m[2], m[3]) : null;
    m = s.match(shortRe);
    if (m) return ref(m[1], m[2]);
    m = s.match(bareRe);
    if (m && defaultProject) return ref(defaultProject, m[1]);
    return null;
  }

  // Every value is shell-quoted: the project, host and login come from the
  // checked-in config, and the line is printed for someone to paste.
  const requestReviewCommand = (project, id, login) => shape.cli(shape.repoFlag(host, project), id, login);

  // The host a URL-form ref names when it is not this host (any case), else
  // null: what a command names when it refuses a ref on another host.
  const foreignHost = (text) => {
    const m = String(text == null ? '' : text).trim().match(/^https?:\/\/([^/\s]+)\//i);
    return m && m[1].toLowerCase() !== String(host).toLowerCase() ? m[1].toLowerCase() : null;
  };

  // How jac names a change request in anything it writes to Jira (comments,
  // remote-link titles, flag reasons): `PR #41` in the default project, `PR
  // other/lib#41` in any other (or when no default is known), so two change
  // requests with one number never read the same. Projects compare without
  // case; the shown project keeps the case it was given.
  const nameOf = (project, id, defaultProject) => (
    defaultProject && String(project).toLowerCase() === String(defaultProject).toLowerCase()
      ? label(id)
      : `${noun.short} ${shortRef(project, id)}`
  );

  return { parseRef, urlFor, shortRef, label, nameOf, requestReviewCommand, foreignHost };
}

module.exports = {
  keysOf, parseRemote, detectProvider, emptyChangeRequest, NOUNS, DEFAULT_HOSTS, refTools, isProject, notAProject, assertProject,
};
