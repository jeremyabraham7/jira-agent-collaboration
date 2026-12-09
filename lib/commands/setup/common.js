'use strict';
// Helpers shared by the setup commands (init, workflow discover, users find,
// doctor). These run before, or independently of, a complete .jira-agent.json,
// so they build their own Jira client instead of going through createContext.

const fs = require('node:fs');
const os = require('node:os');
const { JacError } = require('../../errors');
const { normalizeConfig } = require('../../config');
const { loadCredentials } = require('../../credentials');
const { createRestTransport } = require('../../transport/rest');
const { createJira, createMetaCachePath } = require('../../jira/api');
const { cacheDirOf } = require('../../cli/context');
const { promisedExec } = require('../../exec');
const jql = require('../../jira/jql');

const outFor = (deps) => (line) => { deps.stdout.write(`${line}\n`); };

// { jira, credentials } from deps.transport (tests, embedding) or the stored
// credentials. The request base comes only from the credentials (JIRA_BASE_URL
// or the credentials file), never from the repo config; createRestTransport
// validates it. `quiet` leaves credential warnings to the caller (doctor
// prints them as warn lines). `freshScreens` (doctor, workflow discover)
// deletes the 24-hour create-screen cache add and link read, so after an
// admin fixes a screen those agree with what this run reads.
function connect(deps, config, { quiet = false, freshScreens = false } = {}) {
  const env = deps.env || {};
  const warn = (line) => { deps.stderr.write(`warning: ${line}\n`); };
  let transport = deps.transport;
  let credentials = null;
  if (!transport) {
    credentials = loadCredentials({ env, home: deps.home || os.homedir() });
    if (!quiet) for (const w of credentials.warnings) warn(w);
    transport = createRestTransport({
      site: credentials.site, baseUrl: credentials.baseUrl, email: credentials.email, token: credentials.token, fetch: deps.fetch,
    });
  }
  if (freshScreens && config && config.project && config.project.key) {
    try { fs.rmSync(createMetaCachePath(config, cacheDirOf(deps)), { force: true }); } catch { /* nothing to clear */ }
  }
  // No cacheDir: setup reads create metadata fresh, so a screen an admin just
  // fixed shows up on the next doctor or discover run (no 24-hour cache).
  const jira = createJira(transport, config || normalizeConfig({}), { warn, now: env.JAC_NOW ? new Date(env.JAC_NOW) : undefined });
  return { jira, credentials };
}

// Runs one network read; a failure becomes a JacError naming what was read
// ("could not read the boards of TEAM: ..."), so a setup command never writes
// half a config or reports a raw transport error.
async function readOf(what, fn) {
  try {
    return await fn();
  } catch (err) {
    throw new JacError(`could not read ${what}: ${(err && err.message) || String(err)}`, { hint: err && err.hint ? err.hint : null });
  }
}

// Stdout of a command, trimmed (bounded by lib/exec.js); null when it fails,
// times out or exec is absent.
async function execText(deps, cmd, args) {
  const run = promisedExec(deps.exec, deps.cwd);
  if (!run) return null;
  try {
    return (await run(cmd, args)).trim() || null;
  } catch {
    return null;
  }
}

const idName = (t) => ({ id: String(t.id), name: t.name });

// What the workflow offers from each status an open issue of these types sits
// in: one issue per status (from at most `limit` issues), with its transitions
// read with their screen fields; and the first open issue of each type (for
// edit-screen checks). Returns { statuses: [{ from: { id, name }, key, type:
// { id, name }, transitions }], byType: { <type id>: <issue key> } }.
async function sampleTransitions(jira, projectKey, typeIds, { limit = 100 } = {}) {
  if (!typeIds.length) return { statuses: [], byType: {} };
  const issues = await jira.search(jql.openOfTypes(projectKey, typeIds), ['status', 'issuetype'], { limit });
  const byStatus = new Map();
  const byType = {};
  for (const issue of issues) {
    const { status, issuetype } = issue.fields || {};
    if (status && !byStatus.has(String(status.id))) byStatus.set(String(status.id), issue);
    if (issuetype && !byType[String(issuetype.id)]) byType[String(issuetype.id)] = issue.key;
  }
  const statuses = [];
  for (const [id, issue] of byStatus) {
    statuses.push({
      from: { id, name: issue.fields.status.name },
      key: issue.key,
      type: issue.fields.issuetype ? idName(issue.fields.issuetype) : null,
      transitions: await jira.getTransitions(issue.key, { withFields: true }),
    });
  }
  return { statuses, byType };
}

module.exports = { outFor, connect, readOf, execText, idName, sampleTransitions };
