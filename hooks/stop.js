'use strict';
// Stop hook: for a branch that belongs to an initiative (one of its branch
// patterns matches; with no pattern configured anywhere, any branch but the
// repository's default one), remind once per branch per day about the branch's open change requests (`codeHost.forBranch` in the
// current repository's project):
//
// - one that names no item on the board (by key, in its title or branch):
//   put the key in its title, then `jac link <KEY> <ref>`;
// - one that names an item still in the `developing` stage, not a draft: pick
//   a lane (`jac link <KEY> <ref> --hand-to | --notify --note | --hold`);
// - and, for the caller, an open Verify step whose item's change request has
//   merged: `jac done <step>` hands it back.
//
// Facts come from keys, stages and change-request states only; no Jira
// comment or description is read. Every check of a mapped branch first writes
// a 30-minute "checked" marker that skips all work, since this hook runs after
// every assistant turn (so a hang or failure costs one bounded attempt per 30
// minutes); after a reminder, a per-day marker keeps the branch quiet until
// tomorrow. An unmapped branch is settled from the local config alone. The
// reminder is printed as {"systemMessage": …}, which Claude Code shows to the
// user.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findConfigPath, loadConfig } = require('../lib/config');
const { createContext, currentBranch, defaultBranches, localDate } = require('../lib/cli/context');
const { hasBranchPatterns, stopCoversBranch } = require('../lib/model/find');
const { boardItemKeysOf, itemKeysOf } = require('../lib/commands/crs');
const { shellQuote } = require('../lib/commands/show');
const { TIMEOUT_MS, sink, boundedBy, runAsScript } = require('./common');

const CHECKED_MINUTES = 30;
// How far back a merged change request is looked for (as drift does).
const MERGED_WINDOW_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

const markerFile = (deps, name) => path.join((deps.env || {}).JAC_CACHE_DIR || os.tmpdir(), name);

function isFresh(file, now) {
  try {
    return now.getTime() - fs.statSync(file).mtimeMs < CHECKED_MINUTES * 60000;
  } catch {
    return false;
  }
}

// The lines about the branch's own change requests. "On the board" counts a
// closed item too (boardItemKeysOf): its key is already in the title, so
// asking for one would be wrong. Only an open, developing item gets the lane
// line (itemKeysOf is open items only).
function branchLines(ctx, board, crs, home) {
  const lines = [];
  for (const cr of crs) {
    const label = ctx.codeHost.nameOf(cr.project, cr.id, home);
    // The short ref, as link prints it in its own lane lines: the command
    // names this change request even when the branch has several.
    const ref = shellQuote(ctx.codeHost.shortRef(cr.project, cr.id));
    if (!boardItemKeysOf(cr, board).length) {
      lines.push(`jac: ${label} isn't on the board — put <KEY> in its title, then: jac link <KEY> ${ref}`);
      continue;
    }
    if (cr.draft) continue;
    for (const key of itemKeysOf(cr, board)) {
      if (board.byKey[key].stage !== 'developing') continue;
      const k = shellQuote(key);
      lines.push(`jac: ${label} is open for ${key} — pick a lane: jac link ${k} ${ref} --hand-to <person> | --notify <person> --note "..." | --hold "..."`);
    }
  }
  return lines;
}

// The caller's open Verify steps whose item's change request merged in the
// window. The merged list is read only when the caller has such a step.
async function verifyLines(ctx, board, home) {
  const mine = board.steps().filter((s) => s.kind === 'verify' && s.open
    && s.assignee && s.assignee.accountId === ctx.me.accountId);
  if (!mine.length) return [];
  const since = new Date(ctx.now.getTime() - MERGED_WINDOW_DAYS * DAY_MS).toISOString();
  const merged = (await ctx.codeHost.listUpdatedSince(home, since)).filter((cr) => cr.state === 'merged');
  return mine
    .filter((s) => merged.some((cr) => (cr.keys || []).includes(s.parentKey)))
    .map((s) => `jac: ${s.key} looks finished — jac done ${shellQuote(s.key)}`);
}

async function compute(deps) {
  const env = deps.env || {};
  // Before any request: git is local, and the markers short-circuit everything else.
  const branch = await currentBranch(deps.exec, deps.cwd);
  if (!branch) return null;
  const now = env.JAC_NOW ? new Date(env.JAC_NOW) : new Date();
  const today = env.JAC_TODAY || localDate(now);
  const hash = crypto.createHash('sha1').update(`${deps.cwd}\0${branch}`).digest('hex').slice(0, 12);
  const remindedFile = markerFile(deps, `jac-stop-${hash}-${today}`);
  const checkedFile = markerFile(deps, `jac-stop-ok-${hash}`);
  if (fs.existsSync(remindedFile) || isFresh(checkedFile, new Date())) return null;

  const markChecked = () => {
    try { fs.writeFileSync(checkedFile, today); } catch { /* costs only a repeat check */ }
  };

  // The config is local: an unmapped branch costs no request. With no branch
  // pattern configured, every branch but the default one is covered (the
  // default branch is read from git, locally).
  const { config } = loadConfig({ cwd: deps.cwd });
  const defaults = hasBranchPatterns(config) ? [] : await defaultBranches(deps.exec, deps.cwd);
  if (!stopCoversBranch(branch, config, defaults)) return null;

  // Marked checked before any network work: a code host or Jira that hangs,
  // times out or fails (the bound cuts it off and the process exits) then
  // costs one bounded attempt per CHECKED_MINUTES, not one per turn.
  markChecked();
  const ctx = await createContext({ ...deps, stdout: sink, stderr: sink }, {});
  if (!(await ctx.codeHost.available())) return null;
  const home = await ctx.codeProject();
  if (!home) return null;
  const [board, crs] = await Promise.all([ctx.board(), ctx.codeHost.forBranch(home, branch)]);
  const lines = [...branchLines(ctx, board, crs, home), ...await verifyLines(ctx, board, home)];
  if (!lines.length) return null;
  // A reminder: quiet for the rest of the day, and not held back tomorrow by
  // the checked marker written above. The checked marker goes only once the
  // reminded one is written; otherwise it is what keeps the next turns quiet.
  let reminded = false;
  try { fs.writeFileSync(remindedFile, today); reminded = true; } catch { /* the checked marker stays */ }
  if (reminded) { try { fs.unlinkSync(checkedFile); } catch { /* none to remove */ } }
  return lines.join('\n');
}

// stop(deps, { timeoutMs }) -> the line(s) to print, or null for silence.
async function stop(deps, { timeoutMs = TIMEOUT_MS } = {}) {
  try {
    if ((deps.env || {}).JAC_QUIET) return null;
    if (!findConfigPath(deps.cwd)) return null;
    return await boundedBy(compute(deps), timeoutMs);
  } catch {
    return null;
  }
}

// Plain stdout from a Stop hook is not shown to anyone; a systemMessage is
// shown to the user (see hookOutput in ./common.js).
if (require.main === module) runAsScript((deps) => stop(deps), { json: true });

module.exports = { stop };
