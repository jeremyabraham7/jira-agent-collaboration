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
const { preflight, runSteps } = require('./steps');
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
  const [close] = await preflight(ctx, [{ key: issue.key, level: issue.isSubtask ? 'step' : 'work', action: 'close', wontDo }]);
  await printReread(ctx, [issue.key, issue.focusKey || issue.parentKey]);

  const comment = `Decided by ${decider.name}: ${answer}`;
  await runSteps(ctx, [transitionStep(ctx, close, { describe: `decided ${issue.key}`, comment })]);
  const resolution = resolutionName(close);
  ctx.out(`decided ${issue.key}${resolution ? ` (${resolution})` : ''}`);
  await notifyUnblockedOnBoard(ctx, issue);
  suggestEpic(ctx, board, issue);
  return 0;
}

module.exports = { run };
