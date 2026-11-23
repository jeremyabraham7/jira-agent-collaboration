'use strict';
// jac sync-status [--dry-run]: derive each focus's stage from its items and
// move the focus when the board column disagrees. Moves only into developing
// (actions.focus.start) or testing (actions.focus['submit-review']); never out
// of done and never into done: closing a focus is a person's call.

const { createContext } = require('../cli/context');
const { afterWrite } = require('../guards');
const { prKeys } = require('../github');
const { resolveAction } = require('../model/workflow');

const TESTING_NAME = /review|test|verify|acceptance|qa|sign-off/i;
const ACTION_FOR = { developing: 'start', testing: 'submit-review' };

// An open PR: the `state` field is absent on `pr list --state open` rows.
const isOpenPr = (pr) => !pr.mergedAt && (!pr.state || String(pr.state).toUpperCase() === 'OPEN');

// The open PRs that name the focus or one of its items.
function prsForFocus(focus, prs, projectKey) {
  const keys = new Set([focus.key, ...focus.items.map((i) => i.key)]);
  return prs.filter((pr) => isOpenPr(pr) && prKeys(pr, projectKey).some((k) => keys.has(k)));
}

// 'developing' | 'testing' | null (no opinion). An open assigned Dev item means
// developing; so does an open PR, except that a PR alone never pulls a focus
// out of testing. Testing needs at least one Dev item, every one of them done,
// and an open Review item or an open item whose name reads like a check.
// Done focuses are not derived: nothing moves out of done.
function deriveStage(focus, prsOfFocus = []) {
  if (focus.stage === 'done') return null;
  const devs = focus.items.filter((i) => i.kind === 'dev');
  if (devs.some((i) => i.open && i.assignee)) return 'developing';
  if (prsOfFocus.length > 0) return focus.stage === 'testing' ? 'testing' : 'developing';
  if (devs.length > 0 && devs.every((i) => !i.open)
    && focus.items.some((i) => i.open && (i.kind === 'review' || (i.kind !== 'dev' && TESTING_NAME.test(i.name))))) {
    return 'testing';
  }
  return null;
}

// Open PRs of the configured repos; [] with a note when GitHub is unreachable
// (stages are then derived from items alone).
async function openPrsOrNone(ctx) {
  const repos = ctx.config.github.repos || [];
  if (repos.length === 0) return [];
  if (!(await ctx.gh.available())) {
    ctx.warn(`GitHub unavailable (${ctx.gh.unavailableReason}): stages derived without PRs`);
    return [];
  }
  const all = [];
  try {
    for (const repo of repos) all.push(...await ctx.gh.listOpenPrs(repo));
  } catch (err) {
    ctx.warn(`GitHub error (${err.message}): stages derived without PRs`);
    return [];
  }
  return all;
}

async function move(ctx, focus, target) {
  const action = ACTION_FOR[target];
  if (!ctx.config.actions.focus[action]) {
    ctx.out(`${focus.key}: skipped moving to ${target}: actions.focus.${action} is not set in .jira-agent.json`);
    return;
  }
  const { transition, error } = await resolveAction(ctx.jira, focus.key, 'focus', action, ctx.config);
  if (!transition) {
    ctx.out(`${focus.key}: cannot move to ${target}: ${error}`);
    return;
  }
  await ctx.jira.doTransition(focus.key, transition.id);
  afterWrite(ctx);
  ctx.out(`${focus.key}: ${focus.status || focus.stage} → ${(transition.to && transition.to.name) || target}${ctx.dryRun ? ' (dry run)' : ''}`);
}

async function run(args, deps) {
  const ctx = await createContext(deps, args.flags);
  const snapshot = await ctx.snapshot();
  const prs = await openPrsOrNone(ctx);
  let changed = 0;
  for (const initiative of snapshot.initiatives) {
    for (const focus of initiative.focuses) {
      const target = deriveStage(focus, prsForFocus(focus, prs, ctx.config.project.key));
      if (!target || target === focus.stage) continue;
      changed += 1;
      await move(ctx, focus, target);
    }
  }
  if (changed === 0) ctx.out('All focuses match their items.');
  return 0;
}

module.exports = { run, deriveStage, prsForFocus, isOpenPr };
