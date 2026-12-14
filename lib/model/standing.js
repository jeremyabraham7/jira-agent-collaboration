'use strict';

// An issue's standing on the board: closed, waiting (and on whom), late,
// undated, backlog or on track (spec sections 2, 5, 8 and 12). It reads only
// the board Issue's fields (its Blocks links and Flagged field included), the
// board (to judge a blocker), the config and the code host's change requests;
// no description or comment text.
//
// standing(issue, { board, config, today, changeRequests = [] })
//   -> { state, waitingOn, reason }
// Rules, first match wins:
//   1. not open -> closed.
//   2. labels.later, no assignee, in a To Do status -> backlog (non-urgent polish).
//   3. stage in-review or verifying -> waiting, on: the assignees of its open
//      verify steps, else its reviewer field, else the requested reviewers of
//      an open change request whose keys include it, else no one. A change
//      request whose reviewer states were not read (reviewerStatesRead false:
//      GitLab's summary, or a failed /reviewers read) names no one; its
//      reviewers make the reason `in review (review state unknown: jo-l)`.
//   4. an open Blocks blocker (judged by the board when it holds the blocker)
//      -> waiting, on the blockers' assignees (no one for an unassigned or
//      off-board blocker), reason `blocked by TEAM-13[, TEAM-14]`.
//   5. the Flagged field set -> waiting on no one, reason `flagged` (the board
//      does not carry remote links, so a waited-on change request is not named).
//      Waiting (3-5) is never late: the wait is on someone else, not the owner.
//   6. due before today -> late.
//   7. work in sprint mode: no sprint field configured -> on track (no
//      lateness); no sprint -> backlog; every sprint closed, or started and
//      ended before today -> late (a future sprint never has); else on track.
//   8. work in dates mode with no due date -> undated.
//   9. need, decision or verify with no due date -> undated.
//  10. otherwise on track.

const { openBlockers } = require('./blockers');

const WAITING_STAGES = { 'in-review': 'in review', verifying: 'verifying' };
// The stages in which an item waits on its review (rule 3).
const REVIEW_STAGES = new Set(Object.keys(WAITING_STAGES));
const ALWAYS_DATED = new Set(['need', 'decision', 'verify']);

const day = (value) => (typeof value === 'string' ? value.slice(0, 10) : null);
const result = (state, reason, waitingOn = []) => ({ state, waitingOn, reason });

// A person as { accountId, displayName }, or { login } for a code-host login
// that config.people does not know.
function personForLogin(login, config) {
  const people = Object.values((config && config.people) || {});
  const known = people.find((p) => p.login === login);
  return known ? { accountId: known.accountId, displayName: known.name || known.accountId } : { login };
}

const personKey = (p) => (p.accountId ? `a:${p.accountId}` : `l:${p.login}`);

function unique(people) {
  const seen = new Set();
  return people.filter((p) => {
    const key = personKey(p);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// The one rule for who a change request's review waits on: its reviewers in
// state `requested`, and none when their states were not read (a reviewer who
// already approved reads `requested` in GitLab's summary). next, focus,
// opening and standing all go through this.
const statesRead = (cr) => cr.reviewerStatesRead !== false;
const requestedReviewers = (cr) => (statesRead(cr) ? (cr.reviewers || []).filter((r) => r.state === 'requested') : []);
// The same rule for an outcome: reviewers whose latest state asks for changes
// (a re-request or a later approval by that reviewer supersedes it), none when
// the states were not read. A draft asks nothing.
const changesRequestedBy = (cr) => (statesRead(cr) && !cr.draft ? (cr.reviewers || []).filter((r) => r.state === 'changes_requested') : []);

// { on: people, unknown: logins } for rule 3.
function waitingOn(issue, config, changeRequests) {
  const stepAssignees = (issue.steps || [])
    .filter((s) => s.kind === 'verify' && s.open && s.assignee)
    .map((s) => ({ accountId: s.assignee.accountId, displayName: s.assignee.displayName }));
  if (stepAssignees.length) return { on: unique(stepAssignees), unknown: [] };
  if (issue.reviewer) return { on: [{ accountId: issue.reviewer.accountId, displayName: issue.reviewer.displayName }], unknown: [] };
  const naming = (changeRequests || []).filter((cr) => cr.state === 'open' && (cr.keys || []).includes(issue.key));
  const on = naming.flatMap(requestedReviewers).map((r) => personForLogin(r.login, config));
  const unknown = [...new Set(naming.filter((cr) => !statesRead(cr)).flatMap((cr) => (cr.reviewers || []).map((r) => r.login)))];
  return { on: unique(on), unknown };
}

// Sprint mode: a sprint has ended when it is closed, or started (not future)
// with its end date before today. A planned sprint never started has not ended.
const sprintEnded = (s, today) => s.state === 'closed'
  || (s.state !== 'future' && day(s.endDate) !== null && day(s.endDate) < today);

// The reason for work whose every sprint has ended: the sprint that ended last.
function endedReason(sprints) {
  const last = sprints.reduce((a, b) => ((day(b.endDate) || '') >= (day(a.endDate) || '') ? b : a));
  return day(last.endDate) ? `sprint ${last.name} ended ${day(last.endDate)}` : `sprint ${last.name} closed`;
}

// Rules 4 and 5: blocked (an open Blocks link) or flagged, else null.
function blockedOrFlagged(issue, board, config) {
  const blockers = openBlockers(issue, board, config);
  if (blockers.length) {
    const on = blockers.map((l) => board && board.byKey[l.key]).filter((b) => b && b.assignee)
      .map((b) => ({ accountId: b.assignee.accountId, displayName: b.assignee.displayName }));
    return result('waiting', `blocked by ${blockers.map((l) => l.key).join(', ')}`, unique(on));
  }
  if (issue.flagged) return result('waiting', 'flagged');
  return null;
}

function standing(issue, { board, config, today, changeRequests = [] } = {}) {
  if (!issue.open) return result('closed', 'closed');

  const later = config.labels && config.labels.later;
  if (later && (issue.labels || []).includes(later) && !issue.assignee && issue.statusCategory === 'new') {
    return result('backlog', 'later');
  }

  if (WAITING_STAGES[issue.stage]) {
    const { on, unknown } = waitingOn(issue, config, changeRequests);
    const reason = WAITING_STAGES[issue.stage] + (unknown.length ? ` (review state unknown: ${unknown.join(', ')})` : '');
    return result('waiting', reason, on);
  }

  const held = blockedOrFlagged(issue, board, config);
  if (held) return held;

  if (issue.due && issue.due < today) return result('late', `due ${issue.due}`);

  const mode = config.dating && config.dating.mode;
  if (issue.kind === 'work' && mode === 'sprint') {
    // Spec section 13: with no sprint field the sprints are unknown, so sprint
    // mode degrades to no lateness rather than calling all work backlog.
    if (!(config.fields && config.fields.sprint)) return result('on-track', 'sprint field not configured');
    const sprints = issue.sprints || [];
    if (sprints.length === 0) return result('backlog', 'in no sprint');
    const current = sprints.find((s) => !sprintEnded(s, today));
    if (!current) return result('late', endedReason(sprints));
    return result('on-track', issue.due ? `due ${issue.due}` : `in sprint ${current.name}`);
  }

  if (!issue.due && (issue.kind === 'work' || ALWAYS_DATED.has(issue.kind))) {
    return result('undated', 'no due date');
  }

  return result('on-track', issue.due ? `due ${issue.due}` : 'on track');
}

module.exports = { standing, requestedReviewers, changesRequestedBy, REVIEW_STAGES };
