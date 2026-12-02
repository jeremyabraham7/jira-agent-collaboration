'use strict';
// The two ownership rules the tool enforces: agents don't edit the top level
// (initiatives and focuses belong to people), and don't rewrite items someone
// else owns. Each refusal names the flag that overrides it.

const { RefusalError } = require('./errors');

// A board issue (it carries `typeId`) is judged by type id when types.focus is
// configured: only the Epic type is top level. Otherwise, and for old snapshot
// objects, the old hierarchy names decide.
function isTopLevel(issue, config) {
  if (Array.isArray(issue.items)) return true; // a board or snapshot Focus
  const focusType = config.types && config.types.focus;
  const focusId = focusType && focusType.id !== undefined && focusType.id !== null ? String(focusType.id) : null;
  if (focusId && issue.typeId !== undefined && issue.typeId !== null) return String(issue.typeId) === focusId;
  const type = String(issue.issueType || '').toLowerCase();
  const levels = [config.hierarchy.initiative, ...config.hierarchy.focus].map((t) => String(t).toLowerCase());
  return levels.includes(type);
}

// For operations that edit an Epic's or focus's summary, description or fields.
// Comments, `note` and status transitions are not checked.
function assertTopLevelAllowed(issue, ctx) {
  if (!isTopLevel(issue, ctx.config) || ctx.flags['allow-top-level']) return;
  throw new RefusalError(`${issue.key} is a top-level item (initiative or focus); its summary and fields belong to people, not agents`, {
    override: 'allow-top-level',
    hint: 'comment on it or add a note instead',
  });
}

// For operations that rewrite an item's summary or description. An item is
// someone else's when both its assignee and its reporter are other people.
function assertMayRewrite(item, ctx) {
  if (ctx.flags['allow-others-item']) return;
  const me = ctx.me.accountId;
  const other = (account) => Boolean(account) && account.accountId !== me;
  if (!(other(item.assignee) && other(item.reporter))) return;
  throw new RefusalError(`${item.key} belongs to someone else (assignee and reporter are both other people); don't rewrite it`, {
    override: 'allow-others-item',
    hint: 'comment on it instead',
  });
}

// Call after a real write so the next read sees it (a dry run keeps the cache).
function afterWrite(ctx) {
  ctx.invalidate();
}

module.exports = { assertTopLevelAllowed, assertMayRewrite, afterWrite, isTopLevel };
