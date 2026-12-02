'use strict';
// jac block <key> --on <k1,k2> [--on-pr <n> [--repo owner/name]]
// jac unblock <key> --from <k>
// Dependency links with a board flag on the blocked item (see ../deps.js).

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { assertTopLevelAllowed, assertMayRewrite, afterWrite } = require('../guards');
const { adfToText, insertAfterLeading } = require('../adf');
const { parseMeta, isMetaText } = require('../model/meta');
const { openBlockers, setFlag, clearJacFlag } = require('../deps');
const { findIssue, requireFlag } = require('./lookup');
const { blocksName } = require('../config');

const BLOCK_USAGE = 'usage: jac block <key> --on <key[,key]> [--on-pr <number> [--repo owner/name]]';
const UNBLOCK_USAGE = 'usage: jac unblock <key> --from <key>';

// The pull request URL for --on-pr, checked before anything is written.
function waitingPrUrl(ctx, number) {
  const repo = typeof ctx.flags.repo === 'string' && ctx.flags.repo.trim() ? ctx.flags.repo.trim() : ctx.config.github.defaultRepo;
  if (!/^\d+$/.test(String(number))) throw new JacError(`--on-pr needs a pull request number, got "${number}"`, { hint: BLOCK_USAGE });
  if (!repo) throw new JacError('no repository for --on-pr', { hint: 'pass --repo owner/name or set github.defaultRepo' });
  return `https://github.com/${repo}/pull/${Number(number)}`;
}

// Adds a `Waiting on PR: <url>` paragraph after the description's leading
// metadata paragraphs, once. The description's ADF is edited in place: every
// other node (images, tables, smart links, formatting) is sent back untouched.
async function addWaitingOnPr(ctx, item, url) {
  const doc = await ctx.jira.getDescription(item.key);
  if (parseMeta(adfToText(doc)).waitingOnPrs.some((pr) => pr.url.toLowerCase() === url.toLowerCase())) return false;
  assertMayRewrite(item, ctx);
  const [line] = ctx.jira.toAdf(`Waiting on PR: ${url}`).content;
  const isMetaParagraph = (node) => node && node.type === 'paragraph' && isMetaText(adfToText({ type: 'doc', content: [node] }));
  await ctx.jira.putDescription(item.key, insertAfterLeading(doc, line, isMetaParagraph));
  return true;
}

async function block(args, deps) {
  const key = args.positionals[0];
  if (!key) throw new JacError(BLOCK_USAGE);
  const onFlag = args.flags.on;
  const onPr = args.flags['on-pr'];
  if (typeof onFlag !== 'string' && typeof onPr !== 'string') throw new JacError('--on or --on-pr is required', { hint: BLOCK_USAGE });
  const ctx = await createContext(deps, args.flags);
  const prUrl = typeof onPr === 'string' ? waitingPrUrl(ctx, onPr) : null;
  const item = await findIssue(ctx, key);
  assertTopLevelAllowed(item, ctx);

  const blockerKeys = typeof onFlag === 'string'
    ? [...new Set(onFlag.split(',').map((k) => k.trim().toUpperCase()).filter(Boolean))]
    : [];
  if (blockerKeys.includes(item.key)) throw new JacError(`${item.key} cannot block itself`);
  const blockers = [];
  for (const blockerKey of blockerKeys) blockers.push(await findIssue(ctx, blockerKey));

  const snapshot = await ctx.snapshot();
  const hadOpenBlocker = openBlockers(item, snapshot, ctx.config).length > 0;
  const existing = new Set(item.links.filter((l) => l.type === blocksName(ctx.config) && l.direction === 'inward').map((l) => l.key));
  const added = blockers.filter((b) => !existing.has(b.key));
  for (const blocker of added) await ctx.jira.linkIssues(blocksName(ctx.config), blocker.key, item.key);
  if (added.length) afterWrite(ctx);

  // A flag already on the item (a person's, or jac's from before) is left as
  // is: taking it over would let jac clear a person's flag later.
  const newlyBlocking = added.filter((b) => b.open);
  if (!hadOpenBlocker && !item.flagged && newlyBlocking.length > 0) await setFlag(ctx, item.key, true, newlyBlocking.map((b) => b.key).join(', '));

  let prAdded = false;
  if (prUrl) prAdded = await addWaitingOnPr(ctx, item, prUrl);
  if (prAdded) afterWrite(ctx);

  const parts = [];
  if (added.length) parts.push(`blocked by ${added.map((b) => b.key).join(', ')}`);
  if (prAdded) parts.push('waiting on PR');
  ctx.out(`${item.key}: ${parts.join('; ') || 'already up to date'}`);
  return 0;
}

async function unblock(args, deps) {
  const key = args.positionals[0];
  if (!key) throw new JacError(UNBLOCK_USAGE);
  const from = requireFlag(args.flags, 'from', UNBLOCK_USAGE).toUpperCase();
  const ctx = await createContext(deps, args.flags);
  const item = await findIssue(ctx, key);
  assertTopLevelAllowed(item, ctx);
  const link = item.links.find((l) => l.type === blocksName(ctx.config) && l.direction === 'inward' && l.key.toUpperCase() === from);
  if (!link) throw new JacError(`${item.key} is not blocked by ${from}`);
  await ctx.jira.unlink(link.id);
  afterWrite(ctx);
  const snapshot = await ctx.snapshot();
  const fresh = snapshot.byKey[item.key] || item;
  if (openBlockers(fresh, snapshot, ctx.config).filter((l) => l.key !== link.key).length === 0) await clearJacFlag(ctx, fresh);
  ctx.out(`${item.key} is no longer blocked by ${from}`);
  return 0;
}

module.exports = { block, unblock };
