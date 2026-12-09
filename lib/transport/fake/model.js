'use strict';
// State and Jira v3 rendering for the in-memory fake (see ../fake.js).

const { mdToAdf } = require('../../adf');
const { JiraError } = require('../../errors');
const { buildMessage } = require('../rest');

const SITE = 'https://fake.atlassian.net';
const CATEGORIES = {
  new: { id: 2, key: 'new', name: 'To Do', colorName: 'blue-gray' },
  indeterminate: { id: 4, key: 'indeterminate', name: 'In Progress', colorName: 'yellow' },
  done: { id: 3, key: 'done', name: 'Done', colorName: 'green' },
};
const CATEGORY_BY_NAME = { 'to do': 'new', 'in progress': 'indeterminate', done: 'done' };
const DEFAULT_RESOLUTIONS = [
  { id: '10000', name: 'Done', description: 'Work has been completed.' },
  { id: '10001', name: "Won't Do", description: 'This will not be worked on.' },
];
const FIELD_NAMES = {
  summary: 'Summary', description: 'Description', parent: 'Parent', labels: 'Labels', duedate: 'Due date',
  assignee: 'Assignee', reporter: 'Reporter', priority: 'Priority', issuetype: 'Issue Type', project: 'Project',
  fixVersions: 'Fix versions', resolution: 'Resolution',
};

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

function normalizeCategory(value) {
  const raw = value && typeof value === 'object' ? (value.key || value.name) : value;
  const lowered = String(raw).toLowerCase();
  const key = CATEGORIES[lowered] ? lowered : CATEGORY_BY_NAME[lowered];
  if (!key) throw new Error(`fake seed: unknown statusCategory "${raw}"`);
  return CATEGORIES[key];
}

function notFound(what = 'Issue') {
  return new JiraError(404, `${what} does not exist or you do not have permission to see it.`, {});
}

function badRequest(message, field) {
  return new JiraError(400, field ? `${field}: ${message}` : message, { errors: field ? [{ field, message }] : [] });
}

// A 4xx whose body has Jira's own shape (`{ errorMessages: [...] }` and/or
// `{ errors: { field: message } }`), turned into the JiraError rest.js would raise.
function rejected(status, body) {
  const errors = Object.entries(body.errors || {}).map(([field, message]) => ({ field, message }));
  return new JiraError(status, buildMessage(status, body), { errors });
}

function createModel(seed) {
  const m = {
    now: seed.now || '2026-01-01T00:00:00.000Z',
    reverseLinks: Boolean(seed.reverseLinks),
    project: seed.project,
    issueTypes: seed.issueTypes || [],
    workflows: seed.workflows || {},
    linkTypes: seed.linkTypes || [],
    resolutions: seed.resolutions || DEFAULT_RESOLUTIONS,
    flaggedId: (seed.fields && seed.fields.flagged) || null,
    startDateId: (seed.fields && seed.fields.startDate) || null,
    sprintId: (seed.fields && seed.fields.sprint) || null,
    sprints: seed.sprints || [],
    versions: seed.versions || [],
    boards: seed.boards || [],
    fieldCatalog: seed.fieldCatalog || [],
    // null: the seed predates transition screens (any transition may set a
    // resolution, none requires one). An object: screens keyed by transition id.
    transitionScreens: seed.transitionScreens || null,
    validators: seed.validators || {},
    created: [],
    nextRemoteLinkId: 10000,
    createmetaFields: seed.createmetaFields || {},
    deniedPermissions: seed.deniedPermissions || [],
    users: new Map(),
    statuses: (seed.statuses || []).map((s) => ({ id: s.id, name: s.name, category: normalizeCategory(s.statusCategory) })),
    issues: new Map(),
    links: [],
    nextId: 10000,
    nextCommentId: 10000,
    nextLinkId: 10000,
    nextAttachmentId: 10000,
  };
  for (const u of seed.users || []) m.users.set(u.accountId, { ...u });
  const meRef = seed.me;
  m.me = meRef && typeof meRef === 'object' ? meRef.accountId : meRef;
  if (meRef && typeof meRef === 'object' && !m.users.has(m.me)) m.users.set(m.me, { ...meRef });
  m.ms = () => Date.parse(m.now);

  m.typeByRef = (ref) => {
    if (!ref) return null;
    return m.issueTypes.find((t) => (ref.id !== undefined && String(t.id) === String(ref.id))
      || (ref.name !== undefined && t.name.toLowerCase() === String(ref.name).toLowerCase())) || null;
  };
  m.statusByRef = (ref) => {
    const wanted = String(ref && typeof ref === 'object' ? (ref.id || ref.name) : ref).toLowerCase();
    return m.statuses.find((s) => String(s.id) === wanted || s.name.toLowerCase() === wanted) || null;
  };
  m.linkTypeByRef = (ref) => m.linkTypes.find((t) => (ref.id !== undefined && String(t.id) === String(ref.id))
    || (ref.name !== undefined && t.name.toLowerCase() === String(ref.name).toLowerCase())) || null;
  m.issueByKey = (key) => {
    const found = m.issues.get(String(key).toUpperCase())
      || [...m.issues.values()].find((r) => r.id === String(key));
    if (!found) throw notFound();
    return found;
  };
  m.catalogEntry = (id) => m.fieldCatalog.find((f) => f.id === id) || null;
  m.fieldName = (id) => FIELD_NAMES[id]
    || (id === m.flaggedId ? 'Flagged' : id === m.startDateId ? 'Start date' : id === m.sprintId ? 'Sprint' : null)
    || (m.catalogEntry(id) && m.catalogEntry(id).name)
    || id;
  m.knownFields = () => [
    'summary', 'description', 'parent', 'labels', 'duedate', 'assignee', 'reporter', 'priority', 'fixVersions',
    ...[m.flaggedId, m.startDateId, m.sprintId].filter(Boolean),
  ];
  // Fields a screen offers for an issue type (create and edit share one list).
  // A `createmetaFields` entry is a field id (optional) or an object
  // `{ fieldId, name?, required?, hasDefaultValue?, schema? }`; summary is always required.
  m.screenEntries = (type) => {
    const listed = m.createmetaFields[type.name] || m.knownFields();
    return listed
      .map((entry) => (typeof entry === 'string' ? { fieldId: entry } : entry))
      .filter((e) => e.fieldId !== 'project' && e.fieldId !== 'issuetype')
      .map((e) => ({
        fieldId: e.fieldId,
        name: e.name || m.fieldName(e.fieldId),
        required: e.fieldId === 'summary' || Boolean(e.required),
        hasDefaultValue: Boolean(e.hasDefaultValue),
        schema: clone(e.schema || (m.catalogEntry(e.fieldId) && m.catalogEntry(e.fieldId).schema) || {}),
      }));
  };
  m.screenFields = (type) => m.screenEntries(type).map((e) => e.fieldId);
  m.versionByRef = (ref) => m.versions.find((v) => (ref.id !== undefined && String(v.id) === String(ref.id))
    || (ref.name !== undefined && v.name === ref.name)) || null;
  m.sprintById = (id) => m.sprints.find((s) => String(s.id) === String(id)) || null;
  m.resolutionByRef = (ref) => m.resolutions.find((r) => String(r.id) === String(ref.id) || r.name === ref.name) || null;
  // The sprint field's stored value: `{ id, name, state, endDate }` per sprint.
  m.sprintValue = (s) => ({ id: s.id, name: s.name, state: s.state, endDate: s.endDate });

  const userRef = (id) => {
    const u = m.users.get(id);
    return u ? { accountId: u.accountId, displayName: u.displayName, emailAddress: u.emailAddress, active: true, accountType: 'atlassian' } : null;
  };
  m.userRef = userRef;

  const statusRef = (s) => ({
    id: s.id, name: s.name, self: `${SITE}/rest/api/3/status/${s.id}`,
    statusCategory: { ...s.category, self: `${SITE}/rest/api/3/statuscategory/${s.category.id}` },
  });
  m.statusRef = statusRef;
  const typeRef = (t) => ({ id: t.id, name: t.name, subtask: Boolean(t.subtask), hierarchyLevel: t.hierarchyLevel });
  m.typeRef = typeRef;
  const typeOf = (rec) => m.issueTypes.find((t) => t.id === rec.typeId);
  m.typeOf = typeOf;

  function addIssueRecord(src) {
    const type = m.typeByRef({ name: src.type, id: src.typeId });
    if (!type) throw new Error(`fake seed: unknown issue type "${src.type}" on ${src.key}`);
    const status = m.statusByRef(src.status || m.statuses[0].name);
    if (!status) throw new Error(`fake seed: unknown status "${src.status}" on ${src.key}`);
    m.nextId += 1;
    const rec = {
      id: String(m.nextId),
      key: src.key,
      typeId: type.id,
      summary: src.summary,
      status: status.name,
      parent: src.parent || null,
      assignee: src.assignee || null,
      reporter: src.reporter || null,
      labels: [...(src.labels || [])],
      duedate: src.duedate || null,
      description: src.description ? mdToAdf(src.description) : null,
      created: src.created || m.now,
      updated: src.updated || src.created || m.now,
      // When the status category last changed (Jira's statuscategorychangedate).
      statusCategoryChanged: src.statuscategorychangedate || src.updated || src.created || m.now,
      comments: [],
      // Status changes, oldest first: { id, created, author, from, to } (status ids).
      // A seed lists { from, to, created? } by status name.
      changelog: (src.changelog || []).map((h, i) => ({
        id: String(i + 1),
        created: h.created || m.now,
        author: h.author || m.me,
        from: m.statusByRef(h.from).id,
        to: m.statusByRef(h.to).id,
      })),
      watchers: [...(src.watchers || [])],
      attachments: [],
      custom: {},
      priority: null,
      resolution: null,
      flagged: Boolean(src.flagged),
      fixVersions: [], // version ids
      sprints: [], // the sprint field's stored value
      remoteLinks: [],
      properties: clone(src.properties || {}), // issue entity properties, by key
    };
    if (src.resolution) {
      const r = m.resolutionByRef({ id: src.resolution, name: src.resolution });
      if (!r) throw new Error(`fake seed: unknown resolution "${src.resolution}" on ${src.key}`);
      rec.resolution = { id: r.id, name: r.name };
    }
    if (src.start) {
      if (!m.startDateId) throw new Error(`fake seed: ${src.key} has a start date but seed.fields.startDate is not set`);
      rec.custom[m.startDateId] = src.start;
    }
    for (const ref of src.fixVersions || []) {
      const v = m.versionByRef({ id: ref, name: ref });
      if (!v) throw new Error(`fake seed: unknown version "${ref}" on ${src.key}`);
      rec.fixVersions.push(v.id);
    }
    for (const id of src.sprints || []) {
      const s = m.sprintById(id);
      if (!s) throw new Error(`fake seed: unknown sprint "${id}" on ${src.key}`);
      rec.sprints.push(m.sprintValue(s));
    }
    for (const link of src.remoteLinks || []) {
      m.nextRemoteLinkId += 1;
      rec.remoteLinks.push({ ...clone(link), id: m.nextRemoteLinkId });
    }
    for (const c of src.comments || []) {
      m.nextCommentId += 1;
      const created = c.created || m.now;
      rec.comments.push({ id: String(m.nextCommentId), author: c.author, body: mdToAdf(c.body), created, updated: created });
    }
    m.issues.set(rec.key.toUpperCase(), rec);
    return rec;
  }
  m.addIssueRecord = addIssueRecord;

  // Stored direction: `from` blocks `to` (outward text describes `to` from `from`'s side).
  m.addLink = (type, from, to) => {
    const dup = m.links.find((l) => l.typeId === type.id && l.from === from && l.to === to);
    if (dup) return dup;
    m.nextLinkId += 1;
    const link = { id: String(m.nextLinkId), typeId: type.id, from, to };
    m.links.push(link);
    return link;
  };

  m.nextKey = () => {
    const nums = [...m.issues.values()].map((r) => Number(r.key.split('-').pop()));
    return `${m.project.key}-${Math.max(0, ...nums) + 1}`;
  };

  for (const src of seed.issues || []) addIssueRecord(src);
  for (const src of seed.issues || []) {
    for (const l of src.links || []) {
      const type = m.linkTypeByRef({ name: l.type });
      if (!type) throw new Error(`fake seed: unknown link type "${l.type}" on ${src.key}`);
      if (l.outward) m.addLink(type, src.key.toUpperCase(), l.outward.toUpperCase());
      if (l.inward) m.addLink(type, l.inward.toUpperCase(), src.key.toUpperCase());
    }
  }

  const brief = (rec) => ({
    id: rec.id, key: rec.key, self: `${SITE}/rest/api/3/issue/${rec.id}`,
    fields: {
      summary: rec.summary,
      status: statusRef(m.statusByRef(rec.status)),
      issuetype: typeRef(typeOf(rec)),
    },
  });

  m.renderLinks = (rec) => m.links
    .filter((l) => l.from === rec.key.toUpperCase() || l.to === rec.key.toUpperCase())
    .map((l) => {
      const type = m.linkTypes.find((t) => t.id === l.typeId);
      const entry = { id: l.id, type: { ...type, self: `${SITE}/rest/api/3/issueLinkType/${type.id}` } };
      if (l.from === rec.key.toUpperCase()) entry.outwardIssue = brief(m.issueByKey(l.to));
      else entry.inwardIssue = brief(m.issueByKey(l.from));
      return entry;
    });

  m.renderVersion = (v) => ({
    id: v.id, name: v.name, released: Boolean(v.released), archived: Boolean(v.archived),
    releaseDate: v.releaseDate || null, projectId: Number(m.project.id), self: `${SITE}/rest/api/3/version/${v.id}`,
  });

  m.renderComment = (c) => ({
    id: c.id, self: '', author: userRef(c.author), body: clone(c.body), created: c.created, updated: c.updated,
  });

  function allFields(rec) {
    const fields = {
      summary: rec.summary,
      status: statusRef(m.statusByRef(rec.status)),
      issuetype: typeRef(typeOf(rec)),
      project: { id: m.project.id, key: m.project.key },
      assignee: rec.assignee ? userRef(rec.assignee) : null,
      reporter: rec.reporter ? userRef(rec.reporter) : null,
      description: clone(rec.description),
      issuelinks: m.renderLinks(rec),
      duedate: rec.duedate,
      labels: [...rec.labels],
      created: rec.created,
      updated: rec.updated,
      statuscategorychangedate: rec.statusCategoryChanged,
      priority: clone(rec.priority),
      resolution: clone(rec.resolution),
      attachment: rec.attachments.map(clone),
    };
    if (rec.parent) fields.parent = brief(m.issueByKey(rec.parent));
    if (m.flaggedId) fields[m.flaggedId] = rec.flagged ? [{ value: 'Impediment', id: '10019' }] : null;
    // Other custom fields set through a screen render as stored; a user picker
    // value ({ accountId }) renders as the user, as Jira does.
    for (const [id, value] of Object.entries(rec.custom)) {
      const user = value && typeof value === 'object' && value.accountId ? userRef(value.accountId) : null;
      fields[id] = user || clone(value);
    }
    if (m.startDateId) fields[m.startDateId] = rec.custom[m.startDateId] || null;
    if (m.sprintId) fields[m.sprintId] = rec.sprints.length ? clone(rec.sprints) : null;
    fields.fixVersions = rec.fixVersions.map((id) => m.renderVersion(m.versionByRef({ id })));
    return fields;
  }

  // `list` is a comma string or array as sent in `fields`; undefined means all.
  m.renderIssue = (rec, list, { idOnly = false } = {}) => {
    const base = { id: rec.id, key: rec.key, self: `${SITE}/rest/api/3/issue/${rec.id}` };
    const names = list === undefined || list === null ? null
      : (Array.isArray(list) ? list : String(list).split(',')).map((s) => s.trim()).filter(Boolean);
    if (idOnly && (!names || names.length === 0)) return { id: rec.id };
    const full = allFields(rec);
    const wantsAll = !names || names.some((n) => n === '*all' || n === '*navigable') || names.every((n) => n.startsWith('-'));
    let keep;
    if (wantsAll) {
      const excluded = new Set((names || []).filter((n) => n.startsWith('-')).map((n) => n.slice(1)));
      keep = Object.keys(full).filter((k) => !excluded.has(k));
    } else {
      keep = names.filter((n) => Object.hasOwn(full, n));
    }
    const fields = {};
    for (const k of keep) fields[k] = full[k];
    return { ...base, fields };
  };

  m.view = (rec) => {
    const type = typeOf(rec);
    const status = m.statusByRef(rec.status);
    return {
      project: [m.project.key, m.project.id],
      parent: rec.parent ? [rec.parent] : [],
      key: rec.key,
      assignee: rec.assignee ? [rec.assignee] : [],
      reporter: rec.reporter ? [rec.reporter] : [],
      watcher: [...rec.watchers],
      labels: [...rec.labels],
      fixversion: rec.fixVersions.flatMap((id) => { const v = m.versionByRef({ id }); return [v.name, v.id]; }),
      status: [status.name, status.id],
      statuscategory: [status.category.name, status.category.key],
      hierarchylevel: type.hierarchyLevel,
      issuetype: [type.name, type.id],
      issuelinktype: m.links
        .filter((l) => l.from === rec.key.toUpperCase() || l.to === rec.key.toUpperCase())
        // Name and id match either side; a description matches its own side
        // (the outward issue "blocks", the inward one "is blocked by").
        .flatMap((l) => {
          const t = m.linkTypes.find((x) => x.id === l.typeId);
          const side = l.from === rec.key.toUpperCase() ? t.outward : t.inward;
          return [t.name, t.id, side].filter(Boolean);
        }),
      duedate: rec.duedate ? Date.parse(rec.duedate) : null,
      updated: Date.parse(rec.updated),
      created: Date.parse(rec.created),
    };
  };

  return m;
}

module.exports = { createModel, clone, notFound, badRequest, rejected, SITE };
