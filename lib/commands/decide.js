'use strict';
// jac decide <key> --by <person> --answer "…" [--wont-do]: answer and close a
// decision. The decision is recorded as Jira records it (spec section 3,
// "Decided"): the Done status category plus a resolution (resolutions.done, or
// resolutions.wontDo with --wont-do), and one `Decided by <name>: <answer>`
// comment in the same transition request. Nothing is written to the
// description. An already closed decision prints "already decided" and exits 0.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { resolvePerson } = require('../model/people');
const { notifyUnblockedOnBoard } = require('../deps');
const { requireFlag } = require('./lookup');
const { runSteps } = require('./steps');
const { shellQuote } = require('./show');
const { planClose, closeByWayOf, flagText, keptFlags } = require('./close-path');
const { loadIssue, printReread, suggestEpic, transitionStep, resolutionName } = require('./done');

const USAGE = 'usage: jac decide <key> --by <person> --answer "…" [--wont-do]';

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
  if (!issue.open) {
    ctx.out(`${issue.key} already decided${issue.resolution ? ` (${issue.resolution})` : ''}`);
    return 0;
  }
  const decider = resolvePerson(by, ctx.config, ctx.me);
  // A decision whose workflow offers no close from here goes round through
  // review (close-path.js); the Decided comment rides only on the close.
  const plan = await planClose(ctx, issue, { key: issue.key, level: issue.isSubtask ? 'step' : 'work', action: 'close', wontDo }, {
    canGoRound: !issue.isSubtask,
  });
  await printReread(ctx, [issue.key, issue.focusKey || issue.parentKey]);

  const comment = `Decided by ${decider.name}: ${answer}`;
  let resolution = null;
  let via = [];
  if (plan.close) {
    await runSteps(ctx, [transitionStep(ctx, plan.close, { describe: `decided ${issue.key}`, comment })]);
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
