'use strict';
// SessionStart hook: a short block about what is waiting on the caller, or
// nothing. Runs `jac next --for me --json` in-process (no child process, no
// stdin) and prints its counts, then the caller's open change requests with a
// pointer to re-read the task. When the code host cannot be read, `next` still
// gives the Jira counts and the change-request line is left out.

const { findConfigPath } = require('../lib/config');
const { run } = require('../lib/cli/main');
const { NOUNS } = require('../lib/codehost/core');
const { TIMEOUT_MS, sink, boundedBy, runAsScript } = require('./common');

async function compute(deps) {
  const chunks = [];
  const captured = { ...deps, stdout: { write: (s) => { chunks.push(String(s)); return true; } }, stderr: sink };
  const code = await run(['next', '--for', 'me', '--json'], captured);
  if (code !== 0) return null;
  const next = JSON.parse(chunks.join(''));
  const late = next.late.length;
  const waiting = next.waitingOnYou.length;
  const yours = next.yours.length;
  const open = next.changeRequests;
  if (late + waiting + yours === 0 && open.length === 0) return null;
  const lines = [`jac: ${late} late, ${waiting} waiting on you, ${yours} yours — jac next`];
  if (open.length) {
    const noun = (NOUNS[open[0].provider] || { long: 'change request' }).long;
    lines.push(`open ${noun}s: ${open.map((c) => c.name).join(', ')} — re-read the task before you open, mark ready or merge (jac open-loops)`);
  }
  return lines.join('\n');
}

// sessionStart(deps, { timeoutMs }) -> the block to print, or null for silence.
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
