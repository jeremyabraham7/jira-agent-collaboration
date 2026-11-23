'use strict';
// Stop hook: if the current branch belongs to an initiative and has an open PR
// that nothing on the board mentions, remind once per branch per day. When every
// PR is already on the board, or the branch has no open PR, a 30-minute
// "checked" marker skips all network work, since this hook runs after every
// assistant turn. An unmapped branch is settled from the local config alone.
// The reminder is printed as {"systemMessage": …}, which Claude Code shows
// to the user.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findConfigPath, loadConfig } = require('../lib/config');
const { createContext, currentBranch, localDate } = require('../lib/cli/context');
const { initiativeForBranch, isInMotion } = require('../lib/model/initiative');
const { TIMEOUT_MS, sink, boundedBy, runAsScript } = require('./common');

const MAX_COMMENT_READS = 20;
const CHECKED_MINUTES = 30;
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const markerFile = (deps, name) => path.join((deps.env || {}).JAC_CACHE_DIR || os.tmpdir(), name);

function isFresh(file, now) {
  try {
    return now.getTime() - fs.statSync(file).mtimeMs < CHECKED_MINUTES * 60000;
  } catch {
    return false;
  }
}

// Does `text` mention the PR as "PR #n" or by its URL (not as a prefix of a longer number)?
function mentions(text, pr) {
  const re = new RegExp(`PR #${pr.number}(?!\\d)${pr.url ? `|${escapeRegExp(pr.url)}(?!\\d)` : ''}`, 'i');
  return re.test(String(text || ''));
}

// Every text on the board that could record a PR: descriptions of the
// initiative's focuses and items, plus comments (capped, each read isolated)
// of focuses in motion, where link-pr comments, and of open Dev and Review items.
async function boardTexts(ctx, name) {
  const snapshot = await ctx.snapshot();
  const initiative = snapshot.initiatives.find((i) => i.name === name);
  if (!initiative) return [];
  const texts = [];
  const focusKeys = [];
  const itemKeys = [];
  for (const focus of initiative.focuses) {
    texts.push(focus.descriptionText);
    if (focus.open && isInMotion(focus, ctx.config)) focusKeys.push(focus.key);
    for (const item of focus.items) {
      texts.push(item.descriptionText);
      if (item.open && (item.kind === 'dev' || item.kind === 'review')) itemKeys.push(item.key);
    }
  }
  for (const key of [...focusKeys, ...itemKeys].slice(0, MAX_COMMENT_READS)) {
    try {
      for (const c of await ctx.jira.listComments(key)) texts.push(c.text);
    } catch { /* one unreadable issue must not hide the rest */ }
  }
  return texts;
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

  // The config is local: an unmapped branch or no repo costs no request.
  const { config } = loadConfig({ cwd: deps.cwd });
  const name = initiativeForBranch(branch, config);
  if (!name) return null;
  const repo = config.github.defaultRepo || (config.github.repos || [])[0];
  if (!repo) return null;

  const ctx = await createContext({ ...deps, stdout: sink, stderr: sink }, {});
  if (!(await ctx.gh.available())) return null;
  const prs = await ctx.gh.prsForBranch(repo, branch);
  if (!prs.length) {
    markChecked();
    return null;
  }
  const texts = await boardTexts(ctx, name);
  const missing = prs.filter((pr) => !texts.some((t) => mentions(t, pr)));
  if (!missing.length) {
    markChecked();
    return null;
  }
  try { fs.writeFileSync(remindedFile, today); } catch { /* costs only a repeat reminder */ }
  return missing
    .map((pr) => `jac: PR #${pr.number} isn't on the board — jac link-pr <focus> --pr ${pr.number} --item <key> --hand-to <person>`)
    .join('\n');
}

// stop(deps, { timeoutMs }) -> the line to print, or null for silence.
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
