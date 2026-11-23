'use strict';
// Setup commands: init, workflow discover, users find, doctor. These run before
// (or independently of) a complete .jira-agent.json, so they build their own
// Jira client instead of going through createContext, which requires a config.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JacError, RefusalError } = require('../errors');
const { loadConfig, normalizeConfig, findConfigPath, CONFIG_FILE } = require('../config');
const { loadCredentials, assertSameSite } = require('../credentials');
const { createRestTransport } = require('../transport/rest');
const { createJira } = require('../jira/api');
const { createGithub } = require('../github');
const jql = require('../jira/jql');

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

// Project permissions doctor checks, with what a missing one costs.
const PERMISSIONS = {
  MANAGE_WATCHERS: 'jac cannot add other people as watchers (add --with, Review owners); it warns and goes on',
  VIEW_VOTERS_AND_WATCHERS: 'jac cannot read watcher lists, so a re-run cannot tell whether a watcher is missing',
  LINK_ISSUES: 'block, link-pr and sync-prs cannot create links',
  TRANSITION_ISSUES: 'done, decide, link-pr and sync-status cannot move issues',
};

// { jira, credentials } from deps.transport (tests, embedding) or the stored
// credentials. `config` only matters to createIssue and ADF rendering, which
// setup never uses.
function connect(deps, config, { quiet = false } = {}) {
  const env = deps.env || {};
  const warn = (line) => { deps.stderr.write(`warning: ${line}\n`); };
  let transport = deps.transport;
  let credentials = null;
  if (!transport) {
    credentials = loadCredentials({ env, home: deps.home || os.homedir() });
    if (!quiet) for (const w of credentials.warnings) warn(w);
    transport = createRestTransport({ site: credentials.site, email: credentials.email, token: credentials.token, fetch: deps.fetch });
  }
  return { jira: createJira(transport, config || normalizeConfig({}), { warn }), credentials };
}

const outFor = (deps) => (line) => { deps.stdout.write(`${line}\n`); };

function execFile(deps, cmd, args) {
  return new Promise((resolve) => {
    if (typeof deps.exec !== 'function') return resolve(null);
    try {
      deps.exec(cmd, args, { cwd: deps.cwd }, (err, stdout) => resolve(err ? null : String(stdout || '').trim() || null));
    } catch {
      resolve(null);
    }
  });
}

const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

// ---- init ------------------------------------------------------------------

// First name, lowercased, ASCII letters and digits only ("Élodie Martin" ->
// "elodie"); "me" when nothing usable is left.
function aliasFor(displayName) {
  const first = String(displayName || '').trim().split(/\s+/)[0] || '';
  const ascii = first.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return ascii || 'me';
}

// Epic = hierarchyLevel 1; focus = level-0 standard types named Story/Task if
// any, else every level-0 standard type; item = the sub-task type.
function hierarchyFrom(issueTypes) {
  const epic = issueTypes.find((t) => t.hierarchyLevel === 1);
  const level0 = issueTypes.filter((t) => !t.subtask && t.hierarchyLevel === 0);
  const preferred = level0.filter((t) => ['story', 'task'].includes(String(t.name).toLowerCase()));
  const subtask = issueTypes.find((t) => t.subtask);
  return {
    initiative: epic ? epic.name : 'Epic',
    focus: (preferred.length ? preferred : level0).map((t) => t.name),
    item: subtask ? subtask.name : 'Subtask',
  };
}

async function init(args, deps) {
  const out = outFor(deps);
  const key = args.flags.project;
  if (typeof key !== 'string' || !key) throw new JacError('init needs a project key', { hint: 'run: jac init --project TEAM' });

  const root = (await execFile(deps, 'git', ['rev-parse', '--show-toplevel'])) || deps.cwd;
  const file = path.join(root, CONFIG_FILE);
  if (fs.existsSync(file) && !args.flags.force) {
    throw new RefusalError(`${file} already exists`, { override: 'force' });
  }

  const { jira, credentials } = connect(deps);
  const me = await jira.myself();
  const project = await jira.project(key);
  const types = project.issueTypes || [];

  const config = normalizeConfig({});
  config.site = credentials ? credentials.site : null;
  config.project = { key: project.key, id: String(project.id) };
  config.issueTypeIds = Object.fromEntries(types.map((t) => [t.name, String(t.id)]));
  config.hierarchy = hierarchyFrom(types);
  config.people = { [aliasFor(me.displayName)]: { accountId: me.accountId, name: me.displayName } };
  writeJson(file, config);

  out(`wrote ${file}`);
  out(`signed in as ${me.displayName}; project ${project.key} (id ${project.id})`);
  out(`hierarchy: initiative ${config.hierarchy.initiative}, focus ${config.hierarchy.focus.join('/') || '(none)'}, item ${config.hierarchy.item}`);
  out('');
  out('Next steps:');
  out('  1. jac workflow discover --write   map your statuses and transitions');
  out('  2. add initiatives to .jira-agent.json: { "<name>": { "epic": "TEAM-1", "branches": [] } }');
  out('  3. jac users find <name>           look up accountIds for the people block');
  out('  4. jac doctor                      check everything against the live site');
  return 0;
}

// ---- workflow discover -----------------------------------------------------

const categoryKey = (status) => String((status && status.statusCategory && status.statusCategory.key) || '').toLowerCase();

function stageFor(status) {
  const category = categoryKey(status);
  if (category === 'new') return 'backlog';
  if (category === 'done') return 'done';
  if (category !== 'indeterminate') return null;
  if (/review/i.test(status.name)) return 'in-review';
  if (/test|qa/i.test(status.name)) return 'testing';
  return 'developing';
}

function proposeStages(typeStatuses) {
  const stages = { backlog: [], developing: [], 'in-review': [], testing: [], done: [] };
  const seen = new Set();
  for (const entry of typeStatuses) {
    for (const status of entry.statuses || []) {
      if (seen.has(status.name)) continue;
      seen.add(status.name);
      const stage = stageFor(status);
      if (stage) stages[stage].push(status.name);
    }
  }
  return stages;
}

// An open issue of `typeName` to probe transitions on, preferring one still in
// a "To Do" status (its start transition is the one worth seeing).
async function probeIssue(jira, projectKey, typeName) {
  for (const category of ['To Do', null]) {
    const [found] = await jira.search(jql.openOfType(projectKey, typeName, category), ['status'], { limit: 1 });
    if (found) return found;
  }
  return null;
}

// Map one level's actions from the transitions seen on its probe issue, which
// sits in `probeStage`. Only the transitions that make sense from that stage are
// trusted (a start is only visible from backlog, a way back only from review);
// anything not seen is a guess from the proposed stages, flagged in `notes`.
function proposeActions(level, names, transitions, probeStage, stages, notes, guessed) {
  const toStage = (t, stage) => (stages[stage] || []).some((n) => same(n, t.to && t.to.name));
  const doneName = stages.done[0] || null;
  const guess = (action, value, why) => {
    notes.push(`actions.${level}.${action}: ${why}`);
    guessed.add(`${level}.${action}`);
    return value;
  };
  const wants = (action) => names.includes(action);

  const startT = probeStage === 'backlog' ? transitions.find((t) => toStage(t, 'developing')) : null;
  const reviewT = probeStage === 'developing' || probeStage === 'testing' ? transitions.find((t) => toStage(t, 'in-review')) : null;
  const closeT = transitions.find((t) => toStage(t, 'done'));
  const approveT = transitions.find((t) => /approve/i.test(t.name));
  const startTarget = startT ? startT.to.name : (stages.developing[0] || null);
  const backT = probeStage === 'in-review' && startTarget ? transitions.find((t) => same(t.to && t.to.name, startTarget)) : null;
  const seenFrom = `was not visible from the probe issue (${probeStage || 'no probe'})`;

  const actions = {};
  if (wants('start')) {
    actions.start = startT ? startT.name : guess('start', startTarget, `a start transition ${seenFrom}`);
  }
  if (wants('submit-review')) {
    actions['submit-review'] = reviewT ? reviewT.name
      : guess('submit-review', stages['in-review'][0] || null, `a transition into review ${seenFrom}`);
  }
  if (wants('request-changes')) {
    actions['request-changes'] = backT ? backT.name
      : guess('request-changes', startTarget, `a transition back from review ${seenFrom}; using the start status name`);
  }
  if (wants('approve')) {
    actions.approve = approveT ? approveT.name
      : closeT ? closeT.name : guess('approve', doneName, `an approve or done transition ${seenFrom}`);
  }
  if (wants('close')) {
    actions.close = closeT ? closeT.name : guess('close', doneName, `a transition into done ${seenFrom}`);
  }
  return actions;
}

function fieldIdByName(editmeta, name) {
  const fields = (editmeta && editmeta.fields) || {};
  const id = Object.keys(fields).find((k) => same(fields[k].name, name));
  return id || null;
}

async function discover(args, deps) {
  const out = outFor(deps);
  const { config, path: configPath } = loadConfig({ cwd: deps.cwd });
  const key = typeof args.flags.project === 'string' ? args.flags.project : config.project.key;
  if (!key) throw new JacError('no project key', { hint: 'run jac init --project KEY first' });
  const { jira } = connect(deps, config);

  const typeStatuses = await jira.projectStatuses(key);
  const stages = proposeStages(typeStatuses);
  const notes = [];
  const guessed = new Set();

  const levels = [
    { level: 'item', types: [config.hierarchy.item] },
    { level: 'focus', types: config.hierarchy.focus },
  ];
  const actions = { item: {}, focus: {} };
  const probes = {};
  for (const { level, types } of levels) {
    let probe = null;
    let transitions = [];
    let probeStage = null;
    for (const typeName of types) {
      const found = await probeIssue(jira, key, typeName);
      if (found) { probe = { issue: found, typeName }; break; }
    }
    if (probe) {
      transitions = await jira.getTransitions(probe.issue.key);
      const status = probe.issue.fields && probe.issue.fields.status;
      probeStage = status ? stageFor(status) : null;
      probes[level] = probe;
    } else {
      notes.push(`actions.${level}: no open ${types.join('/')} issue to probe; all ${level} actions are guesses`);
    }
    const names = Object.keys(config.actions[level]);
    actions[level] = proposeActions(level, names, transitions, probeStage, stages, notes, guessed);
  }

  // Field ids come from editmeta of a probed issue (item type first).
  const metaIssue = (probes.item || probes.focus || {}).issue;
  let fields = { flagged: null, startDate: null };
  if (metaIssue) {
    const editmeta = await jira.editmeta(metaIssue.key);
    fields = { flagged: fieldIdByName(editmeta, 'Flagged'), startDate: fieldIdByName(editmeta, 'Start date') };
  }
  if (!fields.flagged) notes.push('fields.flagged: no field named "Flagged" on the probe issue');
  if (!fields.startDate) notes.push('fields.startDate: no field named "Start date" on the probe issue');

  let itemTypeId = config.issueTypeIds[config.hierarchy.item];
  if (!itemTypeId) {
    const project = await jira.project(key);
    const t = (project.issueTypes || []).find((x) => same(x.name, config.hierarchy.item));
    itemTypeId = t && t.id;
  }
  const itemHasDueDate = itemTypeId ? (await jira.createmeta(key, itemTypeId)).includes('duedate') : false;
  if (!itemHasDueDate) notes.push(`itemHasDueDate: "duedate" is not on the create screen of ${config.hierarchy.item}`);

  const proposal = { stages, actions, fields, itemHasDueDate };
  out(JSON.stringify(proposal, null, 2));
  for (const note of notes) out(`// unverified: ${note}`);

  if (args.flags.write) {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const written = [];
    const kept = [];
    const skipped = [];
    // Stages are a union: discovered names are added, user entries never removed.
    raw.stages = { ...(raw.stages || {}) };
    for (const [stage, names] of Object.entries(stages)) {
      const have = Array.isArray(raw.stages[stage]) ? raw.stages[stage] : [];
      const added = names.filter((n) => !have.some((h) => same(h, n)));
      raw.stages[stage] = [...have, ...added];
      for (const n of added) written.push(`stages.${stage}: ${n}`);
    }
    // An action is set only when the config has no value or the new one was seen
    // on a real transition; a guess never replaces an existing value.
    raw.actions = raw.actions || {};
    for (const [level, map] of Object.entries(actions)) {
      raw.actions[level] = { ...(raw.actions[level] || {}) };
      for (const [name, value] of Object.entries(map)) {
        const id = `actions.${level}.${name}`;
        const existing = raw.actions[level][name];
        if (!value) continue;
        if (existing && existing === value) kept.push(id);
        else if (existing && guessed.has(`${level}.${name}`)) skipped.push(`${id} (guess "${value}" not applied over "${existing}")`);
        else if (existing) { raw.actions[level][name] = value; written.push(`${id} = ${value} (replaced "${existing}")`); }
        else { raw.actions[level][name] = value; written.push(`${id} = ${value}${guessed.has(`${level}.${name}`) ? ' (guess)' : ''}`); }
      }
    }
    raw.fields = { ...(raw.fields || {}) };
    for (const [name, value] of Object.entries(fields)) {
      if (!value) continue;
      if (raw.fields[name] === value) kept.push(`fields.${name}`);
      else { raw.fields[name] = value; written.push(`fields.${name} = ${value}`); }
    }
    writeJson(configPath, raw);
    out(`wrote ${configPath}`);
    out(`  written: ${written.join('; ') || 'none'}`);
    out(`  kept (already set): ${kept.join('; ') || 'none'}`);
    out(`  skipped as guess: ${skipped.join('; ') || 'none'}`);
  }
  return 0;
}

async function workflow(args, deps) {
  if (args.sub !== 'discover') throw new JacError('usage: jac workflow discover [--write]');
  return discover(args, deps);
}

// ---- users find ------------------------------------------------------------

async function users(args, deps) {
  if (args.sub !== 'find' || !args.positionals[0]) throw new JacError('usage: jac users find <query>');
  const out = outFor(deps);
  let config = null;
  try { config = loadConfig({ cwd: deps.cwd }).config; } catch { /* users find works before init */ }
  const { jira } = connect(deps, config);
  const found = await jira.findUsers(args.positionals[0]);
  if (!found.length) {
    out('no users found (an empty result can also mean you lack "Browse users and groups")');
    return 0;
  }
  for (const u of found) out([u.accountId, u.displayName, u.emailAddress].filter(Boolean).join('  '));
  return 0;
}

// ---- doctor ----------------------------------------------------------------

async function doctor(args, deps) {
  const out = outFor(deps);
  let failed = false;
  const ok = (check) => out(`ok   ${check}`);
  const warn = (check, detail) => out(`warn ${check}: ${detail}`);
  const fail = (check, detail) => { failed = true; out(`fail ${check}: ${detail}`); };
  // Runs a check; a throw becomes `level` (fail by default) with the message.
  const attempt = async (check, fn, level = fail) => {
    try { return await fn(); } catch (e) { level(check, e && e.message ? e.message : String(e)); return undefined; }
  };

  let config;
  try {
    config = loadConfig({ cwd: deps.cwd }).config;
    ok(`config ${findConfigPath(deps.cwd)}`);
  } catch (e) {
    fail('config', e.message);
    return 1;
  }

  let connection;
  try {
    connection = connect(deps, config, { quiet: true });
  } catch (e) {
    fail('credentials', e.message);
    return 1;
  }
  const { jira, credentials } = connection;
  ok(`credentials (${credentials ? credentials.source : 'injected transport'})`);
  if (credentials) for (const w of credentials.warnings) warn('credentials', w);
  try {
    assertSameSite(config.site, credentials);
  } catch (e) {
    fail('site', e.message);
    return 1;
  }

  const me = await attempt('myself', () => jira.myself());
  if (!me) return 1;
  ok(`myself (${me.displayName})`);

  const key = config.project.key;
  const project = await attempt('project', () => jira.project(key));
  if (!project) return 1;
  ok(`project ${project.key}`);
  const types = project.issueTypes || [];
  if (config.project.id && String(config.project.id) !== String(project.id)) {
    fail('project id', `config says ${config.project.id}, Jira says ${project.id}`);
  }

  const wanted = [config.hierarchy.initiative, ...config.hierarchy.focus, config.hierarchy.item];
  for (const name of wanted) {
    const type = types.find((t) => same(t.name, name));
    if (!type) fail(`issue type ${name}`, `not an issue type of ${key} (has: ${types.map((t) => t.name).join(', ')})`);
    else if (config.issueTypeIds[name] && String(config.issueTypeIds[name]) !== String(type.id)) {
      fail(`issue type ${name}`, `issueTypeIds says ${config.issueTypeIds[name]}, Jira says ${type.id}`);
    } else if (!config.issueTypeIds[name]) warn(`issue type ${name}`, 'missing from issueTypeIds (run jac init --force or add it)');
    else ok(`issue type ${name}`);
  }

  const statuses = await attempt('statuses', () => jira.projectStatuses(key));
  if (statuses) {
    const known = new Set(statuses.flatMap((t) => (t.statuses || []).map((s) => s.name.toLowerCase())));
    const configured = new Set(Object.values(config.stages).flat());
    for (const name of configured) {
      if (known.has(String(name).toLowerCase())) ok(`status "${name}"`);
      else fail(`status "${name}"`, `not a status of ${key}`);
    }
  }

  const epicKeys = [];
  for (const [name, initiative] of Object.entries(config.initiatives)) {
    const epic = await attempt(`epic ${initiative.epic}`, () => jira.getIssue(initiative.epic, { fields: ['summary', 'issuetype'] }));
    if (epic) { ok(`epic ${initiative.epic} (${name})`); epicKeys.push(initiative.epic); }
  }

  const sample = await attempt('search', () => jira.search(jql.inProject(key), ['summary'], { limit: 1 }));
  if (sample) ok('search');

  // Permissions a non-admin often lacks. Each missing one is a warning naming
  // what it costs; the commands themselves degrade (watchers) or stop cleanly.
  const perms = await attempt('permissions', () => jira.myPermissions(key, Object.keys(PERMISSIONS)), warn);
  if (perms) {
    for (const [perm, cost] of Object.entries(PERMISSIONS)) {
      if (perms[perm]) ok(`permission ${perm}`);
      else warn(`permission ${perm}`, `missing on ${key}: ${cost}`);
    }
  }

  // The epic-children query is the snapshot's foundation: every read and write
  // command runs it, so a rejection is a failure.
  if (epicKeys.length) {
    const children = await attempt('epic-children query', () => jira.search(jql.epicChildren(epicKeys, config.hierarchy.focus), ['summary'], { limit: 1 }));
    if (children) ok('epic-children query');
  } else {
    ok('epic-children query (skipped: no initiatives configured)');
  }

  // R11: the issueLinkType form is unverified on real Jira; a 400 is a warning.
  const blocksName = config.links.blocks;
  const linkTypes = await attempt('link types', () => jira.linkTypes());
  const blocks = linkTypes && linkTypes.find((t) => same(t.name, blocksName));
  if (linkTypes && !blocks) fail(`link type ${blocksName}`, 'not a link type on this site');
  if (blocks) ok(`link type ${blocks.name} (outward "${blocks.outward}", inward "${blocks.inward}")`);

  const linked = await attempt('issueLinkType query', () => jira.search(jql.withLinkType(key, blocksName), ['issuelinks'], { limit: 1 }), warn);
  if (linked) {
    ok('issueLinkType query');
    if (blocks) {
      const issue = linked[0];
      const link = issue && ((issue.fields && issue.fields.issuelinks) || []).find((l) => l.type && same(l.type.name, blocksName));
      if (!link) ok(`${blocksName} link direction (no existing ${blocksName} link to inspect)`);
      else if (link.outwardIssue) ok(`${blocksName} link direction: ${issue.key} ${blocks.outward} ${link.outwardIssue.key} (outward side = blocker)`);
      else ok(`${blocksName} link direction: ${link.inwardIssue.key} ${blocks.outward} ${issue.key} (outward side = blocker)`);
    }
  }

  const gh = deps.gh || createGithub({
    exec: typeof deps.exec === 'function'
      ? (cmd, cmdArgs) => new Promise((resolve, reject) => {
        deps.exec(cmd, cmdArgs, { cwd: deps.cwd }, (err, stdout) => (err ? reject(err) : resolve(String(stdout || ''))));
      })
      : null,
  });
  if (await gh.available()) ok('gh');
  else warn('gh', `${gh.unavailableReason || 'unavailable'} (PR commands will not work)`);

  return failed ? 1 : 0;
}

module.exports = { init, workflow, users, doctor, aliasFor };
