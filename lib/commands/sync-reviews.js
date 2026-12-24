'use strict';
// jac sync-reviews [--apply] [--include-drafts]: bring the board in line with
// review requests on the code host (spec sections 7 and 10). Replaces sync-prs.
// A lead's command, not a daily one.
//
// Each open change request (drafts only with --include-drafts) is placed by
// the items on the board its keys name (crs.boardItemKeysOf: open or closed,
// never an Epic or a step):
//   unplaced       - no item; one line with the `jac link` to run once the
//                    item's key is in the title (an Epic or step key it names
//                    is said).
//   ambiguous      - two or more items: reported, nothing placed (spec 7).
//   closed item    - its one item is closed: skipped, said.
//   in step        - its one item is already in-review or verifying (and,
//                    in review, no hand-back is due: see below).
//   needs hand-off - its one item is in backlog or developing and a review is
//                    requested (a reviewer in state `requested`); one line with
//                    the `jac link … --hand-to` to run. Before it is moved (or
//                    offered for --apply) the item must also be:
//                      - in a status config.statuses maps to backlog or
//                        developing (an unmapped status, such as a custom "On
//                        Hold", is one a person chose: reported, not moved);
//                      - not flagged (blocked or held: reported, not moved);
//                      - never handed back: its Jira status history (changelog)
//                        shows no move FROM a status mapped in-review or
//                        verifying TO one that is not in-review, verifying or
//                        done. The to-side reads the configured stage, else
//                        the status category (new or indeterminate counts,
//                        done does not); a status the config does not list
//                        counts. So a reopened item (In Review -> Done -> In
//                        Progress) is placed again.
//                        `done --changes` moves an item back without touching
//                        the code host, where another reviewer may still be
//                        requested; moving it again would undo the verifier.
//                        Such an item is left for its owner, with the link
//                        command to hand it over again. (`start --resume`
//                        leaves the same trace: an item resumed after one of
//                        its requests merged is not pushed straight back.)
//                      - not a part under review (below).
//   part under review - the latest hand-off comment on the item for this
//                    change request (review-comments.js; whoever posted it)
//                    ends with link --part's note (PART_NOTE): one of several
//                    requests on the item, so it never moves the item into
//                    review. A later plain hand-off comment for the same URL
//                    supersedes it. Decided per change request: another one
//                    naming the same item can still move it.
//   part with changes requested - the same, while the item is in review (moved
//                    there by another request) and the part has changes
//                    requested (by anyone): one line naming who asked; the item
//                    stays in review, never handed back for it.
//   no review requested - its one item is in backlog or developing and nobody
//                    is asked (an approval or a changes-requested review is an
//                    outcome, not a request: the item stays where it is).
//
//   needs hand-back - its one item is in the in-review stage, the change
//                    request is open and not a draft, and at least one
//                    reviewer's state is `changes_requested` (the adapter's
//                    latest state per reviewer: a re-request or a later
//                    approval by that reviewer supersedes it). One line with
//                    the `jac done <item> --changes …` to run. Not moved when:
//                      - the item is flagged (reported, as for a hand-off);
//                      - no reviewer asking for changes is a configured person
//                        (config.people by login): a bot or a drive-by
//                        reviewer is reported (`to hand back by hand`) with the
//                        done command, never moved;
//                      - the change request was already handed back
//                        (`already handed back`): a hand-back comment naming
//                        its URL is newer than its latest hand-off comment
//                        (plain or part). Both are recognized by their shape
//                        at the start of the comment (review-comments.js),
//                        matched by URL, not by display name or author. So an item dragged back to review by hand is
//                        left alone, and round two (handed over again with
//                        link, changes requested again) hands back again.
//                    Approval is never a write: an approved change request
//                    with its item in review is in step.
//
// --apply moves each needs-hand-off item with `work/submit-review` and writes
// nothing else: no comment (spec section 14: the hand-off comment is link's),
// no step, never an Epic, never the code host. The one exception is a
// hand-back: each needs-hand-back item moves with `work/request-changes`, and
// then one comment mentioning the item's owner is posted:
// `Changes requested by <reviewer> on PR #41 (<url>)`, the name a link to the
// URL (a pointer: the review itself stays on the code host). Nothing is
// reassigned. The move and the comment are two writes, the move first
// (steps.transitionSteps: Jira drops a comment sent on a transition with no
// screen). When the move lands and the comment fails, the item has left
// review with no pointer: its line says so with the `jac comment` that posts
// it, `written:` and `to finish:` name both, and the run exits 1. A later run
// does not move it again (it is out of review; the status history shows the
// hand-back, so it is `handed back` and left for its owner) and does not post
// the comment either: only the printed `jac comment` does. It reads the board
// fresh, does every read (change requests, GitLab detail, each transition)
// before the first write, and moves items one at a time: one that Jira will
// not move is reported and the others still move. After a clean run a second
// run writes nothing (the moved items are in step).
//
// Facts come only from reads that succeeded. A code host that is missing,
// logged out or hangs (or every project failing) means nothing is synced: one
// line, exit 1. One project of several failing: the others are synced and one
// line names it. On GitLab the list read always says `requested`, so each
// candidate (and each change request whose item is in review) is read in detail and the detail's reviewer states decide; one
// that cannot be read, or whose reviewers' states the adapter could not read
// (reviewerStatesRead false), is skipped with a warning, and a host that goes
// away during the detail reads means nothing is synced. A change request the
// detail read shows merged, closed or a draft is not moved. A failed status
// history read skips that item with a warning, and so does a failed comment
// read (one per item that may still move, shared by the part and repeat
// checks). Reads run a few at a time.

const { createContext } = require('../cli/context');
const { mapLimit } = require('./open-loops');
const { JacError } = require('../errors');
const { personByLogin, personLabel } = require('../model/people');
const { addressee } = require('../deps');
const { shellQuote, unavailableText, andList } = require('./show');
const {
  codeHostProjects, loadChangeRequests, detailChangeRequests, boardItemKeysOf, unavailableReasonOf,
} = require('./crs');
const {
  preflight, runSteps, transitionSteps, unknownOutcome, OUTCOME_UNKNOWN,
} = require('./steps');
const { stageOf } = require('../model/stage');
const {
  handBackText, latestHandOff, alreadyHandedBack, addresseeNames,
} = require('./review-comments');

const RERUN = 'jac sync-reviews --apply';
const PLACEABLE = new Set(['backlog', 'developing']);
// The stage a code-review hand-back moves an item out of.
const IN_REVIEW = 'in-review';
const HANDED_OFF = new Set(['in-review', 'verifying']);
const HISTORY_CONCURRENCY = 4;

// Whether one status change `h` ({ fromId, toId }) handed an item back: from a
// status explicitly mapped in-review or verifying, to one whose stage (its
// configured stage, else its category's) is not in-review, verifying or done.
// A to-status the config does not list counts (conservative: the item is left
// for its owner).
function handedBack(h, config) {
  const statuses = config.statuses || {};
  if (!HANDED_OFF.has((statuses[h.fromId] || {}).stage)) return false;
  const to = statuses[h.toId];
  if (!to) return true;
  const stage = stageOf({ statusId: h.toId, statusCategory: to.category }, config);
  return !HANDED_OFF.has(stage) && stage !== 'done';
}
// Summary order and labels.
const COUNTS = [
  ['moved', 'moved'],
  ['moved-back', 'moved back'],
  ['not-moved', 'not moved'],
  ['needs-handoff', 'to hand off'],
  ['needs-handback', 'to hand back'],
  ['manual-handback', 'to hand back by hand'],
  ['ambiguous', 'ambiguous'],
  ['unplaced', 'unplaced'],
  ['closed', 'closed item'],
  ['handed-back', 'handed back'],
  ['repeat', 'already handed back'],
  ['unmapped', 'unmapped status'],
  ['flagged', 'flagged'],
  ['changed', 'changed'],
  ['part', ['part under review', 'parts under review']],
  ['part-changes', ['part with changes requested', 'parts with changes requested']],
  ['in-step', 'in step'],
  ['no-request', 'no review requested'],
  ['unread', 'not read'],
];

const errText = (err) => String((err && err.message) || err);

// The thrown "nothing was synced" line for a code host that cannot be read.
const nothingSynced = (host, reason) => new JacError(`${unavailableText(host, reason)}; nothing was synced`);

// Classifies one change request against the board: { kind, item?, items?, others? }.
function place(cr, board) {
  const items = boardItemKeysOf(cr, board);
  if (items.length > 1) return { kind: 'ambiguous', items };
  if (items.length === 0) {
    const others = (cr.keys || []).map((k) => board.byKey[k]).filter(Boolean)
      .map((i) => `${i.key} is ${Array.isArray(i.items) ? 'an Epic' : 'a step'}`);
    return { kind: 'unplaced', others };
  }
  const item = board.byKey[items[0]];
  if (!item.open) return { kind: 'closed', item };
  // In review: in step unless the review asked for changes (decided below).
  if (item.stage === IN_REVIEW) return { kind: 'review', item };
  if (!PLACEABLE.has(item.stage)) return { kind: 'in-step', item };
  return { kind: 'candidate', item };
}

// The status name `work/submit-review` targets, for lines printed before any
// transition is read.
function actionStatusName(config, action, fallback) {
  const id = config.actions && config.actions.work && config.actions.work[action];
  return (id && config.statuses && config.statuses[id] && config.statuses[id].name) || fallback;
}

// A reviewer by configured name, else by login marked as not in people.
const reviewerName = (login, config) => {
  const person = personByLogin(login, config);
  return (person && person.name) || `${login} (not in people)`;
};

async function run(args, deps) {
  const ctx = await createContext(deps, args.flags);
  const { config } = ctx;
  const host = ctx.codeHost;
  const apply = Boolean(args.flags.apply);

  // --apply decides from live data: a cached board can miss a move made since.
  const [board, loaded] = await Promise.all([ctx.board(apply ? { fresh: true } : {}), loadChangeRequests(ctx)]);
  const projects = await codeHostProjects(ctx);
  if (!loaded.unavailable && !projects.length) {
    throw nothingSynced(host, 'no code-host project for this repository (set codeHost.projects or codeHost.defaultProject)');
  }
  if (loaded.unavailable) {
    const gone = loaded.failed === null || loaded.failed.length >= projects.length || unavailableReasonOf(loaded.error, host);
    if (gone) throw nothingSynced(host, loaded.unavailable);
  }

  const home = await ctx.codeProject();
  const nameOf = (cr) => host.nameOf(cr.project, cr.id, home);
  const sameProject = (cr) => Boolean(home) && String(cr.project).toLowerCase() === String(home).toLowerCase();
  const refOf = (cr) => shellQuote(sameProject(cr) ? String(cr.id) : host.shortRef(cr.project, cr.id));

  const open = loaded.list.filter((cr) => cr.state === 'open');
  const drafts = args.flags['include-drafts'] ? [] : open.filter((cr) => cr.draft);
  const checked = open.filter((cr) => !drafts.includes(cr));
  const rows = checked.map((cr) => ({ cr, ...place(cr, board) }));

  // GitLab: reviewer states are real only after a detail read. Read for every
  // candidate and every change request whose item is in review (a draft never
  // hands back, so it is not read).
  const candidates = rows.filter((r) => r.kind === 'candidate' || (r.kind === 'review' && !r.cr.draft));
  if (host.provider === 'gitlab' && candidates.length) {
    let gone = null;
    const unread = new Set();
    const detailed = await detailChangeRequests(ctx, candidates.map((r) => r.cr), {
      onError: (err, cr) => {
        gone = gone || unavailableReasonOf(err, host);
        if (gone) return;
        unread.add(cr);
        ctx.warn(`could not read ${nameOf(cr)} in detail: ${errText(err)}; skipped`);
      },
    });
    if (gone) throw nothingSynced(host, gone);
    candidates.forEach((row, i) => {
      if (unread.has(row.cr)) {
        row.kind = 'unread';
        return;
      }
      row.cr = detailed[i];
      // The MR object says `requested` for everyone: without /reviewers the states are unknown.
      if (!row.cr.reviewerStatesRead) {
        row.kind = 'unread';
        ctx.warn(`could not read the reviewers' states of ${nameOf(row.cr)}; skipped`);
      } else if (row.cr.state !== 'open') {
        row.kind = 'changed';
        row.why = `is ${row.cr.state} now: skipped`;
      } else if (row.kind === 'review') {
        // A draft never hands back: decided with the others below.
      } else if (row.cr.draft && !args.flags['include-drafts']) {
        row.kind = 'changed';
        row.why = 'is a draft now: skipped (use --include-drafts)';
      }
    });
  }
  for (const row of candidates.filter((r) => r.kind === 'candidate')) {
    row.requested = (row.cr.reviewers || []).filter((r) => r.state === 'requested').map((r) => r.login);
    if (!row.requested.length) row.kind = 'no-request';
    // The write decision reads the configured stage only: no category fallback.
    else if (!PLACEABLE.has(((config.statuses || {})[row.item.statusId] || {}).stage)) row.kind = 'unmapped';
    else if (row.item.flagged) row.kind = 'flagged';
    else row.kind = 'needs-handoff';
  }
  // In review: a hand-back when a reviewer's latest state asks for changes.
  for (const row of rows.filter((r) => r.kind === 'review')) {
    row.changesBy = (row.cr.reviewers || []).filter((r) => r.state === 'changes_requested').map((r) => r.login);
    if (row.cr.draft || !row.changesBy.length) row.kind = 'in-step';
    else if (((config.statuses || {})[row.item.statusId] || {}).stage !== IN_REVIEW) row.kind = 'unmapped';
    else if (row.item.flagged) row.kind = 'flagged';
    else row.kind = 'needs-handback';
    // Only a configured person's review hands back automatically; a bot or a
    // drive-by reviewer is reported with the done command, never moved.
    row.team = row.changesBy.filter((l) => personByLogin(l, config));
    if (row.kind === 'needs-handback' && !row.team.length) row.kind = 'manual-handback';
  }

  // Each remaining item's status history, read once: an item handed back
  // (handedBack, the header's rule) stays where it is.
  const toCheck = [...new Set(rows.filter((r) => r.kind === 'needs-handoff').map((r) => r.item.key))];
  const left = new Map();
  await mapLimit(toCheck, HISTORY_CONCURRENCY, async (key) => {
    try {
      const history = await ctx.jira.statusHistory(key);
      const out = history.find((h) => handedBack(h, config));
      left.set(key, out ? { name: out.fromName || (config.statuses[out.fromId] || {}).name || out.fromId } : null);
    } catch (err) {
      left.set(key, { error: errText(err) });
    }
  });
  for (const key of toCheck) {
    const found = left.get(key);
    if (found && found.error) ctx.warn(`could not read the status history of ${key}: ${found.error}; skipped`);
  }
  for (const row of rows.filter((r) => r.kind === 'needs-handoff')) {
    const found = left.get(row.item.key);
    if (found && found.error) row.kind = 'unread';
    else if (found) {
      row.kind = 'handed-back';
      row.leftStatus = found.name;
    }
  }

  // Hand-offs and hand-backs are read from the item's comments
  // (review-comments.js: recognized by their shape at the start of a comment,
  // matched by the change request's URL, whoever posted them), one read per
  // item that may still move, all before any write. An item whose comments
  // cannot be read is skipped with one warning (never moved).
  // - A part under review (the latest hand-off of the change request is a
  //   link --part one) never moves its item, either way; with changes
  //   requested while the item is in review it gets its own line (part-changes).
  // - Otherwise a hand-back is not repeated (alreadyHandedBack).
  const due = rows.filter((r) => ['needs-handoff', 'needs-handback', 'manual-handback'].includes(r.kind));
  await mapLimit([...new Set(due.map((r) => r.item.key))], HISTORY_CONCURRENCY, async (key) => {
    const mine = due.filter((r) => r.item.key === key);
    let comments;
    try {
      comments = await ctx.jira.listComments(key);
    } catch (err) {
      ctx.warn(`could not read the comments of ${key}: ${errText(err)}; skipped`);
      for (const row of mine) row.kind = 'unread';
      return;
    }
    const names = addresseeNames(config, board.byKey[key]);
    for (const row of mine) {
      const latest = latestHandOff(comments, row.cr.url, names);
      if (latest && latest.kind === 'part') row.kind = row.kind === 'needs-handoff' ? 'part' : 'part-changes';
      else if (row.kind === 'needs-handback' && alreadyHandedBack(comments, row.cr.url, names)) row.kind = 'repeat';
    }
  });
  // Then one hand-back comment per item naming every change request still
  // due, in list order (each name a link: it reads back as `PR #44 (<url>)`).
  const backSegments = new Map();
  for (const row of rows.filter((r) => r.kind === 'needs-handback')) {
    const key = row.item.key;
    const segment = { by: andList(row.team.map((l) => reviewerName(l, config))), label: nameOf(row.cr), url: row.cr.url };
    backSegments.set(key, [...(backSegments.get(key) || []), segment]);
  }
  const backTexts = new Map([...backSegments].map(([key, segments]) => [key, handBackText(addressee(board.byKey[key].assignee, config), segments)]));

  // The `jac done … --changes` line for a hand-back done by hand.
  const byOf = (row) => andList((row.kind === 'manual-handback' ? row.changesBy : row.team).map((l) => reviewerName(l, config)));
  const doneCommand = (row) => {
    const logins = row.kind === 'manual-handback' ? row.changesBy : row.team;
    const by = andList(logins.map((l) => (personByLogin(l, config) || {}).name || l));
    return `jac done ${shellQuote(row.item.key)} --changes ${shellQuote(`see the review by ${by}`)}`;
  };

  // The `jac link … --hand-to` lines, one per requested reviewer.
  const linkCommands = (row) => row.requested.map((login) => {
    const person = personByLogin(login, config);
    const base = `jac link ${shellQuote(row.item.key)} ${refOf(row.cr)} --hand-to`;
    return person ? `${base} ${shellQuote(person.alias)}` : `${base} <person> (${login} is not in people)`;
  }).join('; ');

  // --apply: every transition resolved first, then one item at a time.
  const handoff = rows.filter((r) => r.kind === 'needs-handoff');
  const itemKeys = [...new Set(handoff.map((r) => r.item.key))];
  const backKeys = [...new Set(rows.filter((r) => r.kind === 'needs-handback').map((r) => r.item.key))];
  const moved = new Map();
  const movedBack = new Map();
  const failed = new Map();
  // Moved back, but the hand-back comment failed: key -> { command, reason, unknown }.
  const uncommented = new Map();
  if (apply && itemKeys.length + backKeys.length) {
    const wants = [
      ...itemKeys.map((key) => ({ key, action: 'submit-review' })),
      ...backKeys.map((key) => ({ key, action: 'request-changes', comment: backTexts.get(key) })),
    ];
    const resolved = [];
    for (const want of wants) {
      try {
        const [one] = await preflight(ctx, [{ key: want.key, level: 'work', action: want.action }]);
        resolved.push({ ...want, ...one });
      } catch (err) {
        failed.set(want.key, errText(err));
      }
    }
    for (const { key, comment, transition, fields } of resolved) {
      const target = (transition.to && transition.to.name) || transition.name;
      const [move, post] = transitionSteps(ctx, { key, transition, fields }, {
        describe: comment ? `moved ${key} back to ${target}` : `moved ${key} to ${target}`,
        comment: comment || null,
      });
      try {
        await runSteps(ctx, [move]);
        (comment ? movedBack : moved).set(key, target);
      } catch (err) {
        if (err && err.stale) throw err; // the stale-copy guard refuses every write: stop, as a refusal
        failed.set(key, errText(err));
        continue;
      }
      if (!post) continue;
      try {
        await post.run();
      } catch (err) {
        if (err && err.stale) throw err;
        uncommented.set(key, { command: post.command, reason: errText(err), unknown: unknownOutcome(err) });
      }
      ctx.invalidate();
    }
  }

  const lines = [];
  const counts = Object.fromEntries(COUNTS.map(([k]) => [k, 0]));
  const announced = new Set();
  for (const row of rows) {
    const { cr } = row;
    const name = nameOf(cr);
    let kind = row.kind;
    if (kind === 'ambiguous') {
      const commands = row.items.map((k) => `jac link ${shellQuote(k)} ${refOf(cr)}`).join(' or ');
      lines.push(`${name} names ${andList(row.items)}: placed nothing; keep one item key in the title, or link the one it delivers: ${commands}`);
    } else if (kind === 'unplaced') {
      const what = [`"${cr.title}"`, ...row.others].join('; ');
      lines.push(`${name} names no item on the board (${what}); put the item's key in the title, then run: jac link <item> ${refOf(cr)}`);
    } else if (kind === 'closed') {
      lines.push(`${name} names ${row.item.key}, which is closed: skipped`);
    } else if (kind === 'changed') {
      lines.push(`${name} ${row.why}`);
    } else if (kind === 'unmapped') {
      lines.push(`${name}: ${row.item.key} is in ${row.item.status}, a status jac does not map to a stage: not moved`);
    } else if (kind === 'flagged') {
      lines.push(`${name}: ${row.item.key} is flagged (blocked or held): not moved`);
    } else if (kind === 'handed-back') {
      lines.push(`${name}: ${row.item.key} was handed back earlier (it left ${row.leftStatus}): left for its owner; to hand it over again: ${linkCommands(row)}`);
    } else if (kind === 'part') {
      lines.push(`${name}: one part of ${row.item.key} under review (handed over with --part); it does not move ${row.item.key}`);
    } else if (kind === 'part-changes') {
      const key = row.item.key;
      const by = andList(row.changesBy.map((l) => reviewerName(l, config)));
      lines.push(`${name}: ${by} requested changes on one part of ${key} (handed over with --part); ${key} stays in review: the owner works on ${name} without moving it`);
    } else if (kind === 'repeat') {
      lines.push(`${name}: ${row.item.key} was already handed back for ${name} and not handed over again since: not moved; to hand back by hand: ${doneCommand(row)}`);
    } else if (kind === 'manual-handback') {
      lines.push(`${name} needs a hand-back: ${row.item.key} is ${row.item.status} and ${byOf(row)} requested changes; not moved automatically (only a configured person's review hands back); run: ${doneCommand(row)}`);
    } else if (kind === 'needs-handback') {
      const key = row.item.key;
      const by = byOf(row);
      if (movedBack.has(key)) {
        kind = 'moved-back';
        const owner = row.item.assignee ? `told ${personLabel(row.item.assignee, config)} that ${by} requested changes` : `${by} requested changes (no owner to mention)`;
        const lost = uncommented.get(key);
        const whose = row.item.assignee ? personLabel(row.item.assignee, config) : 'its owner';
        const told = lost ? `the comment for ${whose} ${lost.unknown ? 'may not have been posted' : 'was not posted'} (${lost.reason}): ${lost.command}` : owner;
        lines.push(announced.has(key) ? `${name}: ${key} moved back to ${movedBack.get(key)} above` : `${name}: moved ${key} back to ${movedBack.get(key)}; ${told}`);
        announced.add(key);
      } else if (failed.has(key)) {
        kind = 'not-moved';
      } else {
        lines.push(`${name} needs a hand-back: ${key} is ${row.item.status} and ${by} requested changes; run: ${doneCommand(row)}`);
      }
    } else if (kind === 'needs-handoff') {
      const key = row.item.key;
      if (moved.has(key)) {
        kind = 'moved';
        const did = announced.has(key) ? `${key} moved to ${moved.get(key)} above` : `moved ${key} to ${moved.get(key)}`;
        announced.add(key);
        lines.push(`${name}: ${did}; for the hand-off comment: ${linkCommands(row)}`);
      } else if (failed.has(key)) {
        kind = 'not-moved';
      } else {
        lines.push(`${name} needs a hand-off: ${key} is ${row.item.status} and review is requested from ${andList(row.requested)}; run: ${linkCommands(row)}`);
      }
    }
    counts[kind] += 1;
  }
  for (const [key, reason] of failed) {
    const names = rows.filter((r) => ['needs-handoff', 'needs-handback'].includes(r.kind) && r.item.key === key).map((r) => nameOf(r.cr)).join(', ');
    lines.push(`not moved: ${key} (${names}): ${reason}`);
  }
  if (failed.size || uncommented.size) {
    const written = [
      ...[...moved].map(([k, to]) => `moved ${k} to ${to}`),
      ...[...movedBack].map(([k, to]) => `moved ${k} back to ${to}${uncommented.has(k) ? '' : ' with the comment'}`),
    ];
    lines.push(`written: ${written.join('; ') || 'nothing'}`);
    if ([...uncommented.values()].some((u) => u.unknown)) lines.push(OUTCOME_UNKNOWN);
    for (const { command } of uncommented.values()) lines.push(`to finish: ${command}`);
    if (failed.size) lines.push(`to finish: ${RERUN}`);
  }
  if (!apply && itemKeys.length) {
    lines.push(`${RERUN} moves ${andList(itemKeys)} to ${actionStatusName(config, 'submit-review', 'review')} (no comment)`);
  }
  if (!apply && backKeys.length) {
    lines.push(`${RERUN} moves ${andList(backKeys)} back to ${actionStatusName(config, 'request-changes', 'its owner')} (one comment each)`);
  }
  if (drafts.length) {
    lines.push(`skipped ${drafts.length} draft${drafts.length === 1 ? '' : 's'} (use --include-drafts): ${drafts.map(nameOf).join(', ')}`);
  }
  const noun = (host.noun && host.noun.long) || 'change request';
  const labelOf = (label, n) => (Array.isArray(label) ? label[n === 1 ? 0 : 1] : label);
  const tally = COUNTS.filter(([k]) => counts[k]).map(([k, label]) => `${counts[k]} ${labelOf(label, counts[k])}`).join(', ');
  lines.push(`checked ${checked.length} ${noun}${checked.length === 1 ? '' : 's'}${tally ? `: ${tally}` : ''}`);
  if (loaded.unavailable) lines.push(unavailableText(host, loaded.unavailable));
  ctx.out(lines.join('\n'));
  return failed.size || uncommented.size ? 1 : 0;
}

module.exports = { run };
