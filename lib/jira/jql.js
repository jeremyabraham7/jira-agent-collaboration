'use strict';
// The only place JQL strings are built. Every string value is quoted (and
// escaped), so keys, names and relative dates never depend on Jira's bare-word
// rules; every query is bounded by project, key or parent so Jira never sees an
// open search.
//
// Issue types are selected by id with `type`, the documented name of the Type
// field (docs/jira-api-notes.md). `hierarchyLevel` is not used: no JQL
// reference lists it.

const quote = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const list = (values) => `(${[].concat(values).map(quote).join(', ')})`;
const OPEN = 'statusCategory != "Done"';

const childrenOf = (keys) => `parent in ${list(keys)}`;

const watchedOrReportedOpen = (projectKey, accountId) => `project = ${quote(projectKey)} AND (watcher = ${quote(accountId)} OR reporter = ${quote(accountId)}) AND ${OPEN}`;

const byKeys = (keys) => `key in ${list(keys)}`;

const withLinkType = (projectKey, typeName) => `project = ${quote(projectKey)} AND issueLinkType = ${quote(typeName)}`;

// Issue type ids go in unquoted, as numbers; anything else could carry JQL.
const typeId = (id) => {
  if (!/^\d+$/.test(String(id))) throw new Error(`invalid issue type id: ${JSON.stringify(id)}`);
  return String(id);
};
const typeIds = (ids) => {
  const all = [].concat(ids);
  if (all.length === 0) throw new Error('invalid issue type id: none given');
  return `(${all.map(typeId).join(', ')})`;
};

// Items (by type id) directly under the epics.
const itemsUnder = (epicKeys, ids) => `parent in ${list(epicKeys)} AND type in ${typeIds(ids)}`;

// Steps (sub-tasks) of the items.
const stepsUnder = (itemKeys) => `parent in ${list(itemKeys)}`;

// Open issues of these type ids anywhere in the project: the sample workflow
// discovery and doctor read transitions from (always run with a limit).
const openOfTypes = (projectKey, ids) => `project = ${quote(projectKey)} AND type in ${typeIds(ids)} AND ${OPEN}`;

// Doctor's probe: is the development panel queryable on this site?
const devPanelProbe = (projectKey) => `project = ${quote(projectKey)} AND development[pullrequests].all > 0`;

// Epics of the project that are not one of `epicKeys`.
const epicsOutside = (projectKey, epicTypeId, epicKeys) => `project = ${quote(projectKey)} AND type = ${typeId(epicTypeId)}${epicKeys && epicKeys.length ? ` AND key not in ${list(epicKeys)}` : ''}`;

module.exports = {
  itemsUnder, stepsUnder, devPanelProbe, epicsOutside, openOfTypes,
  childrenOf, watchedOrReportedOpen, byKeys, withLinkType,
};
