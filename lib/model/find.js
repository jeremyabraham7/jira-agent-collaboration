'use strict';
// Finding things on the board: a focus (Epic) by key or name, an item or step
// by key, the initiative of a git branch, and the focus a branch works on.

const { JacError } = require('../errors');

const escapeRegExp = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
const KEY_IN_TEXT = /[A-Za-z][A-Za-z0-9_]*-\d+/g;

// Which initiative a git branch belongs to: the first whose `branches` globs
// match. `*` matches any run of characters; everything else is literal.
function initiativeForBranch(branch, config) {
  if (!branch) return null;
  for (const [name, initiative] of Object.entries(config.initiatives || {})) {
    for (const glob of initiative.branches || []) {
      const re = new RegExp(`^${glob.split('*').map(escapeRegExp).join('.*')}$`);
      if (re.test(branch)) return name;
    }
  }
  return null;
}

// True when at least one initiative lists a branch pattern.
function hasBranchPatterns(config) {
  return Object.values(config.initiatives || {}).some((i) => (i.branches || []).length > 0);
}

// Whether the Stop hook looks at `branch`. With branch patterns configured,
// only a branch one of them matches (initiativeForBranch). With none, every
// branch except the repository's default ones (`defaults`, see defaultBranches
// in lib/cli/context.js), so a fresh setup still gets the reminder. Only the
// Stop hook uses this; add and focus pick an initiative by pattern alone.
function stopCoversBranch(branch, config, defaults) {
  if (!branch) return false;
  if (hasBranchPatterns(config)) return Boolean(initiativeForBranch(branch, config));
  return !defaults.includes(branch);
}

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// How close a summary is to the token: the best distance from the token to any
// word of the summary (typos in one word of a long title still rank well).
function distance(token, summary) {
  const words = summary.toLowerCase().split(/\s+/).filter(Boolean);
  return Math.min(editDistance(token, summary.toLowerCase()), ...words.map((w) => editDistance(token, w)));
}

const describe = (f) => `${f.key} ${f.summary} (${f.initiative})`;
const isFocus = (issue) => Array.isArray(issue.items);
const isItem = (issue) => Array.isArray(issue.steps);

// What a key on the board is, for messages: "an item under TEAM-1".
function whatIs(issue) {
  if (isFocus(issue)) return `a focus (the Epic "${issue.summary}" in ${issue.initiative})`;
  if (isItem(issue)) return `an item under ${issue.focusKey}`;
  return `a step under ${issue.parentKey}`;
}

// resolveFocus(board, token, { initiative }) -> Focus.
// A key matches exactly (case-insensitive). Otherwise the token is a
// case-insensitive substring of the Epic summary, within one initiative or all.
function resolveFocus(board, token, { initiative } = {}) {
  const text = String(token || '').trim();
  if (!text) throw new JacError('which focus? give a key or part of its name');

  const hit = board.byKey[text.toUpperCase()];
  if (hit) {
    if (!isFocus(hit)) throw new JacError(`${hit.key} is ${whatIs(hit)}, not a focus`);
    return hit;
  }

  let pool = board.initiatives;
  if (initiative) {
    pool = pool.filter((i) => i.name.toLowerCase() === String(initiative).toLowerCase());
    if (pool.length === 0) {
      throw new JacError(`unknown initiative "${initiative}" (known: ${board.initiatives.map((i) => i.name).join(', ') || 'none'})`);
    }
  }
  const focuses = [...new Set(pool.flatMap((i) => i.focuses))];
  const lower = text.toLowerCase();
  const matches = focuses.filter((f) => f.summary.toLowerCase().includes(lower));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const exact = matches.filter((f) => f.summary.toLowerCase() === lower);
    if (exact.length === 1) return exact[0];
    throw new JacError(`"${text}" is ambiguous: ${matches.map(describe).join('; ')}`, { hint: 'use the focus key, or --initiative' });
  }
  const nearest = focuses.map((f) => ({ f, d: distance(lower, f.summary) })).sort((a, b) => a.d - b.d).slice(0, 5).map((x) => describe(x.f));
  throw new JacError(`no focus matches "${text}"${initiative ? ` in ${initiative}` : ''}${nearest.length ? `; nearest: ${nearest.join('; ')}` : ''}`);
}

// resolveItem(board, key) -> Item or step Issue on the board. An Epic key, a
// key not on the board, or no key is a JacError saying so. Callers that may
// act on an issue outside the board check board.byKey first.
function resolveItem(board, key) {
  const text = String(key || '').trim().toUpperCase();
  if (!text) throw new JacError('which item? give its key');
  const hit = board.byKey[text];
  if (!hit) throw new JacError(`${text} is not on the board (no initiative Epic holds it)`);
  if (isFocus(hit)) throw new JacError(`${hit.key} is ${whatIs(hit)}, not an item`);
  return hit;
}

// focusForBranch(board, branch, codeHostKeys) -> Focus|null. The first issue
// key on the board among `codeHostKeys` (from the branch's change request) and
// the keys in the branch name decides: an Epic is the focus, an item gives its
// Epic, a step gives its item's Epic.
function focusForBranch(board, branch, codeHostKeys = []) {
  const keys = [...(Array.isArray(codeHostKeys) ? codeHostKeys : []), ...(String(branch || '').match(KEY_IN_TEXT) || [])];
  for (const raw of keys) {
    let issue = board.byKey[String(raw).toUpperCase()];
    if (!issue) continue;
    if (!isFocus(issue) && !isItem(issue)) issue = board.byKey[issue.parentKey];
    if (issue && isItem(issue)) issue = board.byKey[issue.focusKey];
    if (issue && isFocus(issue)) return issue;
  }
  return null;
}

module.exports = { resolveFocus, resolveItem, initiativeForBranch, focusForBranch, hasBranchPatterns, stopCoversBranch };
