'use strict';
// jac focus <focus> and jac focuses: the read views of the board.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { initiativeForBranch, resolveFocus } = require('../model/initiative');
const { stripMeta } = require('../model/meta');
const { personLabel } = require('../model/people');
const { parseJiraTime } = require('../model/snapshot');

const COMMENT_CHARS = 200;
const RECENT_COMMENTS = 5;

// Display groups in output order. The first merges three kinds and sorts by due date.
const GROUPS = [
  { title: 'Decide / Work through / Waiting on', kinds: ['decide', 'work-through', 'waiting-on'], byDue: true },
  { title: 'Need', kinds: ['need'] },
  { title: 'Review', kinds: ['review'] },
  { title: 'Dev', kinds: ['dev'] },
  { title: 'Deploy', kinds: ['deploy'] },
  { title: 'Other', kinds: ['other'] },
];

const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const dateOf = (iso) => {
  const ms = parseJiraTime(iso);
  return ms === null ? String(iso || '').slice(0, 10) : new Date(ms).toISOString().slice(0, 10);
};
const timeOf = (iso) => parseJiraTime(iso) || 0;

function openBlockers(item, config) {
  return item.links.filter((l) => l.type === config.links.blocks && l.direction === 'inward' && l.statusCategory !== 'done');
}

function itemLines(item, snapshot, config) {
  const who = personLabel(item.assignee, config);
  const parts = [`  ${item.key} [${item.kind}] ${item.name} — ${who} · due ${item.due || 'none'}`];
  const blocker = openBlockers(item, config)[0];
  if (blocker) {
    const known = snapshot.byKey[blocker.key];
    parts.push(` · ⛔ ${blocker.key} ${blocker.status || 'open'}${known ? `, ${personLabel(known.assignee, config)}` : ''}`);
  }
  if (item.meta.with.length) parts.push(` · With: ${item.meta.with.join(', ')}`);
  const lines = [parts.join('')];
  const summary = stripMeta(item.descriptionText).split('\n').map((l) => l.trim()).find(Boolean);
  if (summary) lines.push(`      ${summary}`);
  return lines;
}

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

function groupItems(focus) {
  const open = focus.items.filter((i) => i.open);
  return GROUPS.map((g) => {
    let items = open.filter((i) => g.kinds.includes(i.kind));
    if (g.byDue) items = items.slice().sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999') || a.key.localeCompare(b.key, undefined, { numeric: true }));
    return { ...g, items };
  }).filter((g) => g.items.length);
}

async function runFocus(args, deps) {
  const token = args.positionals[0];
  if (!token) throw new JacError('usage: jac focus <focus> [--initiative <name>] [--json]', { hint: 'the focus is a key (TEAM-3) or part of its summary' });
  const ctx = await createContext(deps, args.flags);
  const snapshot = await ctx.snapshot();
  const initiative = typeof args.flags.initiative === 'string' ? args.flags.initiative : initiativeForBranch(ctx.branch, ctx.config);
  const focus = resolveFocus(snapshot, token, { initiative });
  const comments = await ctx.jira.listComments(focus.key);
  const { updates, others } = splitComments(comments, ctx.config);

  if (args.flags.json) {
    const { items, ...rest } = focus;
    ctx.out(JSON.stringify({ focus: rest, items, updates, comments: others }, null, 2));
    return 0;
  }

  ctx.out(`${focus.key} ${focus.summary} — ${focus.status} (${focus.initiative})`);
  ctx.out(`Due: ${focus.due || 'none'}`);
  const groups = groupItems(focus);
  if (groups.length === 0) ctx.out('\nNo open items.');
  for (const g of groups) {
    ctx.out(`\n${g.title}`);
    for (const item of g.items) for (const line of itemLines(item, snapshot, ctx.config)) ctx.out(line);
  }
  if (updates.length) {
    ctx.out('\nUpdates');
    for (const u of updates) ctx.out(`  ${u.date} ${u.author}: ${oneLine(u.text).slice(0, COMMENT_CHARS)}`);
  }
  if (others.length) {
    ctx.out('\nRecent comments');
    for (const c of others) {
      const author = personLabel({ accountId: c.authorId, displayName: c.authorName }, ctx.config);
      ctx.out(`  ${dateOf(c.created)} ${author}: ${oneLine(c.text).slice(0, COMMENT_CHARS)}`);
    }
  }
  return 0;
}

async function runFocuses(args, deps) {
  const ctx = await createContext(deps, args.flags);
  const snapshot = await ctx.snapshot();
  let initiatives = snapshot.initiatives;
  if (typeof args.flags.initiative === 'string') {
    const wanted = args.flags.initiative.toLowerCase();
    initiatives = initiatives.filter((i) => i.name.toLowerCase() === wanted);
    if (!initiatives.length) {
      throw new JacError(`unknown initiative "${args.flags.initiative}" (known: ${snapshot.initiatives.map((i) => i.name).join(', ') || 'none'})`);
    }
  }
  const focuses = initiatives.flatMap((i) => i.focuses);
  if (args.flags.json) {
    ctx.out(JSON.stringify(focuses.map(({ items, ...rest }) => ({ ...rest, openItems: items.filter((i) => i.open).length })), null, 2));
    return 0;
  }
  for (const f of focuses) {
    const open = f.items.filter((i) => i.open).length;
    ctx.out(`${f.key} ${f.stage || 'unmapped'} ${f.summary} — ${open} open, ${personLabel(f.assignee, ctx.config)}`);
  }
  return 0;
}

module.exports = { run: runFocus, runFocuses };
