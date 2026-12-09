'use strict';
// jac drift [--json] [--fix] [--sizes]: where the board and reality disagree,
// read from the Epic board (ctx.board()) and the code host (ctx.codeHost).
// Groups, in print order (TITLES):
//   late, undated     - open items and steps by standing() (lib/model/standing.js).
//   flagged-stale     - flagged, no open Blocks blocker and no wait; says whose
//                       flag it is (the jac.flag property). Not fixed: a person
//                       decides whether the flag still means something.
//   flag-orphan       - the jac.flag property on an unflagged issue (a flag set
//                       later by hand would be cleared as jac's). --fix removes it.
//   epic-mismatch     - an Epic in To Do with an item past backlog, an open Epic
//                       whose items are all closed, a closed Epic with open
//                       items. jac never moves an Epic; the line says who should.
//   outside           - open Epics of the project that no initiative lists;
//                       only with drift.unlistedEpics true (absent otherwise).
//   wait-over         - a wait (remote link `waits on`) whose change request is
//                       merged or closed. --fix removes the wait and clears jac's
//                       flag when nothing else blocks the issue.
//   release-overdue   - an unreleased version past its release date with open
//                       items on the board.
//   cr-*              - open change requests: not on the board, naming two or
//                       more items, and, for those naming exactly one item (read
//                       in detail): approved but unmerged, conflicting, failing
//                       checks, an idle draft, a major change with no reviewer;
//                       plus a merged one whose item still has an open Verify step.
//
// Reads beyond the board's three searches: with drift.unlistedEpics, one
// search for Epics outside the initiatives; for each open flagged issue its remote links (waits), and the
// jac.flag property when nothing blocks it; for each open unflagged issue with
// a Blocks link into it, the jac.flag property (block writes the property
// before the field, so that is where an orphan comes from). Jira reads run four
// at a time. Code host: one list per project, one detail read per change
// request naming exactly one item, one updated-since list per project when an
// item has an open Verify step, and one read per wait.
//
// When the code host is missing, logged out or hangs (at any point), every
// Jira group still prints and one line replaces wait-over and the cr-* groups;
// --fix then applies only the repairs Jira alone decides (flag-orphan), never
// treating "could not read" as merged or closed. When only some projects
// cannot be listed, the others' groups print beside that one line. --fix reads
// the board fresh, and never changes an Epic (a wait or mark on one is
// reported and left for a person).
//
// --fix writes only to Jira, posts no comment (spec section 14) and never
// moves an Epic or writes to the code host. Every repair is planned before the
// first write; a failure partway prints what was written and what is left
// (finishSteps), and `jac drift --fix` again converges.

const { createContext } = require('../cli/context');
const { afterWrite } = require('../guards');
const jql = require('../jira/jql');
const { workingDaysBetween } = require('../dating');
const { personLabel } = require('../model/people');
const { standing } = require('../model/standing');
const { openBlockers, blockedBy } = require('../model/blockers');
const { FLAG_PROPERTY, flagClearPlan } = require('../deps');
const { listWaits, removeWait } = require('../waits');
const { mapLimit } = require('./open-loops');
const { issueLine, unavailableText, dateOf } = require('./show');
const {
  codeHostProjects, loadChangeRequests, detailChangeRequests, boardItemKeysOf, unavailableReasonOf,
} = require('./crs');
const { finishSteps } = require('./steps');

const JIRA_CONCURRENCY = 4;
const CODE_HOST_CONCURRENCY = 4;
const IDLE_DRAFT_WORKING_DAYS = 5;
const MERGED_WINDOW_DAYS = 14;
const DAY_MS = 86400000;
const LIST_AT_MOST = 3;
const MAJOR_DEFAULTS = { lines: 400, files: 20, sensitivePaths: [] };

// Headings; `{noun}` / `{Nouns}` become the code host's noun (pull request,
// merge request) when printed (titleOf).
const TITLES = {
  late: 'Late',
  undated: 'Open work with no due date',
  'flagged-stale': 'Flagged with nothing blocking it',
  'flag-orphan': 'jac\'s flag mark on an issue that is not flagged',
  'epic-mismatch': 'Epic status disagrees with its items',
  outside: 'Epics outside every initiative',
  'wait-over': 'Waits on a {noun} that is merged or closed',
  'release-overdue': 'Releases past their date with open items',
  'cr-not-on-board': '{Nouns} that name no item on the board',
  'cr-ambiguous': '{Nouns} that name more than one item',
  'cr-approved-unmerged': 'Approved but not merged',
  'cr-conflict': 'Merge conflicts',
  'cr-checks-failing': 'Failing checks',
  'cr-idle-draft': `Drafts idle for more than ${IDLE_DRAFT_WORKING_DAYS} working days`,
  'cr-major-unreviewed': 'Looks major, no reviewer',
  'cr-merged-open-verify': 'Merged, but the item still has an open Verify step',
};
const CODE_HOST_GROUPS = new Set(Object.keys(TITLES).filter((g) => g === 'wait-over' || g.startsWith('cr-')));

function titleOf(group, codeHost) {
  const noun = (codeHost && codeHost.noun && codeHost.noun.long) || 'change request';
  const Nouns = `${noun[0].toUpperCase()}${noun.slice(1)}s`;
  return TITLES[group].replace('{noun}', noun).replace('{Nouns}', Nouns);
}

const byKey = (a, b) => String(a.key).localeCompare(String(b.key), undefined, { numeric: true });
const listKeys = (issues) => {
  const shown = issues.slice(0, LIST_AT_MOST).map((i) => i.key).join(', ');
  return issues.length > LIST_AT_MOST ? `${shown}, …` : shown;
};

// ---- Jira -------------------------------------------------------------------

// --fix never changes an Epic (not even its Flagged field or jac.flag mark):
// what drift finds on one is reported and left for a person.
const isEpic = (issue) => Array.isArray(issue.items);
const EPIC_LEFT = '; left for a person: jac does not change an Epic';

function standingGroups(ctx, board) {
  const { config, today } = ctx;
  const late = [];
  const undated = [];
  for (const issue of [...board.items(), ...board.steps()].filter((i) => i.open).sort(byKey)) {
    const { state } = standing(issue, { board, config, today });
    const entry = () => ({ key: issue.key, text: issueLine(issue, { board, config, today }) });
    if (state === 'late') late.push(entry());
    else if (state === 'undated') undated.push(entry());
  }
  return { late, undated };
}

// Who should move an Epic: its assignee or an automation rule, never jac.
function mover(epic, config) {
  const who = epic.assignee ? `${personLabel(epic.assignee, config)} (its assignee)` : 'its owner';
  return `${who} or a Jira Automation rule should move it, jac does not`;
}

function epicMismatch(ctx, board) {
  const out = [];
  for (const epic of board.focuses()) {
    const items = epic.items || [];
    if (!items.length) continue;
    const open = items.filter((i) => i.open);
    let why = null;
    if (epic.open && open.length === 0) {
      why = `every item is done but the Epic is ${epic.status}`;
    } else if (epic.statusCategory === 'new') {
      const moving = items.filter((i) => i.stage !== 'backlog');
      if (moving.length === 1) why = `the Epic is ${epic.status} but ${moving[0].key} is ${moving[0].status}`;
      else if (moving.length > 1) why = `the Epic is ${epic.status} but ${moving.length} items are under way (${listKeys(moving)})`;
    } else if (!epic.open && open.length) {
      why = `the Epic is ${epic.status} but ${open.length} ${open.length === 1 ? 'item is' : 'items are'} open (${listKeys(open)})`;
    }
    if (why) out.push({ key: epic.key, text: `${epic.key} ${epic.summary}: ${why}; ${mover(epic, ctx.config)}` });
  }
  return out.sort(byKey);
}

async function outsideEpics(ctx) {
  const { config } = ctx;
  const focusType = config.types && config.types.focus;
  if (!focusType || !focusType.id) return [];
  const listed = Object.values(config.initiatives || {}).flatMap((i) => i.epics || []).map((k) => String(k).toUpperCase());
  const found = await ctx.jira.search(jql.epicsOutside(config.project.key, focusType.id, listed), ['summary', 'status', 'assignee']);
  return found
    .filter((raw) => {
      const status = (raw.fields && raw.fields.status) || {};
      return !(status.statusCategory && status.statusCategory.key === 'done');
    })
    .map((raw) => {
      const f = raw.fields || {};
      return { key: raw.key, text: `${raw.key} ${f.summary || ''} — ${personLabel(f.assignee, config)}: in no initiative; list it under an initiative in .jira-agent.json, or close it` };
    })
    .sort(byKey);
}

function releaseOverdue(ctx, board) {
  const versions = new Map();
  for (const issue of [...board.items(), ...board.steps()].filter((i) => i.open).sort(byKey)) {
    for (const r of issue.releases || []) {
      if (r.released || !r.releaseDate || r.releaseDate >= ctx.today) continue;
      if (!versions.has(r.id)) versions.set(r.id, { release: r, items: [] });
      versions.get(r.id).items.push(issue.key);
    }
  }
  return [...versions.values()]
    .sort((a, b) => a.release.releaseDate.localeCompare(b.release.releaseDate) || a.release.name.localeCompare(b.release.name))
    .map(({ release, items }) => ({
      key: release.name,
      items,
      text: `${release.name}: release date ${release.releaseDate} passed, not released, open: ${items.join(', ')}`,
    }));
}

// The flags: each open flagged issue's waits (and, when nothing blocks it,
// whose flag it is), and each open unflagged issue with a Blocks link into it
// checked for an orphan jac.flag property. No comment text is read.
async function readFlags(ctx, board) {
  const { config } = ctx;
  const open = [...board.focuses(), ...board.items(), ...board.steps()].filter((i) => i.open).sort(byKey);
  const flagged = open.filter((i) => i.flagged);
  const maybeOrphan = open.filter((i) => !i.flagged && blockedBy(i, config).length > 0);
  const hasProperty = async (key) => (await ctx.jira.getIssueProperty(key, FLAG_PROPERTY)) !== null;

  const read = await mapLimit(flagged, JIRA_CONCURRENCY, async (issue) => {
    const waits = await listWaits(ctx, issue.key);
    const stale = waits.length === 0 && openBlockers(issue, board, config).length === 0;
    return { issue, waits, stale, jacs: stale ? await hasProperty(issue.key) : null };
  });
  const orphans = (await mapLimit(maybeOrphan, JIRA_CONCURRENCY, async (issue) => ((await hasProperty(issue.key)) ? issue : null)))
    .filter(Boolean);

  return {
    waits: read.filter((r) => r.waits.length),
    stale: read.filter((r) => r.stale).map(({ issue, jacs }) => ({
      key: issue.key,
      text: `${issue.key} ${issue.summary} — ${personLabel(issue.assignee, config)}: flagged, but nothing blocks it (${jacs ? 'jac\'s flag' : 'not set by jac'}); clear Flagged in Jira if the wait is over`,
    })),
    orphan: orphans.map((issue) => ({
      key: issue.key,
      text: `${issue.key} ${issue.summary}: carries ${FLAG_PROPERTY} but is not flagged, so a flag set later by hand would be cleared as jac's`
        + `${isEpic(issue) ? EPIC_LEFT : ' (jac drift --fix removes the mark)'}`,
    })),
    orphanKeys: orphans.filter((i) => !isEpic(i)).map((i) => i.key),
  };
}

// ---- code host --------------------------------------------------------------

// Thrown inside the code-host part when the host goes away mid-way (a read
// times out or reports itself unavailable): the part becomes one line.
class HostGone extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function hostGone(err, host) {
  const reason = unavailableReasonOf(err, host);
  return reason ? new HostGone(reason) : null;
}

// The GitLab-only merge states spec section 9 names, as ` · GitLab: <text>`;
// any other detailed_merge_status adds nothing.
const GITLAB_MERGE_NOTES = {
  need_rebase: 'needs a rebase',
  discussions_not_resolved: 'discussions not resolved',
  jira_association_missing: 'Jira association missing',
};
const gitlabNote = (cr) => (cr.provider === 'gitlab' && Object.hasOwn(GITLAB_MERGE_NOTES, cr.mergeDetail || '')
  ? ` · GitLab: ${GITLAB_MERGE_NOTES[cr.mergeDetail]}`
  : '');

// Spec section 9, ruling 11: on GitLab without required approvals (none, or
// 0), approved means at least one approval, passing checks and a clean merge
// state, and the line says so.
const TIER_NOTE = ' (at least one approval; this project has no required approvals)';

function approvedUnmerged(cr) {
  if (!(cr.approval && cr.approval.approved) || cr.state !== 'open' || cr.draft || cr.autoMerge) return null;
  if (cr.provider === 'gitlab' && !cr.approval.required) {
    if (!['success', 'none'].includes(cr.checks) || cr.mergeability !== 'clean') return null;
    return `approved, not merged${TIER_NOTE}`;
  }
  return 'approved, not merged';
}

// A codeHost.major.sensitivePaths entry: `dir/` is a prefix; otherwise a glob
// where `*` stays within one path segment and `**` crosses segments.
function pathMatcher(pattern) {
  const p = String(pattern);
  if (p.endsWith('/')) return (path) => path.startsWith(p);
  const escape = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const source = p.split('**').map((part) => part.split('*').map(escape).join('[^/]*')).join('.*');
  const re = new RegExp(`^${source}$`);
  return (path) => re.test(path);
}

// Why the change request looks major (`450 lines`, `25 files`, `touches db/x`),
// or null. On GitLab the size is a file count unless --sizes read the lines.
// Paths are checked only when the adapter read them (ruling 9).
function looksMajor(cr, major, { sizes }) {
  const size = cr.size || {};
  const linesKnown = (cr.provider !== 'gitlab' || sizes) && Number.isFinite(size.additions) && Number.isFinite(size.deletions);
  if (linesKnown && size.additions + size.deletions >= major.lines) return `${size.additions + size.deletions} lines`;
  if (Number.isFinite(size.files) && size.files >= major.files) return `${size.files} files`;
  const matchers = (major.sensitivePaths || []).map(pathMatcher);
  const hit = (cr.paths || []).find((path) => matchers.some((m) => m(path)));
  return hit ? `touches ${hit}` : null;
}

// [group, why] for each cr-* group a detailed change request (naming one item) is in.
function judge(cr, ctx, { sizes }) {
  const found = [];
  const major = { ...MAJOR_DEFAULTS, ...((ctx.config.codeHost && ctx.config.codeHost.major) || {}) };
  const approved = approvedUnmerged(cr);
  if (approved) found.push(['cr-approved-unmerged', approved]);
  // A draft's conflicts and checks are its author's work in progress.
  if (!cr.draft && cr.mergeability === 'conflict') found.push(['cr-conflict', 'merge conflict']);
  if (!cr.draft && cr.checks === 'failure') found.push(['cr-checks-failing', 'checks failing']);
  if (cr.draft && cr.updatedAt && workingDaysBetween(dateOf(cr.updatedAt), ctx.today, ctx.config.holidays) > IDLE_DRAFT_WORKING_DAYS) {
    found.push(['cr-idle-draft', `draft, not updated since ${dateOf(cr.updatedAt)}`]);
  }
  // A draft is not asking for review yet; an approval is a review.
  if (!cr.draft && !(cr.reviewers || []).length && !(cr.approval && cr.approval.approved)) {
    const why = looksMajor(cr, major, { sizes });
    if (why) found.push(['cr-major-unreviewed', `looks major (${why}), no reviewer`]);
  }
  return found;
}

// Merged change requests (updated in the last two weeks) naming an item whose
// Verify step is still open. Read only when some item has one.
async function mergedOpenVerify(ctx, board, projects, crLine) {
  const withVerify = board.items().filter((i) => (i.steps || []).some((s) => s.kind === 'verify' && s.open));
  if (!withVerify.length || !projects.length) return [];
  const since = new Date(ctx.now.getTime() - MERGED_WINDOW_DAYS * DAY_MS).toISOString();
  // A project that cannot be listed (not found, no access) is a warning; a
  // host that went away makes the whole code-host part unavailable.
  const lists = await Promise.all(projects.map(async (p) => {
    try {
      return await ctx.codeHost.listUpdatedSince(p, since);
    } catch (err) {
      const gone = hostGone(err, ctx.codeHost);
      if (gone) throw gone;
      ctx.warn(`could not read merged ${ctx.codeHost.noun.long}s in ${p}: ${err.message}`);
      return [];
    }
  }));
  const out = [];
  for (const cr of lists.flat().filter((c) => c.state === 'merged')) {
    const named = withVerify.filter((i) => (cr.keys || []).includes(i.key));
    if (!named.length) continue;
    const why = named.map((item) => {
      const steps = item.steps.filter((s) => s.kind === 'verify' && s.open);
      return `${item.key} still has the open Verify step ${steps.map((s) => `${s.key} (${personLabel(s.assignee, ctx.config)})`).join(', ')}`;
    }).join('; ');
    out.push(crLine(cr, `merged, but ${why}`));
  }
  return out;
}

// Each wait's change request, read for its state, a few at a time. A wait
// whose URL this host cannot parse, whose project could not be listed
// (`failed`: not read is not merged) or whose change request cannot be found
// is left alone. A wait on an Epic is reported but never repaired.
async function waitsOver(ctx, flags, home, failed) {
  const host = ctx.codeHost;
  const all = flags.waits.flatMap(({ issue, waits }) => waits.map((wait) => ({ issue, wait, ref: host.parseRef(wait.url) })));
  // A stored wait on another host is said and never read: jac talks only to
  // the gated codeHost.host.
  for (const { issue, wait } of all) {
    const other = typeof host.foreignHost === 'function' ? host.foreignHost(wait.url) : null;
    if (other) ctx.warn(`the wait "${wait.title}" on ${issue.key} points at ${other}, not ${host.host}: not followed`);
  }
  const pairs = all.filter(({ ref }) => ref && !failed.has(String(ref.project).toLowerCase()));
  const read = await mapLimit(pairs, CODE_HOST_CONCURRENCY, async ({ issue, wait, ref }) => {
    try {
      return { issue, wait, cr: await host.get(ref.project, ref.id) };
    } catch (err) {
      const gone = hostGone(err, host);
      if (gone) throw gone;
      ctx.warn(`could not check the wait "${wait.title}" on ${issue.key}: ${err.message}`);
      return null;
    }
  });
  const out = [];
  const fixes = [];
  for (const { issue, wait, cr } of read.filter(Boolean)) {
    if (cr.state !== 'merged' && cr.state !== 'closed') continue;
    out.push({
      key: issue.key,
      text: `${issue.key} ${issue.summary}: waits on ${host.nameOf(cr.project, cr.id, home)} ${cr.title}, which is ${cr.state}${isEpic(issue) ? EPIC_LEFT : ''}`,
    });
    if (!isEpic(issue)) fixes.push({ issue, wait });
  }
  return { out, fixes };
}

// `failed`: projects whose list could not be read; nothing of theirs is judged.
async function codeHostGroups(ctx, board, flags, loaded, { sizes, failed = [] }) {
  const host = ctx.codeHost;
  const home = await ctx.codeProject();
  const crLine = (cr, why) => {
    const name = host.nameOf(cr.project, cr.id, home);
    return { key: name, text: `${name} ${cr.title} — ${(cr.author && cr.author.login) || 'unknown'}: ${why}${gitlabNote(cr)}` };
  };
  const groups = Object.fromEntries([...CODE_HOST_GROUPS].map((g) => [g, []]));
  const judged = [];
  for (const cr of loaded.list.filter((c) => c.state === 'open')) {
    const items = boardItemKeysOf(cr, board);
    if (items.length === 0) groups['cr-not-on-board'].push(crLine(cr, 'names no item on the board'));
    else if (items.length > 1) groups['cr-ambiguous'].push(crLine(cr, `names ${items.join(', ')}; put one item key in the title`));
    else judged.push(cr);
  }
  // The judgments need detail (mergeability, checks, approvals, size, GitHub's
  // auto-merge): a host that goes away during it makes the whole part
  // unavailable; one change request that cannot be read is a warning and is
  // judged nowhere (its summary would mislead).
  let gone = null;
  const unread = new Set();
  const ref = (cr) => `${String(cr.project).toLowerCase()}#${cr.id}`;
  const lineCounts = Boolean(sizes) && host.provider === 'gitlab';
  const onError = (err, cr) => {
    gone = gone || hostGone(err, host);
    if (gone) return;
    unread.add(ref(cr));
    ctx.warn(`could not read ${host.nameOf(cr.project, cr.id, home)} in detail: ${err && err.message ? err.message : err}`);
  };
  const detailed = judged.length ? await detailChangeRequests(ctx, judged, { lineCounts, onError }) : [];
  if (gone) throw gone;
  for (const cr of detailed.filter((c) => !unread.has(ref(c)))) {
    for (const [group, why] of judge(cr, ctx, { sizes })) groups[group].push(crLine(cr, why));
  }
  const failedSet = new Set(failed.map((p) => String(p).toLowerCase()));
  const projects = (await codeHostProjects(ctx)).filter((p) => !failedSet.has(String(p).toLowerCase()));
  groups['cr-merged-open-verify'] = await mergedOpenVerify(ctx, board, projects, crLine);
  const waits = await waitsOver(ctx, flags, home, failedSet);
  groups['wait-over'] = waits.out;
  return { groups, waitFixes: waits.fixes };
}

// ---- report -----------------------------------------------------------------

// driftReport(ctx, { sizes = false }) -> { groups, fixes, unavailable, board }
// - groups: group id -> [{ key, text }] in TITLES order (release-overdue
//   entries add `items`); wait-over and cr-* are absent when the code host
//   could not be read at all (no project listed, or it went away).
// - fixes: { waits: [{ issue, wait }], orphans: [key] }, what --fix repairs.
// - unavailable: null, or why the code host (or some of its projects, named
//   in the reason) could not be read. When only some projects failed, the
//   groups hold what the others gave, and waits in the failed ones are not
//   judged.
async function driftReport(ctx, { sizes = false } = {}) {
  const [board, loaded] = await Promise.all([ctx.board(), loadChangeRequests(ctx)]);
  // The project-wide search for unlisted Epics runs only when the config opts
  // in (drift.unlistedEpics): in a shared project they are mostly other teams'.
  const unlisted = Boolean(ctx.config.drift && ctx.config.drift.unlistedEpics);
  const [flags, outside] = await Promise.all([readFlags(ctx, board), unlisted ? outsideEpics(ctx) : null]);
  const jira = {
    ...standingGroups(ctx, board),
    'flagged-stale': flags.stale,
    'flag-orphan': flags.orphan,
    'epic-mismatch': epicMismatch(ctx, board),
    outside,
    'release-overdue': releaseOverdue(ctx, board),
  };
  let unavailable = loaded.unavailable;
  // Some projects listed and the host not gone: report what was read.
  const someRead = Boolean(unavailable) && Array.isArray(loaded.failed)
    && loaded.failed.length < (await codeHostProjects(ctx)).length && !hostGone(loaded.error, ctx.codeHost);
  let host = null;
  if (!unavailable || someRead) {
    try {
      host = await codeHostGroups(ctx, board, flags, loaded, { sizes, failed: someRead ? loaded.failed : [] });
    } catch (err) {
      const gone = err instanceof HostGone ? err : hostGone(err, ctx.codeHost);
      if (!gone) throw err;
      unavailable = gone.reason;
      host = null;
    }
  }
  const groups = {};
  for (const id of Object.keys(TITLES)) {
    if (id === 'outside' && !outside) continue;
    if (!CODE_HOST_GROUPS.has(id)) groups[id] = jira[id];
    else if (host) groups[id] = host.groups[id];
  }
  const waitFixes = host ? host.waitFixes : [];
  return { groups, fixes: { waits: waitFixes, orphans: flags.orphanKeys }, unavailable: unavailable || null, board };
}

// ---- --fix ------------------------------------------------------------------

// Every repair as finishSteps steps, planned (all reads done) before the first
// write: per issue, its finished waits removed, then jac's flag cleared when
// nothing else blocks it (flagClearPlan: only jac's flag, else a note); then
// the orphan marks. A re-run of `jac drift --fix` finishes what a failure left.
async function planFixes(ctx, board, fixes) {
  const steps = [];
  const notes = [];
  const rerun = 'jac drift --fix';
  const byIssue = new Map();
  for (const { issue, wait } of fixes.waits) {
    if (!byIssue.has(issue.key)) byIssue.set(issue.key, { issue, waits: [] });
    byIssue.get(issue.key).waits.push(wait);
  }
  for (const { issue, waits } of byIssue.values()) {
    for (const wait of waits) {
      steps.push({
        todo: rerun,
        run: async () => {
          await removeWait(ctx, issue.key, wait.id);
          return `${issue.key} is no longer waiting on ${wait.title}`;
        },
      });
    }
    const plan = await flagClearPlan(ctx, issue, board, { exceptWaitIds: waits.map((w) => w.id) });
    steps.push(...plan.steps);
    if (plan.note) notes.push(plan.note);
  }
  for (const key of fixes.orphans) {
    steps.push({
      todo: rerun,
      run: async () => {
        try {
          await ctx.jira.deleteIssueProperty(key, FLAG_PROPERTY);
        } catch (err) {
          if (!err || err.status !== 404) throw err;
        }
        return `removed jac's flag mark from ${key}`;
      },
    });
  }
  return { steps, notes };
}

// `unavailable`: the code host (or some project) could not be read, so some
// waits were not checked; that is said instead of "nothing to repair".
async function applyFixes(ctx, board, fixes, { unavailable = null } = {}) {
  const { steps, notes } = await planFixes(ctx, board, fixes);
  const written = [];
  if (steps.length) {
    await finishSteps(ctx, written, steps);
    afterWrite(ctx);
  }
  for (const line of written) ctx.out(line);
  for (const note of notes) ctx.out(note);
  const noun = (ctx.codeHost && ctx.codeHost.noun && ctx.codeHost.noun.long) || 'change request';
  if (unavailable) ctx.out(`waits on ${noun}s were not checked where the code host could not be read`);
  else if (!steps.length) ctx.out('nothing for --fix to repair');
}

function printText(ctx, { groups, unavailable }) {
  const lines = [];
  for (const id of Object.keys(TITLES)) {
    const entries = groups[id];
    if (!entries || !entries.length) continue;
    lines.push(`${titleOf(id, ctx.codeHost)} (${entries.length})`, ...entries.map((e) => `  ${e.text}`));
  }
  if (!lines.length && !unavailable) lines.push('No drift.');
  if (unavailable) lines.push(unavailableText(ctx.codeHost, unavailable));
  ctx.out(lines.join('\n'));
}

async function run(args, deps) {
  const ctx = await createContext(deps, args.flags);
  // --fix decides from live data: a cached board can miss a flag or blocker
  // set since, and the repair would then disown or clear the wrong flag.
  if (args.flags.fix) await ctx.board({ fresh: true });
  const result = await driftReport(ctx, { sizes: Boolean(args.flags.sizes) });
  if (args.flags.json) {
    ctx.out(JSON.stringify({ groups: result.groups, codeHostUnavailable: result.unavailable }, null, 2));
  } else {
    printText(ctx, result);
  }
  if (args.flags.fix) {
    // Under --json, stdout holds only the JSON; what --fix did goes to stderr.
    const fixCtx = args.flags.json ? { ...ctx, out: (line) => { deps.stderr.write(`${line}\n`); } } : ctx;
    await applyFixes(fixCtx, result.board, result.fixes, { unavailable: result.unavailable });
  }
  return 0;
}

module.exports = { run, driftReport, TITLES, titleOf };
