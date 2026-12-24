'use strict';
// jac done <key> [--note "…"] [--changes "<what>"] [--force]: close a work
// item, need or step on the Epic board (spec sections 4 and 5).
//
// - Idempotent: an issue already in the Done category prints "already closed"
//   (and any open step) and writes nothing.
// - A work item with an open step is refused unless --force, which closes the
//   open steps first. Every transition (steps and item) is resolved before the
//   first write, so an unavailable one leaves Jira untouched.
// - The close is one transition request carrying the resolution (when its
//   screen has the field); the note is a comment posted after it
//   (steps.transitionSteps: Jira drops a comment sent on a transition with no
//   screen). When the close lands and the comment fails, `to finish:` is the
//   `jac comment` that posts the note.
// - An issue found already closed with --note (or a Verify step with --note
//   or --changes) is checked for that comment from the caller: when it is
//   missing, the line says so and prints the `jac comment` (never posted
//   automatically on a closed issue).
// - A Verify step hands back: it closes and one comment on its item mentions
//   the item's owner (`Verified by <me>.`); with --changes the item moves back
//   with request-changes and the comment is `Changes requested by <me>: <what>`,
//   posted after the move.
// - With verify.mode "status" there is no Verify step: the item itself sits in
//   the verifying stage (link set it there with fields.reviewer). `done <item>
//   --changes "<what>"` moves it back with request-changes, then posts the same
//   comment; plain `done <item>` closes it as usual.
// - Code review hands back the same way: `done <item> --changes "<what>"` on an
//   item in the in-review stage moves it with request-changes, then posts the
//   comment `Changes requested by <me> on PR #41: <what>` (the PR named when the
//   item has exactly one open change request jac can read). The
//   item is not closed or reassigned; its open Verify steps are left alone. A
//   caller who holds an open Verify step on the item is refused and pointed at
//   `done <step> --changes`, so their step closes with the hand-back.
// - Decisions close with decide; Epics are never moved (people or a Jira
//   Automation rule do that), and closing an Epic's last open item says so.

const { createContext } = require('../cli/context');
const { JacError, RefusalError } = require('../errors');
const { isTopLevel } = require('../guards');
const { personLabel } = require('../model/people');
const { rereadLines } = require('../reread');
const { addressee, notifyUnblockedOnBoard } = require('../deps');
const { assertInScope } = require('../scope');
const { findBoardIssue, myName } = require('./lookup');
const {
  preflight, resolveAll, runSteps, transitionSteps, commentCommand,
} = require('./steps');
const { shellQuote } = require('./show');
const { loadChangeRequests, crForItem } = require('./crs');
const { handBackByHandText } = require('./review-comments');
const { targetName } = require('../model/stage');
const {
  planClose, closeByWayOf, flagText, keptFlags, unpostedText,
} = require('./close-path');

const USAGE = 'usage: jac done <key> [--note "…"] [--changes "<what>"] [--force]';

// A text flag that may be left out; `--x` with no value is an error.
function optionalText(flags, name, what) {
  const value = flags[name];
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim() === '') throw new JacError(`--${name} needs the text of ${what}`, { hint: USAGE });
  return value.trim();
}

// A comment alone, as a runSteps step.
const commentStep = (ctx, key, text) => ({
  describe: `commented on ${key}`, todo: commentCommand(key, text), run: () => ctx.jira.addComment(key, text),
});

// The resolution a resolved close sends, by name from its screen; null when
// none is sent (Jira sets it) or the screen does not list it.
function resolutionName(resolved) {
  const sent = resolved.fields && resolved.fields.resolution;
  const screen = resolved.transition.fields && resolved.transition.fields.resolution;
  if (!sent || !screen) return null;
  const hit = (screen.allowedValues || []).find((v) => String(v.id) === String(sent.id));
  return hit ? hit.name : null;
}

// Comments by others on `keys` since the caller's last read, before any write.
async function printReread(ctx, keys) {
  for (const line of await rereadLines(ctx, keys)) ctx.out(line);
}

// After an item closes: when no other item of its Epic is open, say the Epic
// may be ready to move. jac never moves it. `board` is the one read before the
// close (the closed item is still open there, so it is skipped by key).
function suggestEpic(ctx, board, item) {
  const focus = item.focusKey ? board.byKey[item.focusKey] : null;
  if (!focus || !focus.open || !Array.isArray(focus.items)) return;
  if (focus.items.some((other) => other.key !== item.key && other.open)) return;
  ctx.out(`${focus.key} has no open items left: move the Epic when it is finished (jac never moves an Epic)`);
}

// The board read fresh (a close must not act on a stale cache: another tool
// or person may have closed the issue or its steps), then the issue, which
// must be in scope (lib/scope.js) unless --allow-outside. Every command that
// names its target through loadIssue (done, decide, block, unblock, link) is
// refused here, before any write.
async function loadIssue(ctx, key) {
  const board = await ctx.board({ fresh: true });
  const issue = await findBoardIssue(ctx, key);
  await assertInScope(ctx, issue);
  return { board, issue };
}

// An issue found closed. A note (or a Verify step's hand-back, which goes on
// its item) that is not on the issue from the caller, word for word, is said
// with the `jac comment` that posts it: a close whose comment failed, re-run.
async function alreadyClosed(ctx, issue, { note, changes }) {
  const missing = await alreadyClosedComment(ctx, issue, { note, changes });
  ctx.out(`${issue.key} is already closed${issue.resolution ? ` (${issue.resolution})` : ''}${missing}`);
  for (const step of (issue.steps || []).filter((s) => s.open)) {
    ctx.out(`  open step: ${step.key} ${step.summary} — ${personLabel(step.assignee, ctx.config)}`);
  }
  return 0;
}

// A Verify step's re-run checks its item for the hand-back (`Verified by
// <me>.` with no flags). When --changes was given and the item still sits
// where the move back would take it from (that move failed), the move comes
// first in the line: a `Changes requested` comment is never suggested on an
// item that was not moved back.
async function alreadyClosedComment(ctx, issue, { note, changes }) {
  if (issue.kind !== 'verify') return note ? unpostedText(ctx, issue.key, note, 'note') : '';
  if (!issue.parentKey) return '';
  const item = await findBoardIssue(ctx, issue.parentKey);
  const text = verifyText(ctx, item, { note, changes });
  const backTo = requestChangesTarget(ctx.config);
  if (changes && item.open && !(backTo && String(item.statusId) === String(backTo))) {
    const to = (backTo && ctx.config.statuses && (ctx.config.statuses[String(backTo)] || {}).name) || 'the request-changes status';
    const missing = await unpostedText(ctx, item.key, text, 'hand-back');
    return missing
      ? `; ${item.key} was not moved back and the hand-back was not posted: move ${item.key} to ${to} in Jira, then ${commentCommand(item.key, text)}`
      : `; ${item.key} was not moved back: move it to ${to} in Jira`;
  }
  return unpostedText(ctx, item.key, text, 'hand-back');
}

const requestChangesTarget = (config) => config.actions && config.actions.work && config.actions.work['request-changes'];

// The hand-back comment a Verify step's close posts on its item.
function verifyText(ctx, item, { note, changes }) {
  const me = myName(ctx);
  const said = changes ? `Changes requested by ${me}: ${changes}` : `Verified by ${me}.`;
  return `${addressee(item.assignee, ctx.config)}${said}${note ? ` ${note}` : ''}`;
}

// A Verify step: close it, then hand back to the item's owner in one comment
// (or, with --changes, in the item's request-changes transition).
async function closeVerify(ctx, step, { note, changes }) {
  if (!step.parentKey) throw new JacError(`cannot find the item ${step.key} verifies (it has no parent)`);
  const item = await findBoardIssue(ctx, step.parentKey);
  // The hand-back writes to the item, which need not be in scope just because
  // the step is: a Verify step jac created carries scope.label (rule b) even
  // under another team's item. Checked before any preflight or write.
  await assertInScope(ctx, item);
  // A Verify step filed while the item was still being worked on (link --for
  // verify does not move it) leaves the item where request-changes would put
  // it: then the hand-back is the comment alone.
  const backTo = requestChangesTarget(ctx.config);
  const moveBack = Boolean(changes) && !(backTo && String(item.statusId) === String(backTo));
  const wants = [{ key: step.key, level: 'step', action: 'close' }];
  if (moveBack) wants.push({ key: item.key, level: 'work', action: 'request-changes' });
  const [close, back] = await preflight(ctx, wants);
  await printReread(ctx, [step.key, item.key, item.focusKey]);

  const text = verifyText(ctx, item, { note, changes });
  const closeStep = transitionSteps(ctx, close, { describe: `closed ${step.key}` });
  const handBack = moveBack
    ? transitionSteps(ctx, back, { describe: `${item.key} → ${targetName(back.transition)}`, comment: text })
    : [commentStep(ctx, item.key, text)];
  await runSteps(ctx, [...closeStep, ...handBack]);
  ctx.out(changes ? `changes requested on ${item.key} (closed ${step.key})` : `verified ${item.key} (closed ${step.key})`);
  await notifyUnblockedOnBoard(ctx, step);
  return 0;
}

// The one open change request naming `item`, by the name the hand-off comment
// uses (`PR #41`), or null: none, several, or the code host could not be read
// (loadChangeRequests never throws; a hand-back is not held up by the code host).
async function namedChange(ctx, item) {
  const loaded = await loadChangeRequests(ctx);
  const open = crForItem(loaded.list, item.key);
  if (open.length !== 1) return null;
  const [cr] = open;
  try {
    return ctx.codeHost.nameOf(cr.project, cr.id, await ctx.codeProject());
  } catch {
    return null;
  }
}

// An item under review (stage in-review) or, with verify.mode "status", in
// the verifying stage goes back to its owner with request-changes, then the
// hand-back comment is posted. An item already where
// request-changes would put it gets the comment alone (as closeVerify does).
// In review, the comment names the item's one open change request.
async function changesOnItem(ctx, item, { note, changes }) {
  const backTo = ctx.config.actions && ctx.config.actions.work && ctx.config.actions.work['request-changes'];
  const moveBack = !(backTo && String(item.statusId) === String(backTo));
  const [back] = moveBack ? await preflight(ctx, [{ key: item.key, level: 'work', action: 'request-changes' }]) : [null];
  const on = item.stage === 'in-review' ? await namedChange(ctx, item) : null;
  await printReread(ctx, [item.key, item.focusKey]);
  const text = handBackByHandText(addressee(item.assignee, ctx.config), myName(ctx), { on, changes, note });
  const steps = moveBack
    ? transitionSteps(ctx, back, { describe: `${item.key} → ${targetName(back.transition)}`, comment: text })
    : [commentStep(ctx, item.key, text)];
  await runSteps(ctx, steps);
  ctx.out(`changes requested on ${item.key}`);
  return 0;
}

// The refusal for --changes on anything it cannot hand back.
function changesRefusal(issue, statusMode) {
  const what = `an item under review${statusMode ? ' or verifying' : ''}, or closes a Verify step with changes requested`;
  if (issue.isSubtask) return new JacError(`${issue.key} is a step: --changes hands back ${what}`, { hint: USAGE });
  const hint = issue.stage === 'verifying' && !statusMode
    ? `in verify.mode "subtask" the Verify step hands back: jac done <Verify step> --changes ${shellQuote('<what>')}`
    : USAGE;
  return new JacError(`${issue.key} is ${issue.status} (stage ${issue.stage}): --changes hands back ${what}`, { hint });
}

// The same refusal for an item that already sits in the request-changes
// status, as after a hand-back whose move landed and whose comment failed:
// the item's comments are read once, and when the caller's hand-back text is
// missing the hint gives the `jac comment` that posts it.
async function changesRefusalFor(ctx, issue, statusMode, { changes, note }) {
  const refusal = changesRefusal(issue, statusMode);
  const backTo = requestChangesTarget(ctx.config);
  if (issue.isSubtask || !backTo || String(issue.statusId) !== String(backTo)) return refusal;
  const on = await namedChange(ctx, issue);
  const owner = addressee(issue.assignee, ctx.config);
  const texts = [...new Set([on, null].map((o) => handBackByHandText(owner, myName(ctx), { on: o, changes, note })))];
  const said = new Set(texts.map((t) => ctx.jira.commentText(t)));
  const mine = (await ctx.jira.listComments(issue.key)).some((c) => c.authorId === ctx.me.accountId && said.has(c.text));
  if (mine) return refusal;
  refusal.hint = `${refusal.hint}; if you handed it back and the comment failed, the hand-back was not posted: ${commentCommand(issue.key, texts[0])}`;
  return refusal;
}

// A work item, need, plain step or other issue: close its open steps (only
// with --force) and then the issue itself, the note posted after its close.
async function closeIssue(ctx, board, issue, { note }) {
  const openSteps = (issue.steps || []).filter((s) => s.open);
  if (openSteps.length && !ctx.flags.force) {
    throw new RefusalError(`${issue.key} has open steps: ${openSteps.map((s) => `${s.key} (${s.summary})`).join(', ')}`, {
      override: 'force',
      hint: `close them first (jac done ${shellQuote(openSteps[0].key)}); --force closes them with the item`,
    });
  }
  const steps = await resolveAll(ctx, openSteps.map((s) => ({ key: s.key, level: 'step', action: 'close' })));
  // The issue's own close; a need whose workflow offers no close from here
  // goes round through review (close-path.js), a work item is refused with a hint.
  const plan = await planClose(ctx, issue, { key: issue.key, level: issue.isSubtask ? 'step' : 'work', action: 'close' }, {
    canGoRound: !issue.isSubtask && issue.kind === 'need',
    isWorkItem: !issue.isSubtask && issue.kind === 'work',
    errors: steps.errors,
  });
  await printReread(ctx, [issue.key, issue.focusKey || issue.parentKey]);

  const closeSteps = steps.resolved.flatMap((r) => transitionSteps(ctx, r, { describe: `closed step ${r.key}` }));
  let via = [];
  if (plan.close) {
    await runSteps(ctx, [...closeSteps, ...transitionSteps(ctx, plan.close, { describe: `closed ${issue.key}`, comment: note })]);
  } else {
    // The steps --force closes run first, in the same written record.
    const rerun = `jac done ${shellQuote(issue.key)}${flagText('note', note)}${keptFlags(ctx.flags, ['force', 'allow-stale', 'allow-outside'])}`;
    const done = await closeByWayOf(ctx, issue, plan, {
      before: closeSteps,
      comment: note,
      describeClose: `closed ${issue.key}`,
      rerun,
      post: 'note',
      already: (resolution) => `${issue.key} is already closed${resolution ? ` (${resolution})` : ''}`,
    });
    if (!done || done.already) return 0;
    via = done.via;
  }
  for (const s of openSteps) ctx.out(`closed step ${s.key}`);
  ctx.out(`done ${issue.key}${via.length ? ` (by way of ${via.join(', ')})` : ''}`);
  await notifyUnblockedOnBoard(ctx, issue);
  suggestEpic(ctx, board, issue);
  return 0;
}

async function run(args, deps) {
  const key = args.positionals[0];
  if (!key) throw new JacError(USAGE);
  const note = optionalText(args.flags, 'note', 'the closing note');
  const changes = optionalText(args.flags, 'changes', 'what to change');
  const ctx = await createContext(deps, args.flags);
  const { board, issue } = await loadIssue(ctx, key);
  if (isTopLevel(issue, ctx.config)) {
    throw new JacError(`${issue.key} is an Epic (a focus): jac never moves an Epic`, {
      hint: 'close its items; a person or a Jira Automation rule moves the Epic',
    });
  }
  if (issue.kind === 'decision') {
    throw new JacError(`${issue.key} is a decision: use decide`, { hint: `jac decide ${shellQuote(issue.key)} --by <person> --answer "…"` });
  }
  // --changes hands back: a Verify step, an item under review (stage
  // in-review, from a status config.statuses maps there) or, in verify.mode
  // "status", an item in the verifying stage.
  const statusMode = Boolean(ctx.config.verify && ctx.config.verify.mode === 'status');
  const handBack = !issue.isSubtask && (issue.stage === 'in-review' || (statusMode && issue.stage === 'verifying'));
  if (changes && issue.kind !== 'verify' && !handBack) throw await changesRefusalFor(ctx, issue, statusMode, { changes, note });
  // A verifier sends the item back through their own Verify step, which then
  // closes: handing back the item itself would leave the step open.
  const myStep = changes && handBack && (issue.steps || [])
    .find((s) => s.kind === 'verify' && s.open && s.assignee && s.assignee.accountId === ctx.me.accountId);
  if (myStep) {
    throw new JacError(`${issue.key} has your open Verify step ${myStep.key}: hand back through it`, {
      hint: `jac done ${shellQuote(myStep.key)} --changes "…"`,
    });
  }
  if (!issue.open) return alreadyClosed(ctx, issue, { note, changes });
  if (issue.kind === 'verify') return closeVerify(ctx, issue, { note, changes });
  if (changes) return changesOnItem(ctx, issue, { note, changes });
  return closeIssue(ctx, board, issue, { note });
}

module.exports = { run, loadIssue, printReread, suggestEpic, resolutionName };
