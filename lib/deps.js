'use strict';
// Dependency links ("Blocks"): what Jira stores but does not act on. This adds
// a board flag on blocked items (only ever cleared when jac set it) and an
// @mention "Unblocked" comment when the last open blocker closes.

const { parseJiraTime } = require('./model/snapshot');
const { blocksName } = require('./config');
const { findIssue } = require('./commands/lookup');
const { afterWrite } = require('./guards');

const FLAG_VALUE = [{ value: 'Impediment' }];
const FLAGGED_PREFIX = 'Flagged by jac';
const CLEARED_PREFIX = 'Flag cleared by jac';
const NO_FIELD_WARNING = 'no Flagged field configured — run jac workflow discover';

const blocksLinks = (item, config, direction) => item.links.filter((l) => l.type === blocksName(config) && l.direction === direction);

// Links where another issue blocks `item` and has not been closed. A blocker the
// snapshot knows is judged by the snapshot (fresher than the link's own copy).
function openBlockers(item, snapshot, config) {
  return blocksLinks(item, config, 'inward').filter((l) => {
    const known = snapshot && snapshot.byKey[l.key];
    return known ? known.open : l.statusCategory !== 'done';
  });
}

// Links to the issues `item` blocks, open or not.
const blocking = (item, config) => blocksLinks(item, config, 'outward');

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

// Sets or clears the Flagged field and leaves the comment that marks it as jac's.
// Returns false (links still work) when no Flagged field is configured.
async function setFlag(ctx, key, on, reason) {
  const field = ctx.config.fields.flagged;
  if (!field) {
    if (!warnedNoField.has(ctx)) {
      warnedNoField.add(ctx);
      ctx.warn(NO_FIELD_WARNING);
    }
    return false;
  }
  await ctx.jira.editIssue(key, { fields: { [field]: on ? FLAG_VALUE : null } });
  await ctx.jira.addComment(key, on ? `${FLAGGED_PREFIX}: blocked by ${reason}` : CLEARED_PREFIX);
  afterWrite(ctx);
  return true;
}

// Clears the flag when jac is the one who set it.
async function clearJacFlag(ctx, item) {
  if (!item.flagged) return false;
  if (!isFlaggedByJac(await ctx.jira.listComments(item.key))) return false;
  return setFlag(ctx, item.key, false);
}

// `@alias` mentions a configured person; anyone else is named in plain text.
function addressee(assignee, config) {
  if (!assignee) return '';
  const entry = Object.entries(config.people || {}).find(([, p]) => p.accountId === assignee.accountId);
  return `${entry ? `@${entry[0]}` : assignee.displayName} `;
}

// After `closed` closes: for each still-open item it blocked that has no other
// open blocker, comment an Unblocked ping and clear jac's own flag. Never
// throws, the close already happened. Returns the keys pinged.
async function notifyUnblocked(ctx, closed) {
  const pinged = [];
  const failed = [];
  try {
    const snapshot = await ctx.snapshot();
    for (const link of blocking(closed, ctx.config)) {
      try {
        const item = await findIssue(ctx, link.key);
        if (!item.open) continue;
        const others = openBlockers(item, snapshot, ctx.config).filter((l) => l.key !== closed.key);
        if (others.length > 0) continue;
        await ctx.jira.addComment(item.key, `${addressee(item.assignee, ctx.config)}Unblocked: ${closed.key} (${closed.summary}) is done.`);
        pinged.push(item.key);
        await clearJacFlag(ctx, item);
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

module.exports = { openBlockers, blocking, isFlaggedByJac, setFlag, clearJacFlag, notifyUnblocked };
