'use strict';
// Helpers for the commands not yet ported to the Epic board (drift). oneLine,
// dateOf, timeOf and blockerText are defined once in show.js and re-exported
// here until Task 25 deletes this file. Nothing here reads description text:
// the `Waiting on PR:` line helpers left with the old `next` (waits are remote
// links now, lib/waits.js).

const { oneLine, dateOf, timeOf, blockerText } = require('./show');

module.exports = { oneLine, dateOf, timeOf, blockerText };
