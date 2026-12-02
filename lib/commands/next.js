'use strict';
// jac next: one person's digest of what to do now, read from the Epic board
// (ctx.board()) and the code host (ctx.codeHost). Read-only. Sections, in
// order, empty ones omitted:
//   Late             - their open items and steps with standing `late`.
//   Waiting on you   - Verify steps, needs and decisions assigned to them, then
//                      change requests asking them (a `requested` reviewer) for
//                      review that name an item on the board.
//   Yours            - their other open items and steps, on track or undated;
//                      in an active sprint first.
//   Waiting on others- their items with standing `waiting`, with who.
//   Ready to pick up - unassigned backlog work, not `later`, in an active
//                      sprint (sprint mode) or under a started Epic (dates mode).
//   <Change requests>- their open change requests, one hint each.
// Each issue is listed once: late wins, then waiting on you, then waiting on
// others, then yours. Epics are not listed (jac never moves an Epic).
// Standing (late, waiting, undated) comes from lib/model/standing.js; no fact
// is read from a description or comment. When the code host cannot be read,
// every Jira part prints and one line replaces the code-host parts.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const jql = require('../jira/jql');
const { resolvePerson, personLabel } = require('../model/people');
const { standing } = require('../model/standing');
const { issueLine, unavailableText } = require('./show');
const { loadChangeRequests, detailChangeRequests, itemKeysOf } = require('./crs');

const ASKS = new Set(['verify', 'need', 'decision']);

const byKey = (a, b) => a.key.localeCompare(b.key, undefined, { numeric: true });
const byDue = (a, b) => (a.due || '9999-12-31').localeCompare(b.due || '9999-12-31') || byKey(a, b);
const inActiveSprint = (issue) => (issue.sprints || []).some((s) => s.state === 'active');
const sameLogin = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();

// ---- who --------------------------------------------------------------------

// --for <person|me>; without it, the caller.
function personFor(flags, ctx) {
  if (flags.for === true) throw new JacError('--for needs a person: --for sam, or --for me');
  return resolvePerson(flags.for === undefined ? 'me' : String(flags.for), ctx.config, ctx.me);
}

// --with a,b: configured people (an unknown name is an error).
function withPeople(flags, ctx) {
  if (flags.with === undefined) return [];
  if (flags.with === true) throw new JacError('--with needs names: --with alex,sam');
  return String(flags.with).split(',').map((t) => t.trim()).filter(Boolean)
    .map((token) => resolvePerson(token, ctx.config, ctx.me));
}

// The person's code-host login: their people entry, else, for the caller,
// whoami() (spec section 9). Null when neither is known.
async function loginOf(person, ctx) {
  if (person.login) return person.login;
  if (person.accountId !== ctx.me.accountId) return null;
  try {
    const me = await ctx.codeHost.whoami();
    return (me && me.login) || null;
  } catch {
    return null;
  }
}

// ---- views ------------------------------------------------------------------

// The Epic an issue sits under: an item's focusKey, a step's item's.
const focusKeyOf = (issue, board) => issue.focusKey || (board.byKey[issue.parentKey] || {}).focusKey || null;

// A board issue for --json: its fields (no steps or description), the Epic it
// is under, its standing and, at the top level, who it waits on (configured
// names for accounts).
function issueView(entry, ctx, board) {
  const { issue, result } = entry;
  const { steps, items, descriptionText, ...fields } = issue;
  const waitingOn = result.waitingOn.map((p) => (p.accountId ? { ...p, displayName: personLabel(p, ctx.config) } : p));
  return { ...fields, focusKey: focusKeyOf(issue, board), standing: { ...result, waitingOn }, waitingOn };
}

// One hint for the person's own change request, most pressing first.
function hintOf(cr) {
  if (cr.draft) return 'draft';
  if (cr.mergeability === 'conflict') return 'conflict';
  if (cr.checks === 'failure') return 'failing checks';
  if (cr.approval && cr.approval.approved) return 'approved';
  return null;
}

function crView(cr, { host, home, board }) {
  return {
    kind: 'changeRequest',
    name: host.nameOf(cr.project, cr.id, home),
    provider: cr.provider,
    project: cr.project,
    id: cr.id,
    url: cr.url,
    title: cr.title,
    draft: Boolean(cr.draft),
    author: cr.author ? cr.author.login : null,
    items: itemKeysOf(cr, board),
  };
}

// ---- sections ---------------------------------------------------------------

// The person's open items and steps, each with its standing, sorted into the
// Jira sections.
function jiraSections(ctx, board, person, changeRequests) {
  const { config, today } = ctx;
  const mine = [...board.items(), ...board.steps()]
    .filter((i) => i.open && i.assignee && i.assignee.accountId === person.accountId)
    .map((issue) => ({ issue, result: standing(issue, { board, config, today, changeRequests }) }));
  const late = [];
  const asks = [];
  const waiting = [];
  const yours = [];
  for (const entry of mine) {
    const { state } = entry.result;
    if (state === 'late') late.push(entry);
    else if (ASKS.has(entry.issue.kind)) asks.push(entry);
    else if (state === 'waiting') waiting.push(entry);
    else if (state === 'on-track' || state === 'undated') yours.push(entry);
    // backlog (later, or in no sprint) is not the person's to do now.
  }
  const issueOf = (cmp) => (a, b) => cmp(a.issue, b.issue);
  late.sort(issueOf(byDue));
  asks.sort(issueOf(byDue));
  waiting.sort(issueOf(byKey));
  yours.sort(issueOf((a, b) => Number(inActiveSprint(b)) - Number(inActiveSprint(a)) || byDue(a, b)));
  return { late, asks, waiting, yours };
}

// Unassigned backlog work, not later, that is ready to start: in an active
// sprint (sprint mode with a sprint field), else under an Epic that is open and
// past To Do.
function readySection(ctx, board, changeRequests) {
  const { config, today } = ctx;
  const later = config.labels && config.labels.later;
  const sprintMode = config.dating && config.dating.mode === 'sprint' && config.fields && config.fields.sprint;
  const epicStarted = (item) => {
    const epic = board.byKey[item.focusKey];
    return Boolean(epic && epic.open && epic.statusCategory !== 'new');
  };
  return board.items()
    .filter((i) => i.open && i.kind === 'work' && !i.assignee && i.stage === 'backlog')
    .filter((i) => !(later && (i.labels || []).includes(later)))
    .filter((i) => (sprintMode ? inActiveSprint(i) : epicStarted(i)))
    .sort(byKey)
    .map((issue) => ({ issue, result: standing(issue, { board, config, today, changeRequests }) }));
}

// The code-host parts: review requests on the person and their own change
// requests (read in detail for the hints). Never throws.
async function codeHostSections(ctx, board, person) {
  const loaded = await loadChangeRequests(ctx);
  const out = { list: loaded.list, unavailable: loaded.unavailable, reviews: [], own: [] };
  // available() said no: nothing more to ask the code host.
  if (loaded.unavailable && !loaded.error) return out;
  const login = await loginOf(person, ctx);
  if (!login) return out;
  const open = loaded.list.filter((cr) => cr.state === 'open');
  const own = open.filter((cr) => sameLogin(cr.author && cr.author.login, login));
  const asksMe = (cr) => (cr.reviewers || []).some((r) => r.state === 'requested' && sameLogin(r.login, login));
  const reviews = open.filter((cr) => asksMe(cr) && itemKeysOf(cr, board).length > 0);
  // Detail gives the hints and, on GitLab, each reviewer's real state.
  const detailed = await detailChangeRequests(ctx, [...own, ...reviews]);
  out.own = detailed.slice(0, own.length);
  out.reviews = detailed.slice(own.length).filter(asksMe);
  return out;
}

// --with: keep what every named person is in on (assignee, reviewer, reporter
// or watcher). Watchers come from one search per person; the board does not
// carry them.
async function withFilter(ctx, board, people) {
  if (!people.length) return null;
  const inOn = await Promise.all(people.map(async (p) => {
    const found = await ctx.jira.search(jql.watchedOrReportedOpen(ctx.config.project.key, p.accountId), ['summary']);
    const keys = new Set(found.map((i) => String(i.key).toUpperCase()));
    return (issue) => keys.has(issue.key)
      || (issue.assignee && issue.assignee.accountId === p.accountId)
      || (issue.reviewer && issue.reviewer.accountId === p.accountId);
  }));
  const keepIssue = (issue) => inOn.every((f) => f(issue));
  return {
    issue: keepIssue,
    changeRequest: (view) => view.items.some((k) => board.byKey[k] && keepIssue(board.byKey[k])),
  };
}

async function compute(ctx, person, people) {
  const board = await ctx.board();
  const host = ctx.codeHost;
  const cr = await codeHostSections(ctx, board, person);
  const home = cr.unavailable && !cr.error ? null : await ctx.codeProject();
  const jira = jiraSections(ctx, board, person, cr.list);
  const ready = readySection(ctx, board, cr.list);
  const filter = await withFilter(ctx, board, people);
  const keepEntry = (e) => !filter || filter.issue(e.issue);
  const keepCr = (v) => !filter || filter.changeRequest(v);
  const view = (e) => issueView(e, ctx, board);
  const crs = (list) => list.map((c) => crView(c, { host, home, board }));
  return {
    sections: {
      late: jira.late.filter(keepEntry).map(view),
      waitingOnYou: [
        ...jira.asks.filter(keepEntry).map(view),
        ...crs(cr.reviews).filter(keepCr),
      ],
      yours: jira.yours.filter(keepEntry).map(view),
      waitingOnOthers: jira.waiting.filter(keepEntry).map(view),
      ready: ready.filter(keepEntry).map(view),
      changeRequests: crs(cr.own).map((v, i) => ({ ...v, hint: hintOf(cr.own[i]) })).filter(keepCr),
    },
    unavailable: cr.unavailable,
    changeRequests: cr.list,
    board,
  };
}

// ---- text -------------------------------------------------------------------

function printText(ctx, person, { sections, unavailable, changeRequests, board }) {
  const { config, today } = ctx;
  const host = ctx.codeHost;
  // The change requests let the waiting phrase name requested reviewers.
  const line = (v) => issueLine(board.byKey[v.key], { board, config, today, changeRequests });
  const out = [`Next for ${person.name || person.alias || ctx.me.displayName} (${today})`];
  const block = (title, lines) => {
    if (lines.length) out.push('', title, ...lines.map((l) => `  ${l}`));
  };
  block('Late', sections.late.map(line));
  block('Waiting on you', sections.waitingOnYou.map((v) => (v.kind === 'changeRequest'
    ? `${v.name} ${v.title} — review requested${v.draft ? ' · draft' : ''} · ${v.items.join(', ')}`
    : line(v))));
  block('Yours', sections.yours.map(line));
  block('Waiting on others', sections.waitingOnOthers.map(line));
  block('Ready to pick up', sections.ready.map(line));
  const noun = (host.noun && host.noun.long) || 'change request';
  block(`${noun[0].toUpperCase()}${noun.slice(1)}s`, sections.changeRequests.map((v) => `${v.name} ${v.title}${v.hint ? ` — ${v.hint}` : ''}`));
  if (Object.values(sections).every((s) => s.length === 0)) out.push('', 'Nothing to do.');
  if (unavailable) out.push('', unavailableText(host, unavailable));
  ctx.out(out.join('\n'));
}

// ---- command ----------------------------------------------------------------

async function run(args, deps) {
  const ctx = await createContext(deps, args.flags);
  const person = personFor(args.flags, ctx);
  const people = withPeople(args.flags, ctx);
  const result = await compute(ctx, person, people);
  if (args.flags.json) {
    ctx.out(JSON.stringify({
      for: { alias: person.alias, name: person.name, accountId: person.accountId, login: person.login || null },
      today: ctx.today,
      ...result.sections,
      codeHostUnavailable: result.unavailable || null,
    }, null, 2));
    return 0;
  }
  printText(ctx, person, result);
  return 0;
}

module.exports = { run };
