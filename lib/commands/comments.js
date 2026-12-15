'use strict';
// jac comments <key> [--last <n>] [--json]: an issue's comments in full,
// oldest first. Read-only. The read views that shorten comment text (focus,
// open-loops, the re-read printed by link and done) point here.
//
// Any issue Jira lets the caller see: an Epic, an item, a step, or an issue
// outside the configured Epics. Scope guards writes, and this never writes,
// so there is no --allow-outside. It reads only the comments (no board, no
// code host); an unknown key fails with Jira's own message.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { personLabel } = require('../model/people');
const { parseJiraTime, utcMinute } = require('../time');
const { shellQuote } = require('../shell');
const { textLines, cleanLine } = require('../text');

const USAGE = 'usage: jac comments <key> [--last <n>] [--json]';

// The line printed once, after a list that shortened comment text:
// `Cut short above. Read in full: jac comments TEAM-11; jac comments TEAM-14`.
const readInFullLine = (keys) => `Cut short above. Read in full: ${keys.map((k) => `jac comments ${shellQuote(k)}`).join('; ')}`;

function parseLast(value) {
  if (value === undefined) return null;
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new JacError(`--last must be a positive whole number (got ${value === true ? 'no value' : `"${value}"`})`, { hint: USAGE });
  }
  return n;
}

async function run(args, deps) {
  const key = String(args.positionals[0] || '').trim().toUpperCase();
  if (!key) throw new JacError(USAGE, { hint: 'the key of an Epic, item or step, such as TEAM-12' });
  const last = parseLast(args.flags.last);
  const ctx = await createContext(deps, args.flags);
  const all = await ctx.jira.listComments(key);
  const shown = last === null ? all : all.slice(-last);
  const omitted = all.length - shown.length;
  const authorOf = (c) => personLabel({ accountId: c.authorId, displayName: c.authorName }, ctx.config);

  if (args.flags.json) {
    ctx.out(JSON.stringify({
      key, total: all.length, omitted, comments: shown.map((c) => ({ ...c, author: authorOf(c) })),
    }, null, 2));
    return 0;
  }
  if (all.length === 0) {
    ctx.out(`${key} has no comments.`);
    return 0;
  }
  const count = `${all.length} comment${all.length === 1 ? '' : 's'}`;
  ctx.out(omitted
    ? `${key}: ${count}, the newest ${shown.length} shown (${omitted} earlier left out; drop --last to see them)`
    : `${key}: ${count}`);
  for (const c of shown) {
    const ms = parseJiraTime(c.created);
    const when = ms === null ? cleanLine(c.created) : utcMinute(ms);
    for (const line of textLines(`${when} ${cleanLine(authorOf(c))}: `, c.text, { indent: '  ' })) ctx.out(line);
  }
  return 0;
}

module.exports = { run, readInFullLine };
