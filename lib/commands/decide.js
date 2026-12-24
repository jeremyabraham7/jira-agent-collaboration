'use strict';
// jac decide <key> --by <person> --answer "…" [--wont-do]: answer and close a
// decision. The decision is recorded as Jira records it (spec section 3,
// "Decided"): the Done status category plus a resolution (resolutions.done, or
// resolutions.wontDo with --wont-do), and one `Decided by <name>: <answer>`
// comment, posted after the transition (steps.transitionSteps: two writes, the
// close first). Nothing is written to the description. An already closed
// decision prints "already decided" and exits 0; when no `Decided by`
// comment is on it (a close whose comment failed), the line says so with the
// `jac comment` that posts it, and when one with another answer is, who
// decided per that comment and that this answer was not recorded.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { resolvePerson } = require('../model/people');
const { notifyUnblockedOnBoard } = require('../deps');
const { requireFlag } = require('./lookup');
const { runSteps, transitionSteps } = require('./steps');
const { shellQuote } = require('./show');
const {
  planClose, closeByWayOf, flagText, keptFlags, unpostedText,
} = require('./close-path');
const { loadIssue, printReread, suggestEpic, resolutionName } = require('./done');

const USAGE = 'usage: jac decide <key> --by <person> --answer "…" [--wont-do]';

// What an already closed decision's line adds: nothing when this `Decided
// by` comment is on it (from anyone); `by <name>, per its Decided by comment;
// this answer was not recorded` when another `Decided by` comment is (the
// latest one names who); else the `jac comment` that posts this one (a close
// whose comment failed, re-run). jac never posts on a closed decision.
async function decidedAlready(ctx, key, comment) {
  const text = ctx.jira.commentText(comment);
  const decided = (await ctx.jira.listComments(key)).filter((c) => /^Decided by .+?: /.test(String(c.text || '')));
  if (decided.some((c) => c.text === text)) return '';
  if (!decided.length) return unpostedText(ctx, key, comment, 'answer');
  const who = /^Decided by (.+?): /.exec(decided[decided.length - 1].text)[1];
  return ` by ${who}, per its Decided by comment; this answer was not recorded`;
}

async function run(args, deps) {
  const key = args.positionals[0];
  if (!key) throw new JacError(USAGE);
  const by = requireFlag(args.flags, 'by', USAGE);
  const answer = requireFlag(args.flags, 'answer', USAGE);
  const wontDo = Boolean(args.flags['wont-do']);
  const ctx = await createContext(deps, args.flags);
  const { board, issue } = await loadIssue(ctx, key);
  if (issue.kind !== 'decision') {
    throw new JacError(`${issue.key} is not a decision (kind: ${issue.kind}); decide is only for decisions`, { hint: 'use done for other items' });
  }
  const decider = resolvePerson(by, ctx.config, ctx.me);
  const comment = `Decided by ${decider.name}: ${answer}`;
  if (!issue.open) {
    ctx.out(`${issue.key} already decided${issue.resolution ? ` (${issue.resolution})` : ''}${await decidedAlready(ctx, issue.key, comment)}`);
    return 0;
  }
  // A decision whose workflow offers no close from here goes round through
  // review (close-path.js); the Decided comment is posted only after the close.
  const plan = await planClose(ctx, issue, { key: issue.key, level: issue.isSubtask ? 'step' : 'work', action: 'close', wontDo }, {
    canGoRound: !issue.isSubtask,
  });
  await printReread(ctx, [issue.key, issue.focusKey || issue.parentKey]);

  let resolution = null;
  let via = [];
  if (plan.close) {
    await runSteps(ctx, transitionSteps(ctx, plan.close, { describe: `decided ${issue.key}`, comment }));
    resolution = resolutionName(plan.close);
  } else {
    const rerun = `jac decide ${shellQuote(issue.key)}${flagText('by', by)}${flagText('answer', answer)}${flagText('wont-do', wontDo)}`
      + keptFlags(ctx.flags, ['allow-stale', 'allow-outside']);
    const done = await closeByWayOf(ctx, issue, plan, {
      wontDo,
      comment,
      describeClose: `decided ${issue.key}`,
      rerun,
      post: 'answer',
      already: (res) => `${issue.key} already decided${res ? ` (${res})` : ''}`,
    });
    if (!done || done.already) return 0;
    via = done.via;
    resolution = resolutionName(done.close);
  }
  const notes = [resolution, via.length ? `by way of ${via.join(', ')}` : null].filter(Boolean).join('; ');
  ctx.out(`decided ${issue.key}${notes ? ` (${notes})` : ''}`);
  await notifyUnblockedOnBoard(ctx, issue);
  suggestEpic(ctx, board, issue);
  return 0;
}

module.exports = { run };
