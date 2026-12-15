'use strict';
// jac focus <focus> and jac focuses: the read views of the Epic board.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { resolveFocus, initiativeForBranch } = require('../model/find');
const { standing, REVIEW_STAGES } = require('../model/standing');
const { personLabel } = require('../model/people');
const { loadChangeRequests, readReviewStates } = require('./crs');
const {
  dateOf, timeOf, issueLine, unavailableText, changeRequestText,
} = require('./show');
const { shortLine, cleanLine } = require('../text');
const { readInFullLine } = require('./comments');

const RECENT_COMMENTS = 5;
const ITEM_INDENT = '  ';
const STEP_INDENT = '      ';

// Display groups in output order. Work is ordered by stage, the rest by due
// date. `other` holds items of a type the config does not list.
const GROUPS = [
  { title: 'Decisions', kind: 'decision' },
  { title: 'Needs', kind: 'need' },
  { title: 'Work', kind: 'work', byStage: true },
  { title: 'Other', kind: 'other' },
];
const STAGE_ORDER = ['in-review', 'verifying', 'developing', 'backlog'];

const byKeyNumber = (a, b) => a.key.localeCompare(b.key, undefined, { numeric: true });
const byDue = (a, b) => (a.due || '9999').localeCompare(b.due || '9999') || byKeyNumber(a, b);
const stageRank = (i) => (STAGE_ORDER.includes(i.stage) ? STAGE_ORDER.indexOf(i.stage) : STAGE_ORDER.length);
const byStage = (a, b) => stageRank(a) - stageRank(b) || byKeyNumber(a, b);

// `Updates (<Name>)` comments hold dated bullet lines; one entry per line.
function parseUpdates(comment, config) {
  const lines = String(comment.text || '').split('\n').map((l) => l.trim());
  const head = /^Updates \((.+)\)$/i.exec(lines[0] || '');
  if (!head) return null;
  const author = personLabel({ accountId: comment.authorId, displayName: head[1] }, config);
  return lines.slice(1).map((l) => l.replace(/^[-*]\s+/, '')).filter(Boolean).map((l) => {
    const dated = /^(\d{4}-\d{2}-\d{2})[:\s]+(.*)$/.exec(l);
    return { date: dated ? dated[1] : dateOf(comment.created), author, text: dated ? dated[2] : l };
  });
}

function splitComments(comments, config) {
  const updates = [];
  const others = [];
  for (const c of comments) {
    const parsed = parseUpdates(c, config);
    if (parsed) updates.push(...parsed);
    else others.push(c);
  }
  updates.sort((a, b) => a.date.localeCompare(b.date));
  others.sort((a, b) => timeOf(a.created) - timeOf(b.created));
  return { updates, others: others.slice(-RECENT_COMMENTS) };
}

// Each group's open items (sorted) and its count of closed ones; empty groups dropped.
function groupItems(focus) {
  return GROUPS.map((g) => {
    const items = focus.items.filter((i) => i.kind === g.kind);
    const open = items.filter((i) => i.open).sort(g.byStage ? byStage : byDue);
    return { title: g.title, open, closed: items.length - open.length };
  }).filter((g) => g.open.length || g.closed);
}

// The keys a change request must name to belong to this focus.
const focusKeys = (focus) => new Set([focus.key, ...focus.items.flatMap((i) => [i.key, ...i.steps.map((s) => s.key)])]);

const withStanding = (issue, opts) => ({ ...issue, standing: standing(issue, opts) });

async function runFocus(args, deps) {
  const token = args.positionals[0];
  if (!token) throw new JacError('usage: jac focus <focus> [--initiative <name>] [--json]', { hint: 'the focus is a key (TEAM-1) or part of its summary' });
  const ctx = await createContext(deps, args.flags);
  const board = await ctx.board();
  const initiative = typeof args.flags.initiative === 'string' ? args.flags.initiative : initiativeForBranch(ctx.branch, ctx.config);
  const focus = resolveFocus(board, token, { initiative });
  const [comments, crs] = await Promise.all([ctx.jira.listComments(focus.key), loadChangeRequests(ctx)]);
  const { updates, others } = splitComments(comments, ctx.config);
  const keys = focusKeys(focus);
  // Items and steps in review or verifying wait on their change requests'
  // reviewers: read those states in detail when the list did not carry them.
  const reviewing = [...focus.items, ...focus.items.flatMap((i) => i.steps)]
    .filter((i) => i.open && REVIEW_STAGES.has(i.stage)).map((i) => i.key);
  const list = await readReviewStates(ctx, crs.list, reviewing);
  const changeRequests = list.filter((cr) => (cr.keys || []).some((k) => keys.has(k)));
  const opts = { board, config: ctx.config, today: ctx.today, changeRequests: list };

  if (args.flags.json) {
    const { items, ...rest } = focus;
    ctx.out(JSON.stringify({
      focus: withStanding(rest, opts),
      items: items.map((i) => ({ ...withStanding(i, opts), steps: i.steps.map((s) => withStanding(s, opts)) })),
      updates,
      comments: others,
      changeRequests,
      codeHostUnavailable: crs.unavailable,
    }, null, 2));
    return 0;
  }

  ctx.out(`${focus.key} ${focus.summary} — ${focus.status || focus.stage} (${focus.initiative})`);
  ctx.out(`Start: ${focus.start || 'none'} · Due: ${focus.due || 'none'}`);
  const groups = groupItems(focus);
  if (groups.length === 0) ctx.out('\nNo items.');
  for (const g of groups) {
    ctx.out(`\n${g.title}`);
    for (const item of g.open) {
      ctx.out(`${ITEM_INDENT}${issueLine(item, opts)}`);
      for (const step of item.steps.filter((s) => s.open)) ctx.out(`${STEP_INDENT}${issueLine(step, opts)}`);
    }
    if (g.closed) ctx.out(`${ITEM_INDENT}${g.closed} done`);
  }
  if (focus.links.length) {
    ctx.out('\nLinks');
    for (const l of focus.links) ctx.out(`${ITEM_INDENT}${l.phrase || l.type} ${l.key} ${l.summary}${l.status ? ` (${l.status})` : ''}`);
  }
  // Comment text is one line here, cut at 200 characters with a marker; the
  // full text is one `jac comments` away, named once after the comments.
  let cut = false;
  const short = (text) => {
    const s = shortLine(text);
    cut = cut || s.cut;
    return s.text;
  };
  if (updates.length) {
    ctx.out('\nUpdates');
    for (const u of updates) ctx.out(`${ITEM_INDENT}${u.date} ${cleanLine(u.author)}: ${short(u.text)}`);
  }
  if (others.length) {
    ctx.out('\nRecent comments');
    for (const c of others) {
      const author = cleanLine(personLabel({ accountId: c.authorId, displayName: c.authorName }, ctx.config));
      ctx.out(`${ITEM_INDENT}${dateOf(c.created)} ${author}: ${short(c.text)}`);
    }
  }
  if (cut) ctx.out(readInFullLine([focus.key]));
  // The code host comes last and is guarded: when it cannot be read, the Jira
  // data above is complete and one line says why change requests are missing.
  if (crs.unavailable) {
    ctx.out(`\n${unavailableText(ctx.codeHost, crs.unavailable)}`);
  } else if (changeRequests.length) {
    const noun = ctx.codeHost.noun.long;
    ctx.out(`\n${noun[0].toUpperCase()}${noun.slice(1)}s`);
    for (const cr of changeRequests) ctx.out(`${ITEM_INDENT}${changeRequestText(cr, ctx.codeHost)}`);
  }
  return 0;
}

// A focus's open items and how many are late or waiting (steps are not counted).
function focusCounts(items, opts) {
  const open = items.filter((i) => i.open);
  const states = open.map((i) => standing(i, opts).state);
  return {
    openItems: open.length,
    late: states.filter((s) => s === 'late').length,
    waiting: states.filter((s) => s === 'waiting').length,
  };
}

async function runFocuses(args, deps) {
  const ctx = await createContext(deps, args.flags);
  const board = await ctx.board();
  let { initiatives } = board;
  if (typeof args.flags.initiative === 'string') {
    const wanted = args.flags.initiative.toLowerCase();
    initiatives = initiatives.filter((i) => i.name.toLowerCase() === wanted);
    if (!initiatives.length) {
      throw new JacError(`unknown initiative "${args.flags.initiative}" (known: ${board.initiatives.map((i) => i.name).join(', ') || 'none'})`);
    }
  }
  // An Epic listed under two initiatives is shown once.
  const focuses = [...new Set(initiatives.flatMap((i) => i.focuses))];
  const opts = { board, config: ctx.config, today: ctx.today };
  if (args.flags.json) {
    ctx.out(JSON.stringify(focuses.map(({ items, ...rest }) => ({ ...rest, ...focusCounts(items, opts) })), null, 2));
    return 0;
  }
  for (const f of focuses) {
    const c = focusCounts(f.items, opts);
    ctx.out(`${f.key} ${f.summary} — ${f.stage} · ${c.openItems} open · ${c.late} late · ${c.waiting} waiting · start ${f.start || 'none'} · due ${f.due || 'none'}`);
  }
  return 0;
}

module.exports = { run: runFocus, runFocuses };
