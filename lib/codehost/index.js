'use strict';
// Picks the code-host adapter for a config (spec section 9, "Provider
// detection"): `codeHost.provider` and `codeHost.host` from config, otherwise
// the origin remote's host (github.com -> github, gitlab.com -> gitlab).
// Anything else must be configured; until it is, commands get a code host whose
// available() is false, so they still print the Jira data.

const { JacError } = require('../errors');
const { parseRemote, detectProvider } = require('./core');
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

// createCodeHost({ config, exec, remoteUrl }) -> CodeHost. `exec` is
// (cmd, args, opts?) -> Promise<stdout> (lib/exec.js promisedExec); `remoteUrl`
// is the origin remote, or anything else (a non-URL, null) when there is none.
function createCodeHost({ config, exec, remoteUrl } = {}) {
  const settings = (config && config.codeHost) || {};
  const remote = parseRemote(remoteUrl);
  const provider = settings.provider || detectProvider(remote && remote.host);
  if (!provider) return unconfiguredHost(remote);
  // A remote on the other provider's public host (a mirror) says nothing
  // about this provider's host; the adapter's default applies.
  const remoteHost = remote && [null, provider].includes(detectProvider(remote.host)) ? remote.host : null;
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
