'use strict';
// jac link <item> [<ref>] [--hand-to <person> [--part | --for review|verify|ux-check] [--env <name>]]
//   [--hold "<why>"] [--notify <person> --note "<what changed>"]
//   [--self-review "<why>" | --reviewed <how>] [--project <code-host project>]
//
// Attaches a change request (GitHub PR, GitLab MR) to a work item and sets up
// its hand-off (spec sections 5 and 7). Replaces link-pr (hidden aliases
// link-pr and link-mr). jac never writes to the code host: where a review
// must be requested there, it prints the exact command.
//
// - The ref defaults to the one open change request of the current branch.
// - The item's key must appear, uppercase, in the change request's title
//   (refused otherwise, nothing written); a source branch without it is only
//   warned about (uppercase on GitLab, any case on GitHub). A change request
//   that names other item keys too is linked to the given item, with a warning.
// - With codeHost.devPanel false, one remote link on the item (globalId the
//   lower-cased URL, so a repeat updates it); with the development panel, none.
//   No comment records a link.
// - With a provider configured but the code host unavailable (CLI missing,
//   logged out, hanging), the link is still recorded under the short ref
//   (`example/app#41`), with one "unavailable" line, and the checks that need
//   the change request's content are skipped, saying so. With no provider the
//   ref cannot be parsed: refused before any write.
// - Comments (spec section 14): the code-review hand-off, --notify, the
//   --hold flag reason, and the --self-review / --reviewed outcome. A comment
//   the caller already posted on the item, word for word, is not posted again,
//   so a re-run finishes a link that stopped partway without duplicates.
//
// - --part (with --hand-to, code review only): the request is one of several
//   on the item and does not finish it. The same checks, record and hand-off
//   comment (ending with review-comments.PART_NOTE), but no transition whatever the
//   item's status; sync-reviews then leaves the item where it is for that
//   request. Refused without --hand-to, with --for verify|ux-check, and with
//   --self-review / --reviewed, before any read.
//
// Every read and check runs before the first write. The one transition (if
// any) is the first write, so a Jira refusal leaves nothing written; the
// rest run in order, and when one fails the command prints what was written
// and one `to finish:` line: this same command, which converges. The
// hand-off comment is its own request after the move (Jira drops a comment
// sent on a transition with no screen); when it is the write that fails and
// nothing follows it, `to finish:` is the `jac comment` that posts it. A
// re-run finds the item in review and posts the comment once.

const { createContext } = require('../cli/context');
const { USAGE: HELP_USAGE } = require('../cli/help');
const { JacError } = require('../errors');
const { isTopLevel, afterWrite } = require('../guards');
const { explainRefusal } = require('../model/stage');
const { resolvePerson } = require('../model/people');
const { keysOf } = require('../codehost/core');
const { jacOwnsFlag, flagSteps } = require('../deps');
const { rereadLines, readThroughFrom } = require('../reread');
const { finishSteps } = require('./steps');
const { loadIssue } = require('./done');
const { shellQuote, unavailableText } = require('./show');
const { unavailableReasonOf, foreignRefError } = require('./crs');
const { isProject, notAProject } = require('../codehost/core');
const { PURPOSES, planReview, planVerify } = require('./handoff');
const { partRequestCount, addresseeNames } = require('./review-comments');

const USAGE = `usage: ${HELP_USAGE.link}`;
const PROVIDER_NAME = { github: 'GitHub', gitlab: 'GitLab' };
const RELATIONSHIP = 'change request';
const REVIEW_MODES = ['hand-to', 'self-review', 'reviewed'];
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A text flag that may be left out; `--x` with no value is an error.
function textFlag(flags, name, what) {
  const value = flags[name];
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim() === '') throw new JacError(`--${name} needs ${what}`, { hint: USAGE });
  return value.trim();
}

// Validates the flags before anything is read from Jira or the code host.
function parseOptions(args) {
  const { flags } = args;
  // link-pr's flags (the alias still dispatches here): refused, not ignored, so
  // an old command never links the current branch's change request instead.
  if (['pr', 'item', 'repo'].some((f) => flags[f] !== undefined)) {
    throw new JacError('--pr, --item and --repo are gone: jac link <item> [<ref>] [--hand-to <person>] …', {
      hint: 'the item is the work item key; the ref is the number, project#number or URL',
    });
  }
  const [itemKey, ref, ...extra] = args.positionals;
  if (!itemKey || extra.length) throw new JacError(USAGE);
  const opts = {
    itemKey,
    ref: ref === undefined ? null : String(ref),
    handTo: textFlag(flags, 'hand-to', 'a person'),
    purpose: textFlag(flags, 'for', 'review, verify or ux-check'),
    env: textFlag(flags, 'env', 'the environment name'),
    hold: textFlag(flags, 'hold', 'the reason the merge must wait'),
    notify: textFlag(flags, 'notify', 'a person'),
    note: textFlag(flags, 'note', 'what changed'),
    selfReview: textFlag(flags, 'self-review', 'why the change is low risk'),
    reviewed: textFlag(flags, 'reviewed', 'how it was reviewed'),
    project: textFlag(flags, 'project', 'a code-host project such as example/app'),
    part: flags.part !== undefined,
  };
  // --part: a code-review hand-off for one of the item's requests, not the one
  // that finishes it. Refused, before any read, wherever it means nothing.
  if (opts.part && flags.part !== true) throw new JacError('--part takes no value', { hint: USAGE });
  const modes = REVIEW_MODES.filter((m) => flags[m] !== undefined);
  if (modes.length > 1) throw new JacError('use only one of --hand-to, --self-review, --reviewed', { hint: USAGE });
  if (opts.purpose && !opts.handTo) throw new JacError('--for needs --hand-to <person>', { hint: USAGE });
  if (opts.part && !opts.handTo) throw new JacError('--part goes with --hand-to <person>: it marks a code-review hand-off as one part of the item', { hint: USAGE });
  if (opts.part && opts.purpose && opts.purpose !== 'review') {
    throw new JacError(`--part is a code-review hand-off: it does not go with --for ${opts.purpose}`, { hint: USAGE });
  }
  if (opts.handTo) opts.purpose = opts.purpose || 'review';
  if (opts.purpose && !PURPOSES.includes(opts.purpose)) throw new JacError(`--for must be one of ${PURPOSES.join(', ')}`, { hint: USAGE });
  if (opts.env && !['verify', 'ux-check'].includes(opts.purpose)) throw new JacError('--env goes with --for verify or --for ux-check', { hint: USAGE });
  if (opts.purpose === 'ux-check' && !opts.hold) {
    throw new JacError('--for ux-check needs --hold "<why the merge must wait>"', { hint: 'if the merge need not wait, use --notify <person> --note "<what changed>"' });
  }
  if (opts.notify && !opts.note) throw new JacError('--notify needs --note "<what changed>"', { hint: USAGE });
  if (opts.note && !opts.notify) throw new JacError('--note goes with --notify <person>', { hint: USAGE });
  return opts;
}

// The command again, every value quoted for a shell, with the ref fixed to
// `ref` (the short ref, so a re-run on another branch still finds it).
function rerunCommand(opts, ref) {
  const parts = ['jac link', shellQuote(opts.itemKey.toUpperCase()), shellQuote(ref)];
  const add = (flag, value) => { if (value) parts.push(`--${flag}`, shellQuote(value)); };
  add('hand-to', opts.handTo);
  if (opts.purpose && opts.purpose !== 'review') add('for', opts.purpose);
  add('env', opts.env);
  add('hold', opts.hold);
  add('notify', opts.notify);
  add('note', opts.note);
  add('self-review', opts.selfReview);
  add('reviewed', opts.reviewed);
  if (opts.part) parts.push('--part');
  return parts.join(' ');
}

// The change request to link: { id, project, url, label, title, cr } where `cr`
// is the normalized ChangeRequest, or null when the code host is unavailable
// (then `title` is the short ref and `unavailable` the reason).
async function resolveChange(ctx, opts) {
  const host = ctx.codeHost;
  const noun = (host.noun && host.noun.long) || 'change request';
  if (!host.provider) {
    throw new JacError(`cannot link: ${unavailableText(host, host.unavailableReason)}`, {
      hint: 'set codeHost.provider (and codeHost.host for a self-managed host) in .jira-agent.json',
    });
  }
  // --project only picks where the change request is read; its name always
  // compares against the context's default project, as block's does.
  // --project is a project path of this provider, never a host form.
  if (opts.project && !isProject(host.provider, opts.project)) throw new JacError(notAProject(host.provider, '--project', opts.project));
  const homeProject = await ctx.codeProject();
  const defaultProject = opts.project || homeProject;
  let unavailable = (await host.available()) ? null : host.unavailableReason;
  let project;
  let id;
  let cr = null;
  if (opts.ref) {
    const parsed = host.parseRef(opts.ref, { defaultProject });
    if (!parsed) throw foreignRefError(host, opts.ref) || new JacError(`${opts.ref} is not a ${noun} reference`, { hint: `give a number, ${host.shortRef('example/app', 12)} or a URL` });
    ({ project, id } = parsed);
  } else {
    if (unavailable) throw new JacError(`give the ${noun}: the current branch's cannot be looked up (${unavailableText(host, unavailable)})`, { hint: USAGE });
    if (!ctx.branch) throw new JacError(`give the ${noun}: no current git branch to look it up by`, { hint: USAGE });
    if (!defaultProject) throw new JacError(`give the ${noun} or --project: no code-host project for this repository`, { hint: USAGE });
    let open;
    try {
      open = await host.forBranch(defaultProject, ctx.branch);
    } catch (err) {
      const reason = unavailableReasonOf(err, host);
      if (!reason) throw err;
      throw new JacError(`give the ${noun}: the current branch's cannot be looked up (${unavailableText(host, reason)})`, { hint: USAGE });
    }
    if (open.length !== 1) {
      const listed = open.map((c) => host.label(c.id)).join(', ');
      throw new JacError(open.length
        ? `${open.length} open ${noun}s for branch ${ctx.branch}: ${listed}`
        : `no open ${noun} for branch ${ctx.branch} in ${defaultProject}`, { hint: `name one: jac link ${shellQuote(opts.itemKey)} <ref>` });
    }
    [cr] = open;
    ({ project, id } = cr);
  }
  if (!cr && !unavailable) {
    try {
      cr = await host.get(project, id);
    } catch (err) {
      unavailable = unavailableReasonOf(err, host);
      if (!unavailable) throw err; // not found, or another refusal
    }
  }
  const url = cr ? cr.url : host.urlFor(project, id);
  return {
    id, project, url, cr, unavailable,
    // The name every Jira text uses (codehost nameOf): `PR #41`, or `PR other/lib#41` outside the default project.
    label: host.nameOf(project, id, homeProject),
    title: cr ? String(cr.title || '').trim() : host.shortRef(project, id),
    shortRef: host.shortRef(project, id),
  };
}

// The key rule and the warnings (spec section 7), from the change request's
// title and source branch. Throws, before any write, when the title lacks the key.
function checkKeys(ctx, item, change) {
  const { cr } = change;
  const key = item.key;
  const inTitle = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(key)}(?![0-9])`).test(cr.title || '');
  if (!inTitle) {
    throw new JacError(`title must contain ${key}, e.g. "${key} ${String(cr.title || '').trim()}"`, {
      hint: `rename ${change.label} on the code host, then run this again; nothing was written`,
    });
  }
  const others = keysOf(cr, ctx.config.project.key).filter((k) => k !== key);
  if (others.length) ctx.warn(`${change.label} also names ${others.join(', ')}; linked to ${key} only`);
  const branch = String(cr.sourceBranch || '');
  const anyCase = cr.provider !== 'gitlab';
  const inBranch = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(key)}(?![0-9])`, anyCase ? 'i' : '').test(branch);
  if (branch && !inBranch) {
    ctx.warn(`branch ${branch} does not contain ${key}${anyCase ? '' : ' (uppercase)'}: Jira's development panel matches keys in branch names too`);
  }
}

// The texts of the caller's comments among `comments` (listComments form).
const mySaid = (ctx, comments) => new Set(comments.filter((c) => c.authorId === ctx.me.accountId).map((c) => c.text));

// A comment step that is skipped when the caller already posted the same text.
function commentStep(ctx, key, text, { said, rerun, describe }) {
  if (said.has(ctx.jira.commentText(text))) return null;
  return {
    todo: rerun,
    run: async () => {
      await ctx.jira.addComment(key, text);
      return describe;
    },
  };
}

// The three lanes for a change request that is ready (spec section 5).
function laneLines(key, ref) {
  const again = `jac link ${shellQuote(key)} ${shellQuote(ref)}`;
  return [
    'next, one of:',
    `  merge, no notice: merge, then jac done ${shellQuote(key)}`,
    `  merge and notify: ${again} --notify <person> --note ${shellQuote('<what changed>')}`,
    `  hold:             ${again} --hold ${shellQuote('<why the merge must wait>')}`,
  ];
}

async function run(args, deps) {
  const opts = parseOptions(args);
  const ctx = await createContext(deps, args.flags);
  const { config } = ctx;
  const handTo = opts.handTo ? resolvePerson(opts.handTo, config, ctx.me) : null;
  const notify = opts.notify ? resolvePerson(opts.notify, config, ctx.me) : null;

  // Read fresh: a re-run after a partial failure must see what was written.
  const { issue: item } = await loadIssue(ctx, opts.itemKey);
  if (isTopLevel(item, config)) throw new JacError(`${item.key} is an Epic: link a change request to one of its work items`);
  if (item.isSubtask) throw new JacError(`${item.key} is a step: link the change request to its item ${item.parentKey || ''}`.trim());
  if (handTo && !item.open) {
    throw new JacError(`${item.key} is closed (${item.status}): there is nothing to hand to ${handTo.name}`, {
      hint: `a plain jac link ${shellQuote(item.key)} <ref> still records the change request`,
    });
  }

  const change = await resolveChange(ctx, opts);
  const notes = [];
  if (change.unavailable) {
    ctx.out(unavailableText(ctx.codeHost, change.unavailable));
    notes.push(`skipped the title, branch and draft checks: ${change.label} could not be read and was not confirmed`);
  } else {
    checkKeys(ctx, item, change);
    if (handTo && change.cr.draft) {
      throw new JacError(`${change.label} is a draft: mark it ready before handing it to ${handTo.name}`, { hint: 'nothing was written' });
    }
  }

  const rerun = rerunCommand(opts, change.shortRef);
  const onItem = await ctx.jira.listComments(item.key);
  const said = mySaid(ctx, onItem);
  // Read before writing: once jac comments, "since my last comment" would be now.
  const reread = await rereadLines(ctx, [item.key, item.focusKey], { since: readThroughFrom(change.cr && change.cr.body, ctx.now.getTime()) ?? undefined });

  // Plan every write; each plan does its own checks (transitions, screens).
  let plan = { first: null, steps: [], notes: [] };
  if (handTo && opts.purpose === 'review') plan = await planReview(ctx, { item, reviewer: handTo, change, comments: onItem, rerun, part: opts.part });
  else if (handTo) plan = await planVerify(ctx, { item, verifier: handTo, purpose: opts.purpose, env: opts.env, change, rerun });

  const steps = [];
  const devPanel = Boolean(config.codeHost && config.codeHost.devPanel);
  if (!devPanel) {
    steps.push({
      todo: rerun,
      run: async () => {
        await ctx.jira.upsertRemoteLink(item.key, {
          globalId: change.url.toLowerCase(),
          url: change.url,
          title: change.cr ? `${change.label}: ${change.title}` : change.title,
          relationship: RELATIONSHIP,
          application: { name: PROVIDER_NAME[ctx.codeHost.provider] || ctx.codeHost.provider },
        });
        return `linked ${change.label} to ${item.key}`;
      },
    });
  }
  steps.push(...plan.steps);
  if (opts.hold) {
    if (!item.flagged) steps.push(...flagSteps(ctx, item.key, opts.hold, { rerun }));
    else if (!(await jacOwnsFlag(ctx, item.key))) notes.push(`${item.key} is already flagged, not by jac: left as is`);
    else notes.push(`${item.key} is already flagged`);
  }
  const comments = [
    notify && [`${notify.alias ? `@${notify.alias}` : notify.name} ${change.label} changed: ${opts.note}`, `told ${notify.name} on ${item.key}`],
    opts.selfReview && [`Self-reviewed ${change.label}: ${opts.selfReview}`, `recorded the self-review on ${item.key}`],
    opts.reviewed && [`${change.label} reviewed with ${opts.reviewed}.`, `recorded the review on ${item.key}`],
  ].filter(Boolean);
  for (const [text, describe] of comments) {
    const step = commentStep(ctx, item.key, text, { said, rerun, describe });
    if (step) steps.push(step);
    else notes.push(`already said on ${item.key}: ${text}`);
  }

  // The hand-off comment that follows the move (handoff.transitionWrite): when
  // it fails as the last write, `to finish:` is its `jac comment`; with writes
  // after it, or when it timed out (it may have been posted), the re-run,
  // which checks first and posts it once (the item is in review).
  for (const step of steps.slice(0, -1)) if (step.command) step.todo = rerun;

  const written = [];
  if (plan.first) {
    try {
      await plan.first.run();
    } catch (err) {
      throw explainRefusal(err, plan.first.refusal);
    }
    written.push(plan.first.describe);
  }
  await finishSteps(ctx, written, steps);
  if (written.length) afterWrite(ctx);

  for (const line of written) ctx.out(line);
  // The panel claim rests on the title; with the code host unread it is unconfirmed.
  if (devPanel && change.unavailable) {
    ctx.out(`${change.label} was not confirmed (the code host could not be read): it shows in ${item.key}'s development panel only if its title has ${item.key}; check its title on the code host`);
  } else if (devPanel) ctx.out(`${change.label} shows in ${item.key}'s development panel through the key in its title: nothing to write`);
  for (const line of [...plan.notes, ...notes]) ctx.out(line);
  if (opts.part) partLines(ctx, item);
  if (handTo && opts.purpose === 'review') reviewerLine(ctx, handTo, change);
  if (opts.part) splitAdvice(ctx, item, onItem);
  if (!handTo && !notify && !opts.hold && !opts.selfReview && !opts.reviewed) {
    for (const line of laneLines(item.key, change.shortRef)) ctx.out(line);
  }
  for (const line of reread) ctx.out(line);
  return 0;
}

// After a --part hand-off, one line of advice when the item's comments (read
// before the write, so no extra request) already hand off parts for two or
// more different requests: pieces that can ship on their own are items of
// their own (jac split). Never a refusal.
function splitAdvice(ctx, item, comments) {
  const count = partRequestCount(comments, addresseeNames(ctx.config, item));
  if (count < 2) return;
  const noun = (ctx.codeHost.noun && ctx.codeHost.noun.long) || 'change request';
  ctx.advise(`${item.key} already has part hand-offs for ${count} ${noun}s: if the pieces could ship separately, make them items of their own with jac split ${shellQuote(item.key)} ${shellQuote('<summary>')} …`);
}

// After a --part hand-off: the status was not touched, and from the backlog
// the command that starts the work.
function partLines(ctx, item) {
  ctx.out(`${item.key} stays ${item.status}: one part of the item, so its status was left alone`);
  if (item.stage === 'backlog') ctx.out(`to start work on ${item.key}: jac start ${shellQuote(item.key)}`);
}

// Whether the reviewer is already a reviewer on the code host; when not (or
// when that cannot be read), the exact command to request them. jac runs none.
function reviewerLine(ctx, reviewer, change) {
  const host = ctx.codeHost;
  if (!reviewer.login) {
    ctx.out(`${reviewer.name} has no code-host login in .jira-agent.json (people.<alias>.login): request the review on ${change.label} by hand`);
    return;
  }
  const command = host.requestReviewCommand(change.project, change.id, reviewer.login);
  if (!change.cr) {
    ctx.out(`could not see ${change.label}'s reviewers; to request ${reviewer.name}: ${command}`);
    return;
  }
  const listed = (change.cr.reviewers || []).some((r) => String(r.login).toLowerCase() === reviewer.login.toLowerCase());
  if (listed) ctx.out(`${reviewer.name} is a reviewer on ${change.label}`);
  else ctx.out(`${reviewer.name} is not a reviewer on ${change.label} yet; to request: ${command}`);
}

module.exports = { run };
