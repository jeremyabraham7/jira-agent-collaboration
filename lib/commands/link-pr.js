'use strict';
// jac link-pr <focus> --pr <n> [--item <dev-key>] …: record a pull request on
// a focus and its Dev item, optionally handing it to a reviewer. Every form
// ends with the re-read (others' comments since the caller's last word).
//
// --hand-to keeps the Dev item with its owner (moved to review) and gives the
// reviewer a linked sibling Review item; see ./pr/review-item.js.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { afterWrite } = require('../guards');
const { resolveAction } = require('../model/workflow');
const { resolvePerson, personLabel } = require('../model/people');
const { initiativeForBranch, resolveFocus } = require('../model/initiative');
const { rereadLines, readThroughFrom } = require('../reread');
const { findIssue, requireFlag, myName } = require('./lookup');
const { PURPOSE, PURPOSES, reviewItemName, parseReviewName, fileReview } = require('./pr/review-item');
const { guarded } = require('./pr/progress');

const USAGE = 'usage: jac link-pr <focus> --pr <n> [--repo owner/name] [--item <dev-key>] [--note "…"]'
  + ' [--hand-to <person> [--for review|ux-check|verify|merge] [--env X] | --self-review --note "…" | --reviewed pr-review|superpowers --note "…"]';
const MODES = ['hand-to', 'self-review', 'reviewed'];
const REVIEWED = ['pr-review', 'superpowers'];
const DRAFT_NOTICE = 'draft PR — asks usually start when it is marked ready';

// `[PR #n](url)`: the ADF layer would otherwise link a bare "PR #n" to the
// default repo, which is wrong for --repo and doubles the URL we print.
const prRef = (pr) => `[PR #${pr.number}](${pr.url})`;
const given = (flags, name) => flags[name] !== undefined && flags[name] !== false;
const stringFlag = (flags, name) => (typeof flags[name] === 'string' && flags[name].trim() ? flags[name].trim() : null);

// Validates the flags before anything is read from Jira or GitHub.
function parseOptions(args) {
  const { flags } = args;
  const token = args.positionals[0];
  if (!token) throw new JacError(USAGE);
  const number = String(flags.pr === undefined ? '' : flags.pr).trim();
  if (!/^\d+$/.test(number)) throw new JacError('--pr needs a pull request number', { hint: USAGE });
  const modes = MODES.filter((m) => given(flags, m));
  if (modes.length > 1) throw new JacError('use only one of --hand-to, --self-review, --reviewed', { hint: USAGE });
  const opts = { token, number: Number(number), mode: modes[0] || 'link', itemKey: stringFlag(flags, 'item'), note: stringFlag(flags, 'note') };
  if (opts.mode === 'hand-to') {
    opts.handTo = requireFlag(flags, 'hand-to', USAGE);
    if (!opts.itemKey) throw new JacError('--hand-to needs --item <dev-key>: the Dev item the PR belongs to', { hint: USAGE });
    opts.purpose = given(flags, 'for') ? String(flags.for).trim() : 'review';
    if (!PURPOSES.includes(opts.purpose)) throw new JacError(`--for must be one of ${PURPOSES.join(', ')}`, { hint: USAGE });
    opts.env = stringFlag(flags, 'env');
  }
  if (opts.mode === 'reviewed') {
    opts.reviewedWith = stringFlag(flags, 'reviewed');
    if (!REVIEWED.includes(opts.reviewedWith)) throw new JacError(`--reviewed must be ${REVIEWED.join(' or ')}`, { hint: USAGE });
  }
  if (opts.mode === 'self-review' || opts.mode === 'reviewed') opts.note = requireFlag(flags, 'note', USAGE);
  return opts;
}

async function commentAll(ctx, keys, text) {
  for (const key of keys) await ctx.jira.addComment(key, text);
  afterWrite(ctx);
}

// Hand-off: pre-flight the Dev item's transition, then comment, transition and
// file (or re-ask on) the reviewer's Review item.
async function handTo(ctx, { focus, item, pr, repo, opts, reread }) {
  const reviewer = resolvePerson(opts.handTo, ctx.config, ctx.me);
  // Already in review (a second reviewer, or asked again): nothing to move.
  let transition = null;
  if (item.stage !== 'in-review') {
    const resolved = await resolveAction(ctx.jira, item.key, 'item', 'submit-review', ctx.config);
    if (!resolved.transition) throw new JacError(resolved.error);
    transition = resolved.transition;
  }
  const lines = await reread();
  if (pr.isDraft) ctx.out(DRAFT_NOTICE);

  const owner = item.assignee
    ? { accountId: item.assignee.accountId, name: personLabel(item.assignee, ctx.config) }
    : resolvePerson('me', ctx.config, ctx.me);
  const text = `${prRef(pr)}: ${pr.title} — handed to ${reviewer.name} for a ${PURPOSE[opts.purpose]}.`;
  // A re-run finishes the job: the transition is skipped once in review and the
  // reused Review gets its missing link and watcher (it re-posts the comments).
  const rerun = () => [[
    'jac link-pr', focus.key, '--pr', pr.number, repo !== ctx.config.github.defaultRepo ? `--repo ${repo}` : null,
    '--item', item.key, '--hand-to', opts.handTo, '--for', opts.purpose, opts.env ? `--env ${opts.env}` : null,
  ].filter((part) => part !== null).join(' ')];

  await guarded(ctx, rerun, async (progress) => {
    for (const key of [item.key, focus.key]) await progress.step(`commented on ${key}`, () => ctx.jira.addComment(key, text));
    afterWrite(ctx);
    if (transition) {
      const to = (transition.to && transition.to.name) || transition.name;
      await progress.step(`${item.key} → ${to}`, () => ctx.jira.doTransition(item.key, transition.id));
      afterWrite(ctx);
      ctx.out(`${item.key} → ${to} (stays with ${personLabel(item.assignee, ctx.config)})`);
    }
    const review = await fileReview(ctx, { focus, dev: item, reviewer, owner, pr, repo, purpose: opts.purpose, env: opts.env }, progress);
    if (review.created) {
      ctx.out(`created ${review.key} ${review.summary} for ${reviewer.name}`);
      return;
    }
    await progress.step(`asked again on ${review.key}`, () => ctx.jira.addComment(review.key, `Asked again by ${myName(ctx)}, ${ctx.today}`));
    afterWrite(ctx);
    ctx.out(`asked again on ${review.key} ${review.summary}${review.healed.length ? `; healed: ${review.healed.join(', ')}` : ''}`);
  });
  return lines;
}

async function run(args, deps) {
  const opts = parseOptions(args);
  const ctx = await createContext(deps, args.flags);
  const repo = stringFlag(args.flags, 'repo') || ctx.config.github.defaultRepo;
  if (!repo) throw new JacError('no repository for --pr', { hint: 'pass --repo owner/name or set github.defaultRepo' });

  const snapshot = await ctx.snapshot();
  const initiative = typeof args.flags.initiative === 'string' ? args.flags.initiative : initiativeForBranch(ctx.branch, ctx.config);
  const focus = resolveFocus(snapshot, opts.token, { initiative });
  const item = opts.itemKey ? await findIssue(ctx, opts.itemKey) : null;
  if (item && item.parentKey !== focus.key) {
    throw new JacError(`${item.key} is not under ${focus.key}`, { hint: item.parentKey ? `its focus is ${item.parentKey}` : 'give the item\'s own focus' });
  }
  const view = await ctx.gh.viewPr(repo, opts.number);
  const pr = {
    number: opts.number,
    title: String(view.title || '').trim(),
    url: view.url || `https://github.com/${repo}/pull/${opts.number}`,
    isDraft: Boolean(view.isDraft),
  };
  const keys = [focus.key, item && item.key].filter(Boolean);
  const since = readThroughFrom(view.body) ?? undefined;
  // Read before writing: once we comment, "since my last comment" would be now.
  const reread = () => rereadLines(ctx, [item && item.key, focus.key], { since });

  let lines;
  if (opts.mode === 'hand-to') {
    lines = await handTo(ctx, { focus, item, pr, repo, opts, reread });
  } else if (opts.mode === 'self-review') {
    lines = await reread();
    await commentAll(ctx, keys, `Self-reviewed by ${myName(ctx)}, ${ctx.today}: ${prRef(pr)} — ${opts.note}`);
    ctx.out(`recorded self-review of PR #${pr.number} on ${keys.join(', ')}`);
    if (item) ctx.out(`close it at merge: jac done ${item.key} --note "merged"`);
  } else if (opts.mode === 'reviewed') {
    lines = await reread();
    await commentAll(ctx, keys, `Reviewed with ${opts.reviewedWith} by ${myName(ctx)}, ${ctx.today}: ${prRef(pr)} — ${opts.note}`);
    ctx.out(`recorded ${opts.reviewedWith} review of PR #${pr.number} on ${keys.join(', ')}`);
  } else {
    lines = await reread();
    await commentAll(ctx, keys, `${prRef(pr)}: ${pr.title}${opts.note ? ` — ${opts.note}` : ''}`);
    ctx.out(`linked PR #${pr.number} on ${keys.join(', ')}`);
  }
  for (const line of lines) ctx.out(line);
  return 0;
}

module.exports = { run, PURPOSE, reviewItemName, parseReviewName };
