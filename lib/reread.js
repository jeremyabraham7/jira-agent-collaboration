'use strict';
// The re-read printed by link (and done): what other people said on the item
// and its focus since the caller last spoke there, so a change request is
// checked against the latest asks before it goes out. The footer line is meant
// to be pasted into the change request's body (`cr.body`); the next link reads
// it back with readThroughFrom as the cutoff.

const { personLabel } = require('./model/people');
const { parseJiraTime } = require('./time');
const { oneLine } = require('./commands/show');

const DAY_MS = 86400000;
const DEFAULT_DAYS = 7;
const COMMENT_CHARS = 200;
const READ_THROUGH_RE = /^\s*Task read through:\s*(\S+)\s*$/im;

// 2026-11-21 10:00 UTC
const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// `since` as epoch ms: a number, an ISO string, else null.
function toMs(since) {
  if (typeof since === 'number' && Number.isFinite(since)) return since;
  if (since instanceof Date) return since.getTime();
  return since ? parseJiraTime(String(since)) : null;
}

// The `Task read through: <ISO>` time in a change request's body, as epoch ms; null when absent or unreadable.
function readThroughFrom(body) {
  const m = READ_THROUGH_RE.exec(String(body || ''));
  return m ? parseJiraTime(m[1]) : null;
}

// Comments by others on `keys` since the later of the caller's last comment on
// each issue and `since`, else the last 7 days. Oldest first.
async function rereadLines(ctx, keys, { since } = {}) {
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
      const author = personLabel({ accountId: c.authorId, displayName: c.authorName }, ctx.config);
      entries.push({ ms, line: `  ${key} ${utc(ms)} ${author}: ${oneLine(c.text).slice(0, COMMENT_CHARS)}` });
    }
  }
  entries.sort((a, b) => a.ms - b.ms);
  return [
    'Comments since your last read:',
    ...(entries.length ? entries.map((e) => e.line) : ['  none']),
    `Task read through: ${ctx.now.toISOString()}`,
  ];
}

module.exports = { rereadLines, readThroughFrom };
