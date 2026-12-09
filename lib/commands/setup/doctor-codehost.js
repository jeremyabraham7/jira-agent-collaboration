'use strict';
// doctor's code-host checks: the provider is configured or detected, its CLI
// is installed and logged in (bounded by the adapter's exec timeout, so a
// hanging CLI is reported, not waited on), each configured project is
// readable, the caller's login maps to a person, every person has a login,
// and on GitLab the Jira integration's transition settings and the required
// approvals. With the code host missing or unavailable, it says exactly what
// it did not check (review focus 4); the Jira checks have already run.

const { parseRemote, detectProvider } = require('../../codehost/core');
const os = require('node:os');
const { createCodeHost } = require('../../codehost');
const { userCodeHosts } = require('../../credentials');
const { ConfigError } = require('../../errors');
const { promisedExec } = require('../../exec');
const { personByLogin } = require('../../model/people');

const CLI = { github: 'gh', gitlab: 'glab' };
const messageOf = (e) => (e && e.message ? e.message : String(e));

async function originUrl(deps) {
  const run = promisedExec(deps.exec, deps.cwd);
  if (!run) return null;
  try {
    return (await run('git', ['remote', 'get-url', 'origin'])).trim() || null;
  } catch {
    return null;
  }
}

function peopleWithoutLogin(config) {
  return Object.entries(config.people || {}).filter(([, p]) => !(p && p.login)).map(([alias]) => alias);
}

// Why no provider could be chosen, with the fix.
function noProviderReason(remote) {
  if (!remote) return 'no origin remote and no codeHost.provider; set codeHost.provider ("github" or "gitlab") and codeHost.host';
  return `the origin remote's host ${remote.host} is not github.com or gitlab.com; set codeHost.provider, and codeHost.host if ${remote.host} is an SSH host alias (then allow that host with JAC_CODE_HOSTS or "codeHosts" in ~/.config/jira-agent/credentials.json)`;
}

async function checkGitlabProject(host, project, r) {
  try {
    // { active, commitEvents, mergeRequestEvents, transitions: true|false|null } (lib/codehost/gitlab.js).
    const integration = await host.jiraIntegration(project);
    const events = [integration.commitEvents && 'commit', integration.mergeRequestEvents && 'merge request'].filter(Boolean);
    if (!integration.active) r.ok(`GitLab Jira integration on ${project} is not active`);
    else if (integration.transitions === null) {
      r.warn(`GitLab Jira integration on ${project}: could not tell whether issue transitions are on (no transition setting in its answer); check by hand that they are off`);
    } else if (integration.transitions) {
      r.warn(`GitLab Jira integration on ${project} transitions issues${events.length ? ` on ${events.join(' and ')} events` : ''}; turn issue transitions off in its settings (jac and people own status) and keep comments on`);
    } else r.ok(`GitLab Jira integration on ${project}: issue transitions are off`);
  } catch (e) {
    r.warn(`GitLab Jira integration on ${project}: could not read (${messageOf(e)}); check by hand that issue transitions are off`);
  }
  const meaning = '"approved" means at least one approval, a passing pipeline and a mergeable state';
  try {
    const required = await host.approvalsRequired(project);
    if (required) r.ok(`merge request approvals on ${project}: ${required} required`);
    else r.ok(`merge request approvals on ${project}: none required; ${meaning}`);
  } catch (e) {
    r.warn(`merge request approvals on ${project}: could not read (${messageOf(e)}); without required approvals, ${meaning}`);
  }
}

async function codeHostChecks(deps, config, r) {
  const remoteUrl = await originUrl(deps);
  const remote = parseRemote(remoteUrl);
  const settings = config.codeHost;
  const projects = settings.projects.length ? settings.projects : remote ? [remote.project] : [];
  const projectChecks = projects.map((p) => `project ${p} is readable`);
  let host = deps.codeHost;
  if (!host) {
    const allowedHosts = () => userCodeHosts({ env: deps.env || {}, home: deps.home || os.homedir() });
    try {
      host = createCodeHost({ config, exec: promisedExec(deps.exec, deps.cwd), remoteUrl, allowedHosts });
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      // Every command refuses this config (lib/codehost/index.js), so it fails.
      r.fail(`code host: ${e.message}${e.hint ? ` (${e.hint})` : ''}`);
      r.warn(`not checked (code host not allowed): ${['CLI login', ...projectChecks, 'your code-host login', 'people\'s code-host logins'].join(', ')}`);
      return;
    }
  }

  if (!host.provider) {
    r.warn(`code host: not configured: ${noProviderReason(remote)}`);
    r.warn(`not checked (no code host): ${['CLI login', ...projectChecks, 'your code-host login', 'people\'s code-host logins'].join(', ')}`);
    return;
  }
  r.ok(`code host ${host.provider} on ${host.host} (${settings.provider ? 'from config' : 'from the origin remote'})`);
  if (remote && !settings.host && !detectProvider(remote.host) && remote.host === host.host) {
    r.warn(`code host: codeHost.host is not set, so jac uses the remote's host ${remote.host}; if that is an SSH host alias, set codeHost.host to the real host name and allow it with JAC_CODE_HOSTS or "codeHosts" in ~/.config/jira-agent/credentials.json`);
  }
  const missing = peopleWithoutLogin(config);
  if (missing.length) r.warn(`people without a code-host login: ${missing.map((a) => `${a} (add people.${a}.login)`).join(', ')}`);
  else r.ok('every person has a code-host login');

  let available = false;
  try { available = await host.available(); } catch { available = false; }
  if (!available) {
    r.warn(`${host.host} CLI: ${host.unavailableReason || `${CLI[host.provider]} is unavailable`}`);
    const gitlab = host.provider === 'gitlab' ? ['the GitLab Jira integration', 'required approvals'] : [];
    r.warn(`not checked (code host unavailable): ${[...projectChecks, 'your code-host login', ...gitlab].join(', ')}`);
    return;
  }
  r.ok(`${host.host} CLI is installed and logged in (${CLI[host.provider]})`);

  if (!projects.length) r.warn('code host: no project to check; set codeHost.projects');
  for (const project of projects) {
    try {
      await host.listOpen(project, { limit: 1 });
      r.ok(`project ${project} is readable`);
    } catch (e) {
      r.warn(`project ${project}: could not read it (${messageOf(e)}); check the name in codeHost.projects and your access`);
    }
  }

  try {
    const me = await host.whoami();
    const login = me && me.login;
    const person = login ? personByLogin(login, config) : null;
    if (person) r.ok(`you are ${login} on ${host.host} = ${person.alias}`);
    else if (login) r.warn(`your login ${login} on ${host.host} is not in people; add it as people.<your alias>.login`);
    else r.warn(`your code-host login: ${host.host} did not name you`);
  } catch (e) {
    r.warn(`your code-host login: could not read it (${messageOf(e)})`);
  }

  if (host.provider === 'gitlab' && typeof host.jiraIntegration === 'function') {
    for (const project of projects) await checkGitlabProject(host, project, r);
  }
}

module.exports = { codeHostChecks };
