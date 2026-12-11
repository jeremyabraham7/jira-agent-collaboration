'use strict';
// jac start <key>: begin work on an item (actions.work.start) or a step
// (actions.step.start), and take it when nobody has it.
//
// - The issue is read like done reads it (fresh board, in scope unless
//   --allow-outside). An Epic is refused: jac never moves an Epic.
// - When to move, from the stage model (lib/model/stage.js): a closed issue
//   (Done category) is refused; an issue already in the start status, or in a
//   stage past it (in-review, verifying, done), is left alone with exit 0 and
//   nothing written, not even the assignee. Anything else (backlog, or another
//   developing status such as a parked one) moves to the start status.
// - Unassigned: assigned to the caller after the move. Someone else's issue
//   keeps its assignee; the output says who has it.
// - Two writes go through runSteps, so a failed assign after the move prints
//   `written:` and the `to finish:` line.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { isTopLevel } = require('../guards');
const { personLabel } = require('../model/people');
const { myName } = require('./lookup');
const { preflight, runSteps } = require('./steps');
const { loadIssue, printReread, transitionStep } = require('./done');
const { shellQuote } = require('./show');

const USAGE = 'usage: jac start <key>';
// Stages after the start stage: an issue there has been started already.
const PAST_START = new Set(['in-review', 'verifying', 'done']);

const targetName = (transition) => (transition.to && transition.to.name) || transition.name;
const isMe = (ctx, account) => Boolean(account && account.accountId === ctx.me.accountId);

// Who has the issue, said only when it is not the caller.
function ownerLine(ctx, issue) {
  if (!issue.assignee) return `it is unassigned: jac assign ${shellQuote(issue.key)} --to me`;
  if (isMe(ctx, issue.assignee)) return null;
  return `${issue.key} is assigned to ${personLabel(issue.assignee, ctx.config)}`;
}

function alreadyStarted(ctx, issue, line) {
  ctx.out(line);
  const owner = ownerLine(ctx, issue);
  if (owner) ctx.out(owner);
  return 0;
}

async function run(args, deps) {
  const key = args.positionals[0];
  if (!key) throw new JacError(USAGE);
  const ctx = await createContext(deps, args.flags);
  const { issue } = await loadIssue(ctx, key);
  if (isTopLevel(issue, ctx.config)) {
    throw new JacError(`${issue.key} is an Epic (a focus): jac never moves an Epic`, {
      hint: 'start one of its items; a person or a Jira Automation rule moves the Epic',
    });
  }
  if (!issue.open) {
    throw new JacError(`${issue.key} is closed (${issue.status || issue.resolution || 'Done'}); start is for open work`, {
      hint: 'reopen it in Jira first if the work starts again',
    });
  }
  const level = issue.isSubtask ? 'step' : 'work';
  const target = ctx.config.actions && ctx.config.actions[level] && ctx.config.actions[level].start;
  if (target && String(issue.statusId) === String(target)) {
    return alreadyStarted(ctx, issue, `${issue.key} is already started (${issue.status})`);
  }
  if (PAST_START.has(issue.stage)) {
    return alreadyStarted(ctx, issue, `${issue.key} is already past start (${issue.status}, stage ${issue.stage})`);
  }

  const [resolved] = await preflight(ctx, [{ key: issue.key, level, action: 'start' }]);
  await printReread(ctx, [issue.key, issue.focusKey || issue.parentKey]);

  const to = targetName(resolved.transition);
  const steps = [transitionStep(ctx, resolved, { describe: `${issue.key} → ${to}` })];
  const take = !issue.assignee;
  if (take) {
    steps.push({
      describe: `assigned ${issue.key} to ${myName(ctx)}`,
      todo: `jac assign ${shellQuote(issue.key)} --to me`,
      run: () => ctx.jira.assign(issue.key, ctx.me.accountId),
    });
  }
  await runSteps(ctx, steps);
  ctx.out(`started ${issue.key} (${to})`);
  if (take) ctx.out(`assigned ${issue.key} to ${myName(ctx)} (it was unassigned)`);
  else if (!isMe(ctx, issue.assignee)) ctx.out(`${issue.key} stays assigned to ${personLabel(issue.assignee, ctx.config)}`);
  return 0;
}

module.exports = { run };
