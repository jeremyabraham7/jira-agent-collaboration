'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { ConfigError } = require('./errors');

const CONFIG_FILE = '.jira-agent.json';

function defaults() {
  return {
    site: null,
    project: { key: null, id: null },
    hierarchy: { initiative: 'Epic', focus: ['Story', 'Task'], item: 'Subtask' },
    issueTypeIds: {},
    initiatives: {},
    stages: { backlog: [], developing: [], 'in-review': [], testing: [], done: [] },
    actions: {
      item: { start: null, 'submit-review': null, 'request-changes': null, approve: null, close: null },
      focus: { start: null, close: null, 'submit-review': null },
    },
    people: {},
    labels: { kindPrefix: 'kind-' },
    links: { review: 'Relates', blocks: 'Blocks' },
    fields: { startDate: null, flagged: null },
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

function normalizeConfig(raw) {
  const config = merge(defaults(), raw || {});
  for (const [name, initiative] of Object.entries(config.initiatives)) {
    if (!isPlainObject(initiative) || typeof initiative.epic !== 'string' || !initiative.epic) {
      throw new ConfigError(`initiative "${name}" has no epic key`,
        { hint: `set initiatives.${name}.epic to the Epic's issue key, e.g. "TEAM-12"` });
    }
    config.initiatives[name] = { ...initiative, branches: Array.isArray(initiative.branches) ? initiative.branches : [] };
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

module.exports = { loadConfig, normalizeConfig, findConfigPath, CONFIG_FILE };
