'use strict';
// Validating field writes for the fake: the same rejections Jira gives for
// create, edit and `update` operations.

const { badRequest } = require('./model');

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function validDate(v) {
  if (typeof v !== 'string' || !DATE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const isAdf = (v) => v && typeof v === 'object' && v.type === 'doc' && Array.isArray(v.content);

function resolveUser(m, ref, field) {
  if (ref === null) return null;
  const id = ref && typeof ref === 'object' ? (ref.accountId !== undefined ? ref.accountId : ref.id) : ref;
  if (id === null) return null;
  if (id === '-1') return null; // project default assignee: the fake has none
  if (typeof id !== 'string' || !m.users.has(id)) throw badRequest(`User '${id}' does not exist.`, field);
  return id;
}

function setParent(m, rec, value) {
  const type = m.typeOf(rec);
  if (value === null || (value && value.none === true)) {
    if (type.subtask) throw badRequest('Sub-tasks must have a parent.', 'parent');
    rec.parent = null;
    return;
  }
  const key = value && (value.key || value.id);
  let parent;
  try { parent = m.issueByKey(key); } catch (_) { throw badRequest('Parent issue does not exist.', 'parent'); }
  if (parent.key === rec.key) throw badRequest('An issue cannot be its own parent.', 'parent');
  if (m.typeOf(parent).hierarchyLevel !== type.hierarchyLevel + 1) {
    throw badRequest('Given parent work item does not belong to appropriate hierarchy.', 'parent');
  }
  rec.parent = parent.key;
}

// Applies one `set` of a field. Throws 400 for values Jira would reject.
function setField(m, rec, id, value) {
  switch (id) {
    case 'summary':
      if (typeof value !== 'string' || value.trim() === '') throw badRequest('You must specify a summary of the issue.', 'summary');
      rec.summary = value;
      return;
    case 'description':
      if (value !== null && !isAdf(value)) throw badRequest('Operation value must be an Atlassian Document (see the Atlassian Document Format).', 'description');
      rec.description = value;
      return;
    case 'labels':
      if (!Array.isArray(value) || value.some((l) => typeof l !== 'string')) throw badRequest('labels must be an array of strings.', 'labels');
      if (value.some((l) => /\s/.test(l))) throw badRequest('The label contains spaces.', 'labels');
      rec.labels = [...new Set(value)];
      return;
    case 'duedate':
      if (value !== null && !validDate(value)) throw badRequest('Error parsing date string, expected YYYY-MM-DD.', 'duedate');
      rec.duedate = value;
      return;
    case 'assignee':
      rec.assignee = resolveUser(m, value, 'assignee');
      return;
    case 'reporter':
      if (value === null) throw badRequest('Reporter is required.', 'reporter');
      rec.reporter = resolveUser(m, value, 'reporter');
      return;
    case 'priority':
      rec.priority = value === null ? null : { id: String(value.id || value.name), name: value.name || String(value.id) };
      return;
    case 'parent':
      setParent(m, rec, value);
      return;
    case 'fixVersions': {
      if (!Array.isArray(value)) throw badRequest('fixVersions must be an array of versions.', 'fixVersions');
      const ids = value.map((ref) => {
        const v = ref && typeof ref === 'object' ? m.versionByRef(ref) : null;
        if (!v) throw badRequest(`Version ${JSON.stringify(ref)} is not valid for this project.`, 'fixVersions');
        return v.id;
      });
      rec.fixVersions = [...new Set(ids)];
      return;
    }
    default:
      break;
  }
  if (id === m.flaggedId) {
    if (value !== null && !(Array.isArray(value) && value.every((v) => v && (v.value || v.id)))) {
      throw badRequest('Flagged takes an array of option objects.', id);
    }
    rec.flagged = Array.isArray(value) && value.length > 0;
    return;
  }
  if (id === m.sprintId) {
    // Jira takes one sprint id; closed sprints the issue was in stay on it.
    const closed = rec.sprints.filter((s) => s.state === 'closed');
    if (value === null) { rec.sprints = closed; return; }
    const sprint = (typeof value === 'number' || typeof value === 'string') ? m.sprintById(value) : null;
    if (!sprint) throw badRequest(`Sprint ${JSON.stringify(value)} does not exist.`, id);
    rec.sprints = [...closed.filter((s) => s.id !== sprint.id), m.sprintValue(sprint)];
    return;
  }
  if (id === m.startDateId) {
    if (value !== null && !validDate(value)) throw badRequest('Error parsing date string, expected YYYY-MM-DD.', id);
    rec.custom[id] = value;
    return;
  }
  // Any other custom field on the issue type's screen (a team or category
  // picker, say) is stored as sent; the fake does not validate its options.
  if (/^customfield_\d+$/.test(id) && m.screenFields(m.typeOf(rec)).includes(id)) {
    rec.custom[id] = value;
    return;
  }
  throw badRequest(`Field '${id}' cannot be set. It is not on the appropriate screen, or unknown.`, id);
}

function assertOnScreen(m, rec, ids) {
  const allowed = new Set(m.screenFields(m.typeOf(rec)));
  for (const id of ids) {
    if (!allowed.has(id)) throw badRequest(`Field '${id}' cannot be set. It is not on the appropriate screen, or unknown.`, id);
  }
}

// `update: { field: [{ set | add | remove: value }] }`
function applyUpdate(m, rec, update) {
  for (const [id, ops] of Object.entries(update)) {
    if (!Array.isArray(ops)) throw badRequest('update operations must be an array.', id);
    for (const op of ops) {
      const [verb] = Object.keys(op);
      const value = op[verb];
      if (verb === 'set') setField(m, rec, id, value);
      else if (id === 'labels' && (verb === 'add' || verb === 'remove')) {
        if (typeof value !== 'string') throw badRequest('label must be a string.', 'labels');
        const next = verb === 'add' ? [...rec.labels, value] : rec.labels.filter((l) => l !== value);
        setField(m, rec, 'labels', next);
      } else if (id === 'fixVersions' && (verb === 'add' || verb === 'remove')) {
        // One version ({ id } or { name }); add keeps the others (setField
        // drops a repeat), remove drops that one.
        const v = value && typeof value === 'object' ? m.versionByRef(value) : null;
        if (!v) throw badRequest(`Version ${JSON.stringify(value)} is not valid for this project.`, 'fixVersions');
        const ids = verb === 'add' ? [...rec.fixVersions, v.id] : rec.fixVersions.filter((x) => x !== v.id);
        setField(m, rec, 'fixVersions', ids.map((x) => ({ id: x })));
      } else if (id === 'comment' && verb === 'add') {
        // handled by the caller (transitions); ignore here
      } else throw badRequest(`Operation '${verb}' is not supported for field '${id}'.`, id);
    }
  }
}

module.exports = { setField, assertOnScreen, applyUpdate, isAdf };
