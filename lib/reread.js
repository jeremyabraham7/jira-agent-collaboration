'use strict';
// The re-read printed by link (and done): what other people said on the item
// and its focus since the caller last spoke there, so a change request is
// checked against the latest asks before it goes out. The footer line is meant
// to be pasted into the change request's body (`cr.body`); the next link reads
// it back with readThroughFrom as the cutoff.

const { personLabel } = require('./model/people');
const { parseJiraTime, utcMinute: utc } = require('./time');
const { shellQuote } = require('./shell');
const { textLines, cleanLine, clean, thousands } = require('./text');

const DAY_MS = 86400000;
const DEFAULT_DAYS = 7;
// One comment is printed in full up to here (lib/text.js textLines), then
// says how many characters were left and the command that shows them.
const COMMENT_CHARS = 4000;
// All comments together are printed up to here, the newest first kept whole
// (the newest one always shows); older ones past it are counted and named.
const BUDGET_CHARS = 20000;
// One line of a change request's body, at column zero. The re-read indents
// every comment line, so only jac's own footer can match.
const READ_THROUGH_RE = /^Task read through:\s*(\S+)\s*$/;

// `since` as epoch ms: a number, an ISO string, else null.
function toMs(since) {
  if (typeof since === 'number' && Number.isFinite(since)) return since;
  if (since instanceof Date) return since.getTime();
  return since ? parseJiraTime(String(since)) : null;
}

// The `Task read through: <ISO>` time in a change request's body, as epoch
// ms; null when absent or unreadable. Only a line at column zero counts (the
// body split on newlines, CRLF allowed; U+2028 does not start a line here),
// a time after `nowMs` is ignored, and of several the latest wins: a pasted
// re-read carries other people's comments, indented, above jac's own footer.
function readThroughFrom(body, nowMs = Infinity) {
  let latest = null;
  for (const line of String(body || '').split(/\r?\n/)) {
    const m = READ_THROUGH_RE.exec(line);
    const ms = m ? parseJiraTime(m[1]) : null;
    if (ms !== null && ms <= nowMs && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

// Comments by others on `keys` since the later of the caller's last comment on
// each issue and `since`, else the last 7 days. Oldest first. Each comment is
// in full (line breaks kept, its later lines indented under its first, so its
// text never sits at column zero beside jac's footer), up to COMMENT_CHARS.
async function rereadLines(ctx, keys, { since, budget = BUDGET_CHARS } = {}) {
  const recorded = toMs(since) ?? -Infinity;
  const fallback = ctx.now.getTime() - DEFAULT_DAYS * DAY_MS;
  const entries = [];
  for (const key of [...new Set(keys.filter(Boolean))]) {
    const comments = await ctx.jira.listComments(key);
    const mine = comments.filter((c) => c.authorId === ctx.me.accountId).map((c) => parseJiraTime(c.created) || 0);
    // The later of my last comment and the recorded read time; seven days back when neither exists.
    const latest = Math.max(mine.length ? Math.max(...mine) : -Infinity, recorded);
    const cutoff = latest === -Infinity ? fallback : latest;
    for (const c of comments) {
      const ms = parseJiraTime(c.created) || 0;
      if (c.authorId === ctx.me.accountId || ms <= cutoff) continue;
      const author = cleanLine(personLabel({ accountId: c.authorId, displayName: c.authorName }, ctx.config));
      entries.push({
        ms,
        key,
        size: Math.min(Array.from(clean(c.text).trim()).length, COMMENT_CHARS),
        lines: textLines(`  ${key} ${utc(ms)} ${author}: `, c.text, { indent: '    ', max: COMMENT_CHARS, readMore: `jac comments ${shellQuote(key)}` }),
      });
    }
  }
  // Newest first within the budget; the newest always shows.
  entries.sort((a, b) => b.ms - a.ms);
  let used = 0;
  let kept = 0;
  while (kept < entries.length && (kept === 0 || used + entries[kept].size <= budget)) {
    used += entries[kept].size;
    kept += 1;
  }
  const left = entries.slice(kept);
  const shown = entries.slice(0, kept).reverse();
  const leftLine = left.length
    ? [`  … ${left.length} older comment${left.length === 1 ? '' : 's'} left out (over ${thousands(budget)} characters): `
      + `${[...new Set(left.map((e) => e.key))].map((k) => `jac comments ${shellQuote(k)}`).join('; ')}`]
    : [];
  return [
    'Comments since your last read:',
    ...leftLine,
    ...(shown.length ? shown.flatMap((e) => e.lines) : ['  none']),
    `Task read through: ${ctx.now.toISOString()}`,
  ];
}

module.exports = { rereadLines, readThroughFrom };
