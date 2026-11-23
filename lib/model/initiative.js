'use strict';
const { JacError } = require('../errors');

const MOTION_STAGES = new Set(['developing', 'in-review', 'testing']);

const escapeRegExp = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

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

// True when someone is plausibly working on the focus: its stage is a working
// one, or an open Dev item is assigned.
function isInMotion(focus, config) {
  void config;
  if (MOTION_STAGES.has(focus.stage)) return true;
  return (focus.items || []).some((i) => i.kind === 'dev' && i.open && i.assignee);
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

// resolveFocus(snapshot, token, { initiative }) -> Focus.
// A key matches exactly (case-insensitive). Otherwise the token is a
// case-insensitive substring of the focus summary, within one initiative or all.
function resolveFocus(snapshot, token, { initiative } = {}) {
  const text = String(token || '').trim();
  if (!text) throw new JacError('which focus? give a key or part of its name');

  const hit = snapshot.byKey[text.toUpperCase()];
  if (hit) {
    if (!Array.isArray(hit.items)) throw new JacError(`${hit.key} is not a focus (it is ${hit.parentKey ? `an item under ${hit.parentKey}` : 'an initiative epic'})`);
    return hit;
  }

  let pool = snapshot.initiatives;
  if (initiative) {
    pool = pool.filter((i) => i.name.toLowerCase() === String(initiative).toLowerCase());
    if (pool.length === 0) {
      throw new JacError(`unknown initiative "${initiative}" (known: ${snapshot.initiatives.map((i) => i.name).join(', ') || 'none'})`);
    }
  }
  const focuses = pool.flatMap((i) => i.focuses);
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

module.exports = { initiativeForBranch, resolveFocus, isInMotion };
