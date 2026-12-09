'use strict';
// The ownership rule the tool enforces: agents don't edit the top level
// (initiatives and focuses belong to people); the refusal names the flag that
// overrides it (--allow-top-level). The other guard, on issues outside this
// board's scope (another team's items in a shared project, or another
// project), lives in lib/scope.js (--allow-outside); the two are independent.

const { RefusalError } = require('./errors');

// Only the Epic type (config types.focus, by id) is top level; a board Focus
// (it carries `items`) is an Epic.
function isTopLevel(issue, config) {
  if (Array.isArray(issue.items)) return true;
  const focusType = config.types && config.types.focus;
  const focusId = focusType && focusType.id !== undefined && focusType.id !== null ? String(focusType.id) : null;
  return Boolean(focusId) && issue.typeId !== undefined && issue.typeId !== null && String(issue.typeId) === focusId;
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

// Call after a real write so the next read sees it (a dry run keeps the cache).
function afterWrite(ctx) {
  ctx.invalidate();
}

module.exports = { assertTopLevelAllowed, afterWrite, isTopLevel };
