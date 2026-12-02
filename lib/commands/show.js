'use strict';
// Printing helpers for the commands that read the Epic board (ctx.board()):
// one-line text, dates, an issue's line with its standing, blockers, and the
// code host's change requests. render.js re-exports the shared ones for the
// commands not yet ported, until Task 25 deletes it.

const { personLabel } = require('../model/people');
const { parseJiraTime } = require('../time');
const { openBlockers } = require('../deps');
const { standing } = require('../model/standing');
const { KIND_LABEL } = require('../model/types');

const SEP = ' · ';

const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

// The UTC date of a Jira time; a value that does not parse keeps its first ten characters.
const dateOf = (iso) => {
  const ms = parseJiraTime(iso);
  return ms === null ? String(iso || '').slice(0, 10) : new Date(ms).toISOString().slice(0, 10);
};

// Epoch milliseconds of a Jira time, 0 when it does not parse.
const timeOf = (iso) => parseJiraTime(iso) || 0;

// `⛔ KEY status, assignee`; the assignee only when the board (or old
// snapshot: anything with byKey) holds the blocker.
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
function standingText(result, config) {
  switch (result.state) {
    case 'late': return `late: ${result.reason}`;
    case 'waiting':
      return result.waitingOn.length
        ? `waiting on ${result.waitingOn.map((p) => waiterName(p, config)).join(', ')}`
        : `waiting: ${result.reason}`;
    case 'undated': return 'undated';
    case 'backlog': return 'backlog';
    default: return '';
  }
}

// One line for a board issue (focus, item or step):
// `KEY Kind Summary — Assignee · <standing> · release 1.4 · ⚑ flagged · ⛔ KEY status, assignee`.
// An on-track issue shows its due date in place of the empty standing; a
// closed one shows `done`. Parts that are empty are left out.
function issueLine(issue, { board, config, today, changeRequests = [] }) {
  const result = standing(issue, { board, config, today, changeRequests });
  let phrase = standingText(result, config);
  if (result.state === 'closed') phrase = 'done';
  else if (!phrase && issue.due) phrase = `due ${issue.due}`;
  const parts = [`${issue.key} ${KIND_LABEL[issue.kind] || KIND_LABEL.other} ${issue.summary} — ${personLabel(issue.assignee, config)}`];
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

// A POSIX shell word for `value`, for runnable command hints (`to finish: …`)
// that people and agents paste. Text from issues is untrusted: inside double
// quotes a backtick or `$` still runs or expands, so anything beyond plainly
// safe characters is single-quoted, each `'` written as `'\''`.
const SHELL_SAFE = /^[A-Za-z0-9_\-.\/:=@+,%]+$/;
const shellQuote = (value) => {
  const text = String(value === undefined || value === null ? '' : value);
  return SHELL_SAFE.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
};

module.exports = {
  oneLine, dateOf, timeOf, blockerText, standingText, issueLine, unavailableText, changeRequestText, shellQuote,
};
