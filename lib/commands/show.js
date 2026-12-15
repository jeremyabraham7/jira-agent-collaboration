'use strict';
// Printing helpers for the commands that read the Epic board (ctx.board()):
// one-line text, dates, an issue's line with its standing, blockers, and the
// code host's change requests.

const { personLabel } = require('../model/people');
const { parseJiraTime } = require('../time');
const { openBlockers } = require('../deps');
const { standing } = require('../model/standing');
const { KIND_LABEL } = require('../model/types');

const SEP = ' · ';

// One definition, in lib/text.js; re-exported so existing imports keep working.
const { oneLine } = require('../text');

// The UTC date of a Jira time; a value that does not parse keeps its first ten characters.
const dateOf = (iso) => {
  const ms = parseJiraTime(iso);
  return ms === null ? String(iso || '').slice(0, 10) : new Date(ms).toISOString().slice(0, 10);
};

// Epoch milliseconds of a Jira time, 0 when it does not parse.
const timeOf = (iso) => parseJiraTime(iso) || 0;

// `⛔ KEY status, assignee`; the assignee only when the board holds the blocker.
function blockerText(blocker, board, config) {
  const known = board && board.byKey[blocker.key];
  return `⛔ ${blocker.key} ${blocker.status || 'open'}${known ? `, ${personLabel(known.assignee, config)}` : ''}`;
}

// A person from standing().waitingOn: an account by its configured or Jira
// name, a code-host login that config.people does not know by the login.
const waiterName = (p, config) => (p.accountId ? personLabel(p, config) : p.login);

// The phrase for a standing() result: `late: due 2026-11-20`, `waiting on Jo
// Lindqvist`, `waiting: in review` (no one known), `undated`, `backlog`, or ''
// for on track and closed.
function standingText(result, config, { notWaitingOn = null } = {}) {
  switch (result.state) {
    case 'late': return `late: ${result.reason}`;
    case 'waiting': {
      if (!result.waitingOn.length) return `waiting: ${result.reason}`;
      const names = result.waitingOn.map((p) => waiterName(p, config));
      const left = notWaitingOn ? names.filter((n) => !notWaitingOn(n)) : names;
      return left.length ? `waiting on ${left.join(', ')}` : '';
    }
    case 'undated': return 'undated';
    case 'backlog': return 'backlog';
    default: return '';
  }
}

// One line for a board issue (focus, item or step):
// `KEY Kind Summary — Assignee · <standing> · release 1.4 · ⚑ flagged · ⛔ KEY status, assignee`.
// An on-track issue shows its due date in place of the empty standing; a
// closed one shows `done`. Parts that are empty are left out. `lead` (lines
// that come first after the assignee) and `notWaitingOn(name)` (people left
// out of `waiting on`) let a caller put its own news first (next: changes
// requested on an item still in review, by the reviewer it would wait on).
function issueLine(issue, { board, config, today, changeRequests = [], lead = [], notWaitingOn = null }) {
  const result = standing(issue, { board, config, today, changeRequests });
  let phrase = standingText(result, config, { notWaitingOn });
  if (result.state === 'closed') phrase = 'done';
  else if (!phrase && issue.due && result.state !== 'waiting') phrase = `due ${issue.due}`;
  const parts = [`${issue.key} ${KIND_LABEL[issue.kind] || KIND_LABEL.other} ${issue.summary} — ${personLabel(issue.assignee, config)}`, ...lead];
  if (phrase) parts.push(phrase);
  if ((issue.releases || []).length) parts.push(`release ${issue.releases.map((r) => r.name).join(', ')}`);
  if (issue.flagged) parts.push('⚑ flagged');
  if (issue.open) for (const b of openBlockers(issue, board, config)) parts.push(blockerText(b, board, config));
  return parts.join(SEP);
}

// The one line a read command prints when the code host cannot be read:
// `pull requests unavailable: gh is not installed`.
function unavailableText(codeHost, reason) {
  const noun = (codeHost && codeHost.noun && codeHost.noun.long) || 'change request';
  return `${noun}s unavailable: ${reason}`;
}

// `PR #12 <title> — open · draft`. Only for an available code host: the
// unconfigured one has no label().
const changeRequestText = (cr, codeHost) => `${codeHost.label(cr.id)} ${cr.title} — ${cr.state}${cr.draft ? `${SEP}draft` : ''}`;

// `a`, `a and b`, `a, b and c`: names in one line (sync-reviews, next).
const andList = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);

// One definition, in lib/shell.js; re-exported so existing imports keep working.
const { shellQuote } = require('../shell');

module.exports = {
  oneLine, dateOf, timeOf, blockerText, standingText, issueLine, unavailableText, changeRequestText, shellQuote, andList,
};
