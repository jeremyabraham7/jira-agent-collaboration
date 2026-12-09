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
//   in step        - its one item is already in-review or verifying.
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
//                        command to hand it over again.
//   no review requested - its one item is in backlog or developing and nobody
//                    is asked (an approval or a changes-requested review is an
//                    outcome, not a request: the item stays where it is).
//
// --apply moves each needs-hand-off item with `work/submit-review` and writes
// nothing else: no comment (spec section 14: the hand-off comment is link's),
// no step, never an Epic, never the code host. It reads the board fresh, does
// every read (change requests, GitLab detail, each transition) before the
// first write, and moves items one at a time: one that Jira will not move is
// reported and the others still move. After a clean run a second run writes
// nothing (the moved items are in step).
//
// Facts come only from reads that succeeded. A code host that is missing,
// logged out or hangs (or every project failing) means nothing is synced: one
// line, exit 1. One project of several failing: the others are synced and one
// line names it. On GitLab the list read always says `requested`, so each
// candidate is read in detail and the detail's reviewer states decide; one
// that cannot be read, or whose reviewers' states the adapter could not read
// (reviewerStatesRead false), is skipped with a warning, and a host that goes
// away during the detail reads means nothing is synced. A change request the
// detail read shows merged, closed or a draft is not moved. A failed status
// history read skips that item with a warning. Reads run a few at a time.

const { createContext } = require('../cli/context');
const { mapLimit } = require('./open-loops');
const { JacError } = require('../errors');
const { personByLogin } = require('../model/people');
const { shellQuote, unavailableText } = require('./show');
const {
  codeHostProjects, loadChangeRequests, detailChangeRequests, boardItemKeysOf, unavailableReasonOf,
} = require('./crs');
const { preflight, runSteps } = require('./steps');
const { stageOf } = require('../model/stage');

const RERUN = 'jac sync-reviews --apply';
const PLACEABLE = new Set(['backlog', 'developing']);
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
  ['not-moved', 'not moved'],
  ['needs-handoff', 'to hand off'],
  ['ambiguous', 'ambiguous'],
  ['unplaced', 'unplaced'],
  ['closed', 'closed item'],
  ['handed-back', 'handed back'],
  ['unmapped', 'unmapped status'],
  ['flagged', 'flagged'],
  ['changed', 'changed'],
  ['in-step', 'in step'],
  ['no-request', 'no review requested'],
  ['unread', 'not read'],
];

const andList = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);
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
  if (!PLACEABLE.has(item.stage)) return { kind: 'in-step', item };
  return { kind: 'candidate', item };
}

// The status name `work/submit-review` targets, for lines printed before any
// transition is read.
function reviewStatusName(config) {
  const id = config.actions && config.actions.work && config.actions.work['submit-review'];
  return (id && config.statuses && config.statuses[id] && config.statuses[id].name) || 'review';
}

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

  // GitLab: reviewer states are real only after a detail read.
  const candidates = rows.filter((r) => r.kind === 'candidate');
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

  // The `jac link … --hand-to` lines, one per requested reviewer.
  const linkCommands = (row) => row.requested.map((login) => {
    const person = personByLogin(login, config);
    const base = `jac link ${shellQuote(row.item.key)} ${refOf(row.cr)} --hand-to`;
    return person ? `${base} ${shellQuote(person.alias)}` : `${base} <person> (${login} is not in people)`;
  }).join('; ');

  // --apply: every transition resolved first, then one item at a time.
  const handoff = rows.filter((r) => r.kind === 'needs-handoff');
  const itemKeys = [...new Set(handoff.map((r) => r.item.key))];
  const moved = new Map();
  const failed = new Map();
  if (apply && itemKeys.length) {
    const resolved = new Map();
    for (const key of itemKeys) {
      try {
        const [one] = await preflight(ctx, [{ key, level: 'work', action: 'submit-review' }]);
        resolved.set(key, one);
      } catch (err) {
        failed.set(key, errText(err));
      }
    }
    for (const [key, { transition, fields }] of resolved) {
      const target = (transition.to && transition.to.name) || transition.name;
      try {
        await runSteps(ctx, [{
          describe: `moved ${key} to ${target}`,
          refusal: { key, transition },
          run: () => ctx.jira.doTransition(key, transition.id, { fields }),
        }]);
        moved.set(key, target);
      } catch (err) {
        if (err && err.stale) throw err; // the stale-copy guard refuses every write: stop, as a refusal
        failed.set(key, errText(err));
      }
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
    const names = handoff.filter((r) => r.item.key === key).map((r) => nameOf(r.cr)).join(', ');
    lines.push(`not moved: ${key} (${names}): ${reason}`);
  }
  if (failed.size) {
    lines.push(`written: ${[...moved].map(([k, to]) => `moved ${k} to ${to}`).join('; ') || 'nothing'}`);
    lines.push(`to finish: ${RERUN}`);
  }
  if (!apply && itemKeys.length) {
    lines.push(`${RERUN} moves ${andList(itemKeys)} to ${reviewStatusName(config)} (no comment)`);
  }
  if (drafts.length) {
    lines.push(`skipped ${drafts.length} draft${drafts.length === 1 ? '' : 's'} (use --include-drafts): ${drafts.map(nameOf).join(', ')}`);
  }
  const noun = (host.noun && host.noun.long) || 'change request';
  const tally = COUNTS.filter(([k]) => counts[k]).map(([k, label]) => `${counts[k]} ${label}`).join(', ');
  lines.push(`checked ${checked.length} ${noun}${checked.length === 1 ? '' : 's'}${tally ? `: ${tally}` : ''}`);
  if (loaded.unavailable) lines.push(unavailableText(host, loaded.unavailable));
  ctx.out(lines.join('\n'));
  return failed.size ? 1 : 0;
}

module.exports = { run };
