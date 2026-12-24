'use strict';
// The hand-offs `link --hand-to` sets up (spec section 5). Code review is not a
// Jira issue: the item moves to the in-review stage (the owner stays assignee)
// with one comment mentioning the reviewer. Verification is a Verify step under
// the item, assigned to the verifier and due the next working day (the
// assignment is the notification: no comment); with verify.mode "status" the
// item moves to the verifying stage and fields.reviewer names the verifier.
//
// Each plan* function does every read and check before the first write and
// returns { first, steps, notes }: `first` is the one transition (or null),
// which link runs before anything else so a Jira refusal leaves nothing
// written; `steps` are finishSteps steps ({ run() -> what it wrote, todo }),
// the hand-off comment that goes with the move among them;
// `notes` are lines to print after the writes. Every step is safe to repeat:
// a re-run of the same link command skips what is already there, so `rerun`
// (that command) is every step's to-finish line.

const { JacError } = require('../errors');
const { chooseDates } = require('../dating');
const { createSpec } = require('../model/types');
const { withScopeLabel } = require('../scope');
const { personLabel } = require('../model/people');
const { preflight, transitionSteps } = require('./steps');
const { checkCreateScreen, checkUnmanaged } = require('./create-screen');
const { handOffText, latestRunOf, addresseeNames } = require('./review-comments');
const { parseJiraTime } = require('../time');

const PURPOSES = ['review', 'verify', 'ux-check'];
const STEP_NAME = { verify: 'Verify', 'ux-check': 'UX check' };
// The fields a Verify step is created with (plus createDefaults), each with its
// display label; doctor checks the Sub-task create screen against the same list.
const VERIFY_STEP_FIELDS = {
  summary: 'Summary (summary)', parent: 'Parent (parent)', description: 'Description (description)',
  assignee: 'Assignee (assignee)', labels: 'Labels (labels)', duedate: 'Due date (duedate)',
};
const WHAT_TO_CHECK = {
  verify: (item) => `Check that ${item.key} (${item.summary}) works as the item describes.`,
  'ux-check': (item) => `Check the user experience of ${item.key} (${item.summary}) before the change merges.`,
};

const { targetName } = require('../model/stage');
const sameAccount = (a, b) => Boolean(a && b && a.accountId === b.accountId);

// `Name (id)` of a field, from Jira's field catalog (only read for a refusal).
async function fieldLabel(ctx, id, fallback) {
  const hit = (await ctx.jira.fieldCatalog()).find((f) => f.id === id);
  return `${(hit && hit.name) || fallback} (${id})`;
}

// Whether `fieldId` is on the issue's edit screen (editmeta), so a later edit
// cannot be refused for it after other writes went through.
async function editable(ctx, key, fieldId) {
  const meta = await ctx.jira.editmeta(key);
  return Boolean(meta && meta.fields && Object.hasOwn(meta.fields, fieldId));
}

// One resolved transition as the command's first write (`first`), and the
// comment that goes with it as a step to run after it (`after`, [] without
// one): steps.transitionSteps, so the comment is its own request. A comment
// that fails after the move says `to finish: jac comment …`; one not reached
// (an earlier step failed) is left to `rerun`, which posts it once.
function transitionWrite(ctx, resolved, { comment = null, describe, said, rerun }) {
  const [move, post] = transitionSteps(ctx, resolved, { describe, comment, said, pending: rerun });
  return { first: { refusal: move.refusal, describe, run: move.run }, after: post ? [post] : [] };
}

// Code review: `submit-review` unless the item is already in review, then
// the one hand-off comment (review-comments.handOffText), posted after it. With `part` (link
// --part: one of several requests on the item) the comment ends with PART_NOTE
// and is posted alone: never a transition, whatever the item's status.
//
// Repeats: when no transition is due (a part, or an item already in review,
// such as a re-run after the move landed and the comment failed),
// the hand-off comments for this change request (by URL, whoever posted them)
// are taken from the newest backward while they are of the kind about to be
// posted (review-comments.latestRunOf); the comment is skipped when the caller
// already posted this exact text within that run (`already handed to <p>`).
// So re-running the hand-offs to several reviewers writes nothing, and a kind
// change (plain -> part -> plain) posts each time: the latest hand-off is what
// sync-reviews goes by. A round ends at a hand-back naming the request
// (latestRunOf), and a plain hand-off on an item in review counts only when
// posted at or after the item's latest entry into the in-review stage (its
// status history, read here only, before any write): so a round-two hand-off
// whose comment failed, or was lost to update.comment before 0.6.1, is posted
// by the re-run even when round one's identical text is on the item. When the
// history cannot be read the comment is posted, with a warning: a duplicate
// is the safe failure, a reviewer never asked is not. A part never moves the
// item, so its round is bounded by the hand-back alone: no history read, and
// a part re-run stays quiet.
// `comments` are the item's comments as listComments reads them.
async function planReview(ctx, { item, reviewer, change, comments, rerun, part = false }) {
  const text = handOffText(reviewer, change, { part });
  const inReview = item.stage === 'in-review';
  if (part || inReview) {
    const posted = ctx.jira.commentText(text);
    const since = part ? -Infinity : await enteredReviewAt(ctx, item.key);
    const same = latestRunOf(comments, change.url, addresseeNames(ctx.config, item), part ? 'part' : 'plain')
      .some((c) => c.authorId === ctx.me.accountId && c.text === posted && (parseJiraTime(c.created) ?? -Infinity) >= since);
    const what = part ? ' (one part)' : '';
    if (same) return { first: null, steps: [], notes: [`already handed to ${reviewer.name}${what}`] };
    return {
      first: null,
      steps: [{
        todo: rerun,
        run: async () => {
          await ctx.jira.addComment(item.key, text);
          return `asked ${reviewer.name} on ${item.key}${what}`;
        },
      }],
      notes: [],
    };
  }
  const [resolved] = await preflight(ctx, [{ key: item.key, level: 'work', action: 'submit-review' }]);
  const { first, after } = transitionWrite(ctx, resolved, {
    comment: text,
    describe: `${item.key} → ${targetName(resolved.transition)}`,
    said: `asked ${reviewer.name} on ${item.key}`,
    rerun,
  });
  return { first, steps: after, notes: [`${item.key} stays with ${personLabel(item.assignee, ctx.config)}`] };
}

// Epoch ms of the item's latest move into a status config.statuses maps to
// the in-review stage from one that is not; -Infinity when the history shows
// none (it was in review before its history starts); Infinity, with a
// warning, when the history cannot be read (no earlier hand-off counts).
async function enteredReviewAt(ctx, key) {
  const statuses = ctx.config.statuses || {};
  const isReview = (id) => Boolean(id) && (statuses[String(id)] || {}).stage === 'in-review';
  let history;
  try {
    history = await ctx.jira.statusHistory(key);
  } catch (err) {
    ctx.warn(`could not read the status history of ${key} (${err && err.message ? err.message : err}): posting the hand-off comment, which may repeat one already there`);
    return Infinity;
  }
  const entries = history.filter((h) => isReview(h.toId) && !isReview(h.fromId));
  return entries.length ? (parseJiraTime(entries[entries.length - 1].at) ?? -Infinity) : -Infinity;
}

// The description of a new Verify step: what to check, the change request,
// and the environment.
function verifyDescription(item, { purpose, change, env }) {
  const lines = [WHAT_TO_CHECK[purpose](item), `Change: ${change.label}: ${change.title} ${change.url}`];
  if (env) lines.push(`Environment: ${env}`);
  return lines.join('\n');
}

// verify.mode "subtask": the verifier's open Verify step under the item is
// reused (its due date moved to the next working day when overdue); otherwise
// one is created. Every create-screen check runs here, before any write.
async function planVerifyStep(ctx, { item, verifier, purpose, env, change, rerun }) {
  const due = chooseDates({ kind: 'verify', today: ctx.today, config: ctx.config }).due;
  const existing = (item.steps || []).find((s) => s.kind === 'verify' && s.open && sameAccount(s.assignee, verifier));
  if (existing) {
    if (!existing.due || existing.due >= ctx.today) {
      return { steps: [], notes: [`${existing.key} is already with ${verifier.name} (due ${existing.due || 'none'})`], result: { key: existing.key, created: false } };
    }
    if (!(await editable(ctx, existing.key, 'duedate'))) {
      throw new JacError(`Due date (duedate) is not on the edit screen of ${existing.key} (${existing.issueType || 'its type'}): cannot move it to ${due}`, {
        hint: 'add the due date to the step type\'s edit screen in Jira, or change the date by hand; nothing was written',
      });
    }
    const result = { key: existing.key, created: false };
    return {
      result,
      notes: [],
      steps: [{
        todo: rerun,
        run: async () => {
          await ctx.jira.editIssue(existing.key, { fields: { duedate: due } });
          return `${existing.key} due ${due} (was ${existing.due}), with ${verifier.name}`;
        },
      }],
    };
  }

  const { config } = ctx;
  const spec = createSpec('verify', {}, config);
  const type = (config.types.step && config.types.step.name) || `type ${spec.typeId}`;
  const defaults = (config.createDefaults || {})[spec.typeId] || {};
  checkUnmanaged({}, defaults, { typeId: spec.typeId, startField: config.fields && config.fields.startDate });
  const summary = `${STEP_NAME[purpose]}: ${item.summary}`;
  const description = verifyDescription(item, { purpose, change, env });
  const sent = { ...VERIFY_STEP_FIELDS };
  for (const id of Object.keys(defaults)) sent[id] = id;
  checkCreateScreen(await ctx.jira.createMeta(spec.typeId), sent, { typeId: spec.typeId, type, fieldFlag: false });

  const result = { key: null, created: true };
  return {
    result,
    notes: [],
    steps: [{
      todo: rerun,
      run: async () => {
        const made = await ctx.jira.createIssue({
          typeId: spec.typeId, parentKey: item.key, summary, descriptionMd: description,
          assigneeId: verifier.accountId, labels: withScopeLabel(spec.labels, config), due, extraFields: defaults,
        });
        result.key = made.key;
        return `created ${made.key} ${summary} for ${verifier.name}, due ${due}`;
      },
    }],
  };
}

// verify.mode "status": `submit-verify` unless the item is already verifying,
// and fields.reviewer set to the verifier unless it already names them: on
// the transition itself when its screen has the field (one request), else by
// an edit after it, which is checked against editmeta before any write.
// There is no Verify step to describe, so --env is only printed back.
async function planVerifyStatus(ctx, { item, verifier, env, rerun }) {
  const field = ctx.config.fields && ctx.config.fields.reviewer;
  if (!field) {
    throw new JacError('verify.mode is "status" but fields.reviewer is not set in .jira-agent.json', {
      hint: 'jac workflow discover finds the reviewer field, or set verify.mode to "subtask"',
    });
  }
  const verifying = item.stage === 'verifying';
  const named = sameAccount(item.reviewer, verifier);
  const envNote = env ? [`environment ${env} is not recorded in verify.mode "status": tell ${verifier.name} with --notify`] : [];
  if (verifying && named) {
    return { first: null, steps: [], notes: [`${item.key} is already with ${verifier.name} for verification`, ...envNote], result: { key: item.key, created: false } };
  }
  const value = { accountId: verifier.accountId };
  let first = null;
  let onTransition = false;
  let resolved = null;
  if (!verifying) {
    [resolved] = await preflight(ctx, [{ key: item.key, level: 'work', action: 'submit-verify' }]);
    // The reviewer rides on the transition when its screen has the field: one request.
    onTransition = !named && Boolean(resolved.transition.fields && resolved.transition.fields[field]);
    if (onTransition) resolved = { ...resolved, fields: { ...resolved.fields, [field]: value } };
    ({ first } = transitionWrite(ctx, resolved, {
      describe: `${item.key} → ${targetName(resolved.transition)}${onTransition ? `, ${verifier.name} verifies` : ''}`,
    }));
  }
  // Otherwise the field is edited after the move: check now that it can be,
  // so the item never sits in verifying with no reviewer.
  if (!named && !onTransition && !(await editable(ctx, item.key, field))) {
    const where = resolved ? `the "${resolved.transition.name}" transition screen or the edit screen` : 'the edit screen';
    throw new JacError(`${await fieldLabel(ctx, field, 'the reviewer field')} is not on ${where} of ${item.key} (${item.issueType || 'its type'}): jac cannot name ${verifier.name} as its verifier`, {
      hint: 'add the field to one of those screens in Jira, or set verify.mode to "subtask"; nothing was written',
    });
  }
  const steps = named || onTransition ? [] : [{
    todo: rerun,
    run: async () => {
      await ctx.jira.editIssue(item.key, { fields: { [field]: value } });
      return `${verifier.name} verifies ${item.key}`;
    },
  }];
  return { first, steps, notes: envNote, result: { key: item.key, created: false } };
}

// Verification for `purpose` (verify or ux-check), per verify.mode. This is the
// plan's `fileVerify(ctx, { item, verifier, purpose, env, cr }) -> { key,
// created }` split in two: link runs the returned writes in its own single
// sequence (one re-run line for all of them), and `result` ({ key, created })
// gets the new Verify step's key once it is created; in status mode it is the item.
async function planVerify(ctx, opts) {
  if (ctx.config.verify && ctx.config.verify.mode === 'status') return planVerifyStatus(ctx, opts);
  return { first: null, ...(await planVerifyStep(ctx, opts)) };
}

module.exports = { PURPOSES, planReview, planVerify, VERIFY_STEP_FIELDS };
