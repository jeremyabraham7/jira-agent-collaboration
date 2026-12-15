'use strict';
// Closing a need (done) or a decision (decide) when the workflow offers no
// close from where it is. Many workflows reach Done only from In Review, and a
// need or decision has no pull/merge request, so it never gets there by itself.
//
// - When `close` is available, nothing here runs: the caller closes in one
//   request as always.
// - When it is not available from the current status ("not available", and
//   only that: an unset action, a resolution jac cannot send, a refusal by
//   Jira fail as before), jac moves through the configured actions: after each
//   status it tries close, then actions.work.submit-review, then
//   actions.work.start, never one action twice. So To Do -> In Progress -> In
//   Review -> Done works. No other transition is ever guessed.
// - Jira lists only the transitions out of the current status, so the later
//   moves cannot be resolved before the first write. That is a deliberate
//   exception to "resolve everything before the first write" (steps.js): the
//   first move is resolved before any write (no path: refused, nothing
//   written), and transitions are read again after each move. A run that stops
//   partway prints `written:` and `to finish:` (the same command, which picks
//   up from wherever the issue is).
// - The note or `Decided by …` comment and the resolution ride only on the
//   final close, so nothing says "decided" before it is closed. No hand-off
//   comment, no reassignment. The caller pings unblocked issues and suggests
//   the Epic once, after the close.
// - A dry run shows the first move only and says the rest depend on the
//   workflow (nothing moved, so the next transitions cannot be read).
// - Work items never go round: passing one through review without a review
//   would mislead. They are refused with a hint (workItemHint).
// Jira automations or notifications on entering review can fire on the brief
// pass; a direct transition to Done in the workflow avoids the extra moves.

const { JacError } = require('../errors');
const { afterWrite } = require('../guards');
const { resolveAction, explainRefusal, targetName } = require('../model/stage');
const { guarded, preflightError } = require('./steps');
const { shellQuote } = require('./show');

// Tried after `close`, in this order, from each status.
const PATH_ACTIONS = ['submit-review', 'start'];

const closeStatusName = (config) => {
  const id = config.actions && config.actions.work && config.actions.work.close;
  return (id && config.statuses && config.statuses[String(id)] && config.statuses[String(id)].name) || 'the close status';
};

// The first configured path action (not yet used) available on `key` now:
// { action, transition } or null.
async function nextMove(ctx, key, used) {
  for (const action of PATH_ACTIONS) {
    const target = ctx.config.actions && ctx.config.actions.work && ctx.config.actions.work[action];
    if (used.has(action) || !target) continue;
    const r = await resolveAction(ctx.jira, key, 'work', action, ctx.config);
    if (!r.error) return { action, transition: r.transition };
  }
  return null;
}

const noPathHint = (config, status) => `add a transition from ${status} to ${closeStatusName(config)} in the Jira workflow, or check that`
  + ' actions.work.submit-review and actions.work.start name statuses on the way there; else move it in Jira';

// The work item refusal's hint (done on an item that cannot close from here).
const workItemHint = (issue, config) => `the workflow has no transition from ${issue.status} to ${closeStatusName(config)};`
  + ` hand it to review with jac link ${shellQuote(issue.key)} --hand-to <person>, or move it in Jira`;

// Before any write. `wantClose` is the close the caller would preflight
// ({ key, level, action: 'close', wontDo }). Returns { close } (resolved as
// preflight would: the caller closes as always) or { first } (the first move
// of a path). Throws as preflight would for every other failure; a work item
// gets workItemHint; `canGoRound` false keeps today's error.
// `errors` are earlier preflight failures (done's open steps): one refusal
// names them all, as preflight does.
async function planClose(ctx, issue, wantClose, { canGoRound, isWorkItem = false, errors = [] }) {
  const r = await resolveAction(ctx.jira, issue.key, wantClose.level, 'close', ctx.config, { wontDo: Boolean(wantClose.wontDo) });
  if (!r.error) {
    if (errors.length) throw preflightError(errors);
    return { close: { ...wantClose, transition: r.transition, fields: r.fields } };
  }
  const all = [...errors, r.error];
  if (!r.unavailable || errors.length) throw preflightError(all, { hint: r.unavailable && isWorkItem ? workItemHint(issue, ctx.config) : null });
  if (isWorkItem) throw preflightError(all, { hint: workItemHint(issue, ctx.config) });
  if (!canGoRound) throw preflightError(all);
  const first = await nextMove(ctx, issue.key, new Set());
  if (!first) {
    throw new JacError(`"close" is not available on ${issue.key} from ${issue.status} (available: ${r.available}), and no configured move leads on`, {
      hint: noPathHint(ctx.config, issue.status),
    });
  }
  return { first };
}

// Runs the path from plan.first to the close. `comment` and the resolution go
// on the close only; `rerun` is the command that finishes a partial run.
// Returns { via, close }: the status names passed through (for `by way of
// …`) and the resolved close; null after a dry run (first move shown only).
async function closeByWayOf(ctx, issue, plan, { wontDo = false, comment = null, describeClose, rerun }) {
  const { key } = issue;
  let move = plan.first;
  if (ctx.dryRun) {
    await ctx.jira.doTransition(key, move.transition.id, {});
    ctx.out(`${key} cannot close from ${issue.status}: first to ${targetName(move.transition)}; the moves after that depend on the workflow (read again after each move)`);
    return null;
  }
  const via = [];
  const used = new Set();
  let wrote = false;
  let close = null;
  try {
    await guarded(ctx, () => [rerun], async (progress) => {
      for (;;) {
        const to = targetName(move.transition);
        await progress.step(`${key} → ${to}`, () => ctx.jira.doTransition(key, move.transition.id, {}));
        wrote = true;
        used.add(move.action);
        via.push(to);
        const r = await resolveAction(ctx.jira, key, 'work', 'close', ctx.config, { wontDo });
        if (!r.error) { close = { key, level: 'work', action: 'close', transition: r.transition, fields: r.fields }; break; }
        if (!r.unavailable) throw new JacError(r.error);
        move = await nextMove(ctx, key, used);
        if (!move) throw new JacError(`"close" is not available on ${key} from ${to} (available: ${r.available}), and no configured move leads on; ${noPathHint(ctx.config, to)}`);
      }
      await progress.step(describeClose, () => ctx.jira.doTransition(key, close.transition.id, { fields: close.fields, commentMd: comment }));
    });
  } catch (err) {
    throw wrote ? err : explainRefusal(err, { key, transition: plan.first.transition });
  }
  afterWrite(ctx);
  return { via, close };
}

// `--x value` for a re-run line, the value shell-quoted.
const flagText = (name, value) => (value === undefined || value === null || value === false ? ''
  : value === true ? ` --${name}` : ` --${name} ${shellQuote(value)}`);

module.exports = { planClose, closeByWayOf, workItemHint, flagText, PATH_ACTIONS };
