'use strict';
// The snapshot: initiatives -> focuses -> items as plain objects, read with
// three searches (epics, focuses under them, sub-tasks under those) and cached
// on disk for config.cacheMinutes. Every read command works from this, so the
// Jira JSON never leaks past toItem.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jql = require('../jira/jql');
const { adfToText } = require('../adf');
const { kindOf, nameOf } = require('./kinds');
const { parseMeta } = require('./meta');
const { stageOf } = require('./workflow');

const CHUNK = 50;
const CACHE_VERSION = 2; // bump when the Item shape changes
const BASE_FIELDS = ['summary', 'status', 'issuetype', 'parent', 'assignee', 'reporter', 'labels', 'duedate', 'created', 'updated', 'statuscategorychangedate', 'description', 'issuelinks'];

// Jira writes times like 2026-11-23T10:00:00.000+0000 (no colon in the offset),
// which Date.parse rejects in some runtimes; the fake writes Z. Returns epoch
// milliseconds, or null for anything unparseable.
function parseJiraTime(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let text = value.trim();
  if (text.includes('T')) text = text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

const account = (user) => (user && user.accountId ? { accountId: user.accountId, displayName: user.displayName || user.accountId } : null);

function toLink(entry) {
  const other = entry.outwardIssue || entry.inwardIssue;
  if (!other) return null;
  const outward = Boolean(entry.outwardIssue);
  const type = entry.type || {};
  const fields = other.fields || {};
  const status = fields.status || {};
  return {
    id: entry.id,
    type: type.name || null,
    direction: outward ? 'outward' : 'inward',
    phrase: (outward ? type.outward : type.inward) || null,
    key: other.key,
    summary: fields.summary || '',
    status: status.name || null,
    statusCategory: (status.statusCategory && status.statusCategory.key) || 'new',
  };
}

// Jira issue JSON -> Item. Tolerates anything missing: no description, no
// assignee, an unprefixed summary, a status the config does not map.
function toItem(issue, config) {
  const f = (issue && issue.fields) || {};
  const status = f.status || {};
  const statusCategory = (status.statusCategory && status.statusCategory.key) || 'new';
  const flaggedField = config && config.fields && config.fields.flagged;
  const flaggedValue = flaggedField ? f[flaggedField] : null;
  const descriptionText = adfToText(f.description);
  const summary = typeof f.summary === 'string' ? f.summary : '';
  const labels = Array.isArray(f.labels) ? f.labels.slice() : [];
  const meta = parseMeta(descriptionText);
  return {
    key: issue.key,
    id: issue.id,
    summary,
    name: nameOf(summary),
    kind: kindOf({ summary, labels }, config),
    status: status.name || null,
    stage: stageOf(status.name, config),
    statusCategory,
    open: statusCategory !== 'done',
    assignee: account(f.assignee),
    reporter: account(f.reporter),
    // A `Due:` line stands in where the duedate field is not on the screen (add).
    due: f.duedate || meta.due || null,
    created: f.created || null,
    updated: f.updated || null,
    // When the status category last changed: for a closed issue, when it closed.
    statusChangedAt: f.statuscategorychangedate || null,
    labels,
    parentKey: (f.parent && f.parent.key) || null,
    issueType: (f.issuetype && f.issuetype.name) || null,
    flagged: Array.isArray(flaggedValue) ? flaggedValue.length > 0 : Boolean(flaggedValue),
    descriptionText,
    meta,
    links: (Array.isArray(f.issuelinks) ? f.issuelinks : []).map(toLink).filter(Boolean),
  };
}

const keyNumber = (key) => Number(String(key).split('-').pop()) || 0;
const byKeyOrder = (a, b) => keyNumber(a.key) - keyNumber(b.key);

// ---- cache ------------------------------------------------------------------

function siteHost(site) {
  return String(site || 'unknown').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/[^\w.-]/g, '_');
}

function cacheFile(config, cacheDir) {
  const dir = cacheDir || process.env.JAC_CACHE_DIR || os.tmpdir();
  return path.join(dir, `jac-${siteHost(config.site)}-${config.project.key}-snapshot.json`);
}

const configHash = (config) => crypto.createHash('sha1').update(JSON.stringify(config)).digest('hex').slice(0, 12);

function invalidateSnapshot(config, { cacheDir } = {}) {
  try {
    fs.unlinkSync(cacheFile(config, cacheDir));
  } catch { /* nothing cached */ }
}

// Index everything by key; the cache stores the tree only, so shared objects survive a reload.
function finish(tree) {
  const byKey = {};
  for (const initiative of tree.initiatives) {
    if (initiative.epic) byKey[initiative.epic.key] = initiative.epic;
    for (const focus of initiative.focuses) {
      byKey[focus.key] = focus;
      for (const item of focus.items) byKey[item.key] = item;
    }
  }
  for (const item of tree.other) byKey[item.key] = item;
  return { ...tree, byKey };
}

function readCache(config, cacheDir, now) {
  try {
    const tree = JSON.parse(fs.readFileSync(cacheFile(config, cacheDir), 'utf8'));
    if (tree.version !== CACHE_VERSION || !Array.isArray(tree.initiatives) || !Array.isArray(tree.other)) return null;
    // A config edit (initiatives, hierarchy, stages…) makes the cache stale at once.
    if (tree.configHash !== configHash(config)) return null;
    const age = now.getTime() - Date.parse(tree.fetchedAt);
    if (!(age >= 0 && age < config.cacheMinutes * 60000)) return null;
    return finish(tree);
  } catch {
    return null;
  }
}

// Mode 0600: the cache holds issue text and sits in a shared temp dir.
function writeCache(config, cacheDir, tree) {
  try {
    const file = cacheFile(config, cacheDir);
    fs.writeFileSync(file, JSON.stringify({ version: CACHE_VERSION, configHash: configHash(config), ...tree }), { mode: 0o600 });
    fs.chmodSync(file, 0o600); // an existing file keeps its old mode on write
  } catch { /* the cache is an optimization; an unwritable temp dir must not fail a read */ }
}

// ---- load -------------------------------------------------------------------

async function fetchTree(ctx) {
  const { config, jira } = ctx;
  const fields = [...BASE_FIELDS, ...(config.fields.flagged ? [config.fields.flagged] : [])];
  const initiativeByEpic = new Map(Object.entries(config.initiatives).map(([name, i]) => [i.epic, name]));
  const epicKeys = [...initiativeByEpic.keys()];
  const tree = { fetchedAt: ctx.now.toISOString(), initiatives: [], other: [] };
  if (epicKeys.length === 0) return tree;

  const epics = new Map((await jira.search(jql.byKeys(epicKeys), fields)).map((e) => [e.key, toItem(e, config)]));
  const focusTypes = new Set(config.hierarchy.focus.map((t) => t.toLowerCase()));
  const focusIssues = (await jira.search(jql.epicChildren(epicKeys, config.hierarchy.focus), fields))
    .filter((issue) => focusTypes.has(String((issue.fields.issuetype || {}).name).toLowerCase()));

  const focuses = focusIssues.map((issue) => {
    const base = toItem(issue, config);
    const epicKey = base.parentKey;
    return { ...base, items: [], initiative: initiativeByEpic.get(epicKey) || null, epicKey };
  }).sort(byKeyOrder);

  const focusByKey = new Map(focuses.map((f) => [f.key, f]));
  const focusKeys = [...focusByKey.keys()];
  for (let i = 0; i < focusKeys.length; i += CHUNK) {
    for (const issue of await jira.search(jql.childrenOf(focusKeys.slice(i, i + CHUNK)), fields)) {
      const item = toItem(issue, config);
      const parent = focusByKey.get(item.parentKey);
      if (parent) parent.items.push(item);
    }
  }
  for (const focus of focuses) focus.items.sort(byKeyOrder);

  for (const [name, initiative] of Object.entries(config.initiatives)) {
    tree.initiatives.push({
      name,
      epicKey: initiative.epic,
      epic: epics.get(initiative.epic) || null,
      focuses: focuses.filter((f) => f.epicKey === initiative.epic),
    });
  }
  return tree;
}

// loadSnapshot(ctx, { fresh }) -> Snapshot. `other` is reserved for
// focus-level issues outside every initiative; nothing fills it here (drift
// finds those with its own search), so it is always [].
async function loadSnapshot(ctx, { fresh = false } = {}) {
  const { config, cacheDir } = ctx;
  if (!fresh) {
    const cached = readCache(config, cacheDir, ctx.now);
    if (cached) return cached;
  }
  const tree = await fetchTree(ctx);
  writeCache(config, cacheDir, tree);
  return finish(tree);
}

module.exports = { loadSnapshot, toItem, invalidateSnapshot, parseJiraTime, cacheFile };
