'use strict';
// The board: initiatives -> focuses (Epics) -> items (standard issues under an
// Epic) -> steps (sub-tasks of an item), as plain objects. Read with three
// searches (the Epics by key, the items under them by type id, the items'
// sub-tasks) and cached on disk for config.cacheMinutes. Every fact comes from
// a Jira field or link, matched by id; descriptions are carried as text for
// display and never parsed. An issue the config does not know (unmapped
// status, unknown type, no sprint field, someone outside `people`) still
// renders: stage from its status category, kind `other`, Jira's display name.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jql = require('../jira/jql');
const { adfToText } = require('../adf');
const { kindOf } = require('./types');
const { stageOf } = require('./stage');

const CHUNK = 50;
const CACHE_VERSION = 1; // bump when the Issue shape changes
const BASE_FIELDS = ['summary', 'status', 'issuetype', 'parent', 'assignee', 'reporter', 'labels', 'duedate', 'created', 'updated', 'statuscategorychangedate', 'description', 'issuelinks', 'resolution', 'fixVersions'];

const idString = (value) => (value === undefined || value === null || value === '' ? null : String(value));
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const account = (user) => (isObject(user) && user.accountId ? { accountId: user.accountId, displayName: user.displayName || user.accountId } : null);
// Date fields arrive as YYYY-MM-DD; a datetime value keeps its date part.
const dayOf = (value) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null);
const categoryOf = (status) => (isObject(status.statusCategory) && status.statusCategory.key) || 'new';

// The sprint field holds sprint objects on Jira Cloud. Anything else (the old
// serialized-string form, nulls) is skipped rather than parsed.
const toSprints = (value) => (Array.isArray(value) ? value : [])
  .filter((s) => isObject(s) && s.id !== undefined && s.id !== null)
  .map((s) => ({ id: s.id, name: s.name || String(s.id), state: s.state || null, endDate: s.endDate || null }));

const toReleases = (value) => (Array.isArray(value) ? value : [])
  .filter((v) => isObject(v) && idString(v.id))
  .map((v) => ({ id: String(v.id), name: v.name || String(v.id), released: Boolean(v.released), releaseDate: dayOf(v.releaseDate) }));

function toLink(entry) {
  if (!isObject(entry)) return null;
  const other = entry.outwardIssue || entry.inwardIssue;
  if (!isObject(other) || !other.key) return null;
  const outward = Boolean(entry.outwardIssue);
  const type = isObject(entry.type) ? entry.type : {};
  const fields = isObject(other.fields) ? other.fields : {};
  const status = isObject(fields.status) ? fields.status : {};
  return {
    id: idString(entry.id),
    typeId: idString(type.id),
    type: type.name || null,
    direction: outward ? 'outward' : 'inward',
    phrase: (outward ? type.outward : type.inward) || null,
    key: other.key,
    summary: typeof fields.summary === 'string' ? fields.summary : '',
    status: status.name || null,
    statusId: idString(status.id),
    statusCategory: categoryOf(status),
  };
}

// Jira issue JSON -> Issue. Never throws on missing or unfamiliar fields.
// `parentIsItem` tells kindOf that a sub-task sits under an item (a step).
function toIssue(raw, config, { parentIsItem = false } = {}) {
  const issue = isObject(raw) ? raw : {};
  const f = isObject(issue.fields) ? issue.fields : {};
  const cfgFields = (config && config.fields) || {};
  const status = isObject(f.status) ? f.status : {};
  const type = isObject(f.issuetype) ? f.issuetype : {};
  const statusCategory = categoryOf(status);
  const statusId = idString(status.id);
  const typeId = idString(type.id);
  const isSubtask = type.subtask === true;
  const labels = Array.isArray(f.labels) ? f.labels.filter((l) => typeof l === 'string') : [];
  const flaggedValue = cfgFields.flagged ? f[cfgFields.flagged] : null;
  return {
    key: issue.key,
    id: idString(issue.id),
    summary: typeof f.summary === 'string' ? f.summary : '',
    kind: kindOf({ typeId, isSubtask, labels, parentIsItem }, config),
    typeId,
    issueType: type.name || null,
    isSubtask,
    status: status.name || null,
    statusId,
    statusCategory,
    stage: stageOf({ statusId, statusCategory }, config),
    open: statusCategory !== 'done',
    resolution: (isObject(f.resolution) && f.resolution.name) || null,
    assignee: account(f.assignee),
    reporter: account(f.reporter),
    reviewer: cfgFields.reviewer ? account(f[cfgFields.reviewer]) : null,
    due: dayOf(f.duedate),
    start: cfgFields.startDate ? dayOf(f[cfgFields.startDate]) : null,
    sprints: cfgFields.sprint ? toSprints(f[cfgFields.sprint]) : [],
    releases: toReleases(f.fixVersions),
    labels,
    parentKey: (isObject(f.parent) && f.parent.key) || null,
    flagged: Array.isArray(flaggedValue) ? flaggedValue.length > 0 : Boolean(flaggedValue),
    descriptionText: adfToText(f.description),
    links: (Array.isArray(f.issuelinks) ? f.issuelinks : []).map(toLink).filter(Boolean),
    created: f.created || null,
    updated: f.updated || null,
    // When the status category last changed: for a closed issue, when it closed.
    statusChangedAt: f.statuscategorychangedate || null,
  };
}

const keyNumber = (key) => Number(String(key).split('-').pop()) || 0;
const byKeyOrder = (a, b) => keyNumber(a.key) - keyNumber(b.key);
const chunks = (list) => {
  const out = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
};

// ---- cache ------------------------------------------------------------------

function siteHost(site) {
  return String(site || 'unknown').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/[^\w.-]/g, '_');
}

function boardCacheFile(config, cacheDir) {
  const dir = cacheDir || process.env.JAC_CACHE_DIR || os.tmpdir();
  return path.join(dir, `jac-${siteHost(config.site)}-${config.project.key}-board.json`);
}

const configHash = (config) => crypto.createHash('sha1').update(JSON.stringify(config)).digest('hex').slice(0, 12);

function invalidateBoard(config, { cacheDir } = {}) {
  try {
    fs.unlinkSync(boardCacheFile(config, cacheDir));
  } catch { /* nothing cached */ }
}

// The cache stores the tree only; finish() indexes it and adds the walkers,
// so a reloaded board has the same shared objects as a fetched one.
function finish(tree) {
  const byKey = {};
  const focusList = [];
  const itemList = [];
  const stepList = [];
  for (const initiative of tree.initiatives) {
    for (const focus of initiative.focuses) {
      if (byKey[focus.key]) continue; // an Epic listed under two initiatives belongs to the first
      byKey[focus.key] = focus;
      focusList.push(focus);
      for (const item of focus.items) {
        byKey[item.key] = item;
        itemList.push(item);
        for (const step of item.steps) {
          byKey[step.key] = step;
          stepList.push(step);
        }
      }
    }
  }
  return {
    ...tree,
    byKey,
    focuses: () => focusList.slice(),
    items: () => itemList.slice(),
    steps: () => stepList.slice(),
  };
}

function readCache(config, cacheDir, now) {
  try {
    const tree = JSON.parse(fs.readFileSync(boardCacheFile(config, cacheDir), 'utf8'));
    if (tree.version !== CACHE_VERSION || !Array.isArray(tree.initiatives)) return null;
    // A config edit (initiatives, types, statuses…) makes the cache stale at once.
    if (tree.configHash !== configHash(config)) return null;
    const age = now.getTime() - Date.parse(tree.fetchedAt);
    if (!(age >= 0 && age < config.cacheMinutes * 60000)) return null;
    return finish({ fetchedAt: tree.fetchedAt, initiatives: tree.initiatives });
  } catch {
    return null;
  }
}

// Mode 0600: the cache holds issue text and sits in a shared temp dir.
function writeCache(config, cacheDir, tree) {
  try {
    const file = boardCacheFile(config, cacheDir);
    fs.writeFileSync(file, JSON.stringify({ version: CACHE_VERSION, configHash: configHash(config), ...tree }), { mode: 0o600 });
    fs.chmodSync(file, 0o600); // an existing file keeps its old mode on write
  } catch { /* the cache is an optimization; an unwritable temp dir must not fail a read */ }
}

// ---- load -------------------------------------------------------------------

function requestedFields(config) {
  const f = config.fields || {};
  return [...BASE_FIELDS, ...[f.startDate, f.flagged, f.sprint, f.reviewer].filter(Boolean)];
}

// The item types: every work type, the task type (needs, label decisions) and
// the decision type, by id, without repeats.
function itemTypeIds(config) {
  const types = config.types || {};
  const ids = [...(Array.isArray(types.work) ? types.work : []), types.task, types.decision]
    .map((t) => (t ? idString(t.id) : null))
    .filter(Boolean);
  return [...new Set(ids)];
}

// An initiative's Epic keys, uppercased, without repeats.
const epicsOf = (initiative) => [...new Set(((initiative && initiative.epics) || []).map((k) => String(k).toUpperCase()))];

async function searchAll(jira, keys, build, fields) {
  const out = [];
  for (const part of chunks(keys)) out.push(...await jira.search(build(part), fields));
  return out;
}

async function fetchTree(ctx) {
  const { config, jira } = ctx;
  const fields = requestedFields(config);
  const tree = { fetchedAt: ctx.now.toISOString(), initiatives: [] };
  const entries = Object.entries(config.initiatives || {});
  const epicKeys = [...new Set(entries.flatMap(([, i]) => epicsOf(i)))];
  if (epicKeys.length === 0) {
    tree.initiatives = entries.map(([name]) => ({ name, focuses: [] }));
    return tree;
  }

  const initiativeOf = new Map();
  for (const [name, initiative] of entries) {
    for (const key of epicsOf(initiative)) if (!initiativeOf.has(key)) initiativeOf.set(key, name);
  }

  const epics = new Map();
  for (const raw of await searchAll(jira, epicKeys, jql.byKeys, fields)) {
    const issue = toIssue(raw, config);
    epics.set(issue.key, { ...issue, initiative: initiativeOf.get(issue.key) || null, items: [] });
  }

  const typeIds = itemTypeIds(config);
  const items = [];
  if (typeIds.length && epics.size) {
    for (const raw of await searchAll(jira, [...epics.keys()], (keys) => jql.itemsUnder(keys, typeIds), fields)) {
      const issue = toIssue(raw, config);
      const focus = epics.get(issue.parentKey);
      if (!focus) continue;
      const item = { ...issue, focusKey: focus.key, initiative: focus.initiative, steps: [] };
      focus.items.push(item);
      items.push(item);
    }
  }

  const itemByKey = new Map(items.map((i) => [i.key, i]));
  if (itemByKey.size) {
    for (const raw of await searchAll(jira, [...itemByKey.keys()].sort((a, b) => keyNumber(a) - keyNumber(b)), jql.stepsUnder, fields)) {
      const step = toIssue(raw, config, { parentIsItem: true });
      const item = itemByKey.get(step.parentKey);
      if (item) item.steps.push(step);
    }
  }
  for (const focus of epics.values()) {
    focus.items.sort(byKeyOrder);
    for (const item of focus.items) item.steps.sort(byKeyOrder);
  }

  // Focuses keep the order the config lists them in; a key Jira did not return is left out.
  tree.initiatives = entries.map(([name, initiative]) => ({
    name,
    focuses: epicsOf(initiative).map((key) => epics.get(key)).filter(Boolean),
  }));
  return tree;
}

// loadBoard(ctx, { fresh }) -> Board. ctx needs config, jira, now and cacheDir.
async function loadBoard(ctx, { fresh = false } = {}) {
  const { config, cacheDir } = ctx;
  if (!fresh) {
    const cached = readCache(config, cacheDir, ctx.now);
    if (cached) return cached;
  }
  const tree = await fetchTree(ctx);
  writeCache(config, cacheDir, tree);
  return finish(tree);
}

module.exports = { loadBoard, toIssue, invalidateBoard, boardCacheFile };
