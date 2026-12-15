'use strict';
// jac next: one person's digest of what to do now, read from the Epic board
// (ctx.board()) and the code host (ctx.codeHost). Read-only. Sections, in
// order, empty ones omitted:
//   Late             - their open items and steps with standing `late`.
//   Waiting on you   - Verify steps, needs and decisions assigned to them;
//                      items in review or verifying whose reviewer field is
//                      them (verify.mode "status"); their items in the
//                      developing or in-review stage that an open change
//                      request asks changes on (a reviewer's latest state is
//                      changes requested: the review was handed back, or a
//                      part handed over with link --part asks for changes
//                      while the item stays in review), with who asked;
//                      then change requests asking
//                      them (a `requested` reviewer) for review that name an
//                      open item on the board.
//   Yours            - their other open items and steps, on track or undated;
//                      in an active sprint first.
//   Waiting on others- their items with standing `waiting` (in review,
//                      verifying, blocked or flagged), with who or what.
//   Ready to pick up - unassigned backlog work, not `later`, in an active
//                      sprint (sprint mode) or under a started Epic (dates mode).
//   <Change requests>- their open change requests, one hint each.
// Each issue is listed once: late wins, then waiting on you, then waiting on
// others, then yours. Epics are not listed (jac never moves an Epic). Their
// items with standing `backlog` are only counted (one line).
// Standing (late, waiting, undated) comes from lib/model/standing.js; no fact
// is read from a description or comment. When the code host cannot be read,
// every Jira part prints and one line replaces the code-host parts.
//
// The board and the code host are read concurrently. The person's own change
// requests and the review requests on them are then read in detail (hints;
// GitLab's per-reviewer state) and merged back into the list before standing
// is computed. compute(..., { detail: false }) skips those reads (the
// SessionStart hook, which needs counts and names only).

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const jql = require('../jira/jql');
const { resolvePerson, personLabel, personByLogin } = require('../model/people');
const { standing, requestedReviewers, changesRequestedBy, REVIEW_STAGES } = require('../model/standing');
const { openBlockers } = require('../model/blockers');
const { issueLine, unavailableText, andList } = require('./show');
const { loadChangeRequests, detailChangeRequests, readReviewStates, itemKeysOf } = require('./crs');

const ASKS = new Set(['verify', 'need', 'decision']);

const byKey = (a, b) => a.key.localeCompare(b.key, undefined, { numeric: true });
const byDue = (a, b) => (a.due || '9999-12-31').localeCompare(b.due || '9999-12-31') || byKey(a, b);
const inActiveSprint = (issue) => (issue.sprints || []).some((s) => s.state === 'active');
// A code-host login by its configured name, else the login.
const reviewerName = (login, config) => {
  const known = personByLogin(login, config);
  return (known && known.name) || `${login} (not in people)`;
};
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
// `blockers` lists the open Blocks blockers ({ key, status, assignee }).
function issueView(entry, ctx, board) {
  const { issue, result, changes } = entry;
  const { steps, items, descriptionText, ...fields } = issue;
  const { config } = ctx;
  const waitingOn = result.waitingOn.map((p) => (p.accountId ? { ...p, displayName: personLabel(p, config) } : p));
  const blockers = openBlockers(issue, board, config).map((l) => {
    const known = board.byKey[l.key];
    return { key: l.key, status: (known ? known.status : l.status) || 'open', assignee: known ? personLabel(known.assignee, config) : null };
  });
  const view = { ...fields, focusKey: focusKeyOf(issue, board), standing: { ...result, waitingOn }, waitingOn, blockers };
  if (changes && changes.length) view.changesRequested = changes;
  return view;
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

// The person's open items and steps (assigned to them, or in review or
// verifying with them in the reviewer field), each with its standing, sorted
// into the Jira sections; each issue once. `backlog` counts the assigned ones
// with standing backlog.
function jiraSections(ctx, board, person, changeRequests, names) {
  const { config, today } = ctx;
  // An item back with its owner after a review asked for changes, or still in
  // review while one of its requests asks for changes (a part handed over with
  // link --part, which never moves the item): the open change requests naming
  // it whose reviewers' latest state asks for them.
  const changesOn = (i) => ((i.stage === 'developing' || i.stage === 'in-review') && !i.isSubtask
    ? (changeRequests || []).filter((cr) => cr.state === 'open' && (cr.keys || []).includes(i.key))
      .map((cr) => ({ cr, by: changesRequestedBy(cr) })).filter((c) => c.by.length)
      .map(({ cr, by }) => ({ name: names(cr), url: cr.url, by: by.map((r) => reviewerName(r.login, config)) }))
    : []);
  const isMe = (account) => Boolean(account) && account.accountId === person.accountId;
  // The reviewer field names who reviews only when no open Verify step does
  // (step mode): the same person standing() says the item waits on.
  const openVerifyStep = (i) => (i.steps || []).some((s) => s.kind === 'verify' && s.open);
  const reviewing = (i) => REVIEW_STAGES.has(i.stage) && isMe(i.reviewer) && !openVerifyStep(i);
  const mine = [...board.items(), ...board.steps()]
    .filter((i) => i.open && (isMe(i.assignee) || reviewing(i)))
    .map((issue) => ({ issue, result: standing(issue, { board, config, today, changeRequests }), changes: changesOn(issue) }));
  const late = [];
  const asks = [];
  const waiting = [];
  const yours = [];
  let backlog = 0;
  for (const entry of mine) {
    const { state } = entry.result;
    if (reviewing(entry.issue)) asks.push(entry);
    else if (state === 'late') late.push(entry);
    else if (ASKS.has(entry.issue.kind)) asks.push(entry);
    else if (entry.changes.length && (state !== 'waiting' || entry.issue.stage === 'in-review')) asks.push(entry);
    else if (state === 'waiting') waiting.push(entry);
    else if (state === 'on-track' || state === 'undated') yours.push(entry);
    // backlog (later, or in no sprint) is not the person's to do now: counted.
    else if (state === 'backlog') backlog += 1;
  }
  const issueOf = (cmp) => (a, b) => cmp(a.issue, b.issue);
  late.sort(issueOf(byDue));
  asks.sort(issueOf(byDue));
  waiting.sort(issueOf(byKey));
  yours.sort(issueOf((a, b) => Number(inActiveSprint(b)) - Number(inActiveSprint(a)) || byDue(a, b)));
  return { late, asks, waiting, yours, backlog };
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

// The code host's change requests and the person's login, read without the
// board (so compute() can run both at once). Never throws.
async function readCodeHost(ctx, person) {
  const loaded = await loadChangeRequests(ctx);
  // available() said no: nothing more to ask the code host.
  if (loaded.unavailable && !loaded.error) return { loaded, login: null, home: null };
  const [login, home] = await Promise.all([loginOf(person, ctx), ctx.codeProject()]);
  return { loaded, login, home };
}

// Review requests on the person (naming an open board item) and their own open
// change requests. With detail, those are read again in detail and merged
// back into the list, and so is every unread change request naming one of
// the person's items in review (readReviewStates), so standing sees each
// reviewer's real state. A review request counts only when its states were
// read (lib/model/standing.js requestedReviewers): without detail (the
// SessionStart hook), a GitLab request is left out rather than guessed.
async function codeHostSections(ctx, board, person, { loaded, login }, { detail }) {
  const out = { list: loaded.list, unavailable: loaded.unavailable, reviews: [], own: [] };
  if (detail) {
    const isMe = (account) => Boolean(account) && account.accountId === person.accountId;
    const myReviewItems = board.items()
      .filter((i) => i.open && REVIEW_STAGES.has(i.stage) && (isMe(i.assignee) || isMe(i.reviewer))).map((i) => i.key);
    out.list = await readReviewStates(ctx, out.list, myReviewItems);
  }
  if (!login) return out;
  const open = out.list.filter((cr) => cr.state === 'open');
  const listsMe = (cr) => (cr.reviewers || []).some((r) => sameLogin(r.login, login));
  const asksMe = (cr) => requestedReviewers(cr).some((r) => sameLogin(r.login, login));
  let own = open.filter((cr) => sameLogin(cr.author && cr.author.login, login));
  // Candidates: requested, or listed with states not yet read.
  let reviews = open.filter((cr) => (asksMe(cr) || (cr.reviewerStatesRead === false && listsMe(cr))) && itemKeysOf(cr, board).length > 0);
  if (detail && own.length + reviews.length) {
    const detailed = await detailChangeRequests(ctx, [...own, ...reviews]);
    const ref = (cr) => `${cr.project}#${cr.id}`;
    const byRef = new Map(detailed.map((cr) => [ref(cr), cr]));
    out.list = out.list.map((cr) => byRef.get(ref(cr)) || cr);
    own = detailed.slice(0, own.length);
    reviews = detailed.slice(own.length);
  }
  out.own = own;
  out.reviews = reviews.filter(asksMe);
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

// compute(ctx, person, people, { detail = true }) -> { sections, backlog,
// unavailable, changeRequests, board }.
async function compute(ctx, person, people, { detail = true } = {}) {
  const [board, read] = await Promise.all([ctx.board(), readCodeHost(ctx, person)]);
  const host = ctx.codeHost;
  const { home } = read;
  const cr = await codeHostSections(ctx, board, person, read, { detail });
  const jira = jiraSections(ctx, board, person, cr.list, (c) => host.nameOf(c.project, c.id, home));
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
    backlog: jira.backlog,
    unavailable: cr.unavailable,
    changeRequests: cr.list,
    board,
  };
}

// ---- text -------------------------------------------------------------------

function printText(ctx, person, { sections, backlog, unavailable, changeRequests, board }) {
  const { config, today } = ctx;
  const host = ctx.codeHost;
  // The change requests let the waiting phrase name requested reviewers.
  const changes = (v) => (v.changesRequested || []).map((c) => `changes requested on ${c.name} by ${andList(c.by)}`);
  const changed = (v) => changes(v).map((t) => ` · ${t}`).join('');
  // An item still in review with changes requested leads with them, and does
  // not also say it waits on a reviewer who asked for them.
  const line = (v) => {
    const issue = board.byKey[v.key];
    if (issue.stage === 'in-review' && changes(v).length) {
      const asked = new Set(v.changesRequested.flatMap((c) => c.by));
      const notWaitingOn = (name) => asked.has(name) || asked.has(`${name} (not in people)`);
      return issueLine(issue, { board, config, today, changeRequests, lead: changes(v), notWaitingOn });
    }
    return `${issueLine(issue, { board, config, today, changeRequests })}${changed(v)}`;
  };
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
  // Unassigned work: the same list whoever --for names, and the title says so.
  block('Ready to pick up (unassigned)', sections.ready.map(line));
  const noun = (host.noun && host.noun.long) || 'change request';
  block(`${noun[0].toUpperCase()}${noun.slice(1)}s`, sections.changeRequests.map((v) => `${v.name} ${v.title}${v.hint ? ` — ${v.hint}` : ''}`));
  const nothing = Object.values(sections).every((s) => s.length === 0);
  if (backlog) out.push('', `${backlog} of yours ${backlog === 1 ? 'is' : 'are'} in the backlog (later or in no sprint) — see jac focus`);
  else if (nothing) out.push('', unavailable ? 'Nothing waiting in Jira; review requests could not be checked.' : 'Nothing to do.');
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
      backlog: result.backlog,
      codeHostUnavailable: result.unavailable || null,
    }, null, 2));
    return 0;
  }
  printText(ctx, person, result);
  return 0;
}

module.exports = { run, compute };
