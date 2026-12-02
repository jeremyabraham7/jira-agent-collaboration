'use strict';
// jac opening [--days <n>] [--json]: the Epics about to start and what blocks
// them (spec section 8, "Opening view"). Read-only: it never writes to Jira or
// the code host.
//
// An Epic is opening when it is in status category `new` and its Start date
// (fields.startDate) is on or before addWorkingDays(today, n) (default 10).
// A start date already past is still listed, marked `overdue to start`. Epics
// with no start date are not listed. Order: start date, then key.
//
// What blocks an Epic, each issue once, in this order:
//   1. open decisions and needs under it;
//   2. open issues with a Blocks link into the Epic or one of its open items
//      (an issue the board does not hold is read with one search);
//   3. its open flagged items.
// Each blocker carries its assignee and standing (lib/model/standing.js).
// Standing names the requested reviewers of an in-review blocker from the
// code host's change requests; GitLab reviewer states are read in detail
// first and a change request whose states were not read lends no reviewer.
// When the code host cannot be read, every Jira fact still prints and one
// "unavailable" line is added (on stderr under --json, so stdout stays a list).

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const jql = require('../jira/jql');
const { addWorkingDays } = require('../dating');
const { toIssue, requestedFields } = require('../model/board');
const { standing } = require('../model/standing');
const { openBlockers } = require('../model/blockers');
const { personLabel } = require('../model/people');
const { issueLine, unavailableText } = require('./show');
const { loadChangeRequests, detailChangeRequests } = require('./crs');

const DEFAULT_DAYS = 10;
const ASKS = new Set(['decision', 'need']);
const REVIEW_STAGES = new Set(['in-review', 'verifying']);
const SEP = ' · ';

const byKey = (a, b) => a.key.localeCompare(b.key, undefined, { numeric: true });

function parseDays(value) {
  if (value === undefined) return DEFAULT_DAYS;
  const text = String(value);
  if (value === true || !/^\d+$/.test(text)) {
    throw new JacError(`--days must be a whole number of working days (got "${value === true ? '' : text}")`);
  }
  return Number(text);
}

// The Epics in category `new` whose start falls on or before `horizon`.
function openingEpics(board, horizon) {
  return board.focuses()
    .filter((e) => e.open && e.statusCategory === 'new' && e.start && e.start <= horizon)
    .sort((a, b) => a.start.localeCompare(b.start) || byKey(a, b));
}

// The Epic's blockers before they are judged: [{ key, blocks, link }] in the
// module header's order, each key once. `link` is set for an issue the board
// does not hold (its only facts until it is read).
function blockerRefs(epic, board, config) {
  const refs = new Map();
  const add = (key, { blocks = null, link = null } = {}) => {
    if (!refs.has(key)) refs.set(key, { key, blocks: [], link: null });
    const ref = refs.get(key);
    if (blocks && !ref.blocks.includes(blocks)) ref.blocks.push(blocks);
    if (link && !board.byKey[key]) ref.link = ref.link || link;
  };
  const openItems = epic.items.filter((i) => i.open).sort(byKey);
  for (const item of openItems) if (ASKS.has(item.kind)) add(item.key);
  for (const target of [epic, ...openItems]) {
    for (const link of openBlockers(target, board, config).sort(byKey)) add(link.key, { blocks: target.key, link });
  }
  for (const item of openItems) if (item.flagged) add(item.key);
  return [...refs.values()];
}

// Blockers the board does not hold, read with one search: key -> Issue.
async function readOffBoard(ctx, refs) {
  const keys = [...new Set(refs.filter((r) => r.link).map((r) => r.key))];
  if (!keys.length) return new Map();
  const found = await ctx.jira.search(jql.byKeys(keys), requestedFields(ctx.config));
  return new Map(found.map((raw) => toIssue(raw, ctx.config)).map((i) => [i.key, i]));
}

// The change requests standing may trust for reviewer names: those naming a
// blocker in review or verifying are read in detail when their reviewer
// states were not (GitLab's list); one still unread lends no reviewers.
async function reviewFacts(ctx, list, blockers) {
  const reviewing = new Set(blockers.filter((b) => b.issue && REVIEW_STAGES.has(b.issue.stage)).map((b) => b.key));
  const unread = list.filter((cr) => !cr.reviewerStatesRead && cr.state === 'open' && (cr.keys || []).some((k) => reviewing.has(k)));
  let merged = list;
  if (unread.length) {
    const ref = (cr) => `${cr.project}#${cr.id}`;
    const detailed = new Map((await detailChangeRequests(ctx, unread)).map((cr) => [ref(cr), cr]));
    merged = list.map((cr) => detailed.get(ref(cr)) || cr);
  }
  return merged.map((cr) => (cr.reviewerStatesRead ? cr : { ...cr, reviewers: [] }));
}

const accountView = (p, config) => (p.accountId ? { ...p, displayName: personLabel(p, config) } : p);

function blockerView(b, ctx, board, changeRequests) {
  const { config, today } = ctx;
  const flagged = Boolean(b.issue && b.issue.flagged);
  if (!b.issue) {
    // Neither on the board nor returned by the search (no permission, deleted).
    return {
      key: b.key, kind: 'other', summary: b.link.summary, status: b.link.status || 'open',
      assignee: null, standing: null, blocks: b.blocks, flagged, onBoard: false,
    };
  }
  const result = standing(b.issue, { board, config, today, changeRequests });
  return {
    key: b.key,
    kind: b.issue.kind,
    summary: b.issue.summary,
    status: b.issue.status,
    assignee: b.issue.assignee ? personLabel(b.issue.assignee, config) : null,
    standing: { ...result, waitingOn: result.waitingOn.map((p) => accountView(p, config)) },
    blocks: b.blocks,
    flagged,
    onBoard: Boolean(board.byKey[b.key]),
  };
}

async function compute(ctx, days) {
  const horizon = addWorkingDays(ctx.today, days, ctx.config.holidays || []);
  const [board, loaded] = await Promise.all([ctx.board(), loadChangeRequests(ctx)]);
  const epics = openingEpics(board, horizon);
  const refsByEpic = epics.map((e) => blockerRefs(e, board, ctx.config));
  const offBoard = await readOffBoard(ctx, refsByEpic.flat());
  const withIssues = refsByEpic.map((refs) => refs.map((r) => ({ ...r, issue: board.byKey[r.key] || offBoard.get(r.key) || null })));
  const changeRequests = await reviewFacts(ctx, loaded.list, withIssues.flat());
  const views = epics.map((epic, i) => ({
    key: epic.key,
    summary: epic.summary,
    status: epic.status,
    statusCategory: epic.statusCategory,
    assignee: epic.assignee ? personLabel(epic.assignee, ctx.config) : null,
    initiative: epic.initiative,
    start: epic.start,
    overdueToStart: epic.start < ctx.today,
    flagged: epic.flagged,
    blockers: withIssues[i].map((b) => blockerView(b, ctx, board, changeRequests)),
  }));
  return { horizon, views, board, changeRequests, offBoard, unavailable: loaded.unavailable };
}

// ---- text -------------------------------------------------------------------

function epicLine(view, config) {
  const parts = [`${view.key} ${view.summary} — ${view.assignee || personLabel(null, config)}`, `starts ${view.start}`];
  if (view.overdueToStart) parts.push('overdue to start');
  parts.push(view.status || view.statusCategory);
  if (view.flagged) parts.push('⚑ flagged');
  return parts.join(SEP);
}

function blockerLine(b, { ctx, board, changeRequests, offBoard }) {
  const issue = board.byKey[b.key] || offBoard.get(b.key);
  const base = issue
    ? issueLine(issue, { board, config: ctx.config, today: ctx.today, changeRequests })
    : `${b.key} ${b.summary} — ${b.status}`;
  return b.blocks.length ? `${base}${SEP}blocks ${b.blocks.join(', ')}` : base;
}

function printText(ctx, days, result) {
  const out = [`Opening through ${result.horizon} (${days} working day${days === 1 ? '' : 's'})`];
  if (!result.views.length) out.push('', `Nothing opening through ${result.horizon} (${days} working day${days === 1 ? '' : 's'}).`);
  for (const view of result.views) {
    out.push('', epicLine(view, ctx.config));
    if (!view.blockers.length) out.push('  nothing blocking');
    for (const b of view.blockers) out.push(`  ${blockerLine(b, { ctx, ...result })}`);
  }
  if (result.unavailable) out.push('', unavailableText(ctx.codeHost, result.unavailable));
  ctx.out(out.join('\n'));
}

// ---- command ----------------------------------------------------------------

async function run(args, deps) {
  const days = parseDays(args.flags.days);
  const ctx = await createContext(deps, args.flags);
  const result = await compute(ctx, days);
  if (args.flags.json) {
    if (result.unavailable) ctx.warn(unavailableText(ctx.codeHost, result.unavailable));
    ctx.out(JSON.stringify(result.views, null, 2));
    return 0;
  }
  printText(ctx, days, result);
  return 0;
}

module.exports = { run, compute };
