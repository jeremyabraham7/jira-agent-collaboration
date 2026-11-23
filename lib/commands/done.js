'use strict';
// jac done <key> --note "…": close an item. Decide / Work through close with
// `decide`; Review items hand back (./review.js); focuses close via sync-status.
// A Dev item with an open linked Review is refused unless --force (rule 3).

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { resolveAction } = require('../model/workflow');
const { afterWrite, isTopLevel } = require('../guards');
const { findIssue, requireFlag } = require('./lookup');
const { notifyUnblocked } = require('../deps');
const { closeReview, assertNoOpenReview } = require('./review');
const { guarded } = require('./pr/progress');

const USAGE = 'usage: jac done <key> --note "…" [--force]  (Review items: --approved | --changes)';

// Comment the note, then transition. The transition is resolved first, so when
// it is unavailable nothing has been written.
async function closeItem(ctx, item, { note, action = 'close', level = 'item' } = {}) {
  const { transition, error } = await resolveAction(ctx.jira, item.key, level, action, ctx.config);
  if (!transition) throw new JacError(error);
  const to = (transition.to && transition.to.name) || transition.name;
  // A transition that fails after the note posted (a required screen field,
  // say) is reported with what was written and how to finish.
  await guarded(ctx, () => [`move ${item.key} to ${to} in Jira (transition "${transition.name}")`], async (progress) => {
    if (note && String(note).trim()) await progress.step(`commented on ${item.key}`, () => ctx.jira.addComment(item.key, String(note).trim()));
    await progress.step(`${item.key} → ${to}`, () => ctx.jira.doTransition(item.key, transition.id));
  });
  afterWrite(ctx);
}

async function run(args, deps) {
  const key = args.positionals[0];
  if (!key) throw new JacError(USAGE);
  const note = requireFlag(args.flags, 'note', USAGE);
  const ctx = await createContext(deps, args.flags);
  const item = await findIssue(ctx, key);
  if (isTopLevel(item, ctx.config)) {
    throw new JacError(`${item.key} is ${item.issueType === ctx.config.hierarchy.initiative ? 'an initiative Epic' : 'a focus'}, not an item`, {
      hint: 'focuses move with sync-status; close the items under them',
    });
  }
  if (item.kind === 'decide' || item.kind === 'work-through') {
    throw new JacError(`${item.key} is a ${item.kind} item: use decide`, { hint: 'jac decide <key> --by <person> --answer "…"' });
  }
  if (item.kind === 'review') {
    return closeReview(ctx, item, args.flags);
  }
  assertNoOpenReview(item, await ctx.snapshot(), ctx);
  await closeItem(ctx, item, { note });
  ctx.out(`done ${item.key}`);
  await notifyUnblocked(ctx, item);
  return 0;
}

module.exports = { run, closeItem };
