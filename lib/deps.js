'use strict';
// Dependency links ("Blocks"): what Jira stores but does not act on. This adds
// the Flagged field on blocked issues and an @mention "Unblocked" comment when
// the last open blocker closes.
//
// jac's flag (spec section 6: "marks the flag as jac's so jac only clears flags
// it set") is recorded in the issue entity property `jac.flag`, value
// { by: <accountId>, at: <ISO time> }, never in prose. On the Epic board jac
// clears Flagged (and the property) only when the property is there AND
// nothing blocks the issue any more: no open Blocks link into it and no wait
// (lib/waits.js). A flag without the property is someone else's and stays. If
// Jira refuses the property write, the flag stays set and is not jac's.
// The snapshot path below (isFlaggedByJac, clearJacFlag, clearFlagLegacy) still
// reads the `Flagged by jac` comments for drift until Task 19 ports it.

const { parseJiraTime } = require('./model/snapshot');
const { blocksName } = require('./config');
const { findIssue, findBoardIssue } = require('./commands/lookup');
const { afterWrite } = require('./guards');
const { listWaits } = require('./waits');

const FLAG_VALUE = [{ value: 'Impediment' }];
const FLAGGED_PREFIX = 'Flagged by jac';
const FLAG_PROPERTY = 'jac.flag';
const CLEARED_PREFIX = 'Flag cleared by jac';
const NO_FIELD_WARNING = 'no Flagged field configured — run jac workflow discover';

// The configured Blocks link type id, or null when only a name is known.
function blocksId(config) {
  const blocks = config && config.links && config.links.blocks;
  return blocks && typeof blocks === 'object' && blocks.id !== undefined && blocks.id !== null ? String(blocks.id) : null;
}

// A link is a Blocks link by id when both the link (board links carry
// `typeId`) and the config have one; otherwise by name (old snapshot links).
function isBlocks(link, config) {
  const id = blocksId(config);
  if (id && link.typeId !== undefined && link.typeId !== null) return String(link.typeId) === id;
  return link.type === blocksName(config);
}

const blocksLinks = (item, config, direction) => item.links.filter((l) => isBlocks(l, config) && l.direction === direction);

// Links where another issue blocks `item` and has not been closed. A blocker the
// board (or old snapshot; both expose byKey) knows is judged by it, being
// fresher than the link's own copy.
function openBlockers(item, board, config) {
  return blocksLinks(item, config, 'inward').filter((l) => {
    const known = board && board.byKey[l.key];
    return known ? known.open : l.statusCategory !== 'done';
  });
}

// Links to the issues `item` blocks, open or not.
const blocking = (item, config) => blocksLinks(item, config, 'outward');

// Links from the issues that block `item`, open or not.
const blockedBy = (item, config) => blocksLinks(item, config, 'inward');

// Whether anything still blocks `item`: an open Blocks link into it (judged by
// `board`) or a wait. `exceptKey` and `exceptWaitId` leave out the blocker or
// wait being removed (or just closed), so the answer is the one after the change.
async function stillBlocked(ctx, item, board, { exceptKey = null, exceptWaitId = null } = {}) {
  const except = exceptKey ? String(exceptKey).toUpperCase() : null;
  if (openBlockers(item, board, ctx.config).some((l) => String(l.key).toUpperCase() !== except)) return true;
  const waits = await listWaits(ctx, item.key);
  return waits.some((w) => String(w.id) !== String(exceptWaitId));
}

// Whether the issue's flag is jac's: it carries the jac.flag property.
const jacOwnsFlag = async (ctx, key) => (await ctx.jira.getIssueProperty(key, FLAG_PROPERTY)) !== null;

// The writes that set jac's flag, as finishSteps steps ({ todo, run }), in
// this order: the jac.flag property, the Flagged field, then the reason comment
// (`Flagged by jac: <reason>`, the caller words it). Property first, so a
// failure never leaves a flag of jac's without the property (jac would then
// disown it for good); a re-run of the caller converges: with the property but
// no flag it writes the field and the comment again, the property PUT being
// idempotent. `rerun` is that re-run command, the to-finish line for every
// write it can redo; once the field is written a re-run sees the flag done, so
// the comment's line is the runnable `jac comment`. No Flagged field
// configured: no steps, one warning. A 403/404 on the property leaves the flag
// to be set without it, warns, and goes on (the flag is then not jac's).
function flagSteps(ctx, key, reason, { rerun = `set Flagged on ${key} in Jira` } = {}) {
  const field = flaggedField(ctx);
  if (!field) return [];
  const { shellQuote } = require('./commands/show'); // show.js requires this module
  const comment = `${FLAGGED_PREFIX}: ${reason}`;
  let fieldWritten = false;
  return [
    {
      todo: rerun,
      run: async () => {
        try {
          await ctx.jira.setIssueProperty(key, FLAG_PROPERTY, { by: ctx.me.accountId, at: ctx.now.toISOString() });
          return `marked the flag on ${key} as jac's`;
        } catch (err) {
          if (!err || (err.status !== 403 && err.status !== 404)) throw err;
          ctx.warn(`could not set the issue property ${FLAG_PROPERTY} on ${key} (Jira answered ${err.status}): the flag stays set, but jac will not treat it as its own`);
          return `could not mark the flag on ${key} as jac's`;
        }
      },
    },
    {
      todo: rerun,
      run: async () => {
        await ctx.jira.editIssue(key, { fields: { [field]: FLAG_VALUE } });
        fieldWritten = true;
        return `flagged ${key}`;
      },
    },
    {
      todo: () => (fieldWritten ? `jac comment ${key} --text ${shellQuote(comment)}` : rerun),
      run: async () => {
        await ctx.jira.addComment(key, comment);
        return `commented the flag reason on ${key}`;
      },
    },
  ];
}

// The one write that clears jac's flag: the property first, then the field, so
// a failure in between leaves a flag that is not jac's (never a jac.flag
// property on an unflagged issue that a person flags later).
function unflagStep(ctx, key) {
  return {
    todo: `clear Flagged on ${key} in Jira`,
    run: async () => {
      try {
        await ctx.jira.deleteIssueProperty(key, FLAG_PROPERTY);
      } catch (err) {
        if (!err || err.status !== 404) throw err;
      }
      await ctx.jira.editIssue(key, { fields: { [ctx.config.fields.flagged]: null } });
      return `cleared the flag on ${key}`;
    },
  };
}

// What clearing `item`'s flag needs after the change `except` describes (see
// stillBlocked), decided before any write: { steps, note }. Steps only when the
// item is flagged, nothing blocks it any more and the flag is jac's; a flag
// that is not jac's gets the note instead. No comment text is read.
async function flagClearPlan(ctx, item, board, except = {}) {
  const none = { steps: [], note: null };
  if (!item.flagged || !ctx.config.fields.flagged) return none;
  if (await stillBlocked(ctx, item, board, except)) return none;
  if (!(await jacOwnsFlag(ctx, item.key))) return { steps: [], note: `${item.key} stays flagged: the flag was not set by jac` };
  return { steps: [unflagStep(ctx, item.key)], note: null };
}

// The shared clear (done, decide, unblock's rule): runs flagClearPlan's step,
// or prints its note. Returns whether it cleared.
async function clearFlagIfUnblocked(ctx, item, board, except = {}) {
  const { steps, note } = await flagClearPlan(ctx, item, board, except);
  if (note) ctx.out(note);
  for (const step of steps) await step.run();
  if (steps.length) afterWrite(ctx);
  return steps.length > 0;
}

// jac's own flags are the ones with a `Flagged by jac` comment newer than any
// `Flag cleared by jac`; a flag a person set by hand has neither.
function isFlaggedByJac(comments) {
  const marks = comments
    .map((c, index) => ({ text: String(c.text || ''), at: parseJiraTime(c.created) || 0, index }))
    .filter((c) => c.text.startsWith(FLAGGED_PREFIX) || c.text.startsWith(CLEARED_PREFIX))
    .sort((a, b) => a.at - b.at || a.index - b.index);
  const last = marks[marks.length - 1];
  return Boolean(last) && last.text.startsWith(FLAGGED_PREFIX);
}

const warnedNoField = new WeakSet();

// The configured Flagged field id, or null after one warning per command.
function flaggedField(ctx) {
  const field = ctx.config.fields.flagged;
  if (!field && !warnedNoField.has(ctx)) {
    warnedNoField.add(ctx);
    ctx.warn(NO_FIELD_WARNING);
  }
  return field || null;
}

// The bare field write: sets Flagged with the comment `Flagged by jac:
// <reason>`, or clears it with no comment. It does not touch the jac.flag
// property (ported commands use flagSteps / flagClearPlan); the snapshot path
// uses it. Returns false (links still work) when no Flagged field is configured.
async function setFlag(ctx, key, on, reason) {
  const field = flaggedField(ctx);
  if (!field) return false;
  await ctx.jira.editIssue(key, { fields: { [field]: on ? FLAG_VALUE : null } });
  if (on) await ctx.jira.addComment(key, `${FLAGGED_PREFIX}: ${reason}`);
  afterWrite(ctx);
  return true;
}

// Snapshot path (drift, until Task 19): clears the flag and leaves the
// `Flag cleared by jac` comment isFlaggedByJac reads.
async function clearFlagLegacy(ctx, key) {
  if (!(await setFlag(ctx, key, false))) return false;
  await ctx.jira.addComment(key, CLEARED_PREFIX);
  return true;
}

// Snapshot path (drift, until Task 19): clears the flag when a `Flagged by jac`
// comment says jac set it.
async function clearJacFlag(ctx, item) {
  if (!item.flagged) return false;
  if (!isFlaggedByJac(await ctx.jira.listComments(item.key))) return false;
  return clearFlagLegacy(ctx, item.key);
}

// `@alias` mentions a configured person; anyone else is named in plain text.
function addressee(assignee, config) {
  if (!assignee) return '';
  const entry = Object.entries(config.people || {}).find(([, p]) => p.accountId === assignee.accountId);
  return `${entry ? `@${entry[0]}` : assignee.displayName} `;
}

// After `closed` closes: for each still-open issue it blocked that has no other
// open blocker, comment an Unblocked ping and clear its flag (`clear`). Never
// throws, the close already happened. Returns the keys pinged. `find` looks an
// issue up, `view()` gives the board or snapshot that judges blockers and
// `clear(ctx, item, known)` clears the flag when the path's rule allows.
async function pingUnblocked(ctx, closed, { find, view, clear }) {
  const pinged = [];
  const failed = [];
  try {
    const known = await view();
    for (const link of blocking(closed, ctx.config)) {
      try {
        const item = await find(ctx, link.key);
        if (!item.open) continue;
        const others = openBlockers(item, known, ctx.config).filter((l) => l.key !== closed.key);
        if (others.length > 0) continue;
        await ctx.jira.addComment(item.key, `${addressee(item.assignee, ctx.config)}Unblocked: ${closed.key} (${closed.summary}) is done.`);
        pinged.push(item.key);
        await clear(ctx, item, known);
      } catch (err) {
        failed.push(link.key);
        ctx.warn(`could not ping ${link.key}: ${err.message}`);
      }
    }
  } catch (err) {
    ctx.warn(`could not check what ${closed.key} was blocking: ${err.message}`);
    return pinged;
  }
  afterWrite(ctx);
  if (pinged.length) ctx.out(`unblocked: pinged ${pinged.join(', ')}`);
  if (failed.length) ctx.out(`not pinged: ${failed.join(', ')}`);
  return pinged;
}

// The old-model path (snapshot, findIssue): drift --fix until Task 19 ports it
// (pre-flight ruling 2); Task 25 removes it.
const notifyUnblocked = (ctx, closed) => pingUnblocked(ctx, closed, {
  find: findIssue, view: () => ctx.snapshot(), clear: (c, item) => clearJacFlag(c, item),
});

// The Epic-board path for ported commands (done, decide): blocked issues come
// from ctx.board() (or Jira, for one off the board). Call it after the close's
// write has cleared the cache, so the board is read again. The flag is cleared
// by clearFlagIfUnblocked: only jac's, and not while a wait remains.
const notifyUnblockedOnBoard = (ctx, closed) => pingUnblocked(ctx, closed, {
  find: findBoardIssue, view: () => ctx.board(), clear: (c, item, board) => clearFlagIfUnblocked(c, item, board, { exceptKey: closed.key }),
});

module.exports = {
  FLAG_PROPERTY, openBlockers, blocking, blockedBy, stillBlocked, jacOwnsFlag, flagSteps, flagClearPlan, clearFlagIfUnblocked,
  isFlaggedByJac, setFlag, clearJacFlag, clearFlagLegacy, addressee, notifyUnblocked, notifyUnblockedOnBoard,
};
