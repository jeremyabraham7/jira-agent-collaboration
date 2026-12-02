'use strict';
// Shared helpers for the item-write commands.

const { JacError } = require('../errors');
const { toItem } = require('../model/snapshot');
const { toIssue, requestedFields } = require('../model/board');
const jql = require('../jira/jql');
const { resolvePerson } = require('../model/people');

// The issue for a key: from the snapshot when it knows it, else straight from
// Jira (a just-created item may be newer than the cache).
async function findIssue(ctx, key) {
  const wanted = String(key || '').trim().toUpperCase();
  if (!wanted) throw new JacError('which issue? give a key such as TEAM-12');
  const known = (await ctx.snapshot()).byKey[wanted];
  if (known) return known;
  return toItem(await ctx.jira.getIssue(wanted), ctx.config);
}

// The board Issue for a key (lib/model/board): from ctx.board() when the board
// holds it, else straight from Jira (an issue outside the initiative Epics, or
// one newer than the cache). A sub-task whose parent is a board item is a step.
// An off-board issue that is not a sub-task gets its sub-tasks as `steps`, in
// the board's shape and order (one `parent = KEY` search), so every ported
// command sees them (the open-step guard in done, say); a sub-task gets none.
// Ported commands use this; findIssue above serves the unported ones until
// Task 25 removes it (pre-flight ruling 1).
async function findBoardIssue(ctx, key) {
  const wanted = String(key || '').trim().toUpperCase();
  if (!wanted) throw new JacError('which issue? give a key such as TEAM-12');
  const board = await ctx.board();
  const known = board.byKey[wanted];
  if (known) return known;
  const raw = await ctx.jira.getIssue(wanted);
  const parentKey = raw && raw.fields && raw.fields.parent && raw.fields.parent.key;
  const parent = parentKey ? board.byKey[String(parentKey).toUpperCase()] : null;
  const issue = toIssue(raw, ctx.config, { parentIsItem: Boolean(parent && Array.isArray(parent.steps)) });
  if (issue.isSubtask) return issue;
  const found = await ctx.jira.search(jql.stepsUnder([issue.key]), requestedFields(ctx.config));
  const keyNumber = (k) => Number(String(k).split('-').pop());
  issue.steps = found
    .map((s) => toIssue(s, ctx.config, { parentIsItem: true }))
    .filter((s) => s.isSubtask && s.parentKey === issue.key)
    .sort((a, b) => keyNumber(a.key) - keyNumber(b.key));
  return issue;
}

// A required string flag; `--x` with no value (true) counts as missing.
function requireFlag(flags, name, usage) {
  const value = flags[name];
  if (typeof value !== 'string' || value.trim() === '') throw new JacError(`--${name} is required`, { hint: usage });
  return value.trim();
}

// The caller's display name: their configured people entry, else Jira's displayName.
const myName = (ctx) => resolvePerson('me', ctx.config, ctx.me).name;

// An existing fix version of the project by name: exact first, then
// case-insensitive. jac never creates versions; an unknown name lists the
// unreleased ones.
async function findRelease(ctx, name) {
  const versions = await ctx.jira.versions(ctx.config.project.key);
  const hit = versions.find((v) => v.name === name) || versions.find((v) => String(v.name).toLowerCase() === name.toLowerCase());
  if (hit) return hit;
  const open = versions.filter((v) => !v.released).map((v) => v.name);
  throw new JacError(`no release "${name}" in ${ctx.config.project.key} (unreleased: ${open.join(', ') || 'none'})`, {
    hint: 'create the version in Jira first; jac only sets existing ones',
  });
}

module.exports = { findIssue, findBoardIssue, requireFlag, myName, findRelease };
