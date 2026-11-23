'use strict';
// Shared helpers for the item-write commands.

const { JacError } = require('../errors');
const { toItem } = require('../model/snapshot');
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

// A required string flag; `--x` with no value (true) counts as missing.
function requireFlag(flags, name, usage) {
  const value = flags[name];
  if (typeof value !== 'string' || value.trim() === '') throw new JacError(`--${name} is required`, { hint: usage });
  return value.trim();
}

// The caller's display name: their configured people entry, else Jira's displayName.
const myName = (ctx) => resolvePerson('me', ctx.config, ctx.me).name;

module.exports = { findIssue, requireFlag, myName };
