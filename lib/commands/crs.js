'use strict';
// The code host's open change requests for the read commands. It never
// throws: when the code host is missing, logged out or hangs, the caller gets
// the reason and prints one line (show.unavailableText) beside the Jira data.

const { mapLimit } = require('./open-loops');
const { oneLine } = require('./show');
const { JacError } = require('../errors');

const DETAIL_CONCURRENCY = 4;

// A read that failed because the code host went away after available() (it
// timed out, or reports itself unavailable) gives the reason; anything else
// (such as "not found") gives null and stays a refusal.
function unavailableReasonOf(err, host) {
  const prefix = `${(host.noun && host.noun.long) || 'change request'}s unavailable: `;
  const message = String((err && err.message) || err);
  if (message.startsWith(prefix)) return message.slice(prefix.length);
  if (err && err.code === 'ETIMEDOUT') return host.unavailableReason || message;
  return null;
}

// The refusal for a ref the code host did not parse because it is a URL on
// another host (codehost foreignHost), naming that host; null otherwise. jac
// reads change requests only on the gated codeHost.host.
function foreignRefError(host, ref) {
  const other = typeof host.foreignHost === 'function' ? host.foreignHost(ref) : null;
  if (!other) return null;
  const noun = (host.noun && host.noun.long) || 'change request';
  return new JacError(`${ref} is on ${other}, not ${host.host}: jac reads ${noun}s only on the configured code host`, {
    hint: 'a host other than the origin remote\'s must be codeHost.host, allowed with JAC_CODE_HOSTS or "codeHosts"',
  });
}

// The reason to print for a failed read: never empty.
const reasonFor = (err, host) => unavailableReasonOf(err, host) || host.unavailableReason
  || oneLine(err && err.message) || 'read failed';

// detailChangeRequests(ctx, list, { lineCounts = false, onError }) -> the same
// change requests read again with get(..., { detail: true }) (mergeability,
// checks, per-reviewer state; with lineCounts, GitLab's line counts at one more
// call each), a few at a time, in list order. One that cannot be read keeps its
// summary; onError(err, cr), when given, hears about it.
async function detailChangeRequests(ctx, list, { lineCounts = false, onError = null } = {}) {
  const host = ctx.codeHost;
  const options = lineCounts ? { detail: true, lineCounts: true } : { detail: true };
  return mapLimit(list, DETAIL_CONCURRENCY, async (cr) => {
    try {
      return await host.get(cr.project, cr.id, options);
    } catch (err) {
      if (onError) onError(err, cr);
      return cr;
    }
  });
}

// readReviewStates(ctx, list, keys) -> `list` with every open change request
// whose reviewer states were not read (GitLab's list) and that names one of
// `keys` (items in review or verifying) read again in detail, in place. One
// still unread after that names no reviewer: lib/model/standing.js
// requestedReviewers is the rule every command applies.
async function readReviewStates(ctx, list, keys) {
  const wanted = new Set(keys);
  const unread = list.filter((cr) => cr.reviewerStatesRead === false && cr.state === 'open' && (cr.keys || []).some((k) => wanted.has(k)));
  if (!unread.length) return list;
  const ref = (cr) => `${cr.project}#${cr.id}`;
  const detailed = new Map((await detailChangeRequests(ctx, unread)).map((cr) => [ref(cr), cr]));
  return list.map((cr) => detailed.get(ref(cr)) || cr);
}

// codeHostProjects(ctx) -> the code-host projects commands read:
// codeHost.projects, else the context's own project ([] when neither).
async function codeHostProjects(ctx) {
  const listed = (ctx.config.codeHost && ctx.config.codeHost.projects) || [];
  return listed.length ? listed : [await ctx.codeProject()].filter(Boolean);
}

// loadChangeRequests(ctx, { detail = false }) -> { list, unavailable, error, failed }
// - list: open change requests of every codeHost.projects entry, or of
//   ctx.codeProject() when none is listed; [] when unavailable. With detail,
//   each is read again in detail (detailChangeRequests).
// - unavailable: null, or the reason to print ("gh is not installed"); never
//   ''. One project that fails does not drop the others' change requests; the
//   reason then names the failed ones ("example/web: HTTP 404 ...").
// - error: the first error a read raised after available() said yes, else null.
// - failed: the projects whose list could not be read ([] when every list was
//   read), or null when the code host itself could not be read.
async function loadChangeRequests(ctx, { detail = false } = {}) {
  const host = ctx.codeHost;
  try {
    if (!(await host.available())) return { list: [], unavailable: host.unavailableReason || 'unavailable', error: null, failed: null };
    const projects = await codeHostProjects(ctx);
    const results = await Promise.allSettled(projects.map((project) => host.listOpen(project)));
    let list = results.filter((r) => r.status === 'fulfilled').flatMap((r) => r.value);
    if (detail && list.length) list = await detailChangeRequests(ctx, list);
    const failed = projects.map((project, i) => ({ project, result: results[i] })).filter((f) => f.result.status === 'rejected');
    if (!failed.length) return { list, unavailable: null, error: null, failed: [] };
    const err = failed[0].result.reason;
    const reason = reasonFor(err, host);
    // Every project failed: the reason alone. Some were read: name those that were not.
    const unavailable = failed.length === projects.length ? reason : `${failed.map((f) => f.project).join(', ')}: ${reason}`;
    return { list, unavailable, error: err, failed: failed.map((f) => f.project) };
  } catch (err) {
    return { list: [], unavailable: reasonFor(err, host), error: err, failed: null };
  }
}

// crForItem(list, key) -> the open change requests whose keys name `key` (any
// case), in list order; [] when none does. An item can have several.
function crForItem(list, key) {
  const wanted = String(key || '').toUpperCase();
  return (list || []).filter((cr) => cr.state === 'open' && (cr.keys || []).includes(wanted));
}

// boardItemKeysOf(cr, board) -> the change request's keys that are items on
// the board, open or closed (not an Epic, not a step, not a key the board does
// not hold). Placement counts these: a change request naming two items is
// ambiguous even when one of them is closed.
const boardItemKeysOf = (cr, board) => (cr.keys || []).filter((k) => {
  const hit = board.byKey[k];
  return Boolean(hit && hit.focusKey && !Array.isArray(hit.items));
});

// itemKeysOf(cr, board) -> the change request's keys that are open items on
// the board: not an Epic, not a step, not a closed item, not a key the board
// does not hold.
function itemKeysOf(cr, board) {
  return (cr.keys || []).filter((k) => {
    const hit = board.byKey[k];
    return Boolean(hit && hit.open && hit.focusKey && !Array.isArray(hit.items));
  });
}

module.exports = {
  codeHostProjects, loadChangeRequests, detailChangeRequests, readReviewStates, crForItem, boardItemKeysOf, itemKeysOf,
  unavailableReasonOf, foreignRefError,
};
