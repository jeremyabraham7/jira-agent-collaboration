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
const { createModel, clone, notFound, badRequest, SITE } = require('./fake/model');
const { setField, assertOnScreen, applyUpdate, isAdf } = require('./fake/fields');

const PREFIX = '/rest/api/3';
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

  const routes = [];
  const on = (method, pattern, handler) => {
    routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler });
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

  const fieldMeta = (id, type) => ({
    fieldId: id, key: id, name: m.fieldName(id), required: id === 'summary',
    hasDefaultValue: false, operations: ['set'], schema: {}, issueType: type.name,
  });

  on('GET', '/issue/createmeta/:project/issuetypes/:typeId', ({ params, query }) => {
    requireProject(params.project);
    const type = m.typeByRef({ id: params.typeId });
    if (!type) throw notFound('Issue type');
    const all = ['summary', ...m.screenFields(type).filter((f) => f !== 'summary')].map((id) => fieldMeta(id, type));
    const startAt = int(query.startAt, 0);
    const maxResults = int(query.maxResults, 50);
    const fields = all.slice(startAt, startAt + maxResults);
    return { startAt, maxResults, total: all.length, isLast: startAt + fields.length >= all.length, fields };
  });

  on('GET', '/issue/:key/editmeta', ({ params }) => {
    const rec = m.issueByKey(params.key);
    const fields = {};
    for (const id of m.screenFields(m.typeOf(rec))) fields[id] = { ...fieldMeta(id, m.typeOf(rec)), operations: id === 'labels' ? ['add', 'set', 'remove'] : ['set'] };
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

  const availableTransitions = (rec) => (m.workflows[m.typeOf(rec).name] || {})[rec.status] || [];

  on('GET', '/issue/:key/transitions', ({ params, query }) => {
    const rec = m.issueByKey(params.key);
    const list = availableTransitions(rec).filter((t) => query.transitionId === undefined || String(t.id) === String(query.transitionId));
    return {
      transitions: list.map((t) => ({
        id: String(t.id), name: t.name, hasScreen: false, isAvailable: true, isConditional: false,
        isGlobal: false, isInitial: false, to: m.statusRef(m.statusByRef(t.to)),
      })),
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
    let resolution = null;
    if (fields.resolution) {
      resolution = m.resolutions.find((r) => String(r.id) === String(fields.resolution.id) || r.name === fields.resolution.name);
      if (!resolution) throw badRequest('Resolution is not valid.', 'resolution');
    }
    const extra = Object.keys(fields).filter((k) => k !== 'resolution');
    if (extra.length) throw badRequest(`Field '${extra[0]}' cannot be set. It is not on the transition screen.`, extra[0]);
    const notes = ((update.comment || []).map((op) => op.add && op.add.body).filter(Boolean));
    notes.forEach(requireAdf);
    const before = m.statusByRef(rec.status).category.key;
    rec.status = m.statusByRef(chosen.to).name;
    if (m.statusByRef(rec.status).category.key !== before) rec.statusCategoryChanged = m.now;
    if (resolution) rec.resolution = { id: resolution.id, name: resolution.name };
    notes.forEach((b) => addComment(rec, b));
    touch(rec);
    return null;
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

    if (!pathPart.startsWith(PREFIX)) throw new Error(`fake Jira: unsupported path ${pathPart}`);
    const rel = pathPart.slice(PREFIX.length);
    for (const route of routes) {
      if (route.method !== verb) continue;
      const hit = route.re.exec(rel);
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
