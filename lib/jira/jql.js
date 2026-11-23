'use strict';
// The only place JQL strings are built. Every string value is quoted (and
// escaped), so keys, names and relative dates never depend on Jira's bare-word
// rules; every query is bounded by project, key or parent so Jira never sees an
// open search.
//
// Issue types are selected by name with `type`, the documented name of the
// Type field (docs/jira-api-notes.md), using the type names the config holds
// and doctor checks. `hierarchyLevel` is not used: no JQL reference lists it.

const quote = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const list = (values) => `(${[].concat(values).map(quote).join(', ')})`;
const OPEN = 'statusCategory != "Done"';

const childrenOf = (keys) => `parent in ${list(keys)}`;

// Focus-level children of the epics: their children of the focus types.
const epicChildren = (epicKeys, focusTypes) => `parent in ${list(epicKeys)} AND type in ${list(focusTypes)}`;

const assignedOpen = (projectKey, accountId) => `project = ${quote(projectKey)} AND assignee = ${quote(accountId)} AND ${OPEN}`;

const watchedOrReportedOpen = (projectKey, accountId) => `project = ${quote(projectKey)} AND (watcher = ${quote(accountId)} OR reporter = ${quote(accountId)}) AND ${OPEN}`;

const byKeys = (keys) => `key in ${list(keys)}`;

// Focus-type issues whose parent is not one of the initiative epics.
const focusesOutside = (projectKey, epicKeys, focusTypes) => `project = ${quote(projectKey)} AND type in ${list(focusTypes)} AND (parent is EMPTY OR parent not in ${list(epicKeys)})`;

const withLinkType = (projectKey, typeName) => `project = ${quote(projectKey)} AND issueLinkType = ${quote(typeName)}`;

// A sample of one issue type's open issues in the project (workflow discovery).
const openOfType = (projectKey, typeName, category) => `project = ${quote(projectKey)} AND type = ${quote(typeName)} AND ${category ? `statusCategory = ${quote(category)}` : OPEN}`;

// Any issue in the project; only ever run with a limit (doctor's bounded search).
const inProject = (projectKey) => `project = ${quote(projectKey)}`;

module.exports = {
  openOfType, inProject,
  childrenOf, epicChildren, assignedOpen, watchedOrReportedOpen,
  byKeys, focusesOutside, withLinkType,
};
