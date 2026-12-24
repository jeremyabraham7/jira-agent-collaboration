'use strict';
// Jira Cloud REST v3 calls, one method per operation. Every command goes
// through here; JQL strings come from ./jql.js. Takes a Transport (real, dry-run
// or fake), so nothing in this file knows how requests are sent.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mdToAdf, adfToText } = require('../adf');
const { JacError } = require('../errors');

const API = '/rest/api/3';
const PAGE = 100;
const SWAP_WARNING = 'link direction on this site is reversed — set links.swapDirection: true';
const AGILE = '/rest/agile/1.0';
const CREATEMETA_TTL_MS = 24 * 3600 * 1000;
const csv = (v) => (Array.isArray(v) ? v.join(',') : v);
const siteHost = (site) => String(site || 'unknown').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/[^\w.-]/g, '_');

// `cacheDir` (createMeta's cache; none when absent) and `now` (a Date or a
// function returning one) are injectable for tests. `linkRef` (lib/adf.js) links
// change request references in the markdown jac writes; lib/cli/context.js
// builds it from the code host (refLinker). Without it they stay plain text.
function createJira(transport, config, { warn = () => {}, cacheDir, now, linkRef } = {}) {
  const req = (method, route, opts) => transport.request(method, `${API}${route}`, opts);
  const nowMs = () => (typeof now === 'function' ? now() : now || new Date()).getTime();
  const enc = encodeURIComponent;

  const adfOptions = { people: (config && config.people) || {}, linkRef };
  const adf = (md) => mdToAdf(md, adfOptions);
  const blank = (md) => md === undefined || md === null || String(md).trim() === '';
  const isDoc = (value) => Boolean(value) && typeof value === 'object' && value.type === 'doc' && Array.isArray(value.content);

  const jira = { linkDirectionSwapped: false };
  let warned = false;

  // Follows a startAt/maxResults paged list; `pick` reads the page's items.
  async function paged(route, query, pick) {
    const all = [];
    let startAt = 0;
    for (;;) {
      const page = await req('GET', route, { query: { ...query, startAt, maxResults: PAGE } });
      const items = pick(page) || [];
      all.push(...items);
      startAt += items.length;
      const total = typeof page.total === 'number' ? page.total : null;
      if (items.length === 0 || page.isLast === true || (total !== null && startAt >= total)) return all;
    }
  }

  // `limit` caps the result at that many issues and stops after the first page
  // (probes that only need a sample).
  jira.search = async (jql, fields, { limit } = {}) => {
    const all = [];
    let nextPageToken;
    do {
      const body = { jql, maxResults: limit || PAGE };
      if (fields) body.fields = fields;
      if (nextPageToken) body.nextPageToken = nextPageToken;
      const page = await req('POST', '/search/jql', { body });
      all.push(...(page.issues || []));
      if (limit) return all.slice(0, limit);
      nextPageToken = page.isLast === false || (page.isLast === undefined && page.nextPageToken) ? page.nextPageToken : undefined;
    } while (nextPageToken);
    return all;
  };

  jira.getIssue = (key, { fields, expand } = {}) => req('GET', `/issue/${enc(key)}`, {
    query: { fields: csv(fields), expand: csv(expand) },
  });

  // `typeId` is the issue type's id (config.types). The description is
  // `descriptionMd` (markdown) or `description`, an ADF document built by the
  // caller (split: untrusted text in plain text nodes).
  jira.createIssue = async ({
    typeId, parentKey, summary, descriptionMd, description, assigneeId, reporterId, labels, due, start, fixVersionIds, extraFields,
  }) => {
    if (!typeId) throw new JacError('no issue type id given for the new issue');
    const fields = { project: { id: config.project.id }, issuetype: { id: typeId }, summary };
    if (parentKey) fields.parent = { key: parentKey };
    if (isDoc(description)) fields.description = description;
    else if (!blank(descriptionMd)) fields.description = adf(descriptionMd);
    if (assigneeId) fields.assignee = { accountId: assigneeId };
    if (reporterId) fields.reporter = { accountId: reporterId };
    if (labels && labels.length) fields.labels = labels;
    if (due) fields.duedate = due;
    if (start) {
      const startField = config.fields && config.fields.startDate;
      if (!startField) throw new JacError('no start date field configured — set fields.startDate');
      fields[startField] = start;
    }
    if (fixVersionIds && fixVersionIds.length) fields.fixVersions = fixVersionIds.map((id) => ({ id: String(id) }));
    Object.assign(fields, extraFields || {});
    const made = await req('POST', '/issue', { body: { fields } });
    return { id: made.id, key: made.key };
  };

  jira.editIssue = (key, { fields, update } = {}) => {
    const body = {};
    if (fields) body.fields = fields;
    if (update) body.update = update;
    return req('PUT', `/issue/${enc(key)}`, { body });
  };

  // Adds one fix version (by id) to an issue, keeping the ones it has: Jira's
  // `update` add operation, never a `fields` replace.
  jira.addFixVersion = (key, versionId) => jira.editIssue(key, {
    update: { fixVersions: [{ add: { id: String(versionId) } }] },
  });

  // Markdown -> ADF with this config's people and the change request linker
  // (for building nodes to insert into an existing document).
  jira.toAdf = adf;

  // Transitions available on `key`: { id, name, to: { id, name, statusCategory }, ... }.
  // `withFields` adds each transition's screen as `fields` (keyed by field id).
  // `includeUnavailable` adds the transitions that fail a condition, each with
  // isAvailable false (Jira's includeUnavailableTransitions).
  jira.getTransitions = async (key, { withFields = false, includeUnavailable = false } = {}) => {
    const query = {};
    if (withFields) query.expand = 'transitions.fields';
    if (includeUnavailable) query.includeUnavailableTransitions = true;
    const opts = Object.keys(query).length ? { query } : undefined;
    return (await req('GET', `/issue/${enc(key)}/transitions`, opts)).transitions || [];
  };

  // The transition and its screen `fields` (e.g. resolution), nothing else.
  // It takes no comment: Jira Cloud performs a transition that has no screen
  // and drops `update.comment` without an error, so a comment sent that way
  // can be lost while the move succeeds. A move with a comment is two writes,
  // built by transitionSteps (lib/commands/steps.js): this, then addComment.
  jira.doTransition = (key, transitionId, opts = {}) => {
    const { fields } = opts;
    if (Object.keys(opts).some((k) => k !== 'fields')) {
      throw new Error(`doTransition takes only { fields } (got ${Object.keys(opts).filter((k) => k !== 'fields').join(', ')}): post a comment with addComment after the move`);
    }
    const body = { transition: { id: String(transitionId) } };
    if (fields && Object.keys(fields).length) body.fields = fields;
    return req('POST', `/issue/${enc(key)}/transitions`, { body });
  };

  // The issue's status changes, oldest first, from its changelog:
  // [{ at, fromId, fromName, toId, toName }] (ids are what callers match on).
  jira.statusHistory = async (key) => {
    const values = await paged(`/issue/${enc(key)}/changelog`, {}, (p) => p.values);
    return values.flatMap((entry) => (entry.items || [])
      .filter((item) => item.fieldId === 'status' || (item.field === 'status' && item.fieldtype === 'jira'))
      .map((item) => ({
        at: entry.created,
        fromId: item.from === null || item.from === undefined ? null : String(item.from),
        fromName: item.fromString || null,
        toId: item.to === null || item.to === undefined ? null : String(item.to),
        // `toString` is Jira's field name; an own string, never Object.prototype's.
        toName: typeof item.toString === 'string' ? item.toString : null,
      })));
  };

  // `md` is markdown, or an ADF document the caller built (split-comment.js).
  jira.addComment = async (key, md) => {
    const made = await req('POST', `/issue/${enc(key)}/comment`, { body: { body: isDoc(md) ? md : adf(md) } });
    return { id: made.id };
  };

  // The text listComments reads back for a comment posted with `md` (mentions
  // as `@Name`): lets a command see that it already posted the same comment.
  jira.commentText = (md) => adfToText(isDoc(md) ? md : adf(md));

  jira.listComments = async (key) => {
    const raw = await paged(`/issue/${enc(key)}/comment`, { orderBy: 'created' }, (p) => p.comments);
    return raw.map((c) => ({
      id: c.id,
      authorId: c.author ? c.author.accountId : null,
      authorName: c.author ? c.author.displayName : null,
      created: c.created,
      text: adfToText(c.body),
      body: c.body || null,
    }));
  };

  // Replaces a comment's body with an ADF document (an edited copy of its body).
  jira.putComment = (key, id, doc) => req('PUT', `/issue/${enc(key)}/comment/${enc(id)}`, { body: { body: doc } });

  // `type` is a link type name or { id, name }; an id wins in the request body.
  const linkTypeRef = (type) => (typeof type === 'string' ? { name: type } : type.id !== undefined ? { id: String(type.id) } : { name: type.name });
  const isLinkType = (type, linked) => Boolean(linked) && (typeof type === 'string' ? linked.name === type
    : type.id !== undefined ? String(linked.id) === String(type.id) : linked.name === type.name);

  async function postLink(type, outwardKey, inwardKey) {
    await req('POST', '/issueLink', {
      body: { type: linkTypeRef(type), outwardIssue: { key: outwardKey }, inwardIssue: { key: inwardKey } },
    });
  }

  // "fromKey <outward phrase> toKey". The docs never say which side the POST's
  // outwardIssue lands on, so the result is read back and a reversed link is
  // deleted and recreated swapped. The finding sticks for later calls.
  // `verify: false` skips that read-back (a dry run has no issue to read).
  jira.linkIssues = async (type, fromKey, toKey, { verify = true } = {}) => {
    const swapped = jira.linkDirectionSwapped || Boolean(config.links && config.links.swapDirection);
    await (swapped ? postLink(type, toKey, fromKey) : postLink(type, fromKey, toKey));
    if (swapped || !verify) return;
    const links = (await jira.getIssue(fromKey, { fields: ['issuelinks'] })).fields.issuelinks || [];
    const target = String(toKey).toUpperCase();
    const reversed = links.find((l) => isLinkType(type, l.type)
      && l.inwardIssue && String(l.inwardIssue.key).toUpperCase() === target
      && !links.some((o) => o.outwardIssue && String(o.outwardIssue.key).toUpperCase() === target && isLinkType(type, o.type)));
    if (!reversed) return;
    await jira.unlink(reversed.id);
    await postLink(type, toKey, fromKey);
    jira.linkDirectionSwapped = true;
    if (!warned) {
      warned = true;
      warn(SWAP_WARNING);
    }
  };

  jira.unlink = (linkId) => req('DELETE', `/issueLink/${enc(linkId)}`);

  jira.linkTypes = async () => (await req('GET', '/issueLinkType')).issueLinkTypes || [];

  // The body is a raw JSON string holding the account id, not an object.
  jira.addWatcher = (key, accountId) => req('POST', `/issue/${enc(key)}/watchers`, { rawJsonString: JSON.stringify(accountId) });

  // Account ids of the issue's watchers.
  jira.listWatchers = async (key) => ((await req('GET', `/issue/${enc(key)}/watchers`)).watchers || []).map((w) => w.accountId);

  jira.assign = (key, accountId) => req('PUT', `/issue/${enc(key)}/assignee`, { body: { accountId: accountId || null } });

  jira.myself = () => req('GET', '/myself');

  // { PERMISSION_KEY: true|false } for the caller in a project.
  jira.myPermissions = async (projectKey, keys) => {
    const answer = await req('GET', '/mypermissions', { query: { projectKey, permissions: csv(keys) } });
    const perms = (answer && answer.permissions) || {};
    return Object.fromEntries(keys.map((k) => [k, Boolean(perms[k] && perms[k].havePermission)]));
  };

  jira.findUsers = (query) => req('GET', '/user/search', { query: { query } });

  jira.project = (key) => req('GET', `/project/${enc(key)}`);

  jira.projectStatuses = (key) => req('GET', `/project/${enc(key)}/statuses`);

  // The create screen of one issue type: [{ fieldId, name, required, hasDefaultValue }].
  // Cached per type id for 24 hours in createMetaCachePath (doctor and
  // workflow discover read fresh and delete it).
  const metaFile = cacheDir && createMetaCachePath(config, cacheDir);
  const readMetaCache = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };

  jira.createMeta = async (typeId) => {
    const id = String(typeId);
    if (metaFile) {
      const hit = readMetaCache()[id];
      if (hit && Array.isArray(hit.fields) && nowMs() - hit.at >= 0 && nowMs() - hit.at < CREATEMETA_TTL_MS) return hit.fields;
    }
    const raw = await paged(`/issue/createmeta/${enc(config.project.key)}/issuetypes/${enc(id)}`, {}, (p) => p.fields);
    const fields = raw.map((f) => ({
      fieldId: f.fieldId, name: f.name, required: Boolean(f.required), hasDefaultValue: Boolean(f.hasDefaultValue),
    }));
    if (metaFile) {
      try {
        const cache = readMetaCache();
        cache[id] = { at: nowMs(), fields };
        fs.mkdirSync(cacheDir, { recursive: true });
        fs.writeFileSync(metaFile, JSON.stringify(cache), { mode: 0o600 });
        fs.chmodSync(metaFile, 0o600); // an existing file keeps its old mode on write
      } catch { /* a cache that cannot be written only costs a refetch */ }
    }
    return fields;
  };

  jira.editmeta = (key) => req('GET', `/issue/${enc(key)}/editmeta`);

  jira.attach = async (key, filePath) => {
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(filePath)]), path.basename(filePath));
    return req('POST', `/issue/${enc(key)}/attachments`, { form });
  };

  // Remote links on an issue. Real Jira cannot filter the list by globalId, so
  // callers (upsertRemoteLink) list and match client-side.
  jira.listRemoteLinks = async (key) => {
    const raw = await req('GET', `/issue/${enc(key)}/remotelink`);
    return (Array.isArray(raw) ? raw : []).map((l) => ({
      id: l.id,
      globalId: l.globalId,
      url: l.object && l.object.url,
      title: l.object && l.object.title,
      relationship: l.relationship,
    }));
  };

  // Creates the link, or updates the existing one with the same globalId.
  jira.upsertRemoteLink = async (key, { globalId, url, title, relationship, application = { name: 'jac' } }) => {
    const body = { globalId, application, relationship, object: { url, title } };
    const existing = (await jira.listRemoteLinks(key)).find((l) => l.globalId === globalId);
    if (existing) {
      await req('PUT', `/issue/${enc(key)}/remotelink/${enc(existing.id)}`, { body });
      return { id: existing.id, created: false };
    }
    const made = await req('POST', `/issue/${enc(key)}/remotelink`, { body });
    return { id: made && made.id, created: true };
  };

  jira.deleteRemoteLink = (key, id) => req('DELETE', `/issue/${enc(key)}/remotelink/${enc(id)}`);

  // Issue entity properties: JSON stored on the issue, invisible in the UI.
  // getIssueProperty answers the value, or null when the issue has none (404).
  jira.getIssueProperty = async (key, prop) => {
    try {
      const answer = await req('GET', `/issue/${enc(key)}/properties/${enc(prop)}`);
      return answer ? answer.value : null;
    } catch (err) {
      if (err && err.status === 404) return null;
      throw err;
    }
  };
  jira.setIssueProperty = (key, prop, value) => req('PUT', `/issue/${enc(key)}/properties/${enc(prop)}`, { body: value });
  jira.deleteIssueProperty = (key, prop) => req('DELETE', `/issue/${enc(key)}/properties/${enc(prop)}`);

  jira.versions = async (projectKey) => ((await req('GET', `/project/${enc(projectKey)}/versions`)) || []).map((v) => ({
    id: v.id, name: v.name, released: Boolean(v.released), releaseDate: v.releaseDate,
  }));

  // Agile boards for a project (a different API root from everything else here).
  jira.boards = async (projectKey) => {
    const page = await transport.request('GET', `${AGILE}/board`, { query: { projectKeyOrId: projectKey } });
    return ((page && page.values) || []).map((b) => ({ id: b.id, name: b.name, type: b.type }));
  };

  jira.fieldCatalog = async () => ((await req('GET', '/field')) || []).map((f) => ({
    id: f.id, name: f.name, custom: Boolean(f.custom), schema: f.schema,
  }));

  jira.resolutions = () => paged('/resolution/search', {}, (p) => p.values);

  return jira;
}

// <cacheDir>/jac-<site-host>-<projectKey>-createmeta.json: the create-screen
// cache add and link read through createMeta.
function createMetaCachePath(config, cacheDir) {
  return path.join(cacheDir, `jac-${siteHost(config.site)}-${config.project.key}-createmeta.json`);
}

module.exports = { createJira, createMetaCachePath };
