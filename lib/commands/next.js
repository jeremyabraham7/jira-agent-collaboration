'use strict';
// jac next: the digest of what to do now across every initiative. With --for
// it is one person's view; without, the team's.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { addWorkingDays } = require('../dating');
const { isInMotion } = require('../model/initiative');
const { personLabel, resolvePerson } = require('../model/people');
const { blocksName } = require('../config');
const { oneLine, openBlockers, blockerText, prWaitText } = require('./render');

const DECISION_KINDS = new Set(['decide', 'work-through']);
const keyNumber = (key) => Number(String(key).split('-').pop()) || 0;

// ---- the board as rows ------------------------------------------------------

// One row per sub-task, with the focus and initiative it sits under.
function collectRows(snapshot) {
  const rows = [];
  for (const initiative of snapshot.initiatives) {
    for (const focus of initiative.focuses) {
      for (const item of focus.items) rows.push({ item, focus, initiative: initiative.name });
    }
  }
  return rows;
}

// Overdue first, then by due date (undated last), then by key.
function byUrgency(today) {
  return (a, b) => {
    const rank = (r) => (r.item.due && r.item.due < today ? 0 : 1);
    return rank(a) - rank(b)
      || (a.item.due || '9999-12-31').localeCompare(b.item.due || '9999-12-31')
      || keyNumber(a.item.key) - keyNumber(b.item.key);
  };
}

// Lower-cased names a person can be found under: alias, configured name, the --with token itself.
function personNames(person) {
  return [person.alias, person.name, person.token].filter(Boolean).map((s) => s.toLowerCase());
}

// Who is in on an item: its With: line plus its assignee (by alias, name and Jira display name).
function participants(item, config) {
  const names = item.meta.with.map((w) => w.toLowerCase());
  if (item.assignee) {
    const known = Object.entries(config.people || {}).find(([, p]) => p.accountId === item.assignee.accountId);
    if (known) names.push(known[0].toLowerCase(), String(known[1].name || '').toLowerCase());
    names.push(String(item.assignee.displayName || '').toLowerCase());
  }
  return names;
}

const isWith = (item, person, config) => {
  const names = participants(item, config);
  return personNames(person).some((n) => names.includes(n));
};

// --with a,b: every named person must be in on the decision.
function parseWith(value, ctx) {
  if (value === undefined || value === true) return [];
  return String(value).split(',').map((t) => t.trim()).filter(Boolean).map((token) => {
    let person = { token };
    try { person = { ...resolvePerson(token, ctx.config, ctx.me), token }; } catch { /* not configured: match the literal name */ }
    return person;
  });
}

// ---- row -> JSON view -------------------------------------------------------

function reviewsOf(item, snapshot, config) {
  return item.links
    .filter((l) => l.type === config.links.review && l.statusCategory !== 'done')
    .map((l) => ({ link: l, known: snapshot.byKey[l.key] }))
    .filter(({ known }) => known && known.kind === 'review' && known.open)
    .map(({ link, known }) => ({ key: link.key, reviewer: personLabel(known.assignee, config) }));
}

function view(row, ctx, snapshot) {
  const { item, focus, initiative } = row;
  const { config, today } = ctx;
  const out = {
    key: item.key,
    kind: item.kind,
    name: item.name,
    status: item.status,
    due: item.due,
    overdue: Boolean(item.due && item.due < today),
    assignee: item.assignee ? personLabel(item.assignee, config) : null,
    initiative,
    focus: { key: focus.key, summary: focus.summary },
    with: item.meta.with,
    blockers: openBlockers(item, snapshot, config).map((b) => ({
      key: b.key,
      status: b.status || 'open',
      assignee: snapshot.byKey[b.key] ? personLabel(snapshot.byKey[b.key].assignee, config) : null,
      text: blockerText(b, snapshot, config),
    })),
    waitingOnPrs: item.meta.waitingOnPrs,
  };
  if (item.kind === 'dev') out.waitingOnReviews = reviewsOf(item, snapshot, config);
  return out;
}

// ---- sections ---------------------------------------------------------------

function blockedByMe(row, snapshot, config) {
  return row.item.links
    .filter((l) => l.type === blocksName(config) && l.direction === 'outward' && l.statusCategory !== 'done')
    .map((l) => {
      const known = snapshot.byKey[l.key];
      return { key: l.key, status: l.status || 'open', name: known ? known.name : l.summary, assignee: known ? personLabel(known.assignee, config) : null };
    });
}

function compute(ctx, snapshot, { person, withPeople }) {
  const { config, today } = ctx;
  const urgency = byUrgency(today);
  const open = collectRows(snapshot).filter((r) => r.item.open);
  const mine = person ? open.filter((r) => r.item.assignee && r.item.assignee.accountId === person.accountId) : [];
  const v = (r) => view(r, ctx, snapshot);
  const sorted = (rows) => rows.slice().sort(urgency).map(v);

  const decisions = open.filter((r) => DECISION_KINDS.has(r.item.kind)
    && (!person || isWith(r.item, person, config))
    && withPeople.every((p) => isWith(r.item, p, config)));
  const decideLimit = addWorkingDays(today, 2, config.holidays || []);

  const sections = {
    assigned: sorted(mine.filter((r) => !['review', 'waiting-on'].includes(r.item.kind))),
    reviews: sorted(mine.filter((r) => r.item.kind === 'review')),
    blocking: mine.map((r) => ({ r, blocks: blockedByMe(r, snapshot, config) })).filter((x) => x.blocks.length)
      .sort((a, b) => urgency(a.r, b.r)).map(({ r, blocks }) => ({ ...v(r), blocks })),
    discussionNow: person ? sorted(decisions.filter((r) => {
      const opens = r.item.meta.opens;
      const due = r.item.due || r.item.meta.due;
      return (!opens || opens <= today) && (!due || today <= due);
    })) : [],
    dueToBeDecided: sorted(decisions.filter((r) => r.item.due && r.item.due <= decideLimit)),
    ready: sorted(open.filter((r) => r.item.kind === 'dev' && !r.item.assignee)),
    waitingOn: sorted(mine.filter((r) => r.item.kind === 'waiting-on' || openBlockers(r.item, snapshot, config).length
      || r.item.meta.waitingOnPrs.length)),
    prs: [],
    focusesInMotion: [],
  };
  for (const initiative of snapshot.initiatives) {
    for (const focus of initiative.focuses) {
      if (!focus.open || !isInMotion(focus, config)) continue;
      sections.focusesInMotion.push({
        key: focus.key,
        summary: focus.summary,
        status: focus.status,
        stage: focus.stage,
        initiative: initiative.name,
        assignee: focus.assignee ? personLabel(focus.assignee, config) : null,
        openItems: focus.items.filter((i) => i.open).length,
      });
    }
  }
  return sections;
}

// ---- GitHub -----------------------------------------------------------------

const loginOf = (r) => r.login || r.slug || r.name || null;

// { prs, unavailable }: open PRs in the configured repos. Team view lists every
// one; a person's view keeps open non-draft PRs requesting their login. A
// person with no github login gets no PR section and gh is never asked.
async function loadPrs(ctx, person) {
  const repos = ctx.config.github.repos || [];
  if (!repos.length || (person && !person.github)) return { prs: [], unavailable: null };
  const gh = ctx.gh;
  if (!gh || !(await gh.available())) return { prs: [], unavailable: (gh && gh.unavailableReason) || 'gh is not configured' };
  const prs = [];
  try {
    for (const repo of repos) {
      for (const pr of await gh.listOpenPrs(repo)) {
        const requested = (pr.reviewRequests || []).map(loginOf).filter(Boolean);
        if (person && (pr.isDraft || !requested.some((l) => l.toLowerCase() === person.github.toLowerCase()))) continue;
        prs.push({
          repo, number: pr.number, title: pr.title, url: pr.url, author: pr.author ? pr.author.login : null,
          draft: Boolean(pr.isDraft), requested,
        });
      }
    }
  } catch (e) {
    // gh is there but the call failed (auth, network, a repo it cannot see).
    return { prs: [], unavailable: null, error: oneLine(e.message) };
  }
  return { prs, unavailable: null, error: null };
}

// ---- text -------------------------------------------------------------------

function itemText(i, extras) {
  const parts = [`${i.key} [${i.kind}] ${i.name} — due ${i.due || 'none'}${i.overdue ? ' (overdue)' : ''}`];
  for (const b of i.blockers) parts.push(b.text);
  for (const pr of i.waitingOnPrs || []) parts.push(prWaitText(pr));
  for (const r of i.waitingOnReviews || []) parts.push(`waiting on ${r.reviewer}'s review (${r.key})`);
  for (const e of extras ? extras(i) : []) parts.push(e);
  parts.push(i.focus.key);
  return parts.join(' · ');
}

function printGrouped(ctx, snapshot, title, items, extras) {
  if (!items.length) return;
  ctx.out(`\n${title}`);
  for (const initiative of snapshot.initiatives) {
    const group = items.filter((i) => i.initiative === initiative.name);
    if (!group.length) continue;
    ctx.out(`  ${initiative.name}`);
    for (const i of group) ctx.out(`    ${itemText(i, extras)}`);
  }
}

function printText(ctx, snapshot, s, { person, unavailable, error }) {
  ctx.out(person ? `Next for ${person.name || person.alias || ctx.me.displayName} (${ctx.today})` : `Team board (${ctx.today})`);
  const withWho = (i) => (i.with.length ? [`With: ${i.with.join(', ')}`] : []);
  printGrouped(ctx, snapshot, 'Assigned to you', s.assigned);
  printGrouped(ctx, snapshot, 'Reviews on you', s.reviews);
  printGrouped(ctx, snapshot, 'You are blocking', s.blocking, (i) => i.blocks.map((b) => `blocks ${b.key}${b.name ? ` ${b.name}` : ''}${b.assignee ? ` (${b.assignee})` : ''}`));
  printGrouped(ctx, snapshot, 'Open for discussion now', s.discussionNow, withWho);
  printGrouped(ctx, snapshot, 'Due to be decided', s.dueToBeDecided, (i) => [...withWho(i), ...(person ? [] : [i.assignee || 'unassigned'])]);
  printGrouped(ctx, snapshot, 'Ready to pick up', s.ready);
  printGrouped(ctx, snapshot, 'Waiting on', s.waitingOn);
  if (s.prs.length) {
    ctx.out(`\n${person ? 'PRs waiting on you' : 'Open PRs'}`);
    for (const p of s.prs) {
      const tail = person ? '' : ` · requested: ${p.requested.join(', ') || 'nobody'}${p.draft ? ' · draft' : ''}`;
      ctx.out(`  ${p.repo}#${p.number} ${p.title} — ${p.author || 'unknown'}${tail} · ${p.url}`);
    }
  }
  if (unavailable) ctx.out(`\n(GitHub unavailable: ${unavailable})`);
  if (error) ctx.out(`\n(GitHub error: ${error})`);
  if (s.focusesInMotion.length) {
    ctx.out('\nFocuses in motion');
    for (const f of s.focusesInMotion) {
      ctx.out(`  ${f.key} ${f.summary} — ${f.status}, ${f.assignee || 'unassigned'}, ${f.openItems} open (${f.initiative})`);
    }
  }
}

// ---- command ----------------------------------------------------------------

async function run(args, deps) {
  const ctx = await createContext(deps, args.flags);
  const person = typeof args.flags.for === 'string' ? resolvePerson(args.flags.for, ctx.config, ctx.me) : null;
  if (args.flags.with === true) throw new JacError('--with needs names: --with alex,sam');
  const withPeople = parseWith(args.flags.with, ctx);
  const snapshot = await ctx.snapshot();
  const sections = compute(ctx, snapshot, { person, withPeople });
  const { prs, unavailable, error } = await loadPrs(ctx, person);
  sections.prs = prs;

  if (args.flags.json) {
    const data = { for: person ? person.alias || person.accountId : null, today: ctx.today, sections };
    if (unavailable) data.githubUnavailable = unavailable;
    if (error) data.githubError = error;
    ctx.out(JSON.stringify(data, null, 2));
    return 0;
  }
  printText(ctx, snapshot, sections, { person, unavailable, error });
  return 0;
}

module.exports = { run };
