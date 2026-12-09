'use strict';
// Scope: which issues jac writes to. Teams that share one Jira project each run
// jac on their own Epics, so a write command acts only on an issue IN SCOPE:
//   a. on the board: a configured Epic, an item under one, or a sub-task of
//      such an item (judged by the board, or by the issue's parent chain when
//      the cached board does not hold it yet);
//   b. in the configured project and carrying scope.label, when one is set;
//   c. a sub-task whose parent is in scope by (a) or (b) (one read of the
//      parent when the board does not hold it).
// Everything else is outside, including any issue of another Jira project.
// assertInScope refuses an outside issue (override --allow-outside) before
// any write; a dry run is refused the same way. The label is a convenience
// against accidents, not a security boundary: anyone who can edit an issue
// can add it.

const { RefusalError } = require('./errors');

const projectOf = (key) => String(key).split('-')[0].toUpperCase();
const upper = (key) => (key ? String(key).toUpperCase() : null);

// The configured scope label, or null.
const scopeLabel = (config) => (config.scope && config.scope.label) || null;

// Every Epic key the initiatives list, uppercased.
function configuredEpics(config) {
  return new Set(Object.values(config.initiatives || {}).flatMap((i) => (i && i.epics) || []).map(upper));
}

const hasLabel = (issue, label) => Boolean(label) && Array.isArray(issue.labels) && issue.labels.includes(label);

// The parent of a sub-task as { key, parentKey, labels }: from the board, else
// one read of Jira.
async function parentOf(ctx, board, key) {
  const known = board.byKey[key];
  if (known) return { key, parentKey: upper(known.parentKey || known.focusKey), labels: known.labels || [], onBoard: true };
  const raw = await ctx.jira.getIssue(key, { fields: ['parent', 'labels'] });
  const f = (raw && raw.fields) || {};
  return { key, parentKey: upper(f.parent && f.parent.key), labels: Array.isArray(f.labels) ? f.labels : [], onBoard: false };
}

// scopeOf(ctx, issue) -> { inScope: true } or { inScope: false, reason, hint }.
// `issue` is a board Issue (findBoardIssue).
async function scopeOf(ctx, issue) {
  const { config } = ctx;
  const key = upper(issue.key);
  const board = await ctx.board();
  if (board.byKey[key]) return { inScope: true };
  const epics = configuredEpics(config);
  const label = scopeLabel(config);
  const project = upper(config.project && config.project.key);
  if (epics.has(key)) return { inScope: true };
  if (projectOf(key) !== project) {
    return {
      inScope: false,
      reason: `it is in project ${projectOf(key)}, not ${project}`,
      hint: `jac writes to ${project} issues under the configured Epics${label ? ` or labeled "${label}"` : ''}; use --allow-outside only for an issue you were asked to change`,
    };
  }
  if (hasLabel(issue, label)) return { inScope: true };

  const parentKey = upper(issue.parentKey);
  if (issue.isSubtask && parentKey) {
    const parent = await parentOf(ctx, board, parentKey);
    if (parent.onBoard || (parent.parentKey && epics.has(parent.parentKey)) || hasLabel(parent, label)) return { inScope: true };
    return {
      inScope: false,
      reason: `neither it nor its parent ${parentKey} is under a configured Epic${label ? ` or carries the label "${label}"` : ''}`,
      hint: hintFor(parent.parentKey, label, parentKey),
    };
  }
  if (parentKey && epics.has(parentKey)) return { inScope: true };
  return {
    inScope: false,
    reason: `it is not under a configured Epic${label ? ` and does not carry the label "${label}"` : ''}`,
    hint: hintFor(parentKey, label, key),
  };
}

function hintFor(epicKey, label, labelTarget) {
  const listIt = `list its Epic${epicKey ? ` (${epicKey})` : ''} under an initiative in .jira-agent.json`;
  return label ? `${listIt}, or add the label "${label}" to ${labelTarget}` : listIt;
}

// Refuses when any of `issues` is outside (all are checked, every outside key
// is named), unless --allow-outside.
async function assertAllInScope(ctx, issues) {
  if (ctx.flags['allow-outside']) return;
  const outside = [];
  for (const issue of issues) {
    const scope = await scopeOf(ctx, issue);
    if (!scope.inScope) outside.push({ issue, scope });
  }
  if (outside.length === 0) return;
  if (outside.length === 1) {
    const [{ issue, scope }] = outside;
    throw new RefusalError(`${issue.key} is outside this board's scope: ${scope.reason}`, { override: 'allow-outside', hint: scope.hint });
  }
  throw new RefusalError(`${outside.map((o) => o.issue.key).join(', ')} are outside this board's scope (${outside.map((o) => `${o.issue.key}: ${o.scope.reason}`).join('; ')})`, {
    override: 'allow-outside',
    hint: 'leave them out, or list their Epics under an initiative in .jira-agent.json',
  });
}

// Refuses an outside issue unless --allow-outside.
const assertInScope = (ctx, issue) => assertAllInScope(ctx, [issue]);

// The labels of an issue jac creates: `labels` plus the scope label, when one
// is configured. jac never edits labels on an existing issue.
function withScopeLabel(labels, config) {
  const label = scopeLabel(config);
  return label && !labels.includes(label) ? [...labels, label] : labels;
}

module.exports = { scopeOf, assertInScope, assertAllInScope, withScopeLabel, scopeLabel };
