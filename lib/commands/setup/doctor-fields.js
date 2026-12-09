'use strict';
// doctor's field checks: the configured field ids exist, and are on the
// screens the commands write them through (create screens for add --start,
// edit screens for block's Flagged, the Sub-task screens for link's Verify
// steps, the submit-verify transition or edit screen for the reviewer in
// verify.mode "status"), plus whether the sprint field is readable.

const jql = require('../../jira/jql');
const { checkCreateScreen } = require('../create-screen');
const { levelTypeIds } = require('./discover');

const DISCOVER = 'run: jac workflow discover --write';
// What link sends when it creates a Verify step (lib/commands/handoff.js).
const VERIFY_STEP_FIELDS = {
  summary: 'Summary (summary)', parent: 'Parent (parent)', description: 'Description (description)',
  assignee: 'Assignee (assignee)', labels: 'Labels (labels)', duedate: 'Due date (duedate)',
};
const label = (x) => `${x.name} (${x.id})`;
const isSet = (v) => v !== undefined && v !== null && v !== '';

const UNSET = {
  flagged: (config, r) => r.warn(`field flagged: not set; block cannot set Flagged (${DISCOVER})`),
  startDate: (config, r) => r.warn(`field startDate: not set; add --start and a decision's start date refuse, and opening reads no start dates (${DISCOVER})`),
  sprint: (config, r) => (config.dating.mode === 'sprint'
    ? r.warn(`field sprint: dating.mode is "sprint" but fields.sprint is not set; nothing counts as late (${DISCOVER})`)
    : r.ok('field sprint: not set (dating.mode dates does not use it)')),
  reviewer: (config, r) => (config.verify.mode === 'status'
    ? r.fail('field reviewer: verify.mode is "status" but fields.reviewer is not set; link cannot name a verifier (set it to a user-picker field id, or set verify.mode "subtask")')
    : r.ok('field reviewer: not set (verify.mode subtask does not use it)')),
};

// Field ids that exist (or could not be checked), by key.
function checkFieldIds(config, byId, r) {
  const valid = {};
  for (const key of Object.keys(UNSET)) {
    const id = config.fields[key];
    if (!isSet(id)) { UNSET[key](config, r); continue; }
    if (byId && !byId.has(id)) { r.fail(`field ${key}: ${id} is not a field on this site; ${DISCOVER}`); continue; }
    if (byId) r.ok(`field ${key}: ${byId.get(id).name} (${id})`);
    valid[key] = id;
  }
  return valid;
}

async function hasOnEdit(jira, key, fieldId, r) {
  const meta = await r.attempt(`edit screen of ${key}`, () => jira.editmeta(key), 'warn');
  return meta ? Boolean(meta.fields && meta.fields[fieldId]) : null;
}

async function checkItemScreens({ jira, config, valid, samples, nameOf, fieldName, r }) {
  const t = config.types || {};
  const seen = new Set();
  const itemTypes = [...(t.work || []), t.task, t.decision].filter((x) => x && !seen.has(String(x.id)) && seen.add(String(x.id)));
  if (valid.startDate) {
    for (const type of itemTypes) {
      const meta = await r.attempt(`create screen ${label(type)}`, () => jira.createMeta(type.id), 'warn');
      if (!meta) continue;
      if (meta.some((f) => f.fieldId === valid.startDate)) r.ok(`create screen ${label(type)} has ${fieldName(valid.startDate)}`);
      else r.warn(`create screen ${label(type)} lacks ${nameOf(valid.startDate)}: add --start refuses for ${type.name}`);
    }
  }
  if (valid.flagged) {
    const byType = (samples.work && samples.work.byType) || {};
    for (const type of itemTypes) {
      const key = byType[String(type.id)];
      if (!key) { r.warn(`edit screen of ${type.name}: no open ${type.name} to read it from, so Flagged was not checked`); continue; }
      const has = await hasOnEdit(jira, key, valid.flagged, r);
      if (has === true) r.ok(`edit screen of ${key} (${type.name}) has ${fieldName(valid.flagged)}`);
      else if (has === false) r.warn(`edit screen of ${key} (${type.name}) lacks ${nameOf(valid.flagged)}: block cannot flag a ${type.name}`);
    }
  }
}

// verify.mode "subtask": link creates Verify steps and re-dates them.
async function checkStepScreens({ jira, config, samples, r }) {
  const step = config.types && config.types.step;
  if (!step) return;
  const meta = await r.attempt(`create screen ${label(step)}`, () => jira.createMeta(step.id), 'warn');
  if (meta) {
    const sent = { ...VERIFY_STEP_FIELDS };
    for (const id of Object.keys((config.createDefaults || {})[step.id] || {})) sent[id] = id;
    try {
      checkCreateScreen(meta, sent, { typeId: step.id, type: step.name, fieldFlag: false });
      r.ok(`create screen ${label(step)} has every field a Verify step needs`);
    } catch (e) {
      r.fail(`create screen ${label(step)}: ${e.message}; link cannot create Verify steps`);
    }
  }
  const key = samples.step && samples.step.byType[String(step.id)];
  if (!key) { r.warn(`edit screen of ${step.name}: no open ${step.name} to read it from, so re-dating a Verify step was not checked`); return; }
  const has = await hasOnEdit(jira, key, 'duedate', r);
  if (has === true) r.ok(`edit screen of ${key} (${step.name}) has Due date`);
  else if (has === false) r.warn(`edit screen of ${key} (${step.name}) lacks Due date (duedate): link cannot re-date a Verify step`);
}

// verify.mode "status": the reviewer rides on the submit-verify transition or
// is edited after it (lib/commands/handoff.js planVerifyStatus).
async function checkReviewerScreen({ jira, config, valid, samples, nameOf, r }) {
  const field = valid.reviewer;
  const target = config.actions.work && config.actions.work['submit-verify'];
  const statuses = (samples.work && samples.work.statuses) || [];
  const t = statuses.flatMap((s) => s.transitions).find((x) => isSet(target) && String(x.to && x.to.id) === String(target));
  const transition = t ? `"${t.name}" (${t.id})` : 'submit-verify';
  if (t && t.fields && t.fields[field]) { r.ok(`field reviewer ${nameOf(field)} is on the ${transition} transition screen`); return; }
  const key = statuses[0] && statuses[0].key;
  if (!key) { r.warn(`field reviewer ${nameOf(field)}: no open item to read screens from, so it was not checked`); return; }
  const has = await hasOnEdit(jira, key, field, r);
  if (has === true) r.ok(`field reviewer ${nameOf(field)} is on the edit screen of ${key}`);
  else if (has === false) {
    r.fail(`field reviewer ${nameOf(field)} is on neither the ${transition} transition screen nor the edit screen of ${key}: link cannot name a verifier (add it to one of them, or set verify.mode "subtask")`);
  }
}

// Task 11: an unreadable sprint value cannot be told from "in no sprint".
async function checkSprintReadable({ jira, config, epics, valid, nameOf, r }) {
  const field = valid.sprint;
  if (!field) {
    if (config.dating.mode === 'sprint') r.assume.warn('sprint field is not configured, so its readability was not checked');
    else r.assume.ok('sprint field: not configured (dating.mode dates does not use it)');
    return;
  }
  const workIds = levelTypeIds(config).work;
  if (!epics.length || !workIds.length) { r.assume.warn('sprint field: no configured Epic to read items from, so readability was not checked'); return; }
  let issues;
  try {
    issues = await jira.search(jql.itemsUnder(epics, workIds), [field], { limit: 100 });
  } catch (e) {
    r.assume.warn(`sprint field: could not read items to check it (${e.message})`);
    return;
  }
  const holding = issues.filter((i) => {
    const v = i.fields && i.fields[field];
    return v !== null && v !== undefined && !(Array.isArray(v) && !v.length);
  });
  if (!holding.length) {
    if (config.dating.mode === 'sprint') {
      r.assume.warn('sprint field: could not verify: no item under the configured Epics is in a sprint, and in sprint mode an unreadable value looks like "in no sprint"');
    } else {
      r.assume.ok('sprint field: no item under the configured Epics is in a sprint (dating.mode dates does not use it)');
    }
    return;
  }
  const readable = (v) => Array.isArray(v) && v.every((s) => s && typeof s === 'object' && s.id !== undefined && s.id !== null && s.state);
  const bad = holding.find((i) => !readable(i.fields[field]));
  if (bad) r.assume.warn(`sprint field: ${nameOf(field)} on ${bad.key} is not a list of { id, state } sprints; jac cannot read it, so in sprint mode nothing counts as late`);
  else r.assume.ok(`sprint field is readable (${nameOf(field)} on ${holding[0].key})`);
}

async function fieldChecks({ jira, config, epics, samples, r }) {
  const catalog = await r.attempt('field catalog', () => jira.fieldCatalog());
  const byId = catalog ? new Map(catalog.map((f) => [f.id, f])) : null;
  const fieldName = (id) => (byId && byId.get(id) ? byId.get(id).name : id);
  const nameOf = (id) => (byId && byId.get(id) ? `${byId.get(id).name} (${id})` : id);
  const valid = checkFieldIds(config, byId, r);
  const ctx = { jira, config, valid, samples, epics, nameOf, fieldName, r };
  await checkItemScreens(ctx);
  if (config.verify.mode === 'subtask') await checkStepScreens(ctx);
  else if (valid.reviewer) await checkReviewerScreen(ctx);
  await checkSprintReadable(ctx);
}

module.exports = { fieldChecks };
