'use strict';
// jac block <key> --on <k1,k2> [--on-pr <n> [--repo owner/name]]
// jac unblock <key> --from <k>
// Dependency links with a board flag on the blocked item (see ../deps.js).

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { assertTopLevelAllowed, assertMayRewrite, afterWrite } = require('../guards');
const { buildDescriptionMd, stripMeta } = require('../model/meta');
const { openBlockers, setFlag, clearJacFlag } = require('../deps');
const { findIssue, requireFlag } = require('./lookup');

const BLOCK_USAGE = 'usage: jac block <key> --on <key[,key]> [--on-pr <number> [--repo owner/name]]';
const UNBLOCK_USAGE = 'usage: jac unblock <key> --from <key>';

// Adds `Waiting on PR: <url>` to the description's metadata lines, once.
async function addWaitingOnPr(ctx, item, number) {
  const repo = typeof ctx.flags.repo === 'string' && ctx.flags.repo.trim() ? ctx.flags.repo.trim() : ctx.config.github.defaultRepo;
  if (!/^\d+$/.test(String(number))) throw new JacError(`--on-pr needs a pull request number, got "${number}"`, { hint: BLOCK_USAGE });
  if (!repo) throw new JacError('no repository for --on-pr', { hint: 'pass --repo owner/name or set github.defaultRepo' });
  const url = `https://github.com/${repo}/pull/${Number(number)}`;
  if (item.meta.waitingOnPrs.some((pr) => pr.url.toLowerCase() === url.toLowerCase())) return false;
  assertMayRewrite(item, ctx);
  const meta = { ...item.meta, waitingOnPrs: [...item.meta.waitingOnPrs, { url }] };
  const markdown = buildDescriptionMd({ meta, body: stripMeta(item.descriptionText) });
  await ctx.jira.setDescription(item.key, markdown);
  return true;
}

async function block(args, deps) {
  const key = args.positionals[0];
  if (!key) throw new JacError(BLOCK_USAGE);
  const onFlag = args.flags.on;
  const onPr = args.flags['on-pr'];
  if (typeof onFlag !== 'string' && typeof onPr !== 'string') throw new JacError('--on or --on-pr is required', { hint: BLOCK_USAGE });
  const ctx = await createContext(deps, args.flags);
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
  const existing = new Set(item.links.filter((l) => l.type === ctx.config.links.blocks && l.direction === 'inward').map((l) => l.key));
  const added = blockers.filter((b) => !existing.has(b.key));
  for (const blocker of added) await ctx.jira.linkIssues(ctx.config.links.blocks, blocker.key, item.key);
  if (added.length) afterWrite(ctx);

  const newlyBlocking = added.filter((b) => b.open);
  if (!hadOpenBlocker && newlyBlocking.length > 0) await setFlag(ctx, item.key, true, newlyBlocking.map((b) => b.key).join(', '));

  let prAdded = false;
  if (typeof onPr === 'string') prAdded = await addWaitingOnPr(ctx, item, onPr);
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
  const link = item.links.find((l) => l.type === ctx.config.links.blocks && l.direction === 'inward' && l.key.toUpperCase() === from);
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
