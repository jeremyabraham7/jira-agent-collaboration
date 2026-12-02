'use strict';
// Helpers for the read commands not yet ported to the Epic board (next): how
// an open blocker or a PR wait is shown. oneLine, dateOf, timeOf and
// blockerText are defined once in show.js and re-exported here until Task 25
// deletes this file.

const { openBlockers } = require('../deps');
const { oneLine, dateOf, timeOf, blockerText } = require('./show');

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
