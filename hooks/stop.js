'use strict';
// Stop hook: if the current branch belongs to an initiative and has an open PR
// that nothing on the board mentions, remind once per branch per day.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findConfigPath } = require('../lib/config');
const { createContext } = require('../lib/cli/context');
const { initiativeForBranch } = require('../lib/model/initiative');
const { TIMEOUT_MS, sink, boundedBy, runAsScript } = require('./common');

const MAX_COMMENT_READS = 20;
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function markerFile(deps, branch, today) {
  const dir = (deps.env || {}).JAC_CACHE_DIR || os.tmpdir();
  const hash = crypto.createHash('sha1').update(`${deps.cwd}\0${branch}`).digest('hex').slice(0, 12);
  return path.join(dir, `jac-stop-${hash}-${today}`);
}

// Does `text` mention the PR as "PR #n" or by its URL (not as a prefix of a longer number)?
function mentions(text, pr) {
  const re = new RegExp(`PR #${pr.number}(?!\\d)${pr.url ? `|${escapeRegExp(pr.url)}(?!\\d)` : ''}`, 'i');
  return re.test(String(text || ''));
}

// Every text on the board that could record a PR: descriptions of the
// initiative's focuses and items, and the comments of its open Dev and Review
// items (the only comment reads, capped).
async function boardTexts(ctx, name) {
  const snapshot = await ctx.snapshot();
  const initiative = snapshot.initiatives.find((i) => i.name === name);
  if (!initiative) return [];
  const texts = [];
  const commentable = [];
  for (const focus of initiative.focuses) {
    texts.push(focus.descriptionText);
    for (const item of focus.items) {
      texts.push(item.descriptionText);
      if (item.open && (item.kind === 'dev' || item.kind === 'review')) commentable.push(item.key);
    }
  }
  for (const key of commentable.slice(0, MAX_COMMENT_READS)) {
    for (const c of await ctx.jira.listComments(key)) texts.push(c.text);
  }
  return texts;
}

async function compute(deps) {
  const ctx = await createContext({ ...deps, stdout: sink, stderr: sink }, {});
  const name = initiativeForBranch(ctx.branch, ctx.config);
  if (!name) return null;
  const repo = ctx.config.github.defaultRepo || (ctx.config.github.repos || [])[0];
  if (!repo) return null;
  const marker = markerFile(deps, ctx.branch, ctx.today);
  if (fs.existsSync(marker)) return null;
  if (!(await ctx.gh.available())) return null;
  const prs = await ctx.gh.prsForBranch(repo, ctx.branch);
  if (!prs.length) return null;
  const texts = await boardTexts(ctx, name);
  const missing = prs.filter((pr) => !texts.some((t) => mentions(t, pr)));
  if (!missing.length) return null;
  try { fs.writeFileSync(marker, ctx.today); } catch { /* an unwritable temp dir only costs a repeat reminder */ }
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

if (require.main === module) runAsScript((deps) => stop(deps));

module.exports = { stop };
