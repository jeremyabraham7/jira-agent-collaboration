'use strict';
// Item kinds in the Jira-native model (spec section 2). A kind comes from the
// issue type id when the project has a matching type, otherwise from one label.
// Summaries carry no prefix and are never read. Types are matched by id only;
// names appear in messages.

const { JacError } = require('../errors');

const KIND_LABEL = { work: 'Work', need: 'Need', decision: 'Decision', verify: 'Verify', step: 'Step', other: 'Other' };

const DEFAULT_LABELS = { need: 'jac-need', decision: 'jac-decision', verify: 'jac-verify' };

const idOf = (type) => (type && type.id !== undefined && type.id !== null ? String(type.id) : null);
const typesOf = (config) => (config && config.types) || {};
const workTypes = (config) => (Array.isArray(typesOf(config).work) ? typesOf(config).work : []).filter((t) => idOf(t));
const labelFor = (kind, config) => (config && config.labels && config.labels[kind]) || DEFAULT_LABELS[kind];

// Resolution order: sub-tasks are verify (label) or step (parent is an item);
// then the decision type; then the need and decision labels; then a work type
// carrying no jac kind label. Anything else is `other`, never an error.
function kindOf({ typeId, isSubtask = false, labels, parentIsItem = false } = {}, config) {
  const has = new Set(Array.isArray(labels) ? labels : []);
  const type = typeId === undefined || typeId === null ? null : String(typeId);
  if (isSubtask) {
    if (has.has(labelFor('verify', config))) return 'verify';
    return parentIsItem ? 'step' : 'other';
  }
  if (type !== null && type === idOf(typesOf(config).decision)) return 'decision';
  if (has.has(labelFor('need', config))) return 'need';
  if (has.has(labelFor('decision', config))) return 'decision';
  if (type !== null && workTypes(config).some((t) => idOf(t) === type)) return 'work';
  return 'other';
}

function requireType(config, key) {
  const id = idOf(typesOf(config)[key]);
  if (!id) throw new JacError(`types.${key} is not set in .jira-agent.json`);
  return id;
}

// What `add` creates for a kind: the issue type id and the labels to set.
// `type` (from --type) picks a work type by name (case-insensitive) or id.
function createSpec(kind, { type } = {}, config) {
  if (kind === 'work') {
    const work = workTypes(config);
    if (!work.length) throw new JacError('types.work is not set in .jira-agent.json');
    if (type === undefined || type === null || type === '') return { typeId: idOf(work[0]), labels: [] };
    const wanted = String(type).trim().toLowerCase();
    const hit = work.find((t) => idOf(t) === wanted || String(t.name || '').toLowerCase() === wanted);
    if (!hit) throw new JacError(`unknown --type "${type}"; types.work has ${work.map((t) => t.name || t.id).join(', ')}`);
    return { typeId: idOf(hit), labels: [] };
  }
  if (kind === 'need') return { typeId: requireType(config, 'task'), labels: [labelFor('need', config)] };
  if (kind === 'decision') {
    const decision = idOf(typesOf(config).decision);
    if (decision) return { typeId: decision, labels: [] };
    return { typeId: requireType(config, 'task'), labels: [labelFor('decision', config)] };
  }
  if (kind === 'verify') return { typeId: requireType(config, 'step'), labels: [labelFor('verify', config)] };
  throw new JacError(`jac does not create "${kind}" issues (it creates work, need, decision and verify)`);
}

const quote = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
// Type ids go unquoted: Jira reads a quoted value as a type name first.
const typeId = (id) => {
  if (!/^\d+$/.test(id)) throw new JacError(`issue type id "${id}" is not numeric`);
  return id;
};

// A JQL fragment selecting one kind, by type id and label only. A work issue
// may have no labels at all, and `labels not in (...)` alone skips those.
function kindClause(kind, config) {
  if (kind === 'work') {
    const work = workTypes(config);
    if (!work.length) throw new JacError('types.work is not set in .jira-agent.json');
    const kindLabels = [labelFor('need', config), labelFor('decision', config)].map(quote).join(', ');
    return `type in (${work.map((t) => typeId(idOf(t))).join(', ')}) AND (labels is EMPTY OR labels not in (${kindLabels}))`;
  }
  if (kind === 'need') return `labels = ${quote(labelFor('need', config))}`;
  if (kind === 'decision') {
    const decision = idOf(typesOf(config).decision);
    const byLabel = `labels = ${quote(labelFor('decision', config))}`;
    return decision ? `(type = ${typeId(decision)} OR ${byLabel})` : byLabel;
  }
  if (kind === 'verify') return `type = ${typeId(requireType(config, 'step'))} AND labels = ${quote(labelFor('verify', config))}`;
  throw new JacError(`no JQL selects the "${kind}" kind`);
}

module.exports = { kindOf, createSpec, kindClause, KIND_LABEL };
