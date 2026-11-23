'use strict';
// SessionStart hook: one line about what is waiting on the person, or nothing.
// Runs `jac next --for me --json` in-process (no child process, no stdin).

const { findConfigPath } = require('../lib/config');
const { run } = require('../lib/cli/main');
const { TIMEOUT_MS, sink, boundedBy, runAsScript } = require('./common');

async function compute(deps) {
  const chunks = [];
  const captured = { ...deps, stdout: { write: (s) => { chunks.push(String(s)); return true; } }, stderr: sink };
  const code = await run(['next', '--for', 'me', '--json'], captured);
  if (code !== 0) return null;
  const { sections } = JSON.parse(chunks.join(''));
  const assigned = sections.assigned.length;
  const reviews = sections.reviews.length;
  const blocking = sections.blocking.length;
  if (assigned + reviews + blocking === 0) return null;
  const overdue = sections.assigned.filter((i) => i.overdue).length;
  const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  return `jac: ${n(assigned, 'item', 'items')} on you (${overdue} overdue), ${n(reviews, 'review', 'reviews')} waiting, ${blocking} blocking others — run: jac next --for me`;
}

// sessionStart(deps, { timeoutMs }) -> the line to print, or null for silence.
async function sessionStart(deps, { timeoutMs = TIMEOUT_MS } = {}) {
  try {
    if ((deps.env || {}).JAC_QUIET) return null;
    if (!findConfigPath(deps.cwd)) return null;
    return await boundedBy(compute(deps), timeoutMs);
  } catch {
    return null;
  }
}

if (require.main === module) runAsScript((deps) => sessionStart(deps));

module.exports = { sessionStart };
