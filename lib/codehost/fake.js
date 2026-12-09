'use strict';
// In-memory CodeHost for tests. It serves the normalized change requests it is
// given and implements the same interface as the GitHub and GitLab adapters
// (checked by tests/codehost/conformance.js).
//
// - `unavailable: '<reason>'` makes available() resolve false with that reason.
// - `hang: true` stands for a CLI that never answers: the real adapters' exec
//   bound kills it, so available() resolves false with "<gh|glab> timed out"
//   and reads reject with code 'ETIMEDOUT'. Nothing actually waits.
// - `get()` ignores `detail` and `lineCounts`: the seed is already complete.
// - `reviewerStatesRead` (default true) is set on every change request served;
//   false stands for a GitLab detail read whose /reviewers call failed.
// - GitLab only: `jiraIntegration` (the raw integration settings, answered
//   normalized as the adapter does) and
//   `approvalsRequired` (a number or null) answer the project-settings reads;
//   left unset, those reads reject as an unreadable setting would.

const { JacError } = require('../errors');
const { emptyChangeRequest, NOUNS, DEFAULT_HOSTS, refTools } = require('./core');
const { jiraIntegrationSettings } = require('./gitlab');

const CLI = { github: 'gh', gitlab: 'glab' };

function createFakeCodeHost({
  provider = 'github', host, project = 'example/app', changeRequests = [], me = null, unavailable = null, hang = false,
  reviewerStatesRead = true, jiraIntegration, approvalsRequired,
} = {}) {
  const tools = refTools(provider, host || DEFAULT_HOSTS[provider]);
  const hostName = host || DEFAULT_HOSTS[provider];
  const noun = NOUNS[provider];
  const defaults = { provider, host: hostName, project };

  // Seeds are filled to the full shape; a missing provider/host/project/url
  // takes the fake's own.
  const store = changeRequests.map((cr) => {
    const full = { ...emptyChangeRequest(), ...cr, reviewerStatesRead };
    for (const field of Object.keys(defaults)) {
      if (full[field] == null) full[field] = defaults[field];
    }
    if (full.url == null && full.id != null) full.url = tools.urlFor(full.project, full.id);
    return full;
  });

  const unavailableReason = hang ? `${CLI[provider]} timed out` : unavailable;

  const codeHost = {
    provider,
    host: hostName,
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

  codeHost.available = async () => {
    codeHost.unavailableReason = unavailableReason || null;
    return !unavailableReason;
  };

  async function read(fn) {
    if (!(await codeHost.available())) {
      const err = new JacError(`${noun.long}s unavailable: ${codeHost.unavailableReason}`);
      if (hang) err.code = 'ETIMEDOUT';
      throw err;
    }
    return structuredClone(fn());
  }

  const inProject = (p) => store.filter((cr) => cr.project === p);

  codeHost.whoami = () => read(() => me);
  // Local (the real adapters read the git remote), so it is not gated on available().
  codeHost.resolveProject = async () => ({ host: hostName, project });
  codeHost.listOpen = (p, { limit = 100 } = {}) => read(() => inProject(p).filter((cr) => cr.state === 'open').slice(0, limit));
  codeHost.listUpdatedSince = (p, isoDate) => {
    const since = Date.parse(isoDate);
    return read(() => inProject(p).filter((cr) => cr.updatedAt && Date.parse(cr.updatedAt) >= since));
  };
  codeHost.forBranch = (p, branch) => read(() => inProject(p).filter((cr) => cr.state === 'open' && cr.sourceBranch === branch));
  codeHost.get = async (p, id) => {
    const found = await read(() => inProject(p).find((cr) => cr.id === Number(id)) || null);
    if (!found) throw new JacError(`${tools.label(id)} not found in ${p}`);
    return found;
  };

  // GitLab project settings (doctor): the seeded value, or a read failure when
  // none was seeded (as when the token cannot read them).
  if (provider === 'gitlab') {
    const setting = (value, what) => read(() => {
      if (value === undefined) throw new JacError(`${what} could not be read: 403 Forbidden`);
      return value;
    });
    codeHost.jiraIntegration = async (p) => jiraIntegrationSettings(await setting(jiraIntegration, `the Jira integration of ${p}`));
    codeHost.approvalsRequired = (p) => setting(approvalsRequired, `the approval settings of ${p}`);
  }

  return codeHost;
}

module.exports = { createFakeCodeHost };
