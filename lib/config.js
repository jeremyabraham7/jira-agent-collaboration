'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { ConfigError } = require('./errors');

const CONFIG_FILE = '.jira-agent.json';

// Old keys (hierarchy, issueTypeIds, stages, actions.item/focus, github,
// links.review, labels.kindPrefix) stay beside the v2 keys until the old model
// is removed.
function defaults() {
  return {
    site: null,
    project: { key: null, id: null },
    types: { focus: null, work: [], task: null, decision: null, step: null }, // each { id, name }
    statuses: {}, // "<status id>": { name, category, stage }
    hierarchy: { initiative: 'Epic', focus: ['Story', 'Task'], item: 'Subtask' },
    issueTypeIds: {},
    initiatives: {},
    stages: { backlog: [], developing: [], 'in-review': [], testing: [], done: [] },
    actions: {
      item: { start: null, 'submit-review': null, 'request-changes': null, approve: null, close: null },
      focus: { start: null, close: null, 'submit-review': null },
      // v2: values are status ids.
      work: { start: null, 'submit-review': null, 'submit-verify': null, 'request-changes': null, close: null },
      step: { start: null, close: null },
    },
    resolutions: { done: null, wontDo: null },
    people: {},
    labels: { kindPrefix: 'kind-', need: 'jac-need', decision: 'jac-decision', verify: 'jac-verify', later: 'later' },
    links: { review: 'Relates', blocks: { id: null, name: 'Blocks' } },
    fields: { startDate: null, flagged: null, sprint: null, reviewer: null },
    dating: { mode: 'dates' },
    verify: { mode: 'subtask' },
    codeHost: {
      provider: null, host: null, projects: [], defaultProject: null, devPanel: false,
      major: { lines: 400, files: 20, sensitivePaths: [] },
    },
    createDefaults: {},
    tool: { minVersion: null },
    github: { repos: [], defaultRepo: null },
    holidays: [],
    decideByWeekdays: [2, 4],
    nudges: { commentChars: 700, descriptionChars: 1500, duplicateMinutes: 30, duplicateMinChars: 80, farOutWorkingDays: 5 },
    cacheMinutes: 5,
  };
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Overlay `raw` on `base`: plain objects merge key by key, everything else
// (arrays, scalars) replaces. Keys of `raw` that `base` lacks are kept, so
// user-defined maps (issueTypeIds, people, extra stages) pass through.
function merge(base, raw) {
  if (!isPlainObject(raw)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(raw)) {
    if (isPlainObject(value) && isPlainObject(base[key])) out[key] = merge(base[key], value);
    else out[key] = Array.isArray(value) ? value.slice() : isPlainObject(value) ? merge({}, value) : value;
  }
  return out;
}

const isKey = (v) => typeof v === 'string' && v.length > 0;

const ALLOWED = {
  'dating.mode': ['sprint', 'dates'],
  'verify.mode': ['subtask', 'status'],
  'codeHost.provider': [null, 'github', 'gitlab'],
};
const STAGES = ['backlog', 'developing', 'in-review', 'verifying', 'done'];

const show = (v) => (v === null ? 'null' : JSON.stringify(v));

function assertOneOf(key, value, allowed) {
  if (!allowed.includes(value)) {
    throw new ConfigError(`${key} is ${show(value)}; expected one of ${allowed.map(show).join(', ')}`);
  }
}

// An initiative names its Epics as `epics: [keys]` (v2) or `epic: key` (old).
// Both are carried until the old model is removed: `epics` is the list and
// `epic` its first key.
function normalizeInitiative(name, initiative) {
  const epics = isPlainObject(initiative)
    ? (Array.isArray(initiative.epics) ? initiative.epics : isKey(initiative.epic) ? [initiative.epic] : [])
    : [];
  if (!epics.length || !epics.every(isKey)) {
    throw new ConfigError(`initiative "${name}" has no epic key`,
      { hint: `set initiatives.${name}.epics to the Epic issue keys, e.g. ["TEAM-12"]` });
  }
  return { ...initiative, epics: epics.slice(), epic: epics[0], branches: Array.isArray(initiative.branches) ? initiative.branches : [] };
}

// links.blocks is a link type name (old) or { id, name } (v2); always { id, name }.
function normalizeBlocks(blocks) {
  if (isKey(blocks)) return { id: null, name: blocks };
  if (isPlainObject(blocks) && isKey(blocks.name)) return { id: blocks.id == null ? null : String(blocks.id), name: blocks.name };
  throw new ConfigError(`links.blocks must be a link type name or { "id", "name" }, got ${show(blocks)}`);
}

// The display name of the "blocks" link type, from a normalized config or a
// hand-built one that still holds the old string.
function blocksName(config) {
  const blocks = config && config.links && config.links.blocks;
  return isKey(blocks) ? blocks : (blocks && blocks.name) || 'Blocks';
}

function normalizeConfig(raw) {
  // A request base from a checked-in file would send the user's credentials to
  // whatever host the repo names; it comes only from the user's own setup.
  if (raw && Object.hasOwn(raw, 'baseUrl')) {
    throw new ConfigError('"baseUrl" is not allowed in .jira-agent.json', {
      hint: 'set JIRA_BASE_URL, or put "baseUrl" in ~/.config/jira-agent/credentials.json',
    });
  }
  const config = merge(defaults(), raw || {});
  for (const [name, initiative] of Object.entries(config.initiatives)) {
    config.initiatives[name] = normalizeInitiative(name, initiative);
  }
  config.links.blocks = normalizeBlocks(config.links.blocks);
  assertOneOf('dating.mode', config.dating.mode, ALLOWED['dating.mode']);
  assertOneOf('verify.mode', config.verify.mode, ALLOWED['verify.mode']);
  assertOneOf('codeHost.provider', config.codeHost.provider, ALLOWED['codeHost.provider']);
  for (const [id, status] of Object.entries(config.statuses)) {
    // A status without a stage takes one from its category when read.
    if (isPlainObject(status) && status.stage != null) assertOneOf(`statuses.${id}.stage`, status.stage, STAGES);
  }
  return config;
}

// Walk up from cwd to the nearest .jira-agent.json; null when there is none.
function findConfigPath(cwd) {
  let dir = path.resolve(cwd);
  for (;;) {
    const candidate = path.join(dir, CONFIG_FILE);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function loadConfig({ cwd }) {
  const file = findConfigPath(cwd);
  if (!file) throw new ConfigError(`no ${CONFIG_FILE} found in ${cwd} or any parent directory`, { hint: 'run jac init' });
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new ConfigError(`cannot read ${file}: ${e.message}`);
  }
  try {
    return { config: normalizeConfig(raw), path: file };
  } catch (e) {
    if (e instanceof ConfigError) e.message = `${file}: ${e.message}`;
    throw e;
  }
}

module.exports = { loadConfig, normalizeConfig, findConfigPath, blocksName, CONFIG_FILE, STAGES };
