'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { ConfigError } = require('./errors');
const { isProject, notAProject } = require('./codehost/core');

const CONFIG_FILE = '.jira-agent.json';

function defaults() {
  return {
    site: null,
    project: { key: null, id: null },
    types: { focus: null, work: [], task: null, decision: null, step: null }, // each { id, name }
    statuses: {}, // "<status id>": { name, category, stage? }
    initiatives: {},
    actions: {
      // Values are status ids.
      work: { start: null, 'submit-review': null, 'submit-verify': null, 'request-changes': null, close: null },
      step: { start: null, close: null },
    },
    resolutions: { done: null, wontDo: null },
    people: {},
    labels: { need: 'jac-need', decision: 'jac-decision', verify: 'jac-verify', later: 'later' },
    links: { blocks: { id: null, name: 'Blocks' } },
    fields: { startDate: null, flagged: null, sprint: null, reviewer: null },
    dating: { mode: 'dates' },
    verify: { mode: 'subtask' },
    codeHost: {
      provider: null, host: null, projects: [], defaultProject: null, devPanel: false,
      major: { lines: 400, files: 20, sensitivePaths: [] },
    },
    createDefaults: {},
    // Teams sharing one Jira project: an issue with this label (in the
    // configured project) is in scope like a board issue, and every issue jac
    // creates gets it (lib/scope.js). null: scope is the configured Epics.
    scope: { label: null },
    // unlistedEpics: drift also searches the whole project for open Epics no
    // initiative lists (off by default: in a shared project they are mostly
    // other teams').
    drift: { unlistedEpics: false },
    tool: { minVersion: null },
    holidays: [],
    decideByWeekdays: [2, 4],
    nudges: { commentChars: 700, descriptionChars: 1500, duplicateMinutes: 30, duplicateMinChars: 80, farOutWorkingDays: 5, smallCall: true },
    cacheMinutes: 5,
  };
}

// Keys of the sub-task model jac used before the Epic model (spec: the old
// model is gone). A file that still has one was written by an older jac and is
// refused rather than half-read; this list is the only place they are named.
const OLD_KEYS = [
  ['hierarchy'], ['issueTypeIds'], ['stages'], ['github'],
  ['actions', 'item'], ['actions', 'focus'], ['labels', 'kindPrefix'], ['links', 'review'],
];
// `jac init` refuses an existing file, so the old one has to move first.
const REINIT = 'is from an older jac; move the old .jira-agent.json away, then run "jac init" and "jac workflow discover --write"';

function rejectOldKeys(raw) {
  for (const keyPath of OLD_KEYS) {
    const parent = keyPath.slice(0, -1).reduce((node, key) => (isPlainObject(node) ? node[key] : undefined), raw);
    if (isPlainObject(parent) && Object.hasOwn(parent, keyPath[keyPath.length - 1])) {
      throw new ConfigError(`${keyPath.join('.')} ${REINIT}`);
    }
  }
  for (const [name, initiative] of Object.entries(isPlainObject(raw.initiatives) ? raw.initiatives : {})) {
    if (isPlainObject(initiative) && Object.hasOwn(initiative, 'epic')) throw new ConfigError(`initiatives.${name}.epic ${REINIT}`);
  }
  // The code-host login was `github` in an older jac; only the key's name changed.
  for (const [alias, person] of Object.entries(isPlainObject(raw.people) ? raw.people : {})) {
    if (isPlainObject(person) && Object.hasOwn(person, 'github')) {
      throw new ConfigError(`people.${alias}.github is from an older jac; rename it to "login"`);
    }
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Overlay `raw` on `base`: plain objects merge key by key, everything else
// (arrays, scalars) replaces. Keys of `raw` that `base` lacks are kept, so
// user-defined maps (people, statuses, initiatives) pass through.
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

// A code-host login as GitHub and GitLab allow them: letters, digits, `_`, `.`
// and `-`, not starting with `-` or `.`. It is printed inside a runnable
// review-request command, so anything else in the checked-in file is refused.
const LOGIN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

function assertLogins(people) {
  for (const [alias, person] of Object.entries(people)) {
    if (!isPlainObject(person) || person.login === undefined || person.login === null) continue;
    if (typeof person.login !== 'string' || !LOGIN.test(person.login)) {
      throw new ConfigError(`people.${alias}.login is ${show(person.login)}; expected a code-host login (letters, digits, "_", "." and "-", not starting with "-" or ".")`);
    }
  }
}

// codeHost.projects[] and codeHost.defaultProject are project paths, never a
// host: gh reads `--repo [HOST/]OWNER/REPO`, so a host form in the checked-in
// file would choose where gh authenticates (final review A2, second route).
// With the provider set, its shape applies here; with none yet (detected from
// the remote), the common rule here and the provider's in createCodeHost.
function assertProjects(codeHost) {
  const provider = codeHost.provider || null;
  if (!Array.isArray(codeHost.projects)) throw new ConfigError(`codeHost.projects is ${show(codeHost.projects)}; expected a list of project paths (no scheme or host: the host is codeHost.host)`);
  codeHost.projects.forEach((project, i) => {
    if (!isProject(provider, project)) throw new ConfigError(notAProject(provider, `codeHost.projects[${i}]`, project));
  });
  const fallback = codeHost.defaultProject;
  if (fallback !== null && fallback !== undefined && !isProject(provider, fallback)) {
    throw new ConfigError(notAProject(provider, 'codeHost.defaultProject', fallback));
  }
}

// An initiative names its Epics as `epics: [keys]`.
function normalizeInitiative(name, initiative) {
  const epics = isPlainObject(initiative) && Array.isArray(initiative.epics) ? initiative.epics : [];
  if (!epics.length || !epics.every(isKey)) {
    throw new ConfigError(`initiative "${name}" has no epic key`,
      { hint: `set initiatives.${name}.epics to the Epic issue keys, e.g. ["TEAM-12"]` });
  }
  return { ...initiative, epics: epics.slice(), branches: Array.isArray(initiative.branches) ? initiative.branches : [] };
}

// links.blocks is a link type name (old) or { id, name } (v2); always { id, name }.
function normalizeBlocks(blocks) {
  if (isKey(blocks)) return { id: null, name: blocks };
  if (isPlainObject(blocks) && isKey(blocks.name)) return { id: blocks.id == null ? null : String(blocks.id), name: blocks.name };
  throw new ConfigError(`links.blocks must be a link type name or { "id", "name" }, got ${show(blocks)}`);
}

// links.split (optional): the site's "Issue split" link type, which `split`
// uses to link the original to each new item. Absent or null: not set (no
// link; workflow discover --write fills it). false: the opt-out, split never
// links and discover leaves it. jac links by id only, so a name without an id
// is refused, not looked up.
function normalizeSplit(split) {
  if (split === undefined || split === null || split === false) return split;
  const hint = 'jac workflow discover finds a link type named "Issue split" and writes { "id", "name" }; false makes split never link';
  if (isPlainObject(split) && (typeof split.id === 'number' || isKey(split.id)) && (split.name === undefined || isKey(split.name))) {
    return { id: String(split.id), name: split.name || 'Issue split' };
  }
  throw new ConfigError(`links.split must be { "id", "name" } of a link type, got ${show(split)}`, { hint });
}

// The display name of the "blocks" link type, from a normalized config or a
// hand-built one that still holds the old string.
function blocksName(config) {
  const blocks = config && config.links && config.links.blocks;
  return isKey(blocks) ? blocks : (blocks && blocks.name) || 'Blocks';
}

const KIND_LABELS = ['need', 'decision', 'verify', 'later'];

// The new objects take only their own keys, so a misspelled one (scope.lable)
// is refused rather than silently ignored.
function assertKnownKeys(name, value, known) {
  const unknown = Object.keys(value).find((k) => !known.includes(k));
  if (unknown) throw new ConfigError(`${name}.${unknown} is not a config key; ${name} takes ${known.map((k) => `"${k}"`).join(', ')}`);
}

// scope.label: null, or one Jira label (no whitespace) that is not a kind label.
function assertScope(config) {
  if (!isPlainObject(config.scope)) {
    throw new ConfigError(`scope is ${show(config.scope)}; expected { "label": "<label>" | null }`, { hint: 'e.g. "scope": { "label": "team-a" }' });
  }
  assertKnownKeys('scope', config.scope, ['label']);
  const { label } = config.scope;
  if (label === null || label === undefined) {
    config.scope.label = null;
    return;
  }
  if (typeof label !== 'string' || label === '' || /\s/.test(label)) {
    throw new ConfigError(`scope.label is ${show(label)}; expected one Jira label (no spaces) or null`, { hint: 'e.g. "team-a"; null turns the scope label off' });
  }
  const kind = KIND_LABELS.find((k) => config.labels[k] === label);
  if (kind) {
    throw new ConfigError(`scope.label ${show(label)} is also labels.${kind}; the scope label must differ from every kind label`, {
      hint: 'pick a team label such as "team-a" (kind labels can be renamed with labels.need, labels.decision, labels.verify and labels.later)',
    });
  }
}

function assertDrift(config) {
  if (!isPlainObject(config.drift)) throw new ConfigError(`drift is ${show(config.drift)}; expected { "unlistedEpics": true | false }`);
  assertKnownKeys('drift', config.drift, ['unlistedEpics']);
  if (typeof config.drift.unlistedEpics !== 'boolean') {
    throw new ConfigError(`drift.unlistedEpics is ${show(config.drift.unlistedEpics)}; expected true or false`);
  }
}

// nudges.smallCall turns the "reads like a small call" nudge off. Other nudges
// keys are not checked here (an unknown one is kept and ignored, as before).
function assertNudges(config) {
  if (typeof config.nudges.smallCall !== 'boolean') {
    throw new ConfigError(`nudges.smallCall is ${show(config.nudges.smallCall)}; expected true or false`);
  }
}

function normalizeConfig(raw) {
  // A request base from a checked-in file would send the user's credentials to
  // whatever host the repo names; it comes only from the user's own setup.
  if (raw && Object.hasOwn(raw, 'baseUrl')) {
    throw new ConfigError('"baseUrl" is not allowed in .jira-agent.json', {
      hint: 'set JIRA_BASE_URL, or put "baseUrl" in ~/.config/jira-agent/credentials.json',
    });
  }
  if (isPlainObject(raw)) rejectOldKeys(raw);
  const config = merge(defaults(), raw || {});
  for (const [name, initiative] of Object.entries(config.initiatives)) {
    config.initiatives[name] = normalizeInitiative(name, initiative);
  }
  config.links.blocks = normalizeBlocks(config.links.blocks);
  if (Object.hasOwn(config.links, 'split')) config.links.split = normalizeSplit(config.links.split);
  assertLogins(config.people);
  assertOneOf('dating.mode', config.dating.mode, ALLOWED['dating.mode']);
  assertOneOf('verify.mode', config.verify.mode, ALLOWED['verify.mode']);
  assertOneOf('codeHost.provider', config.codeHost.provider, ALLOWED['codeHost.provider']);
  assertProjects(config.codeHost);
  assertScope(config);
  assertDrift(config);
  assertNudges(config);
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
