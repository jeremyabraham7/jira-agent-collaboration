'use strict';
// SessionStart hook: a short block about what is waiting on the caller, or
// nothing. Computes `jac next --for me` in-process (lib/commands/next.js
// compute(); no child process, no stdin) and prints its counts, then the
// caller's open change requests with a pointer to re-read the task, and one
// line naming those that name no board item (with the jac link command the
// Stop hook prints, every ref shell-quoted). When the
// code host cannot be read, the Jira counts still print and the change-request
// line is left out.
//
// It skips next's detail reads (compute(..., { detail: false })) to stay inside
// its time bound: it needs counts and names only. The cost: on GitLab the list
// read carries no reviewer states, and a review request whose states were not
// read never counts (lib/model/standing.js requestedReviewers), so the
// "waiting on you" count leaves GitLab review requests out (`jac next` reads
// them in detail).

const { findConfigPath } = require('../lib/config');
const { createContext } = require('../lib/cli/context');
const { resolvePerson } = require('../lib/model/people');
const { compute: computeNext } = require('../lib/commands/next');
const { NOUNS } = require('../lib/codehost/core');
const { boardItemKeysOf } = require('../lib/commands/crs');
const { shellQuote } = require('../lib/commands/show');
const { TIMEOUT_MS, sink, boundedBy, runAsScript } = require('./common');

// The caller's open change requests (next's views) that name no item on the
// board, open or closed: the Stop hook's rule (boardItemKeysOf). Decided from
// the list next already read; no further request.
function offBoard(ctx, open, list, board) {
  return open.filter((v) => {
    const raw = (list || []).find((c) => c.project === v.project && String(c.id) === String(v.id));
    return raw && !boardItemKeysOf(raw, board).length;
  });
}

async function compute(deps) {
  const ctx = await createContext({ ...deps, stdout: sink, stderr: sink }, {});
  const me = resolvePerson('me', ctx.config, ctx.me);
  const { sections, changeRequests, board } = await computeNext(ctx, me, [], { detail: false });
  const late = sections.late.length;
  const waiting = sections.waitingOnYou.length;
  const yours = sections.yours.length;
  const open = sections.changeRequests;
  if (late + waiting + yours === 0 && open.length === 0) return null;
  const lines = [`jac: ${late} late, ${waiting} waiting on you, ${yours} yours — jac next`];
  if (open.length) {
    const noun = (NOUNS[open[0].provider] || { long: 'change request' }).long;
    lines.push(`open ${noun}s: ${open.map((c) => c.name).join(', ')} — re-read the task before you open, mark ready or merge (jac open-loops)`);
    const loose = offBoard(ctx, open, changeRequests, board);
    if (loose.length) {
      const links = loose.map((c) => `jac link <KEY> ${shellQuote(ctx.codeHost.shortRef(c.project, c.id))}`).join('; ');
      lines.push(`not on the board: ${loose.map((c) => c.name).join(', ')} — put <KEY> in each title, then: ${links}`);
    }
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
