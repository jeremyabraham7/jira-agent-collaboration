'use strict';
// Closing a need (done) or a decision (decide) when the workflow offers no
// close from where it is. Many workflows reach Done only from In Review, and a
// need or decision has no pull/merge request, so it never gets there by itself.
//
// - When `close` is available, nothing here runs: the caller closes as
//   always (the close, then its comment: no extra read).
// - Only "not available from here" goes round. An unset action, a resolution
//   jac cannot send, a refusal by Jira, and a close that a workflow condition
//   hides from the caller (read with includeUnavailableTransitions, marked
//   isAvailable false) fail as before. Before the first write jac also
//   refuses when the resolution the close would send (resolutions.done, or
//   resolutions.wontDo for --wont-do) is not configured, and when an open,
//   non-draft pull/merge request names the issue (it goes to review by
//   hand-off: `jac link … --hand-to`). An unreadable code host is one warning.
// - The way round uses the configured actions only: after each status, close,
//   then actions.work.submit-review, then actions.work.start, each at most
//   once. A move to the current status, or to a status already passed
//   through, is never taken, and neither is start once the issue is in review
//   or verifying. So To Do -> In Progress -> In Review -> Done works, and the
//   way round never goes backwards or loops.
// - Jira lists only the transitions out of the current status, so the later
//   moves cannot be resolved before the first write. That is a deliberate
//   exception to "resolve everything before the first write" (steps.js): the
//   first move is resolved before any write (no path: refused, nothing
//   written); after each move the status is read back from Jira and the
//   transitions read again, and a later move can still be refused partway.
// - A stop after a write prints `written:` (the steps `--force` closed
//   included) and the status read from Jira. A failed write adds `to finish:`
//   with the same command, which carries on from wherever the issue is. A dead
//   end (no configured move leads on) prints no re-run: the issue must be
//   moved to the close status in Jira, then the note or answer posted. An
//   issue someone else closed meanwhile (or a close that timed out but went
//   through) is reported closed, exit 0, with the `jac comment` to post the
//   note or answer when it is missing (unpostedText; done and decide say the
//   same of an issue they find already closed).
// - The resolution rides only on the final close, and the note or `Decided by
//   …` comment is posted after it (steps.transitionSteps: two writes, the move
//   first), so nothing says "decided" before it is closed. When the close
//   lands and the comment fails: `written:`, and `to finish:` is the `jac
//   comment` that posts it, exit 1. No hand-off
//   comment, no reassignment. The caller pings unblocked issues and suggests
//   the Epic once, after the close.
// - A dry run shows the first move only (and the steps `--force` closes) and
//   says the rest depend on the workflow (nothing moved, so the next
//   transitions cannot be read).
// - Work items never go round: passing one through review without a review
//   would mislead. They are refused with a hint (workItemHint).
// Jira automations or notifications on entering review can fire on the brief
// pass; a direct transition to Done in the workflow avoids the extra moves.

const { JacError } = require('../errors');
const { afterWrite } = require('../guards');
const { resolveAction, explainRefusal, targetName, stageOf } = require('../model/stage');
const {
  preflightError, OUTCOME_UNKNOWN, unknownOutcome, transitionSteps, finishSteps, commentCommand,
} = require('./steps');
const { shellQuote } = require('./show');
const { loadChangeRequests, crForItem } = require('./crs');

// Tried after `close`, in this order, from each status.
const PATH_ACTIONS = ['submit-review', 'start'];
// Stages `start` is never taken from on the way round (it would go back).
const NO_START_FROM = new Set(['in-review', 'verifying']);

const closeTarget = (config) => config.actions && config.actions.work && config.actions.work.close;
const closeStatusName = (config) => {
  const id = closeTarget(config);
  return (id && config.statuses && config.statuses[String(id)] && config.statuses[String(id)].name) || 'the close status';
};

// The issue's status as Jira has it now: { id, name, category, stage, resolution }.
async function readStatus(ctx, key) {
  const f = ((await ctx.jira.getIssue(key, { fields: ['status', 'resolution'] })) || {}).fields || {};
  const status = f.status || {};
  const category = status.statusCategory && status.statusCategory.key;
  return {
    id: String(status.id), name: status.name, category,
    stage: stageOf({ statusId: status.id, statusCategory: status.statusCategory }, ctx.config),
    resolution: (f.resolution && f.resolution.name) || null,
  };
}

// True when a transition to the close status exists but fails a workflow
// condition for the caller (Jira's includeUnavailableTransitions).
async function closeHidden(ctx, key) {
  const target = closeTarget(ctx.config);
  const all = await ctx.jira.getTransitions(key, { includeUnavailable: true });
  return all.some((t) => t && t.isAvailable === false && t.to && String(t.to.id) === String(target));
}

// The first configured path action allowed from `here` and available now:
// { action, transition } or null. Never to `here` itself or a status in
// `visited`, never an action in `used`, never start from review or verifying.
async function nextMove(ctx, key, here, visited, used) {
  for (const action of PATH_ACTIONS) {
    const target = ctx.config.actions && ctx.config.actions.work && ctx.config.actions.work[action];
    if (!target || used.has(action)) continue;
    if (String(target) === String(here.id) || visited.has(String(target))) continue;
    if (action === 'start' && NO_START_FROM.has(here.stage)) continue;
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

// An open, non-draft change request naming the issue stops the way round: it
// goes to review by hand-off. An unreadable code host is one warning.
async function refuseOpenRequest(ctx, issue) {
  const loaded = await loadChangeRequests(ctx);
  const noun = (ctx.codeHost && ctx.codeHost.noun && ctx.codeHost.noun.long) || 'change request';
  if (loaded.unavailable) ctx.warn(`could not check for open ${noun}s naming ${issue.key}: ${loaded.unavailable}`);
  const open = crForItem(loaded.list, issue.key).filter((cr) => !cr.draft);
  if (!open.length) return;
  const here = await ctx.codeProject();
  const names = open.map((cr) => {
    try {
      return ctx.codeHost.nameOf(cr.project, cr.id, here);
    } catch {
      return `${cr.project}#${cr.id}`;
    }
  });
  throw new JacError(`${issue.key} is named by the open ${names.join(', ')}: it goes to review by hand-off, not by jac moving it there`, {
    hint: `hand it to review: jac link ${shellQuote(issue.key)} --hand-to <person>; once it is in review, the close is direct`,
  });
}

// Before any write. `wantClose` is the close the caller would preflight
// ({ key, level, action: 'close', wontDo }). Returns { close } (resolved as
// preflight would: the caller closes as always) or { first, here } (the
// first move of a way round, from status `here`). Throws as preflight would
// for every other failure; a work item gets workItemHint; `canGoRound` false
// keeps today's error. `errors` are earlier preflight failures (done's open
// steps): one refusal names them all.
async function planClose(ctx, issue, wantClose, { canGoRound, isWorkItem = false, errors = [] }) {
  const wontDo = Boolean(wantClose.wontDo);
  const r = await resolveAction(ctx.jira, issue.key, wantClose.level, 'close', ctx.config, { wontDo });
  if (!r.error) {
    if (errors.length) throw preflightError(errors);
    return { close: { ...wantClose, transition: r.transition, fields: r.fields } };
  }
  const all = [...errors, r.error];
  const workHint = r.unavailable && isWorkItem ? workItemHint(issue, ctx.config) : null;
  if (!r.unavailable || errors.length || isWorkItem || !canGoRound) throw preflightError(all, { hint: workHint });
  if (await closeHidden(ctx, issue.key)) {
    throw preflightError(all, { hint: `a workflow condition keeps the move to ${closeStatusName(ctx.config)} from you here; ask whoever the condition allows, or a Jira admin` });
  }
  const which = wontDo ? 'wontDo' : 'done';
  if (!(ctx.config.resolutions && ctx.config.resolutions[which])) {
    throw new JacError(`resolutions.${which} is not set in .jira-agent.json; jac does not go round to a close it may not be able to resolve (${r.error})`, {
      hint: 'run jac workflow discover --write to fill in the resolutions (or set them in .jira-agent.json by hand)',
    });
  }
  const here = { id: String(issue.statusId), name: issue.status, stage: issue.stage };
  const first = await nextMove(ctx, issue.key, here, new Set([here.id]), new Set());
  if (!first) {
    throw new JacError(`"close" is not available on ${issue.key} from ${issue.status} (available: ${r.available}), and no configured move leads on`, {
      hint: noPathHint(ctx.config, issue.status),
    });
  }
  await refuseOpenRequest(ctx, issue);
  return { first, here };
}

// '' when the caller has a comment on `key` reading exactly as `comment`
// would; else `; the <post> was not posted: jac comment …`. jac never posts it
// on a closed issue by itself: the person decides.
async function unpostedText(ctx, key, comment, post) {
  const text = ctx.jira.commentText(comment);
  const posted = (await ctx.jira.listComments(key)).some((c) => c.authorId === ctx.me.accountId && c.text === text);
  return posted ? '' : `; the ${post} was not posted: ${commentCommand(key, comment)}`;
}

// Found closed (by someone else, or by a close whose answer timed out): one
// line, and the `jac comment` to post `comment` when it is not on the issue.
async function closedMeanwhile(ctx, issue, status, { comment, already, post }) {
  const missing = comment ? await unpostedText(ctx, issue.key, comment, post) : '';
  ctx.out(`${already(status.resolution)}${missing}`);
  return { already: true };
}

// A write failed after others went through: where the issue is now (read
// from Jira), what was written, and the command that finishes the job.
async function stopped(ctx, issue, err, { written, current, comment, rerun, already, post }) {
  ctx.invalidate();
  let now = null;
  try {
    now = await readStatus(ctx, issue.key);
  } catch {
    now = null;
  }
  if (now && now.category === 'done') return closedMeanwhile(ctx, issue, now, { comment, already, post });
  ctx.out(`written: ${written.join('; ')}`);
  if (unknownOutcome(err)) ctx.out(OUTCOME_UNKNOWN);
  if (now) ctx.out(`${issue.key} is now ${now.name}`);
  ctx.out(`to finish: ${rerun}`);
  const explained = explainRefusal(err, current || {}, { written: true });
  throw new JacError(`stopped partway: ${explained && explained.message ? explained.message : String(err)}`);
}

// Runs `before` (done --force's step closes: { describe, run, refusal }), then
// the way round from plan.first to the close. `comment` and the resolution go
// on the close only; `rerun` is the command that finishes a failed run;
// `already(resolution)` is the line for an issue found closed; `post` names
// what `comment` is ('note' or 'answer'). Returns { via, close } (the
// statuses passed through, as Jira named them, and the resolved close),
// { already: true } when it was found closed, or null after a dry run.
async function closeByWayOf(ctx, issue, plan, {
  before = [], wontDo = false, comment = null, describeClose, rerun, already, post,
}) {
  const { key } = issue;
  if (ctx.dryRun) {
    for (const step of before) await step.run();
    await ctx.jira.doTransition(key, plan.first.transition.id, {});
    ctx.out(`${key} cannot close from ${issue.status}: first to ${targetName(plan.first.transition)}; the moves after that depend on the workflow (read again after each move)`);
    return null;
  }
  const written = [];
  const via = [];
  const used = new Set();
  const visited = new Set([String(plan.here.id)]);
  let current = null;
  let close = null;
  let stop = null;
  let posting = null;
  try {
    for (const step of before) {
      current = step.refusal;
      await step.run();
      written.push(step.describe);
    }
    let move = plan.first;
    for (;;) {
      current = { key, transition: move.transition };
      await ctx.jira.doTransition(key, move.transition.id, {});
      written.push(`${key} → ${targetName(move.transition)}`);
      used.add(move.action);
      const here = await readStatus(ctx, key);
      if (here.category === 'done') { stop = { closed: here }; break; }
      visited.add(here.id);
      via.push(here.name);
      const r = await resolveAction(ctx.jira, key, 'work', 'close', ctx.config, { wontDo });
      if (!r.error) { close = { key, level: 'work', action: 'close', transition: r.transition, fields: r.fields }; break; }
      if (!r.unavailable) throw new JacError(r.error);
      move = (await closeHidden(ctx, key)) ? null : await nextMove(ctx, key, here, visited, used);
      if (!move) { stop = { deadEnd: here }; break; }
    }
    if (close) {
      // The close, then its comment as a separate write after this block: a
      // failed comment is not a stop partway on the path (the issue is closed).
      const [move, after] = transitionSteps(ctx, close, { describe: describeClose, comment });
      current = { key, transition: close.transition };
      await move.run();
      written.push(describeClose);
      posting = after || null;
    }
  } catch (err) {
    if (!written.length) throw explainRefusal(err, current || {});
    return stopped(ctx, issue, err, { written, current, comment, rerun, already, post });
  }
  ctx.invalidate();
  if (stop && stop.closed) return closedMeanwhile(ctx, issue, stop.closed, { comment, already, post });
  if (stop && stop.deadEnd) {
    ctx.out(`written: ${written.join('; ')}`);
    const then = comment ? `, then post the ${post}: ${commentCommand(key, comment)}` : '';
    const name = closeStatusName(ctx.config);
    ctx.out(`${key} is now ${stop.deadEnd.name}: no configured move leads on to ${name}; move it to ${name} in Jira${then}`);
    throw new JacError(`stopped: ${key} cannot reach ${name} from ${stop.deadEnd.name} with the configured moves`);
  }
  // A failed comment prints `written:` (the moves and the close) and the
  // `jac comment` to post it, then stops (exit 1).
  if (posting) await finishSteps(ctx, written, [posting]);
  afterWrite(ctx);
  return { via, close };
}

// `--x value` for a re-run line, the value shell-quoted.
const flagText = (name, value) => (value === undefined || value === null || value === false ? ''
  : value === true ? ` --${name}` : ` --${name} ${shellQuote(value)}`);

// The flags a re-run keeps from the first run (--force, --allow-stale, --allow-outside).
const keptFlags = (flags, names) => names.map((n) => flagText(n, flags[n])).join('');

module.exports = {
  planClose, closeByWayOf, workItemHint, flagText, keptFlags, unpostedText, PATH_ACTIONS,
};
