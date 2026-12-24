'use strict';
// The one home for multi-write sequences (pre-flight rulings 3 and 18):
// resolve every transition before the first write, then run the writes in
// order and, when one fails partway, say exactly what was written and what is
// left. add, attach, release, block, link, done, decide, drift --fix and
// sync-reviews --apply all go through here.

const { JacError, RefusalError } = require('../errors');
const { afterWrite } = require('../guards');
const { resolveAction, explainRefusal, targetName } = require('../model/stage');
const { shellQuote } = require('../shell');

// Printed after `written:` when the failed write timed out (rest.js marks it
// outcomeUnknown): it may have been applied, so "not written" would be a guess.
const OUTCOME_UNKNOWN = 'outcome unknown: the next write timed out and may or may not have been applied; check the issue in Jira before running the to-finish lines';
const unknownOutcome = (err) => Boolean(err && err.outcomeUnknown);

function createProgress() {
  const written = [];
  return {
    written,
    // Runs one write; once it succeeds, `label` (or label(result)) is recorded.
    async step(label, fn) {
      const result = await fn();
      written.push(typeof label === 'function' ? label(result) : label);
      return result;
    },
  };
}

// Runs fn(progress). When it fails after at least one write, prints
// `written: …` and one `to finish: …` line per finishLines() entry, then
// throws a JacError (exit 1). A failure before any write rethrows as is.
async function guarded(ctx, finishLines, fn) {
  const progress = createProgress();
  try {
    return await fn(progress);
  } catch (err) {
    if (progress.written.length === 0) throw err;
    ctx.invalidate();
    ctx.out(`written: ${progress.written.join('; ')}`);
    if (unknownOutcome(err)) ctx.out(OUTCOME_UNKNOWN);
    for (const line of finishLines(progress)) ctx.out(`to finish: ${line}`);
    throw new JacError(`stopped partway: ${err && err.message ? err.message : String(err)}`);
  }
}

// Runs a command's writes in order; each step is { run() -> what it wrote, todo }.
// When one fails, prints what was written (`nothing` when none) and one
// `to finish:` line per step not done, then stops (exit 1). A RefusalError
// when nothing has been written (the stale-copy guard refusing the first
// write) is rethrown as is, printing nothing (exit 3, with its override). Every check that
// can fail belongs before the first step. (add, attach, release and block use
// this; `written` may already hold what the command wrote before.) A `todo`
// may be a function, read at failure time; identical lines print once (several
// steps that one re-run finishes share its line).
async function finishSteps(ctx, written, steps) {
  for (let i = 0; i < steps.length; i += 1) {
    try {
      written.push(await steps[i].run());
    } catch (err) {
      // A refusal before anything was written (the stale-copy guard refuses a
      // command's first write) stays a refusal: exit 3, with its override.
      if (err instanceof RefusalError && written.length === 0) throw err;
      ctx.out(`written: ${written.join('; ') || (unknownOutcome(err) ? 'nothing confirmed' : 'nothing')}`);
      if (unknownOutcome(err)) ctx.out(OUTCOME_UNKNOWN);
      const left = steps.slice(i).map((step) => (typeof step.todo === 'function' ? step.todo() : step.todo));
      for (const line of [...new Set(left)]) ctx.out(`to finish: ${line}`);
      throw new JacError(`stopped partway: ${err && err.message ? err.message : String(err)}`);
    }
  }
}

// Resolves every wanted transition ({ key, level, action, wontDo }) with
// resolveAction, before anything is written. Returns the wants in order, each
// with its { transition, fields }. When any cannot be resolved, throws one
// JacError naming every one (nothing has been written).
async function preflight(ctx, wants) {
  const { resolved, errors } = await resolveAll(ctx, wants);
  if (errors.length) throw preflightError(errors);
  return resolved;
}

// preflight without the throw: { resolved, errors } (close-path.js adds its
// own close to the same refusal).
async function resolveAll(ctx, wants) {
  const resolved = [];
  const errors = [];
  for (const want of wants) {
    const { transition, fields, error } = await resolveAction(ctx.jira, want.key, want.level, want.action, ctx.config, { wontDo: Boolean(want.wontDo) });
    if (error) errors.push(error);
    else resolved.push({ ...want, transition, fields });
  }
  return { resolved, errors };
}

// The one error for transitions that cannot be resolved (resolveAction's
// messages), with the hints every command gives.
function preflightError(errors, { hint = null } = {}) {
  // An action missing from the config (resolveAction: `actions.<level>.<action>
  // is not set`) is filled in by workflow discover; say so whatever the command.
  const unset = errors.some((e) => /^actions\.\S+ is not set /.test(e));
  const hints = [
    errors.length > 1 ? 'nothing was written; each of these must be possible first' : null,
    unset ? 'run jac workflow discover --write to fill in the actions (or set the status id in .jira-agent.json by hand)' : null,
    hint,
  ].filter(Boolean);
  return new JacError(errors.join('; '), { hint: hints.join('; ') || null });
}

// The `jac comment` that posts `text` on `key`, every value quoted for a shell.
const commentCommand = (key, text) => `jac comment ${shellQuote(key)} --text ${shellQuote(text)}`;

// The by-hand line for a transition that was not made.
const moveTodo = (key, transition) => `move ${key} to ${targetName(transition)} in Jira (transition "${transition.name}")`;

// A move and the comment that goes with it, as steps for runSteps or
// finishSteps: the transition first, then the comment, posted the way
// `jac comment` posts one (POST /issue/{key}/comment). Every command that
// moves an issue with a comment builds its writes here.
//
// The comment is never sent in the transition's `update.comment`: Jira Cloud
// performs a transition that has no screen, answers success and creates no
// comment. Two requests, in this order, so a comment such as `Decided by …`
// or `please review …` never sits on an issue that did not move. When the
// move lands and the comment fails, the comment's to-finish line is the
// shell-quoted `jac comment`. `resolved` is { key, transition, fields };
// `describe` is the move's written entry, `said` the comment's (default
// `commented on <key>`). `todo` replaces the move's by-hand line, and
// `pending` the comment's while it has not been tried, or when it timed out
// (a command whose re-run checks for it and posts it once). Without a comment it is the move alone.
function transitionSteps(ctx, resolved, {
  describe, comment = null, said, todo, pending,
} = {}) {
  const { key, transition, fields } = resolved;
  const move = {
    describe,
    todo: todo === undefined ? moveTodo(key, transition) : todo,
    refusal: { key, transition },
    run: async () => {
      await ctx.jira.doTransition(key, transition.id, { fields });
      return describe;
    },
  };
  if (comment === null || comment === undefined || String(comment).trim() === '') return [move];
  const told = said || `commented on ${key}`;
  // Not tried: `pending` when given. Tried and failed: the `jac comment`,
  // except after a timeout when `pending` is given (a re-run that checks
  // before posting, where `jac comment` could post it twice).
  let tried = false;
  let failure = null;
  const post = {
    describe: told,
    comment,
    command: commentCommand(key, comment),
    todo: () => {
      if (pending === undefined) return commentCommand(key, comment);
      return tried && !unknownOutcome(failure) ? commentCommand(key, comment) : pending;
    },
    run: async () => {
      tried = true;
      try {
        await ctx.jira.addComment(key, comment);
      } catch (err) {
        failure = err;
        throw err;
      }
      return told;
    },
  };
  return [move, post];
}

// Runs the steps in order. A step is { describe, run, todo?, refusal? }:
// `describe` is what it wrote (the `written:` entry) and, unless `todo` (a
// line, a list of lines, or a function returning either, read at failure
// time) says otherwise, what is left to do by hand.
// `refusal: { key, transition }` marks a transition: a Jira refusal of the
// first write is reported by explainRefusal ("Nothing else was written.").
// A failure after a write prints `written:` and the `to finish:` lines and
// throws `stopped partway: …` (guarded clears the cache then; afterWrite does
// after a complete run).
async function runSteps(ctx, steps) {
  let next = 0;
  const todos = (step) => [].concat(step.todo === undefined ? step.describe : typeof step.todo === 'function' ? step.todo() : step.todo);
  try {
    await guarded(ctx, () => steps.slice(next).flatMap(todos), async (progress) => {
      for (; next < steps.length; next += 1) await progress.step(steps[next].describe, steps[next].run);
    });
  } catch (err) {
    const first = next === 0 ? steps[0] : null;
    throw first && first.refusal ? explainRefusal(err, first.refusal) : err;
  }
  afterWrite(ctx);
}

module.exports = {
  createProgress, guarded, finishSteps, preflight, resolveAll, preflightError, runSteps, OUTCOME_UNKNOWN, unknownOutcome,
  transitionSteps, commentCommand, moveTodo,
};
