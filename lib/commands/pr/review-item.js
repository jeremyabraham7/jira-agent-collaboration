'use strict';
// Review items: the sibling sub-task a reviewer gets when a PR is handed to
// them. Used by sync-prs only (link no longer files Review items; Task 20 removes this).
// The owner keeps their Dev item; the Review sits under the same focus (Jira
// sub-tasks cannot nest), links to the Dev item and is watched by the owner.

const { chooseDatesLegacy } = require('../../dating');
const { afterWrite } = require('../../guards');
const { PREFIX, labelFor } = require('../../model/kinds');
const { buildDescriptionMd } = require('../../model/meta');
const { createProgress } = require('./progress');
const { addWatcherBestEffort, isWatching } = require('../../watchers');

const PURPOSE = { review: 'review', 'ux-check': 'UX check', verify: 'verify', merge: 'merge' };
const PURPOSES = Object.keys(PURPOSE);

// `feat: `, `fix(api): `, `refactor!: ` and the like.
const CONVENTIONAL_RE = /^[a-z]+(?:\([^)]*\))?!?:\s+/i;
const stripConventional = (title) => String(title || '').trim().replace(CONVENTIONAL_RE, '').trim();

// 'Review: <PURPOSE> PR #<n> — <title without conventional prefix>'
const reviewItemName = (purpose, pr) => `${PREFIX.review}${PURPOSE[purpose]} PR #${pr.number} — ${stripConventional(pr.title)}`;

// { purpose, number } from a summary reviewItemName made; null for any other summary.
function parseReviewName(summary) {
  const m = /^Review:\s*(.+?)\s+PR\s+#(\d+)(?!\d)/i.exec(String(summary || '').trim());
  if (!m) return null;
  const purpose = PURPOSES.find((p) => PURPOSE[p].toLowerCase() === m[1].toLowerCase());
  return purpose ? { purpose, number: Number(m[2]) } : null;
}

// The `Needed:` line: what the reviewer is asked to do.
function neededText(purpose, { key, env }) {
  if (purpose === 'verify') return `verify it on ${env || 'the shared environment'} and report back here.`;
  if (purpose === 'merge') return 'merge it when the checks are green.';
  return `a ${PURPOSE[purpose]}. Approve it with jac done ${key} --approved, or --changes with what to change.`;
}

// True when a Review item is about pull request `number` of `repo`, by its
// summary or its `PR:` line.
function namesPr(item, number, repo) {
  const parsed = parseReviewName(item.summary);
  if (parsed && parsed.number === Number(number)) return true;
  const pr = item.meta && item.meta.pr;
  return Boolean(pr) && pr.number === Number(number) && (!repo || String(pr.repo).toLowerCase() === String(repo).toLowerCase());
}

// The open Review under `focus` assigned to `reviewerId` for that PR, if any.
const findOpenReview = (focus, reviewerId, number, repo) => (focus.items || []).find((i) => i.kind === 'review' && i.open
  && i.assignee && i.assignee.accountId === reviewerId && namesPr(i, number, repo)) || null;

function descriptionMd({ owner, pr, dev, purpose, env, key, today }) {
  return buildDescriptionMd({
    meta: { askedBy: { name: owner.name, date: today }, workItem: dev ? dev.key : null, pr: { url: pr.url } },
    summaryLines: [`${stripConventional(pr.title)}.`, `Needed: ${neededText(purpose, { key, env })}`],
  });
}

// Puts back what an interrupted earlier run left out on a reused Review: the
// config.links.review link to the Dev item (rule 3 finds open Reviews through
// it) and the owner as watcher. Returns what it added, for the output line.
async function heal(ctx, existing, { dev, owner }, progress) {
  const healed = [];
  const type = ctx.config.links.review;
  if (dev && !existing.links.some((l) => l.type === type && String(l.key).toUpperCase() === dev.key)) {
    await progress.step(`linked ${existing.key} to ${dev.key}`, () => ctx.jira.linkIssues(type, dev.key, existing.key));
    healed.push(`linked to ${dev.key}`);
  }
  // Watchers are best-effort (../../watchers.js). When the list cannot be read
  // the add is tried anyway (adding a current watcher is a no-op) and not
  // reported as healed.
  const watching = owner.accountId ? await isWatching(ctx, existing.key, owner.accountId) : true;
  if (watching !== true) {
    const added = await progress.step(`${owner.name} watching ${existing.key}`, () => addWatcherBestEffort(ctx, existing.key, owner));
    if (added && watching === false) healed.push(`${owner.name} watching`);
  }
  if (healed.length) afterWrite(ctx);
  return healed;
}

// Reuses the open Review for this PR and reviewer (healing a missing link or
// watcher), else creates one: assigned to the reviewer, due `soon`, linked to
// the Dev item (when there is one) with config.links.review, watched by the
// owner. Transitions nothing. Each write is recorded on `progress` (see
// ./progress.js) so a caller can report a partial failure.
// Returns { key, summary, created, healed }.
async function fileReview(ctx, { focus, dev = null, reviewer, owner, pr, repo, purpose = 'review', env = null }, progress = createProgress()) {
  const existing = findOpenReview(focus, reviewer.accountId, pr.number, repo);
  if (existing) {
    const healed = await heal(ctx, existing, { dev, owner }, progress);
    return { key: existing.key, summary: existing.summary, created: false, healed };
  }

  const { config } = ctx;
  const summary = reviewItemName(purpose, pr);
  const { due } = chooseDatesLegacy({ kind: 'review', dueFlag: 'soon', today: ctx.today, config });
  const parts = { owner, pr, dev, purpose, env, today: ctx.today };
  const made = await progress.step((m) => `created ${m.key}`, () => ctx.jira.createIssue({
    typeName: config.hierarchy.item, parentKey: focus.key, summary,
    descriptionMd: descriptionMd({ ...parts, key: 'this item' }),
    assigneeId: reviewer.accountId, labels: [labelFor('review', config)], due,
  }));
  afterWrite(ctx);
  // The Needed line names the item's own key, known only once it exists.
  if (purpose === 'review' || purpose === 'ux-check') {
    await progress.step(`set ${made.key} description`, () => ctx.jira.setDescription(made.key, descriptionMd({ ...parts, key: made.key })));
  }
  if (dev) await progress.step(`linked ${made.key} to ${dev.key}`, () => ctx.jira.linkIssues(config.links.review, dev.key, made.key));
  if (owner.accountId) await progress.step(`${owner.name} watching ${made.key}`, () => addWatcherBestEffort(ctx, made.key, owner));
  return { key: made.key, summary, created: true, healed: [] };
}

module.exports = { PURPOSE, PURPOSES, stripConventional, reviewItemName, parseReviewName, neededText, findOpenReview, fileReview };
