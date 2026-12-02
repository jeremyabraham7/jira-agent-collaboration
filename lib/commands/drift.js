'use strict';
// jac drift [--json] [--fix]: the board-hygiene report. Reads only, except
// --fix, which sends the unblock pings that never went out and clears Flagged
// marks jac set on items that no longer have an open blocker.
//
// Comment reads are bounded: only focuses in motion, open Dev / Review /
// Decide / Work through items, flagged items and items whose blockers are all
// done (the candidates for "never pinged"), six at a time.

const { createContext } = require('../cli/context');
const { afterWrite } = require('../guards');
const { prKeys } = require('../github');
const jql = require('../jira/jql');
const { workingDaysBetween } = require('../dating');
const { isInMotion } = require('../model/initiative');
const { personLabel } = require('../model/people');
const { parseJiraTime } = require('../model/snapshot');
const { blocksName } = require('../config');
const { openBlockers, isFlaggedByJac, clearFlagLegacy, notifyUnblocked } = require('../deps');
const { mapLimit } = require('./open-loops');
const { dateOf, timeOf } = require('./render');
const { deriveStage, prsForFocus, isOpenPr } = require('./sync-status');

const CONCURRENCY = 6;
const DAY_MS = 86400000;
const PR_WINDOW_DAYS = 14;
const GH_LIMIT = 100; // the --limit gh is asked for
const FOLLOW_UP_DAYS = 7;
const FOLLOW_UP_KINDS = new Set(['decide', 'work-through', 'need', 'waiting-on', 'other']);
const ASKED_KINDS = new Set(['decide', 'work-through']);

const TITLES = {
  overdue: 'Overdue',
  undated: 'Open items with no due date',
  'no-with': 'Decide / Work through without With:',
  'decided-open': 'Decided but still open',
  'far-out': 'Follow-ups dated far out on focuses in motion',
  'prs-not-on-board': 'PRs that match nothing on the board',
  'developing-no-pr': 'Focuses in developing with no open PR',
  'outside-epics': 'Stories/Tasks outside every Epic',
  'stale-flags': 'Flagged by jac with no open blocker',
  'due-before-blocker': 'Due before a blocker is due',
  'never-pinged': 'Unblocked but never pinged',
  'column-mismatch': 'Column does not match the items',
};

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const line = (item, ctx, extra) => `${item.key} ${item.summary}: ${extra}, ${personLabel(item.assignee, ctx.config)}`;

function allItems(snapshot) {
  return snapshot.initiatives.flatMap((i) => i.focuses).flatMap((f) => f.items);
}

// Recent PRs of the configured repos: open, or merged in the last 14 days.
// null (with a warning) when GitHub is unreachable; PR checks are then skipped.
async function recentPrs(ctx) {
  const repos = ctx.config.github.repos || [];
  if (repos.length === 0) return null;
  if (!(await ctx.gh.available())) {
    ctx.warn(`GitHub unavailable (${ctx.gh.unavailableReason}): PR checks skipped`);
    return null;
  }
  const cutoff = ctx.now.getTime() - PR_WINDOW_DAYS * DAY_MS;
  const found = new Map();
  const truncated = (rows, repo) => {
    if (rows.length >= GH_LIMIT) ctx.warn(`${repo}: gh returned ${GH_LIMIT} PRs; the list may be truncated`);
    return rows;
  };
  try {
    for (const repo of repos) {
      // Open PRs come from their own listing: the recent search is filtered by
      // update time, so it would miss an open PR that has been quiet for weeks.
      for (const pr of truncated(await ctx.gh.listOpenPrs(repo), repo)) {
        if (isOpenPr(pr)) found.set(`${repo}#${pr.number}`, { ...pr, repo });
      }
      for (const pr of truncated(await ctx.gh.listRecentPrs(repo, PR_WINDOW_DAYS, ctx.now), repo)) {
        const key = `${repo}#${pr.number}`;
        if (!found.has(key) && pr.mergedAt && timeOf(pr.mergedAt) >= cutoff) found.set(key, { ...pr, repo });
      }
    }
  } catch (err) {
    ctx.warn(`could not read PRs (${err.message}): PR checks skipped`);
    return null;
  }
  return [...found.values()];
}

// Comments for the keys that need them, six reads at a time, keyed by issue.
async function readComments(ctx, keys) {
  const unique = [...new Set(keys)];
  const lists = await mapLimit(unique, CONCURRENCY, (key) => ctx.jira.listComments(key));
  return new Map(unique.map((key, i) => [key, lists[i]]));
}

// Everything that names the PR, so "on the board" can be judged from text:
// `PR #n` (not followed by a digit), `owner/repo#n` or the pull URL.
function prMentioned(pr, corpus) {
  const n = pr.number;
  const re = new RegExp(`(?:PR #${n}|${escapeRegExp(pr.repo)}#${n}|${escapeRegExp(pr.repo)}/pull/${n})(?!\\d)`, 'i');
  return re.test(corpus);
}

function blockerInfo(item, snapshot, config) {
  const all = item.links.filter((l) => l.type === blocksName(config) && l.direction === 'inward');
  const open = openBlockers(item, snapshot, config);
  return { all, open, allDone: all.length > 0 && open.length === 0 };
}

// The last blocker to close that the snapshot knows, and when it closed (0
// when none is known). Closing time is the status-category change, not
// `updated`: a later comment or edit on a closed blocker must not make an
// earlier Unblocked ping look stale. `updated` is the fallback for an issue
// read without that field.
function lastBlocker(links, snapshot) {
  let best = { link: links[0], at: 0 };
  for (const link of links) {
    const known = snapshot.byKey[link.key];
    const at = (known && (parseJiraTime(known.statusChangedAt) || parseJiraTime(known.updated))) || 0;
    if (at >= best.at) best = { link, at };
  }
  return best;
}

async function analyze(ctx) {
  const { config } = ctx;
  const snapshot = await ctx.snapshot();
  const groups = Object.fromEntries(Object.keys(TITLES).map((g) => [g, []]));
  const fixes = { pings: [], staleFlags: [] };
  const focuses = snapshot.initiatives.flatMap((i) => i.focuses);
  const items = allItems(snapshot);
  const open = items.filter((i) => i.open);
  const nowMs = ctx.now.getTime();

  // ---- dates ----
  for (const i of open) {
    if (!i.due) groups.undated.push(line(i, ctx, 'no due date'));
    else if (i.due < ctx.today) groups.overdue.push(line(i, ctx, `due ${i.due}`));
    if (ASKED_KINDS.has(i.kind) && i.meta.with.length === 0) groups['no-with'].push(line(i, ctx, 'no With: line'));
  }
  const motion = focuses.filter((f) => f.open && isInMotion(f, config));
  const motionKeys = new Set(motion.map((f) => f.key));
  for (const i of open) {
    const created = parseJiraTime(i.created);
    if (!i.due || created === null || nowMs - created > FOLLOW_UP_DAYS * DAY_MS || !motionKeys.has(i.parentKey) || !FOLLOW_UP_KINDS.has(i.kind)) continue;
    const days = workingDaysBetween(dateOf(i.created), i.due, config.holidays);
    if (days > config.nudges.farOutWorkingDays) groups['far-out'].push(line(i, ctx, `due ${i.due}, ${days} working days after it was created`));
  }

  // ---- dependencies ----
  const blockers = new Map(open.map((i) => [i.key, blockerInfo(i, snapshot, config)]));
  for (const i of open) {
    if (!i.due) continue;
    for (const b of blockers.get(i.key).open) {
      const known = snapshot.byKey[b.key];
      if (known && known.due && i.due < known.due) groups['due-before-blocker'].push(line(i, ctx, `due ${i.due} before blocker ${b.key} is due ${known.due}`));
    }
  }

  // ---- comment reads (bounded) ----
  const neverCandidates = open.filter((i) => blockers.get(i.key).allDone);
  const flagged = open.filter((i) => i.flagged);
  const wanted = [
    ...motion.map((f) => f.key),
    ...open.filter((i) => ['dev', 'review', 'decide', 'work-through'].includes(i.kind)).map((i) => i.key),
    ...flagged.map((i) => i.key),
    ...neverCandidates.map((i) => i.key),
  ];
  const comments = await readComments(ctx, wanted);

  for (const i of open) {
    if (ASKED_KINDS.has(i.kind) && (comments.get(i.key) || []).some((c) => String(c.text).includes('Decided by '))) {
      groups['decided-open'].push(line(i, ctx, 'has a "Decided by" comment'));
    }
  }
  for (const i of flagged) {
    if (blockers.get(i.key).open.length === 0 && isFlaggedByJac(comments.get(i.key) || [])) {
      groups['stale-flags'].push(`${i.key} ${i.summary}: flagged, but nothing open blocks it`);
      fixes.staleFlags.push(i.key);
    }
  }
  for (const i of neverCandidates) {
    const { all } = blockers.get(i.key);
    const last = lastBlocker(all, snapshot);
    const pinged = (comments.get(i.key) || []).some((c) => {
      const text = String(c.text);
      return (text.startsWith('Unblocked:') || text.includes(' Unblocked: ')) && timeOf(c.created) > last.at;
    });
    if (pinged) continue;
    groups['never-pinged'].push(line(i, ctx, `${last.link.key} is done and no Unblocked: comment followed`));
    fixes.pings.push({ item: i, blocker: last.link });
  }

  // ---- pull requests ----
  const prs = await recentPrs(ctx);
  if (prs) {
    const corpus = [
      ...snapshot.initiatives.map((i) => i.epic && i.epic.descriptionText),
      ...focuses.map((f) => f.descriptionText),
      ...items.map((i) => i.descriptionText),
      ...[...comments.values()].flat().map((c) => c.text),
    ].filter(Boolean).join('\n');
    for (const pr of prs) {
      if (prKeys(pr, config.project.key).some((k) => snapshot.byKey[k]) || prMentioned(pr, corpus)) continue;
      const who = (pr.author && pr.author.login) || 'unknown';
      groups['prs-not-on-board'].push(`${pr.repo}#${pr.number} ${String(pr.title || '').trim()} (${who})`);
    }
  }

  // ---- stages ----
  for (const f of focuses) {
    if (!f.open) continue;
    const mine = prs ? prsForFocus(f, prs, config.project.key) : [];
    if (prs && f.stage === 'developing' && mine.length === 0) groups['developing-no-pr'].push(`${f.key} ${f.summary}: in developing, no open PR names it or its items`);
    const derived = deriveStage(f, mine);
    if (derived && derived !== f.stage) groups['column-mismatch'].push(`${f.key} ${f.summary}: column says ${f.stage || f.status}, items say ${derived}`);
  }

  // ---- outside the epics (team mode only) ----
  if (Object.keys(config.initiatives).length > 1) {
    const epicKeys = Object.values(config.initiatives).map((i) => i.epic);
    const found = await ctx.jira.search(jql.focusesOutside(config.project.key, epicKeys, config.hierarchy.focus), ['summary', 'status', 'issuetype']);
    for (const issue of found) {
      const category = issue.fields.status && issue.fields.status.statusCategory && issue.fields.status.statusCategory.key;
      if (category === 'done') continue;
      groups['outside-epics'].push(`${issue.key} ${issue.fields.summary}: under no initiative Epic`);
    }
  }
  return { groups, fixes };
}

const driftReport = async (ctx) => (await analyze(ctx)).groups;

// --fix: pings first (notifyUnblocked also clears a jac flag), then the
// remaining stale flags.
async function applyFixes(ctx, fixes) {
  const done = new Set();
  for (const { item, blocker } of fixes.pings) {
    // A stand-in for the closed blocker that blocks only this item, so the
    // others it blocks (already pinged) are not pinged twice.
    const stand = { key: blocker.key, summary: blocker.summary, links: [{ type: blocksName(ctx.config), direction: 'outward', key: item.key }] };
    for (const key of await notifyUnblocked(ctx, stand)) done.add(key);
  }
  for (const key of fixes.staleFlags) {
    if (done.has(key)) continue;
    if (await clearFlagLegacy(ctx, key)) ctx.out(`cleared stale flag on ${key}`);
  }
}

async function run(args, deps) {
  const ctx = await createContext(deps, args.flags);
  const { groups, fixes } = await analyze(ctx);
  if (args.flags.json) {
    ctx.out(JSON.stringify(groups, null, 2));
  } else {
    const shown = Object.keys(groups).filter((g) => groups[g].length > 0);
    if (shown.length === 0) ctx.out('No drift.');
    for (const g of shown) {
      ctx.out(`${TITLES[g]} (${groups[g].length})`);
      for (const entry of groups[g]) ctx.out(`  ${entry}`);
    }
  }
  if (args.flags.fix) {
    // Under --json, stdout holds only the JSON; what --fix did goes to stderr.
    const fixCtx = args.flags.json ? { ...ctx, out: (line) => { deps.stderr.write(`${line}\n`); } } : ctx;
    await applyFixes(fixCtx, fixes);
    afterWrite(ctx);
  }
  return 0;
}

module.exports = { run, driftReport, TITLES };
