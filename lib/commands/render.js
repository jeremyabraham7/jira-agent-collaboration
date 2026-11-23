'use strict';
// Small helpers shared by the read commands (focus, next): one-line text,
// date formatting and how an open blocker or a PR wait is shown.

const { personLabel } = require('../model/people');
const { parseJiraTime } = require('../model/snapshot');
const { openBlockers } = require('../deps');

const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

const dateOf = (iso) => {
  const ms = parseJiraTime(iso);
  return ms === null ? String(iso || '').slice(0, 10) : new Date(ms).toISOString().slice(0, 10);
};

const timeOf = (iso) => parseJiraTime(iso) || 0;

// `⛔ KEY status, assignee` (the assignee only when the blocker is in the snapshot).
function blockerText(blocker, snapshot, config) {
  const known = snapshot.byKey[blocker.key];
  return `⛔ ${blocker.key} ${blocker.status || 'open'}${known ? `, ${personLabel(known.assignee, config)}` : ''}`;
}

// `⛔ PR #n` for a `Waiting on PR:` line (jac block --on-pr). Shown until the
// line is removed from the description; jac does not check whether it merged.
const prWaitText = (pr) => `⛔ PR #${pr.number}`;

// One ⛔ per open blocker (judged by the snapshot, the same rule done and
// drift use, via ../deps.js), then one per PR the item waits on.
function waitTexts(item, snapshot, config) {
  return [
    ...openBlockers(item, snapshot, config).map((b) => blockerText(b, snapshot, config)),
    ...item.meta.waitingOnPrs.map(prWaitText),
  ];
}

module.exports = { oneLine, dateOf, timeOf, openBlockers, blockerText, prWaitText, waitTexts };
