'use strict';
// jac decide <key> --by <person> --answer "…": answer and close a Decide or
// Work through item, and say who in `With:` has not been heard from.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { resolvePerson } = require('../model/people');
const { closeItem } = require('./done');
const { findIssue, requireFlag } = require('./lookup');
const { notifyUnblocked } = require('../deps');

const USAGE = 'usage: jac decide <key> --by <person> --answer "…"';

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

// With: entries that neither decided nor commented on the item. An entry is an
// alias, a name, or free text; it matches a commenter by account or display name.
function notOnRecord(item, decider, comments, config) {
  const heard = comments.map((c) => ({ accountId: c.authorId, name: c.authorName }));
  heard.push({ accountId: decider.accountId, name: decider.name });
  const missing = [];
  for (const entry of item.meta.with) {
    let person = null;
    try { person = resolvePerson(entry, config, null); } catch { /* not configured: match by name */ }
    const spoke = heard.some((h) => (person && h.accountId === person.accountId) || same(h.name, entry) || (person && same(h.name, person.name)));
    if (!spoke) missing.push(person ? person.name : entry);
  }
  return missing;
}

async function run(args, deps) {
  const key = args.positionals[0];
  if (!key) throw new JacError(USAGE);
  const by = requireFlag(args.flags, 'by', USAGE);
  const answer = requireFlag(args.flags, 'answer', USAGE);
  const ctx = await createContext(deps, args.flags);
  const item = await findIssue(ctx, key);
  if (item.kind !== 'decide' && item.kind !== 'work-through') {
    throw new JacError(`${item.key} is not a Decide / Work through item (kind: ${item.kind}); decide is only for those`, { hint: 'use done for other items' });
  }
  const decider = resolvePerson(by, ctx.config, ctx.me);
  const missing = notOnRecord(item, decider, await ctx.jira.listComments(item.key), ctx.config);
  await closeItem(ctx, item, { note: `Decided by ${decider.name}, ${ctx.today}: ${answer}` });
  ctx.out(`decided ${item.key}${missing.length ? ` — not on record: ${missing.join(', ')}` : ''}`);
  await notifyUnblocked(ctx, item);
  return 0;
}

module.exports = { run };
