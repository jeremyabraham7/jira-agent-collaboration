'use strict';
// The review handback: `jac done <review-key> --note "…" --approved|--changes`.
// The reviewer's verdict lands as a comment on the owner's Dev item (the owner
// watches it, so Jira emails them); changes also move the Dev item back.
// Every transition is resolved before anything is written, so an unavailable
// one leaves Jira untouched.

const { JacError, RefusalError } = require('../errors');
const { afterWrite } = require('../guards');
const { resolveAction } = require('../model/workflow');
const { kindOf } = require('../model/kinds');
const { personLabel } = require('../model/people');
const { notifyUnblocked } = require('../deps');
const { findIssue, myName } = require('./lookup');
const { parseReviewName } = require('./pr/review-item');
const { guarded } = require('./pr/progress');
const { shellQuote } = require('./show');

const USAGE = 'usage: jac done <review-key> --note "…" (--approved | --changes)';

// Open Review items linked to `item` with config.links.review. A linked issue
// the snapshot knows is judged by the snapshot (fresher than the link's copy).
function openLinkedReviews(item, snapshot, config) {
  return item.links.filter((l) => {
    if (l.type !== config.links.review) return false;
    const known = snapshot && snapshot.byKey[l.key];
    return known ? known.open && known.kind === 'review' : l.statusCategory !== 'done' && kindOf({ summary: l.summary }, config) === 'review';
  });
}

// Rule 3: a Dev item does not close while someone is still reviewing it.
function assertNoOpenReview(item, snapshot, ctx) {
  if (item.kind !== 'dev' || ctx.flags.force) return;
  const open = openLinkedReviews(item, snapshot, ctx.config);
  if (open.length === 0) return;
  throw new RefusalError(`open review ${open.map((l) => l.key).join(', ')} on this item`, {
    override: 'force',
    hint: `the reviewer closes it with jac done ${open[0].key} --approved or --changes`,
  });
}

// The Dev item a Review is for: its `Work item:` line, else its review link.
async function findDevItem(ctx, review) {
  const key = review.meta.workItem || (review.links.find((l) => l.type === ctx.config.links.review) || {}).key;
  return key ? findIssue(ctx, key) : null;
}

// { repo, number } of the Review's PR: its `PR:` line, else the number in its
// summary (default repo), else the Dev item's `PR:` line.
function prOf(ctx, review, dev) {
  if (review.meta.pr) return review.meta.pr;
  const parsed = parseReviewName(review.summary);
  if (parsed && ctx.config.github.defaultRepo) return { repo: ctx.config.github.defaultRepo, number: parsed.number };
  return (dev && dev.meta.pr) || null;
}

// 'open' | 'merged' | 'closed'. Anything GitHub cannot answer counts as open,
// the safe reading (the Dev item still gets the verdict), and is said out loud.
async function prState(ctx, pr) {
  if (!pr) {
    ctx.out('no PR found on this Review: treating it as open');
    return 'open';
  }
  if (!(await ctx.gh.available())) {
    ctx.out(`GitHub unavailable (${ctx.gh.unavailableReason}): treating PR #${pr.number} as open`);
    return 'open';
  }
  try {
    const view = await ctx.gh.viewPr(pr.repo, pr.number);
    const state = String(view.state || '').toLowerCase();
    if (view.mergedAt || state === 'merged') return 'merged';
    return state === 'closed' ? 'closed' : 'open';
  } catch (err) {
    ctx.out(`could not read PR #${pr.number} (${err.message}): treating it as open`);
    return 'open';
  }
}

// `approve`, falling back to `close` when approve is not set or not offered.
async function resolveApprove(ctx, key) {
  const approve = await resolveAction(ctx.jira, key, 'item', 'approve', ctx.config);
  if (approve.transition) return approve;
  const close = await resolveAction(ctx.jira, key, 'item', 'close', ctx.config);
  return close.transition ? close : approve;
}

const required = (resolved) => {
  if (!resolved.transition) throw new JacError(resolved.error);
  return resolved.transition;
};

// One write of a planned sequence: what it records once done, and how a person
// finishes it by hand if the sequence stops before it.
const commentStep = (ctx, key, text) => ({
  label: `commented on ${key}`,
  todo: `jac comment ${key} --text ${shellQuote(text)}`,
  run: () => ctx.jira.addComment(key, text),
});
function transitionStep(ctx, key, transition) {
  const to = (transition.to && transition.to.name) || transition.name;
  return {
    label: `${key} → ${to}`,
    todo: `move ${key} to ${to} in Jira (transition "${transition.name}")`,
    run: () => ctx.jira.doTransition(key, transition.id),
  };
}

// Runs the steps in order; on a mid-sequence failure prints what was written
// and the steps still to do (see ./pr/progress.js).
async function runSteps(ctx, steps) {
  let next = 0;
  await guarded(ctx, () => steps.slice(next).map((s) => s.todo), async (progress) => {
    for (; next < steps.length; next += 1) await progress.step(steps[next].label, steps[next].run);
  });
  afterWrite(ctx);
}

// `@alias ` for the Review's `Asked by` person when they are in config.people
// (the comment then mentions them, which notifies), else ''.
function askerMention(ctx, review) {
  const name = review.meta.askedBy && review.meta.askedBy.name;
  if (!name) return '';
  const hit = Object.entries(ctx.config.people || {}).find(([, p]) => String(p.name || '').toLowerCase() === name.toLowerCase());
  return hit ? `@${hit[0]} ` : '';
}

// A Review with no Dev item: sync-prs files one under the focus when the PR
// names only the focus key. The verdict goes on the focus as a comment that
// @mentions the asker, then the Review closes (approve, falling back to close).
async function closeFocusReview(ctx, review, { approved, note, prText }) {
  if (!review.parentKey) {
    throw new JacError(`cannot find the Dev item or focus for ${review.key}`, { hint: 'add a "Work item: <key>" line to its description, or link it to the Dev item' });
  }
  const reviewDone = required(approved
    ? await resolveApprove(ctx, review.key)
    : await resolveAction(ctx.jira, review.key, 'item', 'close', ctx.config));
  const me = myName(ctx);
  const verdict = approved
    ? `Approved by ${me}: ${note} — merge when checks are green. (${review.key})`
    : `Changes requested by ${me}: ${note} (${review.key})`;
  await runSteps(ctx, [
    commentStep(ctx, review.parentKey, `${askerMention(ctx, review)}${verdict}`),
    transitionStep(ctx, review.key, reviewDone),
  ]);
  ctx.out(approved ? `approved ${review.key} (${prText})` : `changes requested on ${review.parentKey}; closed ${review.key}`);
  ctx.out(`notified: ${(review.meta.askedBy && review.meta.askedBy.name) || `watchers of ${review.parentKey}`}`);
  await notifyUnblocked(ctx, review);
  return 0;
}

async function closeReview(ctx, review, flags) {
  const approved = Boolean(flags.approved);
  const changes = Boolean(flags.changes);
  const verdictError = () => new JacError('a Review item closes with exactly one of --approved or --changes', { hint: USAGE });
  if (approved && changes) throw verdictError();
  const note = String(flags.note).trim();

  const dev = await findDevItem(ctx, review);
  const pr = prOf(ctx, review, dev);
  const state = await prState(ctx, pr);
  const prText = pr ? `PR #${pr.number}` : 'the PR';
  // Only an open PR needs a verdict; a merged or closed one just closes.
  if (state === 'open' && !approved && !changes) throw verdictError();

  // A merged or closed PR: nothing to hand back, the Review just closes.
  if (state !== 'open') {
    const close = required(await resolveAction(ctx.jira, review.key, 'item', 'close', ctx.config));
    await runSteps(ctx, [commentStep(ctx, review.key, note), transitionStep(ctx, review.key, close)]);
    ctx.out(`closed ${review.key}: ${prText} is ${state}`);
    await notifyUnblocked(ctx, review);
    return 0;
  }

  if (!dev) return closeFocusReview(ctx, review, { approved, note, prText });
  // Pre-flight every transition before the first write.
  const devBack = changes ? required(await resolveAction(ctx.jira, dev.key, 'item', 'request-changes', ctx.config)) : null;
  const reviewDone = required(changes
    ? await resolveAction(ctx.jira, review.key, 'item', 'close', ctx.config)
    : await resolveApprove(ctx, review.key));

  const me = myName(ctx);
  if (approved) {
    await runSteps(ctx, [
      commentStep(ctx, dev.key, `Approved by ${me}: ${note} — merge when checks are green. (${review.key})`),
      transitionStep(ctx, review.key, reviewDone),
    ]);
    ctx.out(`approved ${review.key} (${prText})`);
  } else {
    await runSteps(ctx, [
      commentStep(ctx, dev.key, `Changes requested by ${me}: ${note} (${review.key})`),
      transitionStep(ctx, dev.key, devBack),
      transitionStep(ctx, review.key, reviewDone),
    ]);
    ctx.out(`changes requested on ${dev.key}; closed ${review.key}`);
  }
  // The owner watches the Dev item, so Jira emails them the comment.
  const owner = dev.assignee ? personLabel(dev.assignee, ctx.config) : (review.meta.askedBy && review.meta.askedBy.name) || 'nobody (the Dev item is unassigned)';
  ctx.out(`notified: ${owner}`);
  await notifyUnblocked(ctx, review);
  return 0;
}

module.exports = { closeReview, openLinkedReviews, assertNoOpenReview };
