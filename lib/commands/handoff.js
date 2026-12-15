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
// written; `steps` are finishSteps steps ({ run() -> what it wrote, todo });
// `notes` are lines to print after the writes. Every step is safe to repeat:
// a re-run of the same link command skips what is already there, so `rerun`
// (that command) is every step's to-finish line.

const { JacError } = require('../errors');
const { chooseDates } = require('../dating');
const { createSpec } = require('../model/types');
const { withScopeLabel } = require('../scope');
const { personLabel } = require('../model/people');
const { preflight } = require('./steps');
const { checkCreateScreen, checkUnmanaged } = require('./create-screen');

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

// The fixed sentence that ends a `link --part` hand-off comment. sync-reviews
// recognizes a part by it (isPartHandOff): the comment's last words, after the
// change request's URL, so no title text can make a plain hand-off end with it.
const PART_NOTE = 'One part of the item: its status stays as it is.';

const targetName = (transition) => (transition.to && transition.to.name) || transition.name;
const mention = (person) => (person.alias ? `@${person.alias}` : person.name);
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

// The code-review hand-off comment: `@<p> please review <label>: <title>
// (<url>)`, plus PART_NOTE for one part of the item.
function handOffText(reviewer, change, { part = false } = {}) {
  const text = `${mention(reviewer)} please review ${change.label}: ${change.title} (${change.url})`;
  return part ? `${text}. ${PART_NOTE}` : text;
}

// Whether a comment's text (as listComments reads it back) is a part hand-off.
const isPartHandOff = (text) => String(text || '').trimEnd().endsWith(PART_NOTE);

// One resolved transition as the command's first write.
function transitionWrite(ctx, resolved, { comment = null, describe }) {
  const { key, transition, fields } = resolved;
  return {
    refusal: { key, transition },
    describe,
    run: () => ctx.jira.doTransition(key, transition.id, { fields, commentMd: comment }),
  };
}

// Code review: `submit-review` unless the item is already in review, carrying
// the one hand-off comment `@<p> please review <label>: <title> (<url>)`. When
// the item is already in review and the caller already posted that comment,
// nothing is written (`already handed to <p>`). `said` is the set of texts of
// the caller's comments on the item (jira.commentText form).
//
// With `part` (link --part: one of several requests on the item), the same
// comment ends with PART_NOTE and is posted alone: never a transition,
// whatever the item's status. Its text differs from the plain hand-off's, so a
// later plain hand-off of the same request is not taken for a repeat.
async function planReview(ctx, { item, reviewer, change, said, rerun, part = false }) {
  const text = handOffText(reviewer, change, { part });
  if (part) {
    if (said.has(ctx.jira.commentText(text))) return { first: null, steps: [], notes: [`already handed to ${reviewer.name} (one part)`] };
    return {
      first: null,
      steps: [{
        todo: rerun,
        run: async () => {
          await ctx.jira.addComment(item.key, text);
          return `asked ${reviewer.name} on ${item.key} (one part)`;
        },
      }],
      notes: [],
    };
  }
  const inReview = item.stage === 'in-review';
  if (inReview && said.has(ctx.jira.commentText(text))) {
    return { first: null, steps: [], notes: [`already handed to ${reviewer.name}`] };
  }
  if (inReview) {
    return {
      first: null,
      steps: [{
        todo: rerun,
        run: async () => {
          await ctx.jira.addComment(item.key, text);
          return `asked ${reviewer.name} on ${item.key}`;
        },
      }],
      notes: [],
    };
  }
  const [resolved] = await preflight(ctx, [{ key: item.key, level: 'work', action: 'submit-review' }]);
  const first = transitionWrite(ctx, resolved, {
    comment: text,
    describe: `${item.key} → ${targetName(resolved.transition)}, asked ${reviewer.name}`,
  });
  return { first, steps: [], notes: [`${item.key} stays with ${personLabel(item.assignee, ctx.config)}`] };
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
    first = transitionWrite(ctx, resolved, {
      describe: `${item.key} → ${targetName(resolved.transition)}${onTransition ? `, ${verifier.name} verifies` : ''}`,
    });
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

module.exports = {
  PURPOSES, PART_NOTE, planReview, planVerify, handOffText, isPartHandOff, VERIFY_STEP_FIELDS,
};
