'use strict';
// The only place JQL strings are built. Every string value is quoted (and
// escaped), so keys, names and relative dates never depend on Jira's bare-word
// rules; every query is bounded by project, key or parent so Jira never sees an
// open search. Hierarchy levels are numbers and stay bare.

const quote = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const list = (values) => `(${[].concat(values).map(quote).join(', ')})`;
const OPEN = 'statusCategory != "Done"';

const childrenOf = (keys) => `parent in ${list(keys)}`;

// Focus-level children of the epics. The documented `hierarchyLevel = 0` filter
// selects them; callers narrow to the configured focus type names client-side.
// focusTypes is accepted so callers pass one consistent set.
// eslint-disable-next-line no-unused-vars
const epicChildren = (epicKeys, focusTypes) => `parent in ${list(epicKeys)} AND hierarchyLevel = 0`;

const assignedOpen = (projectKey, accountId) => `project = ${quote(projectKey)} AND assignee = ${quote(accountId)} AND ${OPEN}`;

const watchedOrReportedOpen = (projectKey, accountId) => `project = ${quote(projectKey)} AND (watcher = ${quote(accountId)} OR reporter = ${quote(accountId)}) AND ${OPEN}`;

// Sub-tasks sit at hierarchy level -1 on every Jira Cloud site.
const openSubtasksUpdatedSince = (projectKey, days) => `project = ${quote(projectKey)} AND hierarchyLevel = -1 AND ${OPEN} AND updated >= ${quote(`-${Number(days)}d`)}`;

const byKeys = (keys) => `key in ${list(keys)}`;

// The issue itself, only if it carries a link of the given type (default Blocks).
const blockedLinks = (key, typeName = 'Blocks') => `key = ${quote(key)} AND issueLinkType = ${quote(typeName)}`;

// Focus-level issues whose parent is not one of the initiative epics. The
// focusTypes argument is accepted so callers pass one consistent set; the level
// filter already selects them.
// eslint-disable-next-line no-unused-vars
const focusesOutside = (projectKey, epicKeys, focusTypes) => `project = ${quote(projectKey)} AND hierarchyLevel = 0 AND (parent is EMPTY OR parent not in ${list(epicKeys)})`;

const withLinkType = (projectKey, typeName) => `project = ${quote(projectKey)} AND issueLinkType = ${quote(typeName)}`;

// A sample of one issue type's open issues in the project (workflow discovery).
const openOfType = (projectKey, typeName, category) => `project = ${quote(projectKey)} AND issuetype = ${quote(typeName)} AND ${category ? `statusCategory = ${quote(category)}` : OPEN}`;

// Any issue in the project; only ever run with a limit (doctor's bounded search).
const inProject = (projectKey) => `project = ${quote(projectKey)}`;

module.exports = {
  openOfType, inProject,
  childrenOf, epicChildren, assignedOpen, watchedOrReportedOpen, openSubtasksUpdatedSince,
  byKeys, blockedLinks, focusesOutside, withLinkType,
};
