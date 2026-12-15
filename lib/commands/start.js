'use strict';
// jac start <key> [--resume]: begin work on an item (actions.work.start) or a step
// (actions.step.start), and take it when nobody has it.
//
// - The issue is read like done reads it (fresh board, in scope unless
//   --allow-outside). An Epic is refused: jac never moves an Epic.
// - When to move, from the stage model (lib/model/stage.js): a closed issue
//   (Done category) is refused; an issue already in the start status, or in a
//   stage past it (in-review, verifying, done), is left alone with exit 0 and
//   nothing written, not even the assignee. Anything else (backlog, or another
//   developing status such as a parked one) moves to the start status. A
//   step whose item is closed is refused (reopen the item first).
// - Unassigned: assigned to the caller after the move. Someone else's issue
//   keeps its assignee; the output says who has it.
// - Two writes go through runSteps, so a failed assign after the move prints
//   `written:` and the `to finish:` line.
// - --resume: a work item in the in-review stage moves back to the start
//   status (actions.work.start), with no comment, so its owner can go on after
//   one of its requests merged (an item with several requests). Assignee and
//   scope as above. Refused, writing nothing, on a step and on an item in any
//   other stage (closed issues and Epics as above); an item already in the
//   start status is "already started". Open requests naming the item, when
//   the code host can be read, are a warning, never a refusal; a code host
//   that cannot be read only says so. Without --resume, an item in review is
//   still "already past start" (exit 0, nothing written), with the --resume
//   command named.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { isTopLevel } = require('../guards');
const { personLabel } = require('../model/people');
const { myName } = require('./lookup');
const { preflight, runSteps } = require('./steps');
const { loadIssue, printReread, transitionStep } = require('./done');
const { shellQuote, unavailableText } = require('./show');
const { loadChangeRequests, crForItem } = require('./crs');

const USAGE = 'usage: jac start <key> [--resume]';
const RESUME_IS = '--resume moves a work item back from review';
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

// Open change requests naming the item, said as one warning before the move.
// Never a refusal: an unreadable code host is said, and the move goes on.
async function warnOpenRequests(ctx, issue) {
  const host = ctx.codeHost;
  const noun = (host.noun && host.noun.long) || 'change request';
  const loaded = await loadChangeRequests(ctx);
  if (loaded.unavailable && !loaded.list.length) {
    ctx.warn(`could not check for open ${noun}s naming ${issue.key} (${unavailableText(host, loaded.unavailable)}); resuming anyway`);
    return;
  }
  // Some projects read, some not: say which could not be checked.
  if (loaded.unavailable) ctx.warn(`could not check every project for open ${noun}s naming ${issue.key} (${loaded.unavailable}); resuming anyway`);
  const open = crForItem(loaded.list, issue.key);
  if (!open.length) return;
  let home = null;
  try { home = await ctx.codeProject(); } catch { home = null; }
  const names = open.map((cr) => host.nameOf(cr.project, cr.id, home)).join(', ');
  ctx.warn(`${issue.key} has ${open.length} open ${noun}${open.length === 1 ? '' : 's'} naming it (${names}); resuming anyway`);
}

async function run(args, deps) {
  const key = args.positionals[0];
  if (!key || args.positionals.length > 1) throw new JacError(USAGE);
  const resume = args.flags.resume !== undefined;
  if (resume && args.flags.resume !== true) throw new JacError('--resume takes no value', { hint: USAGE });
  const ctx = await createContext(deps, args.flags);
  const { board, issue } = await loadIssue(ctx, key);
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
  // A step of a closed item is not work to start: the item would have to
  // reopen first. Refused before any transition is read, so nothing is sent.
  const parent = issue.isSubtask && issue.parentKey ? board.byKey[issue.parentKey] : null;
  if (parent && !parent.open) {
    throw new JacError(`${issue.key} is a step of ${parent.key}, which is closed; reopen ${parent.key} first`);
  }
  if (resume && issue.isSubtask) throw new JacError(`${issue.key} is a step: ${RESUME_IS}`, { hint: `jac start ${shellQuote(issue.key)} starts a step` });
  const level = issue.isSubtask ? 'step' : 'work';
  const target = ctx.config.actions && ctx.config.actions[level] && ctx.config.actions[level].start;
  if (target && String(issue.statusId) === String(target)) {
    return alreadyStarted(ctx, issue, `${issue.key} is already started (${issue.status})`);
  }
  if (resume && issue.stage !== 'in-review') {
    const hint = PAST_START.has(issue.stage) ? 'only an item in review moves back with --resume' : `to start it: jac start ${shellQuote(issue.key)}`;
    throw new JacError(`${issue.key} is ${issue.status} (stage ${issue.stage}): ${RESUME_IS}`, { hint });
  }
  if (!resume && PAST_START.has(issue.stage)) {
    alreadyStarted(ctx, issue, `${issue.key} is already past start (${issue.status}, stage ${issue.stage})`);
    if (issue.stage === 'in-review' && level === 'work') {
      ctx.out(`to continue work on it after an earlier request merged: jac start ${shellQuote(issue.key)} --resume`);
    }
    return 0;
  }

  const [resolved] = await preflight(ctx, [{ key: issue.key, level, action: 'start' }]).catch((err) => {
    // No transition from here to the start status: say where it is stuck.
    if (!(err instanceof JacError) || !/is not available on /.test(err.message)) throw err;
    throw new JacError(err.message, {
      hint: `the workflow has no transition from ${issue.status} to the start status; move ${issue.key} in Jira, or check actions.${level}.start in .jira-agent.json`,
    });
  });
  if (resume) await warnOpenRequests(ctx, issue);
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
  ctx.out(`${resume ? 'resumed' : 'started'} ${issue.key} (${to})`);
  if (take) ctx.out(`assigned ${issue.key} to ${myName(ctx)} (it was unassigned)`);
  else if (!isMe(ctx, issue.assignee)) ctx.out(`${issue.key} stays assigned to ${personLabel(issue.assignee, ctx.config)}`);
  return 0;
}

module.exports = { run };
