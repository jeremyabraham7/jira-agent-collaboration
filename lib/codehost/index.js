'use strict';
// Picks the code-host adapter for a config (spec section 9, "Provider
// detection"): `codeHost.provider` and `codeHost.host` from config, otherwise
// the origin remote's host (github.com -> github, gitlab.com -> gitlab).
// Anything else must be configured; until it is, commands get a code host whose
// available() is false, so they still print the Jira data.
//
// `codeHost.host` decides where gh/glab authenticate (with GH_ENTERPRISE_TOKEN
// or GITLAB_TOKEN set, the token goes there), and .jira-agent.json is checked
// in. So, like the Jira base URL (Task 9 ruling), the file alone cannot choose
// it: the host is used only when it is the origin remote's host, the
// provider's public host, or a host the user allowed outside the repository
// (JAC_CODE_HOSTS or "codeHosts" in the credentials file; lib/credentials.js
// userCodeHosts). The usual reason to set it, an SSH host alias in the remote,
// is the case the allowance exists for.

const { JacError, ConfigError } = require('../errors');
const { parseRemote, detectProvider, DEFAULT_HOSTS, isProject, notAProject } = require('./core');
const { shellQuote } = require('../shell');
const { createGithubHost } = require('./github');
const { createGitlabHost } = require('./gitlab');

const NO_CODE_HOST = 'no code host configured (set codeHost.provider in .jira-agent.json)';

const ADAPTERS = { github: createGithubHost, gitlab: createGitlabHost };

// A CodeHost with no provider: every read rejects with NO_CODE_HOST. The
// project is still read from the remote, so codeProject() works without one.
function unconfiguredHost(remote) {
  const unavailable = async () => { throw new JacError(`change requests unavailable: ${NO_CODE_HOST}`); };
  return {
    provider: null,
    host: remote ? remote.host : null,
    noun: { short: 'CR', long: 'change request' },
    unavailableReason: NO_CODE_HOST,
    available: async () => false,
    parseRef: () => null,
    resolveProject: async () => remote,
    whoami: unavailable,
    listOpen: unavailable,
    listUpdatedSince: unavailable,
    forBranch: unavailable,
    get: unavailable,
  };
}

const CLI = { github: 'gh', gitlab: 'glab' };

// Throws the ConfigError when `settings.host` is set and not allowed (see the
// header). `allowedHosts` is an array or a function returning one, read only
// when the host is neither the remote's nor the provider's public host.
function assertHostAllowed(settings, provider, remote, allowedHosts) {
  const host = String(settings.host).trim().toLowerCase();
  if (host === DEFAULT_HOSTS[provider] || (remote && host === remote.host)) return;
  const allowed = typeof allowedHosts === 'function' ? allowedHosts() : allowedHosts;
  if ((allowed || []).map((h) => String(h).trim().toLowerCase()).includes(host)) return;
  const where = remote ? ` or the origin remote's host ${remote.host}` : ', and there is no origin remote';
  throw new ConfigError(
    `codeHost.host ${JSON.stringify(String(settings.host))} in .jira-agent.json is not ${DEFAULT_HOSTS[provider]}${where}; `
    + `a checked-in file cannot choose where ${CLI[provider]} sends your login`,
    { hint: `if you trust ${host}, allow it for your user: export JAC_CODE_HOSTS=${shellQuote(host)}, or add "codeHosts": [${JSON.stringify(host)}] to ~/.config/jira-agent/credentials.json` },
  );
}

// createCodeHost({ config, exec, remoteUrl, allowedHosts }) -> CodeHost. `exec` is
// (cmd, args, opts?) -> Promise<stdout> (lib/exec.js promisedExec); `remoteUrl`
// is the origin remote, or anything else (a non-URL, null) when there is none.
// `allowedHosts` (default none) is what the user allowed codeHost.host to name;
// a host outside it throws a ConfigError (assertHostAllowed).
function createCodeHost({ config, exec, remoteUrl, allowedHosts = [] } = {}) {
  const settings = (config && config.codeHost) || {};
  const remote = parseRemote(remoteUrl);
  const provider = settings.provider || detectProvider(remote && remote.host);
  if (!provider) return unconfiguredHost(remote);
  // A remote on the other provider's public host (a mirror) says nothing
  // about this provider's host; the adapter's default applies.
  const remoteHost = remote && [null, provider].includes(detectProvider(remote.host)) ? remote.host : null;
  if (settings.host) assertHostAllowed(settings, provider, remote, allowedHosts);
  // The provider's project shape (config load applied the common rule when
  // the provider was not yet known).
  (settings.projects || []).forEach((project, i) => {
    if (!isProject(provider, project)) throw new ConfigError(notAProject(provider, `codeHost.projects[${i}]`, project));
  });
  if (settings.defaultProject && !isProject(provider, settings.defaultProject)) {
    throw new ConfigError(notAProject(provider, 'codeHost.defaultProject', settings.defaultProject));
  }
  const host = settings.host || remoteHost || undefined;
  const projectKey = (config && config.project && config.project.key) || undefined;
  return ADAPTERS[provider]({ exec, host, projectKey });
}

// The project commands work in: the current repository's remote project when
// `projects` lists it (or lists nothing), else `defaultProject`, else the
// first listed project; null when none of those is known.
function codeProjectFor(settings, remoteProject) {
  const projects = (settings && settings.projects) || [];
  if (remoteProject && (!projects.length || projects.includes(remoteProject))) return remoteProject;
  return (settings && settings.defaultProject) || projects[0] || null;
}

module.exports = { createCodeHost, codeProjectFor, NO_CODE_HOST };
