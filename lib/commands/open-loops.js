'use strict';
// jac open-loops: comments by other people since your last word, on the open
// board issues (focuses, items, steps) you are assigned to, reported or watch.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const jql = require('../jira/jql');
const { personLabel, resolvePerson } = require('../model/people');
const { oneLine, timeOf } = require('./show');

const COMMENT_CHARS = 200;
const CONCURRENCY = 6;
const DAY_MS = 86400000;

// Runs fn over items with at most `limit` in flight; results keep input order.
// drift imports it too.
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// 2026-11-21 10:00 UTC
const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

function parseDays(value) {
  if (value === undefined) return 7;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new JacError(`--days must be a number of days (got "${value}")`);
  return n;
}

// The person's open board issues, in board order: assignee or reporter from
// the board itself, watchers from one search (the board does not carry them).
async function issuesOf(ctx, board, accountId) {
  const watched = await ctx.jira.search(jql.watchedOrReportedOpen(ctx.config.project.key, accountId), ['summary']);
  const watchedKeys = new Set(watched.map((i) => String(i.key).toUpperCase()));
  const isMine = (i) => (i.assignee && i.assignee.accountId === accountId)
    || (i.reporter && i.reporter.accountId === accountId)
    || watchedKeys.has(i.key);
  return [...board.focuses(), ...board.items(), ...board.steps()].filter((i) => i.open && isMine(i));
}

async function run(args, deps) {
  const days = parseDays(args.flags.days);
  const ctx = await createContext(deps, args.flags);
  const person = resolvePerson(typeof args.flags.for === 'string' ? args.flags.for : 'me', ctx.config, ctx.me);
  const board = await ctx.board();
  const issues = await issuesOf(ctx, board, person.accountId);

  const windowStart = ctx.now.getTime() - days * DAY_MS;
  const perIssue = await mapLimit(issues, CONCURRENCY, async (issue) => {
    const comments = await ctx.jira.listComments(issue.key);
    const mine = comments.filter((c) => c.authorId === person.accountId).map((c) => timeOf(c.created));
    const since = mine.length ? Math.max(...mine) : windowStart;
    return comments
      .filter((c) => c.authorId !== person.accountId && timeOf(c.created) > since)
      .map((c) => ({
        key: issue.key,
        summary: issue.summary,
        kind: issue.kind,
        ms: timeOf(c.created),
        time: new Date(timeOf(c.created)).toISOString(),
        author: personLabel({ accountId: c.authorId, displayName: c.authorName }, ctx.config),
        text: oneLine(c.text).slice(0, COMMENT_CHARS),
      }));
  });
  const entries = perIssue.flat().sort((a, b) => a.ms - b.ms || a.key.localeCompare(b.key, undefined, { numeric: true }));

  if (args.flags.json) {
    ctx.out(JSON.stringify(entries.map(({ ms, ...rest }) => rest), null, 2));
    return 0;
  }
  if (entries.length === 0) ctx.out('No open loops.');
  for (const e of entries) ctx.out(`${e.key} ${utc(e.ms)} ${e.author}: ${e.text}`);
  return 0;
}

module.exports = { run, mapLimit };
