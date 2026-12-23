'use strict';
// jac doctor: a read-only check of .jira-agent.json against the live Jira site
// and the code host (spec section 11). Every line is `ok  `, `warn` or `fail`
// followed by what was checked and, when something is wrong, how to fix it.
// The exit code is 1 only when a `fail` line was printed.
//
// doctor never writes: not to Jira (no issue, property or link is touched,
// even to test a permission) and not to the config file. What it cannot check
// without writing, or without the code host, it says so instead.

const fs = require('node:fs');
const { loadConfig, findConfigPath } = require('../../config');
const { assertSameSite } = require('../../credentials');
const jql = require('../../jira/jql');
const { ACTIONS, CATEGORY_STAGE, levelTypeIds } = require('./discover');
const { connect, outFor, sampleTransitions } = require('./common');
const { fieldChecks } = require('./doctor-fields');
const { codeHostChecks } = require('./doctor-codehost');
const { version } = require('../../../package.json');
const { currentBranch, defaultBranches } = require('../../cli/context');
const { hasBranchPatterns, initiativeForBranch } = require('../../model/find');

// Project permissions, with what a missing one costs (ruling 16: spec 11's
// list fails; MODIFY_REPORTER and the watcher permissions only warn).
const PERMISSIONS = {
  BROWSE_PROJECTS: ['fail', 'jac cannot read the project'],
  CREATE_ISSUES: ['fail', 'add and link cannot create issues'],
  EDIT_ISSUES: ['fail', 'jac cannot set dates, Flagged, fix versions or its jac.flag property'],
  TRANSITION_ISSUES: ['fail', 'done, decide and link cannot move issues'],
  ADD_COMMENTS: ['fail', 'handoffs, flag reasons, answers and closing notes cannot be posted'],
  EDIT_OWN_COMMENTS: ['fail', 'the per-person Updates note cannot be edited in place'],
  ASSIGN_ISSUES: ['fail', 'add --assignee, assign and handoffs cannot assign'],
  LINK_ISSUES: ['fail', 'block and add --blocks-start cannot create links'],
  MODIFY_REPORTER: ['warn', 'add --asked-by cannot make someone else the reporter'],
  MANAGE_WATCHERS: ['warn', 'jac cannot add other people as watchers (add --with, decision participants); it warns and goes on'],
  VIEW_VOTERS_AND_WATCHERS: ['warn', 'jac cannot read watcher lists, so a re-run cannot tell whether a watcher is missing'],
};

const REQUIRED_ACTIONS = { work: ['submit-review', 'request-changes', 'close'], step: ['close'] };
const ROLE_LEVEL = { focus: 1, work: 0, task: 0, decision: 0, step: -1 };
const DISCOVER = 'run: jac workflow discover --write';
const messageOf = (e) => (e && e.message ? e.message : String(e));
const withHint = (e) => `${messageOf(e)}${e && e.hint ? ` (${e.hint})` : ''}`;
const label = (x) => `${x.name} (${x.id})`;
const isSet = (v) => v !== undefined && v !== null && v !== '';

// Lines go out as they are found; Assumptions lines are held for the end.
function reporter(out) {
  const r = { failed: false, held: [] };
  r.ok = (text) => out(`ok   ${text}`);
  r.warn = (text) => out(`warn ${text}`);
  r.fail = (text) => { r.failed = true; out(`fail ${text}`); };
  r.assume = {
    ok: (text) => r.held.push(['ok', text]),
    warn: (text) => r.held.push(['warn', text]),
    fail: (text) => r.held.push(['fail', text]),
  };
  // Runs a read; a throw becomes a line at `level` and the result is undefined.
  r.attempt = async (what, fn, level = 'fail') => {
    try { return await fn(); } catch (e) { r[level](`${what}: ${withHint(e)}`); return undefined; }
  };
  return r;
}

// The config, or null after a fail line. A `baseUrl` key gets the rule
// explained (Task 9 security ruling), not only the loader's refusal.
function checkConfig(deps, r) {
  const file = findConfigPath(deps.cwd);
  if (file) {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { raw = null; }
    if (raw && typeof raw === 'object' && Object.hasOwn(raw, 'baseUrl')) {
      r.fail('config: "baseUrl" is not allowed in .jira-agent.json: a checked-in file must not decide where your Jira credentials are sent. '
        + 'Remove it, then set JIRA_BASE_URL (used only with JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN) or put "baseUrl" in '
        + '~/.config/jira-agent/credentials.json; it must be https on your site\'s host or api.atlassian.com');
      return null;
    }
  }
  try {
    const { config } = loadConfig({ cwd: deps.cwd });
    r.ok(`config ${file}`);
    return config;
  } catch (e) {
    r.fail(`config: ${withHint(e)}`);
    return null;
  }
}

// Credentials, site and the caller. Returns the Jira client, or null when
// nothing else in Jira can be checked.
async function checkAccess(deps, config, r) {
  const env = deps.env || {};
  if (env.JIRA_BASE_URL && !(env.JIRA_SITE && env.JIRA_EMAIL && env.JIRA_API_TOKEN)) {
    r.warn('JIRA_BASE_URL is set but ignored: it is used only when JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN are all set; '
      + 'with the credentials file, put "baseUrl" in ~/.config/jira-agent/credentials.json instead');
  }
  let connection;
  try {
    connection = connect(deps, config, { quiet: true, freshScreens: true });
  } catch (e) {
    r.fail(`credentials: ${withHint(e)}`);
    return null;
  }
  const { jira, credentials } = connection;
  r.ok(`credentials (${credentials ? credentials.source : 'injected transport'})`);
  if (credentials) {
    for (const w of credentials.warnings) r.warn(`credentials: ${w}`);
    if (credentials.baseUrl) r.ok(`request base ${new URL(credentials.baseUrl).host} (from ${credentials.source === 'env' ? 'JIRA_BASE_URL' : 'the credentials file'})`);
  }
  try {
    assertSameSite(config.site, credentials);
  } catch (e) {
    r.fail(`site: ${withHint(e)}`);
    return null;
  }
  const me = await r.attempt('myself', async () => {
    try {
      return await jira.myself();
    } catch (e) {
      if (e && e.status === 401) {
        e.hint = 'check the email and API token; a scoped token or service account also needs JIRA_BASE_URL=https://api.atlassian.com/ex/jira/<cloudId>';
      }
      throw e;
    }
  });
  if (!me) return null;
  r.ok(`myself (${me.displayName})`);
  return jira;
}

function checkTypes(config, project, r) {
  const types = project.issueTypes || [];
  const has = types.map(label).join(', ');
  const t = config.types || {};
  const check = (role, entry) => {
    const found = types.find((x) => String(x.id) === String(entry.id));
    if (!found) return r.fail(`type ${role}: ${entry.id} is not an issue type of ${project.key} (has: ${has})`);
    const level = found.subtask ? -1 : found.hierarchyLevel;
    if (level !== ROLE_LEVEL[role]) {
      return r.fail(`type ${role}: ${label(found)} is at hierarchy level ${level}; types.${role} needs level ${ROLE_LEVEL[role]}`);
    }
    return r.ok(`type ${role}: ${label(found)}`);
  };
  for (const role of ['focus', 'task', 'step']) {
    if (t[role]) check(role, t[role]);
    else r.fail(`type ${role}: types.${role} is not set; run: jac init in a fresh checkout, or set it by hand`);
  }
  if (!(t.work || []).length) r.fail('type work: types.work is empty; set the item types by id');
  for (const entry of t.work || []) check('work', entry);
  if (t.decision) check('decision', t.decision);
}

// Kinds resolve to a type id that exists (checked above) plus a valid label.
function checkKinds(config, r) {
  const t = config.types || {};
  const labelOk = (name, value) => {
    if (typeof value === 'string' && value && !/\s/.test(value)) return true;
    r.fail(`kind ${name}: labels.${name} ${JSON.stringify(value)} is not a valid Jira label (one word, no spaces)`);
    return false;
  };
  const typeText = (x) => (x ? label(x) : 'no type');
  if (labelOk('need', config.labels.need)) r.ok(`kind need: ${typeText(t.task)} + label "${config.labels.need}"`);
  if (t.decision) r.ok(`kind decision: ${label(t.decision)}`);
  else if (labelOk('decision', config.labels.decision)) r.ok(`kind decision: label "${config.labels.decision}" on ${typeText(t.task)}`);
  if (labelOk('verify', config.labels.verify)) r.ok(`kind verify: ${typeText(t.step)} + label "${config.labels.verify}"`);
  if (labelOk('later', config.labels.later)) r.ok(`label later: "${config.labels.later}"`);
}

// What jac treats as in scope (lib/scope.js) and whether drift searches the
// project for unlisted Epics: read from the config, no request.
function checkScope(config, r) {
  const label = config.scope && config.scope.label;
  const project = config.project.key;
  r.ok(label
    ? `scope: the configured Epics and ${project} issues labeled "${label}"; jac adds "${label}" to every issue it creates`
    : 'scope: the configured Epics (no scope.label)');
  r.ok(config.drift && config.drift.unlistedEpics
    ? `drift: searches ${project} for open Epics no initiative lists (drift.unlistedEpics true)`
    : 'drift: unlisted Epics not searched (drift.unlistedEpics false)');
}

async function checkEpics(jira, config, r) {
  const focus = config.types.focus;
  const keys = [];
  const named = Object.entries(config.initiatives);
  if (!named.length) r.warn('initiatives: none configured; add initiatives.<name>.epics, e.g. ["TEAM-1"]');
  for (const [name, initiative] of named) {
    for (const key of initiative.epics) {
      const issue = await r.attempt(`epic ${key} (${name})`, () => jira.getIssue(key, { fields: ['issuetype', 'summary'] }));
      if (!issue) continue;
      const type = issue.fields && issue.fields.issuetype;
      if (focus && type && String(type.id) !== String(focus.id)) {
        r.fail(`epic ${key} (${name}): a ${type.name}, not an ${focus.name} (types.focus is ${label(focus)}); list Epic keys only`);
      } else {
        r.ok(`epic ${key} (${name}): ${issue.fields.summary}`);
        keys.push(key);
      }
    }
  }
  return keys;
}

// Every configured status id exists; statuses the config does not map are
// listed (they take a stage from their category, review focus 5).
function checkStatuses(config, project, perType, r) {
  const all = new Map();
  for (const entry of perType) for (const s of entry.statuses || []) all.set(String(s.id), s);
  for (const [id, status] of Object.entries(config.statuses)) {
    const found = all.get(id);
    if (!found) r.fail(`status ${id}: not a status of ${project.key}; remove it from statuses or ${DISCOVER}`);
    else r.ok(`status ${id} ${found.name} -> ${(status && status.stage) || 'stage from category'}`);
  }
  for (const [id, s] of all) {
    if (Object.hasOwn(config.statuses, id)) continue;
    const category = String((s.statusCategory && s.statusCategory.key) || '');
    r.ok(`status ${id} ${s.name} is not in config: stage from its category (${CATEGORY_STAGE[category] || 'unknown'})`);
  }
  return all;
}

// Each action's target status exists, belongs to its level's types, sits in
// the right stage and has a transition into it on the sampled open issues;
// the closing transitions' screens get the resolution jac will send.
function checkActions(config, project, perType, samples, resolutions, r) {
  const ids = levelTypeIds(config);
  const all = new Map();
  const ofLevel = { work: new Set(), step: new Set() };
  for (const entry of perType) {
    for (const s of entry.statuses || []) {
      all.set(String(s.id), s);
      for (const level of ['work', 'step']) if (ids[level].includes(String(entry.id))) ofLevel[level].add(String(s.id));
    }
  }
  const stageOf = (id) => {
    const set = config.statuses[id] && config.statuses[id].stage;
    const s = all.get(id);
    return set || (s && CATEGORY_STAGE[String((s.statusCategory && s.statusCategory.key) || '')]) || null;
  };
  // The actions a command moves with (handoff, done, decide, sync-reviews);
  // submit-verify only in verify.mode "status". `start` is optional: only
  // `jac start` moves with it, and it fails with a hint while it is unset.
  const required = (level, action) => (action === 'submit-verify' ? config.verify.mode === 'status' : REQUIRED_ACTIONS[level].includes(action));
  const unused = (action, level) => {
    if (action === 'submit-verify') return `verify.mode ${config.verify.mode} does not use it`;
    if (action === 'start' && level === 'work') return 'jac start uses it, and done and decide on a way round to the close; start fails until it is set';
    if (action === 'start') return 'only jac start uses it; start fails until it is set';
    return 'no command moves to it';
  };
  for (const level of Object.keys(ACTIONS)) {
    const edges = samples[level] ? samples[level].statuses.flatMap((s) => s.transitions.map((t) => ({ from: s.from, t }))) : null;
    for (const [action, rule] of Object.entries(ACTIONS[level])) {
      const name = `action ${level}.${action}`;
      const id = config.actions[level] && config.actions[level][action];
      if (!isSet(id)) {
        if (required(level, action)) r.fail(`${name}: actions.${level}.${action} is not set; ${DISCOVER}`);
        else r.ok(`${name}: not set (${unused(action, level)})`);
        continue;
      }
      const status = all.get(String(id));
      if (!status) { r.fail(`${name}: ${id} is not a status of ${project.key}; ${DISCOVER}, or fix actions.${level}.${action}`); continue; }
      const target = label(status);
      if (!ofLevel[level].has(String(id))) { r.fail(`${name}: ${target} is not in the workflow of the ${level} types`); continue; }
      if (stageOf(String(id)) !== rule.stage) {
        r.warn(`${name} -> ${target} is in stage ${stageOf(String(id))}; the action expects ${rule.stage}`);
        continue;
      }
      if (!edges) { r.warn(`${name} -> ${target}: transitions could not be sampled, so reachability was not checked`); continue; }
      // Reachable from where the action runs (done --changes runs from review,
      // not from To Do): only transitions out of the rule's source stages count.
      const fromSource = (statusId) => !rule.from || rule.from.includes(stageOf(String(statusId)));
      const names = (list) => [...new Set(list.map((e) => e.from.name))].join(', ');
      const into = edges.filter((e) => String(e.t.to && e.t.to.id) === String(id));
      const expected = into.filter((e) => fromSource(e.from.id));
      const sources = rule.from ? rule.from.join(' or ') : 'any stage';
      if (expected.length) r.ok(`${name} -> ${target}, reachable from ${names(expected)}`);
      else if (!edges.some((e) => fromSource(e.from.id))) r.warn(`${name} -> ${target}: could not verify (no issue in ${sources} to sample)`);
      else if (into.length) r.warn(`${name} -> ${target} is reached only from ${names(into)}; expected from ${sources}`);
      else r.warn(`${name} -> ${target}: no transition into it from the sampled issues in ${sources}`);
    }
  }

  // Informational: a workflow that reaches the close status only from review
  // (no edge into it from a backlog or developing status that was sampled).
  // done on a need and decide on a decision then go round (close-path.js).
  const workClose = config.actions.work && config.actions.work.close;
  if (isSet(workClose) && samples.work && all.get(String(workClose))) {
    const edges = samples.work.statuses.flatMap((x) => x.transitions.map((t) => ({ from: x.from, t })));
    const into = edges.filter((e) => String(e.t.to && e.t.to.id) === String(workClose));
    const early = (e) => ['backlog', 'developing'].includes(stageOf(String(e.from.id)));
    if (into.length && !into.some(early) && edges.some(early)) {
      const froms = [...new Set(into.map((e) => e.from.name))].join(', ');
      r.ok(`close work: ${label(all.get(String(workClose)))} is reached only from ${froms}; done on a need and decide go through actions.work.start and submit-review to close`);
    }
  }

  // Resolutions configured exist; the close screens get one when they ask.
  const known = resolutions ? new Map(resolutions.map((x) => [String(x.id), x])) : null;
  for (const key of ['done', 'wontDo']) {
    const id = config.resolutions[key];
    if (!isSet(id)) r.warn(`resolution ${key}: resolutions.${key} is not set${key === 'done' ? '; a close screen that asks for one would refuse' : '; decide --wont-do sends none'} (${DISCOVER})`);
    else if (known && !known.has(String(id))) r.fail(`resolution ${key}: ${id} is not a resolution on this site; ${DISCOVER}`);
    else if (known) r.ok(`resolution ${key}: ${label(known.get(String(id)))}`);
  }
  let asked = null;
  for (const level of Object.keys(ACTIONS)) {
    const closeId = config.actions[level] && config.actions[level].close;
    if (!isSet(closeId) || !samples[level]) continue;
    // Every transition seen into the close status: each screen can differ.
    const seen = new Map();
    for (const t of samples[level].statuses.flatMap((x) => x.transitions)) {
      if (String(t.to && t.to.id) === String(closeId) && !seen.has(String(t.id))) seen.set(String(t.id), t);
    }
    if (!seen.size) { r.warn(`close ${level}: no transition into ${closeId} was seen, so its screen was not checked`); continue; }
    for (const t of seen.values()) {
      const transition = `"${t.name}" (${t.id})`;
      const field = t.fields && t.fields.resolution;
      if (!field) { r.ok(`close ${level}: ${transition} has no resolution field; Jira sets it`); continue; }
      asked = asked || transition;
      // The screen's own choices first; the site's list when the screen gives none.
      const offered = Array.isArray(field.allowedValues) && field.allowedValues.length
        ? new Map(field.allowedValues.map((x) => [String(x.id), x])) : known;
      if (!offered) {
        r.warn(`close ${level}: ${transition} asks for a resolution; the resolutions could not be read, so resolutions.done was not checked`);
        continue;
      }
      const done = offered.get(String(config.resolutions.done));
      const wontDoId = level === 'work' ? config.resolutions.wontDo : null;
      const wontDo = isSet(wontDoId) ? offered.get(String(wontDoId)) : null;
      let bad = false;
      if (!done) {
        bad = true;
        r.fail(`close ${level}: ${transition} does not offer resolutions.done ${config.resolutions.done || '(not set)'}; ${DISCOVER}`);
      }
      if (isSet(wontDoId) && !wontDo) {
        bad = true;
        r.fail(`close ${level}: ${transition} does not offer resolutions.wontDo ${wontDoId}; decide --wont-do would be refused`);
      }
      if (!bad) r.ok(`close ${level}: ${transition} asks for a resolution; jac sends ${label(done)}${wontDo ? `, and ${label(wontDo)} for decide --wont-do` : ''}`);
    }
  }
  if (asked) r.assume.ok(`resolution is on the close screen (${asked}) as transitions.fields reports it`);
  else r.assume.ok('resolution is on no close screen seen: Jira sets it; if Jira refuses a close for a missing resolution, set resolutions.done');
}

// links.split (optional): the type split links the original to each new item with.
function checkSplitLink(config, linkTypes, r) {
  const split = config.links.split;
  if (split === false) { r.ok('links.split is false: split never makes a link'); return; }
  if (!split) { r.ok('links.split is not set: split makes no link (workflow discover finds a link type named "Issue split")'); return; }
  const found = linkTypes.find((t) => String(t.id) === String(split.id));
  if (!found) { r.fail(`links.split ${split.id}: not a link type on this site; split would be refused; ${DISCOVER}`); return; }
  r.ok(`link type ${label(found)}: the original "${found.outward}" each new item`);
}

async function checkLinks(jira, config, project, r) {
  const blocks = config.links.blocks;
  if (!isSet(blocks.id)) r.fail(`link type ${blocks.name}: links.blocks has no id; ${DISCOVER}`);
  if (!isSet(blocks.id) && !config.links.split) return;
  const linkTypes = await r.attempt('link types', () => jira.linkTypes());
  if (!linkTypes) return;
  checkSplitLink(config, linkTypes, r);
  if (!isSet(blocks.id)) return;
  const found = linkTypes.find((t) => String(t.id) === String(blocks.id));
  if (!found) { r.fail(`link type ${blocks.id}: not a link type on this site; ${DISCOVER}`); return; }
  r.ok(`link type ${label(found)}: outward "${found.outward}", inward "${found.inward}"`);
  // issueLinkType in JQL takes the link's description ("blocks"), not the type name.
  const linked = await r.attempt('issueLinkType query', () => jira.search(jql.withLinkType(project.key, found.outward), ['issuelinks'], { limit: 1 }), 'warn');
  if (!linked) return;
  const issue = linked[0];
  const link = issue && ((issue.fields && issue.fields.issuelinks) || []).find((l) => l.type && String(l.type.id) === String(found.id));
  if (!link) r.ok(`${found.name} link direction (no existing ${found.name} link to inspect)`);
  else if (link.outwardIssue) r.ok(`${found.name} link direction: ${issue.key} ${found.outward} ${link.outwardIssue.key} (outward side = blocker)`);
  else r.ok(`${found.name} link direction: ${link.inwardIssue.key} ${found.outward} ${issue.key} (outward side = blocker)`);
}

async function checkPermissions(jira, project, r) {
  const perms = await r.attempt('permissions', () => jira.myPermissions(project.key, Object.keys(PERMISSIONS)), 'warn');
  if (!perms) return null;
  for (const [perm, [level, cost]] of Object.entries(PERMISSIONS)) {
    if (perms[perm]) r.ok(`permission ${perm}`);
    else r[level](`permission ${perm}: missing on ${project.key}: ${cost}`);
  }
  return perms;
}

// Development-panel probe (spec section 15): proposes codeHost.devPanel.
async function probeDevPanel(jira, config, project, r) {
  let hits;
  try {
    hits = await jira.search(jql.devPanelProbe(project.key), ['summary'], { limit: 1 });
  } catch (e) {
    r.assume.warn(`development panel: the probe query was rejected (${messageOf(e)}); codeHost.devPanel stays ${config.codeHost.devPanel} and jac records change requests as remote links`);
    return;
  }
  if (hits.length) {
    r.assume.ok(config.codeHost.devPanel ? 'development panel has data (codeHost.devPanel is true)' : 'development panel has data; set codeHost.devPanel true');
  } else {
    r.assume.warn(`development panel: no pull request data on ${project.key}; codeHost.devPanel stays ${config.codeHost.devPanel}${config.codeHost.devPanel ? ', but nothing showed up: set it false' : ' and jac records change requests as remote links'}`);
  }
}

// Issue entity properties (jac.flag, Task 16): read only. A write would leave
// a trace, so doctor reports what it could check and that it did not write.
async function checkProperties(jira, probeKey, perms, r) {
  if (!probeKey) { r.assume.warn('issue property jac.flag: no open issue to read it on, so it was not checked'); return; }
  try {
    await jira.getIssueProperty(probeKey, 'jac.flag');
  } catch (e) {
    r.assume.warn(`issue property jac.flag: could not read it on ${probeKey} (${messageOf(e)}); block cannot tell its own flag from a person's`);
    return;
  }
  if (perms && !perms.EDIT_ISSUES) r.assume.warn('issue property jac.flag: reads work but EDIT_ISSUES is missing, so jac cannot record that it set a flag');
  else if (perms) r.assume.warn('issue property jac.flag: reads work and EDIT_ISSUES is granted; writing was not verified (doctor is read-only)');
  else r.assume.warn('issue property jac.flag: reads work; permissions could not be read, so writing was not checked');
}

// "1.2.3" against "1.2" etc.; null when either is not dotted numbers.
function compareVersions(a, b) {
  const parse = (v) => (/^\d+(\.\d+)*$/.test(String(v)) ? String(v).split('.').map(Number) : null);
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

function checkMinVersion(config, r) {
  const min = config.tool && config.tool.minVersion;
  if (!isSet(min)) { r.assume.ok(`tool.minVersion is not set (this jac is ${version})`); return; }
  const cmp = compareVersions(version, min);
  if (cmp === null) r.assume.fail(`tool.minVersion ${JSON.stringify(min)} is not a version like "1.2.0"`);
  else if (cmp < 0) r.assume.fail(`tool.minVersion ${min} is newer than this jac (${version}); update jac`);
  else r.assume.ok(`tool.minVersion ${min}: this jac is ${version}`);
}

// Which branches the Stop hook reminds on (hooks/stop.js), from the config and
// git alone: no request. With no branch pattern anywhere it covers every
// branch but the default one; otherwise only branches that match a pattern.
async function checkBranches(deps, config, r) {
  const only = 'the Stop reminder covers only branches that match a pattern';
  if (!hasBranchPatterns(config)) {
    const defaults = await defaultBranches(deps.exec, deps.cwd);
    r.ok(`branches: no branch patterns configured; the Stop reminder covers every branch except the default (${defaults.join(', ')})`);
    return;
  }
  const branch = await currentBranch(deps.exec, deps.cwd);
  if (!branch) { r.ok(`branches: no current branch (detached HEAD or not a git repository); ${only}`); return; }
  const initiative = initiativeForBranch(branch, config);
  if (initiative) r.ok(`branches: ${branch} matches a pattern of ${initiative}; ${only}`);
  else r.ok(`branches: ${branch} matches no pattern, so the Stop reminder is silent on it (it covers only branches that match a pattern)`);
}

async function jiraChecks(deps, config, r) {
  const jira = await checkAccess(deps, config, r);
  if (!jira) return;
  const key = config.project.key;
  const project = await r.attempt(`project ${key}`, () => jira.project(key));
  if (!project) return;
  if (config.project.id && String(config.project.id) !== String(project.id)) {
    r.fail(`project ${project.key}: config says id ${config.project.id}, Jira says ${project.id}`);
  } else {
    r.ok(`project ${project.key} (id ${project.id})`);
  }
  checkTypes(config, project, r);
  checkKinds(config, r);
  checkScope(config, r);
  const epics = await checkEpics(jira, config, r);

  const perType = await r.attempt('statuses', () => jira.projectStatuses(project.key));
  const ids = levelTypeIds(config);
  const samples = {};
  for (const level of ['work', 'step']) {
    samples[level] = await r.attempt(`transitions of open ${level === 'work' ? 'items' : 'sub-tasks'}`,
      () => sampleTransitions(jira, project.key, ids[level]), 'warn');
  }
  const resolutions = await r.attempt('resolutions', () => jira.resolutions());
  if (perType) {
    checkStatuses(config, project, perType, r);
    checkActions(config, project, perType, samples, resolutions, r);
  }
  await checkLinks(jira, config, project, r);
  await fieldChecks({ jira, config, project, epics, samples, r });
  const perms = await checkPermissions(jira, project, r);

  if (epics.length && ids.work.length) {
    const found = await r.attempt('item search under the configured Epics', () => jira.search(jql.itemsUnder(epics, ids.work), ['summary'], { limit: 1 }));
    if (found) r.ok('item search under the configured Epics');
  }
  await probeDevPanel(jira, config, project, r);
  const probeKey = (samples.work && samples.work.statuses[0] && samples.work.statuses[0].key) || epics[0] || null;
  await checkProperties(jira, probeKey, perms, r);
}

async function doctor(args, deps) {
  const out = outFor(deps);
  const r = reporter(out);
  const config = checkConfig(deps, r);
  if (!config) return 1;
  await checkBranches(deps, config, r);
  await jiraChecks(deps, config, r);
  await codeHostChecks(deps, config, r);

  r.assume.ok('remote-link upsert is not relied on: jac lists an issue\'s remote links and updates the one with its globalId');
  checkMinVersion(config, r);
  out('');
  out('Assumptions');
  for (const [level, text] of r.held) r[level](text);
  return r.failed ? 1 : 0;
}

module.exports = { doctor, compareVersions, PERMISSIONS };
