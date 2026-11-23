'use strict';
// Small helpers shared by the read commands (focus, next): one-line text,
// date formatting and how an open blocker is shown.

const { personLabel } = require('../model/people');
const { parseJiraTime } = require('../model/snapshot');

const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

const dateOf = (iso) => {
  const ms = parseJiraTime(iso);
  return ms === null ? String(iso || '').slice(0, 10) : new Date(ms).toISOString().slice(0, 10);
};

const timeOf = (iso) => parseJiraTime(iso) || 0;

// Links where another issue blocks this one and has not been closed.
function openBlockers(item, config) {
  return item.links.filter((l) => l.type === config.links.blocks && l.direction === 'inward' && l.statusCategory !== 'done');
}

// `⛔ KEY status, assignee` (the assignee only when the blocker is in the snapshot).
function blockerText(blocker, snapshot, config) {
  const known = snapshot.byKey[blocker.key];
  return `⛔ ${blocker.key} ${blocker.status || 'open'}${known ? `, ${personLabel(known.assignee, config)}` : ''}`;
}

module.exports = { oneLine, dateOf, timeOf, openBlockers, blockerText };
