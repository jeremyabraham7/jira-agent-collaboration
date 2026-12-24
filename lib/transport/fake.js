'use strict';
// In-memory fake Jira Cloud (REST v3), for tests. `createFakeJira(seed)` returns
// `{ transport, state, calls }`; the transport has the same `request()` shape as
// lib/transport/rest.js, answers in the real v3 shapes and rejects what Jira
// rejects (4xx as JiraError). Anything the fake does not implement throws a
// plain Error so a missing endpoint is loud, never silently empty.
//
// Layout: fake/model.js holds state and rendering, fake/fields.js the field
// validation, fake-jql.js the JQL subset. This file is the router and handlers.
// `calls` records every request, reads included, so tests can assert "no writes".

const { runJql } = require('./fake-jql');
const { createModel, clone, notFound, badRequest, rejected, SITE } = require('./fake/model');
const { setField, assertOnScreen, applyUpdate, isAdf } = require('./fake/fields');

const PREFIX = '/rest/api/3';
const AGILE = '/rest/agile/1.0';
const int = (v, dflt) => (v === undefined || v === null || v === '' ? dflt : Number.parseInt(v, 10));

function createFakeJira(seed) {
  const m = createModel(seed);
  const calls = [];
  const touch = (rec) => { rec.updated = m.now; };

  const comment = (rec, id) => {
    const found = rec.comments.find((c) => c.id === String(id));
    if (!found) throw notFound('Comment');
    return found;
  };
  const requireAdf = (value) => {
    if (!isAdf(value)) throw badRequest('Comment body is not valid! It must be an Atlassian Document (ADF).', 'body');
  };
  const addComment = (rec, body) => {
    requireAdf(body);
    m.nextCommentId += 1;
    const c = { id: String(m.nextCommentId), author: m.me, body: clone(body), created: m.now, updated: m.now };
    rec.comments.push(c);
    touch(rec);
    return c;
  };
  const requireProject = (key) => {
    if (key !== m.project.key && key !== m.project.id) throw notFound('Project');
  };

  // ---- handlers: (ctx) => response (null for an empty body) ----------------

  // `pattern` is relative to `base` (the REST v3 root unless given).
  const routes = [];
  const on = (method, pattern, handler, base = PREFIX) => {
    routes.push({ method, re: new RegExp(`^${base}${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler });
  };

  on('GET', '/myself', () => m.userRef(m.me));

  // Every permission is granted unless the seed lists it in `deniedPermissions`.
  on('GET', '/mypermissions', ({ query }) => {
    if (!query.permissions) throw badRequest('The permissions parameter is required.', 'permissions');
    if (query.projectKey !== undefined) requireProject(query.projectKey);
    const denied = new Set(m.deniedPermissions);
    return {
      permissions: Object.fromEntries(String(query.permissions).split(',').map((key) => [key, {
        id: key, key, name: key, type: 'PROJECT', description: '', havePermission: !denied.has(key),
      }])),
    };
  });

  on('GET', '/user/search', ({ query }) => {
    if (query.query !== undefined && query.accountId !== undefined) throw badRequest('Specify only one of query or accountId.');
    if (query.query === undefined && query.accountId === undefined) throw badRequest('Specify one of query, accountId or property.');
    const users = [...m.users.values()];
    if (query.accountId !== undefined) return users.filter((u) => u.accountId === query.accountId).map((u) => m.userRef(u.accountId));
    const q = String(query.query).toLowerCase();
    return users
      .filter((u) => String(u.displayName).toLowerCase().split(/\s+/).some((w) => w.startsWith(q))
        || String(u.displayName).toLowerCase().startsWith(q)
        || String(u.emailAddress || '').toLowerCase().startsWith(q))
      .map((u) => m.userRef(u.accountId));
  });

  on('GET', '/project/:key', ({ params }) => {
    requireProject(params.key);
    return {
      id: m.project.id, key: m.project.key, name: m.project.name || m.project.key, style: m.project.style,
      simplified: m.project.style === 'next-gen', projectTypeKey: 'software', issueTypes: m.issueTypes.map(m.typeRef),
    };
  });

  on('GET', '/project/:key/statuses', ({ params }) => {
    requireProject(params.key);
    return m.issueTypes.map((t) => {
      const flow = m.workflows[t.name];
      const names = flow
        ? new Set(Object.entries(flow).flatMap(([from, list]) => [from, ...list.map((x) => m.statusByRef(x.to).name)]))
        : null;
      return {
        id: t.id, name: t.name, subtask: Boolean(t.subtask),
        statuses: m.statuses.filter((s) => !names || names.has(s.name)).map(m.statusRef),
      };
    });
  });

  const fieldMeta = (entry, type) => ({
    fieldId: entry.fieldId, key: entry.fieldId, name: entry.name, required: entry.required,
    hasDefaultValue: entry.hasDefaultValue, operations: ['set'], schema: entry.schema, issueType: type.name,
  });

  on('GET', '/issue/createmeta/:project/issuetypes/:typeId', ({ params, query }) => {
    requireProject(params.project);
    const type = m.typeByRef({ id: params.typeId });
    if (!type) throw notFound('Issue type');
    const entries = m.screenEntries(type);
    const summary = entries.find((e) => e.fieldId === 'summary')
      || { fieldId: 'summary', name: m.fieldName('summary'), required: true, hasDefaultValue: false, schema: {} };
    const all = [summary, ...entries.filter((e) => e.fieldId !== 'summary')].map((e) => fieldMeta(e, type));
    const startAt = int(query.startAt, 0);
    const maxResults = int(query.maxResults, 50);
    const fields = all.slice(startAt, startAt + maxResults);
    return { startAt, maxResults, total: all.length, isLast: startAt + fields.length >= all.length, fields };
  });

  on('GET', '/issue/:key/editmeta', ({ params }) => {
    const rec = m.issueByKey(params.key);
    const fields = {};
    for (const e of m.screenEntries(m.typeOf(rec))) fields[e.fieldId] = { ...fieldMeta(e, m.typeOf(rec)), operations: e.fieldId === 'labels' ? ['add', 'set', 'remove'] : ['set'] };
    return { fields };
  });

  on('POST', '/issue', ({ body }) => {
    const input = (body && body.fields) || {};
    if (input.project) {
      const p = input.project;
      if (p.key !== m.project.key && String(p.id) !== m.project.id) throw badRequest('project is required.', 'project');
    } else throw badRequest('project is required.', 'project');
    const type = m.typeByRef(input.issuetype);
    if (!type) throw badRequest('Specify a valid issue type.', 'issuetype');
    if (type.subtask && !input.parent) throw badRequest('Sub-tasks must have a parent: specify the parent key.', 'parent');
    if (typeof input.summary !== 'string' || input.summary.trim() === '') throw badRequest('You must specify a summary of the issue.', 'summary');
    assertOnScreen(m, { typeId: type.id }, Object.keys(input).filter((k) => k !== 'project' && k !== 'issuetype'));
    // Required screen fields with no default must be sent; Jira names each one.
    // An omitted reporter is filled with the caller, as Jira Cloud does.
    const missing = m.screenEntries(type)
      .filter((e) => e.required && !e.hasDefaultValue && e.fieldId !== 'summary' && e.fieldId !== 'reporter' && !Object.hasOwn(input, e.fieldId));
    if (missing.length) {
      throw rejected(400, { errorMessages: [], errors: Object.fromEntries(missing.map((e) => [e.fieldId, `${e.name} is required.`])) });
    }
    const key = m.nextKey();
    const rec = m.addIssueRecord({ key, typeId: type.id, summary: 'pending', reporter: m.me });
    try {
      for (const [id, value] of Object.entries(input)) {
        if (id !== 'project' && id !== 'issuetype') setField(m, rec, id, value);
      }
    } catch (err) {
      m.issues.delete(key.toUpperCase());
      throw err;
    }
    m.created.push(rec.key);
    return { id: rec.id, key: rec.key, self: `${SITE}${PREFIX}/issue/${rec.id}` };
  });

  on('GET', '/issue/:key', ({ params, query }) => m.renderIssue(m.issueByKey(params.key), query.fields));

  on('PUT', '/issue/:key', ({ params, query, body }) => {
    const rec = m.issueByKey(params.key);
    const fields = (body && body.fields) || {};
    const update = (body && body.update) || {};
    const clash = Object.keys(fields).find((k) => Object.hasOwn(update, k));
    if (clash) throw badRequest('A field cannot appear in both fields and update.', clash);
    assertOnScreen(m, rec, [...Object.keys(fields), ...Object.keys(update)]);
    // Apply to a scratch copy first so a rejected field leaves the issue untouched.
    const draft = clone(rec);
    for (const [id, value] of Object.entries(fields)) setField(m, draft, id, value);
    applyUpdate(m, draft, update);
    Object.assign(rec, draft);
    touch(rec);
    return String(query.returnIssue) === 'true' ? m.renderIssue(rec) : null;
  });

  const availableTransitions = (rec) => ((m.workflows[m.typeOf(rec).name] || {})[rec.status] || []).filter((t) => !t.hidden);

  // The transition's screen: `{ <fieldId>: { required } }`, empty when it has none.
  const screenOf = (id) => (m.transitionScreens && m.transitionScreens[String(id)]) || {};
  const screenField = (id, spec) => {
    const field = {
      required: Boolean(spec.required), schema: id === 'resolution' ? { type: 'resolution', system: 'resolution' } : {},
      name: m.fieldName(id), key: id, hasDefaultValue: false, operations: ['set'],
    };
    if (id === 'resolution') field.allowedValues = m.resolutions.map((r) => ({ id: r.id, name: r.name }));
    return field;
  };

  on('GET', '/issue/:key/transitions', ({ params, query }) => {
    const rec = m.issueByKey(params.key);
    // A seed transition with `hidden: true` fails a condition: Jira leaves it
    // out unless includeUnavailableTransitions, and then marks it isAvailable false.
    const withHidden = String(query.includeUnavailableTransitions) === 'true';
    const list = (m.workflows[m.typeOf(rec).name] || {})[rec.status] || [];
    const shown = list.filter((t) => (withHidden || !t.hidden) && (query.transitionId === undefined || String(t.id) === String(query.transitionId)));
    const withFields = String(query.expand || '').split(',').includes('transitions.fields');
    return {
      transitions: shown.map((t) => {
        const screen = screenOf(t.id);
        const out = {
          id: String(t.id), name: t.name, hasScreen: Object.keys(screen).length > 0, isAvailable: !t.hidden, isConditional: Boolean(t.hidden),
          isGlobal: false, isInitial: false, to: m.statusRef(m.statusByRef(t.to)),
        };
        if (withFields) out.fields = Object.fromEntries(Object.entries(screen).map(([id, spec]) => [id, screenField(id, spec)]));
        return out;
      }),
    };
  });

  on('POST', '/issue/:key/transitions', ({ params, body }) => {
    const rec = m.issueByKey(params.key);
    const id = body && body.transition && body.transition.id;
    if (id === undefined) throw badRequest('Transition id is required.', 'transition');
    const chosen = availableTransitions(rec).find((t) => String(t.id) === String(id));
    if (!chosen) throw badRequest(`Transition id '${id}' is not valid for this issue.`, 'transition');
    const fields = (body && body.fields) || {};
    const update = (body && body.update) || {};
    if (Object.keys(fields).some((k) => Object.hasOwn(update, k))) throw badRequest('A field cannot appear in both fields and update.');
    // Seeds without transitionScreens keep the old rule: any transition may set
    // a resolution and none requires one. With screens, only fields on the
    // transition's screen may be sent and required ones must be.
    const screens = m.transitionScreens !== null;
    const screen = screenOf(chosen.id);
    let resolution = null;
    if (fields.resolution) {
      resolution = m.resolutionByRef(fields.resolution);
      if (!resolution) throw badRequest('Resolution is not valid.', 'resolution');
    }
    const allowed = screens ? Object.keys(screen) : ['resolution'];
    const extra = Object.keys(fields).filter((k) => !allowed.includes(k));
    if (extra.length) throw badRequest(`Field '${extra[0]}' cannot be set. It is not on the transition screen.`, extra[0]);
    const missing = Object.entries(screen).filter(([id, spec]) => spec.required && !fields[id]).map(([id]) => id);
    if (missing.length) {
      throw rejected(400, { errorMessages: [], errors: Object.fromEntries(missing.map((id) => [id, `${m.fieldName(id)} is required.`])) });
    }
    if (m.validators[String(chosen.id)]) throw rejected(400, { errorMessages: [m.validators[String(chosen.id)]], errors: {} });
    // `update.comment` is accepted and dropped: Jira Cloud performs a
    // transition that has no screen and returns 204 without creating the
    // comment (observed on real sites). jac never sends it; this keeps any
    // code that does from passing here when it would fail on a real site.
    const before = m.statusByRef(rec.status).category.key;
    const fromId = m.statusByRef(rec.status).id;
    rec.status = m.statusByRef(chosen.to).name;
    rec.changelog.push({ id: String(rec.changelog.length + 1), created: m.now, author: m.me, from: fromId, to: m.statusByRef(rec.status).id });
    const after = m.statusByRef(rec.status).category.key;
    if (after !== before) rec.statusCategoryChanged = m.now;
    if (resolution) rec.resolution = { id: resolution.id, name: resolution.name };
    else if (screens && after === 'done' && !rec.resolution) {
      // Team-managed projects set the resolution themselves when the screen has none.
      rec.resolution = { id: m.resolutions[0].id, name: m.resolutions[0].name };
    }
    if (screens && after !== 'done' && before === 'done') rec.resolution = null;
    // Other transition-screen fields are stored as sent (a custom field such as
    // a reviewer user picker need not be on the edit screen to be set here).
    for (const [fid, value] of Object.entries(fields)) {
      if (fid === 'resolution') continue;
      if (/^customfield_\d+$/.test(fid) && ![m.flaggedId, m.sprintId, m.startDateId].includes(fid)) rec.custom[fid] = value;
      else setField(m, rec, fid, value);
    }
    touch(rec);
    return null;
  });

  // The issue changelog (status changes only), oldest first, paged like Jira's.
  on('GET', '/issue/:key/changelog', ({ params, query }) => {
    const rec = m.issueByKey(params.key);
    const name = (id) => m.statusByRef({ id }).name;
    const values = rec.changelog.map((h) => ({
      id: h.id,
      author: { accountId: h.author },
      created: h.created,
      items: [{ field: 'status', fieldtype: 'jira', fieldId: 'status', from: h.from, fromString: name(h.from), to: h.to, toString: name(h.to) }],
    }));
    const startAt = int(query.startAt, 0);
    const maxResults = int(query.maxResults, 100);
    const page = values.slice(startAt, startAt + maxResults);
    return { startAt, maxResults, total: values.length, isLast: startAt + page.length >= values.length, values: page };
  });

  on('GET', '/issue/:key/comment', ({ params, query }) => {
    const rec = m.issueByKey(params.key);
    const orderBy = query.orderBy === undefined ? '+created' : String(query.orderBy);
    if (!['created', '+created', '-created'].includes(orderBy)) throw badRequest('Invalid orderBy value.', 'orderBy');
    let list = rec.comments.map(m.renderComment);
    if (orderBy === '-created') list = list.reverse();
    const startAt = int(query.startAt, 0);
    const maxResults = int(query.maxResults, 100);
    return { startAt, maxResults, total: list.length, comments: list.slice(startAt, startAt + maxResults) };
  });

  on('POST', '/issue/:key/comment', ({ params, body }) => m.renderComment(addComment(m.issueByKey(params.key), body && body.body)));

  on('PUT', '/issue/:key/comment/:id', ({ params, body }) => {
    const rec = m.issueByKey(params.key);
    const found = comment(rec, params.id);
    if (found.author !== m.me) throw badRequest('You do not have permission to edit this comment.');
    requireAdf(body && body.body);
    found.body = clone(body.body);
    found.updated = m.now;
    return m.renderComment(found);
  });

  const watcherId = (ctx) => {
    const value = ctx.raw !== undefined ? JSON.parse(ctx.raw) : ctx.body;
    if (value === undefined || value === null) return m.me;
    if (typeof value !== 'string') throw badRequest('The request body must be a JSON string holding an account id.');
    if (!m.users.has(value)) throw badRequest(`User '${value}' does not exist.`);
    return value;
  };

  on('GET', '/issue/:key/watchers', ({ params }) => {
    const rec = m.issueByKey(params.key);
    return {
      isWatching: rec.watchers.includes(m.me), watchCount: rec.watchers.length,
      watchers: rec.watchers.map((id) => ({ accountId: id, displayName: m.users.get(id).displayName, active: true })),
    };
  });
  on('POST', '/issue/:key/watchers', (ctx) => {
    const rec = m.issueByKey(ctx.params.key);
    const id = watcherId(ctx);
    if (!rec.watchers.includes(id)) rec.watchers.push(id);
    return null;
  });
  on('DELETE', '/issue/:key/watchers', ({ params, query }) => {
    const rec = m.issueByKey(params.key);
    if (!query.accountId) throw badRequest('accountId is required.', 'accountId');
    rec.watchers = rec.watchers.filter((id) => id !== query.accountId);
    return null;
  });

  on('PUT', '/issue/:key/assignee', ({ params, body }) => {
    const rec = m.issueByKey(params.key);
    if (!body || !Object.hasOwn(body, 'accountId')) throw badRequest('accountId is required (use null to unassign).');
    setField(m, rec, 'assignee', body.accountId === undefined ? null : body.accountId);
    touch(rec);
    return null;
  });

  // lib/transport/rest.js adds X-Atlassian-Token: no-check to every `form`
  // request, so the fake treats a form upload as already carrying it.
  on('POST', '/issue/:key/attachments', ({ params, form }) => {
    const rec = m.issueByKey(params.key);
    const files = form && typeof form.getAll === 'function' ? form.getAll('file') : [];
    if (files.length === 0) throw badRequest('No file part named "file" was sent.');
    const made = files.map((f) => {
      m.nextAttachmentId += 1;
      const id = String(m.nextAttachmentId);
      return {
        id, filename: f.name, mimeType: f.type || 'application/octet-stream', size: f.size,
        content: `${SITE}/rest/api/3/attachment/content/${id}`, self: `${SITE}/rest/api/3/attachment/${id}`,
        author: m.userRef(m.me), created: m.now,
      };
    });
    rec.attachments.push(...made);
    touch(rec);
    return made;
  });

  // ---- remote links -------------------------------------------------------
  const renderRemoteLink = (rec, l) => ({ ...clone(l), self: `${SITE}${PREFIX}/issue/${rec.key}/remotelink/${l.id}` });
  const remoteLinkBody = (body) => {
    const object = body && body.object;
    if (!object || typeof object.url !== 'string' || object.url === '') throw badRequest('Remote link url is required.', 'url');
    if (typeof object.title !== 'string' || object.title === '') throw badRequest('Remote link title is required.', 'title');
    const { id, self, ...rest } = clone(body);
    return rest;
  };
  const remoteLink = (rec, id) => {
    const found = rec.remoteLinks.find((l) => String(l.id) === String(id));
    if (!found) throw notFound('Remote link');
    return found;
  };

  // Real Jira answers `?globalId=` with a single link object (404 when absent);
  // the fake refuses it rather than model it, so callers list and match.
  on('GET', '/issue/:key/remotelink', ({ params, query }) => {
    if (query.globalId !== undefined) {
      throw badRequest('the fake does not model globalId lookup; list and match client-side.', 'globalId');
    }
    const rec = m.issueByKey(params.key);
    return rec.remoteLinks.map((l) => renderRemoteLink(rec, l));
  });
  // POST with a globalId the issue already has updates that link (Jira's upsert).
  on('POST', '/issue/:key/remotelink', ({ params, body }) => {
    const rec = m.issueByKey(params.key);
    const fields = remoteLinkBody(body);
    const existing = fields.globalId ? rec.remoteLinks.find((l) => l.globalId === fields.globalId) : null;
    let link;
    if (existing) {
      link = { ...fields, id: existing.id };
      rec.remoteLinks[rec.remoteLinks.indexOf(existing)] = link;
    } else {
      m.nextRemoteLinkId += 1;
      link = { ...fields, id: m.nextRemoteLinkId };
      rec.remoteLinks.push(link);
    }
    touch(rec);
    return { id: link.id, self: renderRemoteLink(rec, link).self };
  });
  on('PUT', '/issue/:key/remotelink/:id', ({ params, body }) => {
    const rec = m.issueByKey(params.key);
    const found = remoteLink(rec, params.id);
    rec.remoteLinks[rec.remoteLinks.indexOf(found)] = { ...remoteLinkBody(body), id: found.id };
    touch(rec);
    return null;
  });
  // ---- issue entity properties ---------------------------------------------
  // GET answers { key, value } (404 when absent); PUT stores the body as the
  // value; DELETE removes it (404 when absent).
  on('GET', '/issue/:key/properties/:prop', ({ params }) => {
    const rec = m.issueByKey(params.key);
    if (!Object.hasOwn(rec.properties, params.prop)) throw notFound('Issue property');
    return { key: params.prop, value: clone(rec.properties[params.prop]) };
  });
  on('PUT', '/issue/:key/properties/:prop', ({ params, body }) => {
    const rec = m.issueByKey(params.key);
    rec.properties[params.prop] = clone(body === undefined ? null : body);
    return null;
  });
  on('DELETE', '/issue/:key/properties/:prop', ({ params }) => {
    const rec = m.issueByKey(params.key);
    if (!Object.hasOwn(rec.properties, params.prop)) throw notFound('Issue property');
    delete rec.properties[params.prop];
    return null;
  });

  on('DELETE', '/issue/:key/remotelink/:id', ({ params }) => {
    const rec = m.issueByKey(params.key);
    const found = remoteLink(rec, params.id);
    rec.remoteLinks.splice(rec.remoteLinks.indexOf(found), 1);
    touch(rec);
    return null;
  });

  // ---- versions, fields, boards ------------------------------------------
  on('GET', '/project/:key/versions', ({ params }) => {
    requireProject(params.key);
    return m.versions.map(m.renderVersion);
  });

  on('GET', '/field', () => m.fieldCatalog.map((f) => ({ id: f.id, name: f.name, custom: Boolean(f.custom), schema: clone(f.schema || {}) })));

  on('GET', '/board', ({ query }) => {
    const wanted = query.projectKeyOrId;
    if (wanted !== undefined && wanted !== m.project.key && wanted !== m.project.id) {
      throw rejected(400, { errorMessages: [`No project could be found with key or id '${wanted}'.`], errors: {} });
    }
    const values = m.boards.map((b) => ({
      id: b.id, name: b.name, type: b.type, self: `${SITE}${AGILE}/board/${b.id}`,
      location: { projectId: Number(m.project.id), projectKey: m.project.key },
    }));
    return { maxResults: 50, startAt: 0, total: values.length, isLast: true, values };
  }, AGILE);

  on('POST', '/issueLink', ({ body }) => {
    const { type, inwardIssue, outwardIssue } = body || {};
    if (!type || !inwardIssue || !outwardIssue) throw badRequest('type, inwardIssue and outwardIssue are required.');
    const linkType = m.linkTypeByRef(type);
    if (!linkType) throw notFound('Issue link type');
    const outward = m.issueByKey(outwardIssue.key).key.toUpperCase();
    const inward = m.issueByKey(inwardIssue.key).key.toUpperCase();
    // The outward issue is the "from" side: A blocks B. `reverseLinks` simulates
    // a site where the direction reads the other way round.
    if (m.reverseLinks) m.addLink(linkType, inward, outward);
    else m.addLink(linkType, outward, inward);
    return null;
  });
  on('DELETE', '/issueLink/:id', ({ params }) => {
    const i = m.links.findIndex((l) => l.id === params.id);
    if (i < 0) throw notFound('Issue link');
    m.links.splice(i, 1);
    return null;
  });
  on('GET', '/issueLinkType', () => ({
    issueLinkTypes: m.linkTypes.map((t) => ({ ...t, self: `${SITE}/rest/api/3/issueLinkType/${t.id}` })),
  }));

  on('GET', '/resolution/search', () => ({
    startAt: 0, maxResults: 50, total: m.resolutions.length, isLast: true,
    values: m.resolutions.map((r, i) => ({ id: r.id, name: r.name, description: r.description || '', isDefault: i === 0 })),
  }));

  on('POST', '/search/jql', ({ body }) => {
    const { jql = '', fields, nextPageToken } = body || {};
    const maxResults = Math.min(int(body && body.maxResults, 50), 5000);
    const views = [...m.issues.values()].map((rec) => ({ view: m.view(rec), item: rec }));
    const hits = runJql(String(jql), views, { me: m.me, now: m.ms() });
    const start = nextPageToken === undefined || nextPageToken === null ? 0 : int(nextPageToken, NaN);
    if (Number.isNaN(start) || start < 0) throw badRequest('Invalid nextPageToken.', 'nextPageToken');
    const page = hits.slice(start, start + maxResults);
    const result = { issues: page.map((rec) => m.renderIssue(rec, fields, { idOnly: true })), isLast: start + page.length >= hits.length };
    if (!result.isLast) result.nextPageToken = String(start + page.length);
    return result;
  });

  // ---- transport ------------------------------------------------------------

  async function request(method, rawPath, opts = {}) {
    const verb = String(method).toUpperCase();
    const [pathPart, queryString] = String(rawPath).split('?');
    const query = { ...Object.fromEntries(new URLSearchParams(queryString || '')), ...(opts.query || {}) };
    for (const k of Object.keys(query)) if (query[k] === undefined || query[k] === null) delete query[k];
    const raw = opts.rawJsonString;
    const body = raw !== undefined ? JSON.parse(raw) : (opts.form || clone(opts.body));
    calls.push({ method: verb, path: pathPart, query, body });

    const base = [PREFIX, AGILE].find((b) => pathPart.startsWith(`${b}/`));
    if (!base) throw new Error(`fake Jira: unsupported path ${pathPart}`);
    const rel = base === PREFIX ? pathPart.slice(PREFIX.length) : pathPart;
    for (const route of routes) {
      if (route.method !== verb) continue;
      const hit = route.re.exec(pathPart);
      if (!hit) continue;
      const result = await route.handler({
        params: { ...hit.groups }, query, body: opts.form ? undefined : body, raw, form: opts.form, headers: opts.headers || {},
      });
      return result === undefined ? null : clone(result);
    }
    throw new Error(`fake Jira: unimplemented endpoint ${verb} ${rel}`);
  }

  return { transport: { request }, state: m, calls };
}

module.exports = { createFakeJira };
