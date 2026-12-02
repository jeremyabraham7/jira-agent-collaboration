'use strict';
// Jira Cloud REST v3 calls, one method per operation. Every command goes
// through here; JQL strings come from ./jql.js. Takes a Transport (real, dry-run
// or fake), so nothing in this file knows how requests are sent.

const fs = require('node:fs');
const path = require('node:path');
const { mdToAdf, adfToText } = require('../adf');
const { JacError } = require('../errors');

const API = '/rest/api/3';
const PAGE = 100;
const SWAP_WARNING = 'link direction on this site is reversed — set links.swapDirection: true';
const csv = (v) => (Array.isArray(v) ? v.join(',') : v);

function createJira(transport, config, { warn = () => {} } = {}) {
  const req = (method, route, opts) => transport.request(method, `${API}${route}`, opts);
  const enc = encodeURIComponent;

  const github = (config && config.github) || {};
  const adfOptions = {
    people: (config && config.people) || {},
    defaultRepoUrl: github.defaultRepo ? `https://github.com/${github.defaultRepo}` : undefined,
  };
  const adf = (md) => mdToAdf(md, adfOptions);
  const blank = (md) => md === undefined || md === null || String(md).trim() === '';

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

  jira.createIssue = async ({ typeName, parentKey, summary, descriptionMd, assigneeId, labels, due, extraFields }) => {
    const typeId = config.issueTypeIds && config.issueTypeIds[typeName];
    if (!typeId) throw new JacError(`unknown issue type "${typeName}" — not in config issueTypeIds`);
    const fields = { project: { id: config.project.id }, issuetype: { id: typeId }, summary };
    if (parentKey) fields.parent = { key: parentKey };
    if (!blank(descriptionMd)) fields.description = adf(descriptionMd);
    if (assigneeId) fields.assignee = { accountId: assigneeId };
    if (labels && labels.length) fields.labels = labels;
    if (due) fields.duedate = due;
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

  // Replaces the description with markdown (@alias mentions and PR links resolve
  // as in comments). Only for descriptions jac just wrote; to change a person's
  // description, edit its ADF (getDescription / putDescription).
  jira.setDescription = (key, md) => jira.editIssue(key, { fields: { description: adf(md) } });

  // The description's raw ADF document (null when empty).
  jira.getDescription = async (key) => {
    const issue = await jira.getIssue(key, { fields: ['description'] });
    return (issue && issue.fields && issue.fields.description) || null;
  };

  jira.putDescription = (key, doc) => jira.editIssue(key, { fields: { description: doc } });

  // Markdown -> ADF with this config's people and default repo (for building
  // nodes to insert into an existing document).
  jira.toAdf = adf;

  // Transitions available on `key`: { id, name, to: { id, name, statusCategory }, ... }.
  // `withFields` adds each transition's screen as `fields` (keyed by field id).
  jira.getTransitions = async (key, { withFields = false } = {}) => {
    const opts = withFields ? { query: { expand: 'transitions.fields' } } : undefined;
    return (await req('GET', `/issue/${enc(key)}/transitions`, opts)).transitions || [];
  };

  // One request: the transition, its screen `fields` (e.g. resolution) and the comment.
  jira.doTransition = (key, transitionId, { commentMd, fields } = {}) => {
    const body = { transition: { id: String(transitionId) } };
    if (fields && Object.keys(fields).length) body.fields = fields;
    if (!blank(commentMd)) body.update = { comment: [{ add: { body: adf(commentMd) } }] };
    return req('POST', `/issue/${enc(key)}/transitions`, { body });
  };

  jira.addComment = async (key, md) => {
    const made = await req('POST', `/issue/${enc(key)}/comment`, { body: { body: adf(md) } });
    return { id: made.id };
  };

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

  async function postLink(typeName, outwardKey, inwardKey) {
    await req('POST', '/issueLink', {
      body: { type: { name: typeName }, outwardIssue: { key: outwardKey }, inwardIssue: { key: inwardKey } },
    });
  }

  // "fromKey <outward phrase> toKey". The docs never say which side the POST's
  // outwardIssue lands on, so the result is read back and a reversed link is
  // deleted and recreated swapped. The finding sticks for later calls.
  jira.linkIssues = async (typeName, fromKey, toKey) => {
    const swapped = jira.linkDirectionSwapped || Boolean(config.links && config.links.swapDirection);
    await (swapped ? postLink(typeName, toKey, fromKey) : postLink(typeName, fromKey, toKey));
    if (swapped) return;
    const links = (await jira.getIssue(fromKey, { fields: ['issuelinks'] })).fields.issuelinks || [];
    const target = String(toKey).toUpperCase();
    const reversed = links.find((l) => l.type && l.type.name === typeName
      && l.inwardIssue && String(l.inwardIssue.key).toUpperCase() === target
      && !links.some((o) => o.outwardIssue && String(o.outwardIssue.key).toUpperCase() === target && o.type.name === typeName));
    if (!reversed) return;
    await jira.unlink(reversed.id);
    await postLink(typeName, toKey, fromKey);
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

  jira.createmeta = async (projectKey, typeId) => {
    const fields = await paged(`/issue/createmeta/${enc(projectKey)}/issuetypes/${enc(typeId)}`, {}, (p) => p.fields);
    return fields.map((f) => f.fieldId);
  };

  jira.editmeta = (key) => req('GET', `/issue/${enc(key)}/editmeta`);

  jira.attach = async (key, filePath) => {
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(filePath)]), path.basename(filePath));
    return req('POST', `/issue/${enc(key)}/attachments`, { form });
  };

  jira.resolutions = () => paged('/resolution/search', {}, (p) => p.values);

  return jira;
}

module.exports = { createJira };
