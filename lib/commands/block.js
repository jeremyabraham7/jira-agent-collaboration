'use strict';
// jac block <key> --on <ref>[,<ref>...] [--reason "<text>"]
// jac unblock <key> --from <ref>
//
// Spec section 6. A ref is an issue key of the project (a Blocks link, by link
// type id, blocker outward) or anything the code host's parseRef accepts (a
// wait: a remote link `jac-wait:<url>`, relationship `waits on`, lib/waits.js).
// A change-request ref is checked on the code host before anything is
// written, so with the code host unavailable it is refused; issue keys work
// regardless. jac never writes to the code host.
//
// The flag is derived (lib/deps.js): block sets Flagged, with one comment
// `Flagged by jac: <reason or "blocked by <refs>">`, when the item is not
// flagged and one of the refs blocks it (an open issue or a wait); unblock
// clears it, with no comment, when nothing blocks the item after the removal.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { assertTopLevelAllowed, afterWrite } = require('../guards');
const { blockedBy, setFlag, stillBlocked } = require('../deps');
const { listWaits, addWait, removeWait, waitGlobalId } = require('../waits');
const { findBoardIssue, requireFlag } = require('./lookup');
const { finishSteps } = require('./steps');
const { loadIssue } = require('./done');
const { shellQuote, unavailableText } = require('./show');

const BLOCK_USAGE = 'usage: jac block <key> --on <ref>[,<ref>...] [--reason "<text>"]';
const UNBLOCK_USAGE = 'usage: jac unblock <key> --from <ref>';
const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

const nounOf = (codeHost) => (codeHost.noun && codeHost.noun.long) || 'change request';
const isOwnKey = (ref, config) => ref.split('-')[0].toUpperCase() === String(config.project.key).toUpperCase();
const notARef = (ref, ctx) => new JacError(`${ref} is not an issue key of ${ctx.config.project.key} or a ${nounOf(ctx.codeHost)} reference`, { hint: BLOCK_USAGE });

// The --on refs: comma-separated, trimmed, de-duplicated (keys uppercased).
function refsOf(flags) {
  const raw = flags.on;
  if (raw === undefined || raw === true || (typeof raw === 'string' && raw.trim() === '')) {
    throw new JacError('--on is required', { hint: BLOCK_USAGE });
  }
  const refs = [].concat(raw).flatMap((v) => String(v).split(',')).map((r) => r.trim()).filter(Boolean)
    .map((r) => (ISSUE_KEY.test(r) ? r.toUpperCase() : r));
  return [...new Set(refs)];
}

function reasonOf(flags) {
  const value = flags.reason;
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim() === '') throw new JacError('--reason needs the text of why the item waits', { hint: BLOCK_USAGE });
  return value.trim();
}

// Each change-request ref, read from the code host (which also checks it):
// [{ ref, cr }]. Throws, before any write, when the code host is unavailable
// or a ref does not parse or is not found.
async function readChangeRequests(ctx, refs) {
  if (!refs.length) return [];
  const host = ctx.codeHost;
  if (!(await host.available())) {
    throw new JacError(`cannot check ${refs[0]}: ${unavailableText(host, host.unavailableReason)}`, {
      hint: 'blocking on an issue key works without the code host',
    });
  }
  const defaultProject = await ctx.codeProject();
  const found = [];
  for (const ref of refs) {
    const parsed = host.parseRef(ref, { defaultProject });
    if (!parsed) throw notARef(ref, ctx);
    found.push({ ref, cr: await host.get(parsed.project, parsed.id) });
  }
  return found;
}

async function block(args, deps) {
  const key = args.positionals[0];
  if (!key) throw new JacError(BLOCK_USAGE);
  const refs = refsOf(args.flags);
  const reason = reasonOf(args.flags);
  const ctx = await createContext(deps, args.flags);
  const { config } = ctx;

  const otherKey = refs.find((r) => ISSUE_KEY.test(r) && !isOwnKey(r, config));
  if (otherKey) throw notARef(otherKey, ctx);
  const keyRefs = refs.filter((r) => ISSUE_KEY.test(r));
  const crRefs = refs.filter((r) => !ISSUE_KEY.test(r));
  if (!keyRefs.length && !reason) throw new JacError('--reason is required when no ref is an issue key', { hint: BLOCK_USAGE });
  const blocksType = config.links && config.links.blocks;
  if (keyRefs.length && !(blocksType && blocksType.id)) {
    throw new JacError('links.blocks.id is not set in .jira-agent.json (the Blocks link type id)');
  }

  // Every check that can fail runs here, before the first write.
  const { issue: item } = await loadIssue(ctx, key);
  assertTopLevelAllowed(item, ctx);
  if (keyRefs.includes(item.key)) throw new JacError(`${item.key} cannot block itself`);
  const blockers = [];
  for (const ref of keyRefs) blockers.push(await findBoardIssue(ctx, ref));
  const changeRequests = await readChangeRequests(ctx, crRefs);

  const linked = new Set(blockedBy(item, config).map((l) => String(l.key).toUpperCase()));
  const recorded = new Set((changeRequests.length ? await listWaits(ctx, item.key) : []).map((w) => waitGlobalId(w.url)));
  const newBlockers = blockers.filter((b) => !linked.has(b.key));
  const newWaits = changeRequests.filter(({ cr }) => {
    const id = waitGlobalId(cr.url);
    if (recorded.has(id)) return false;
    recorded.add(id); // two refs to one change request add it once
    return true;
  });

  // The flag goes on when the item is not flagged and a ref blocks it, new or
  // already recorded, so a re-run after a failed flag write still sets it.
  const label = (cr) => ctx.codeHost.label(cr.id);
  const blocking = [...blockers.filter((b) => b.open).map((b) => b.key), ...changeRequests.map(({ cr }) => label(cr))];
  const flagReason = reason || `blocked by ${blocking.join(', ')}`;

  const rerun = (on, why) => `jac block ${item.key} --on ${shellQuote(on)}${why ? ` --reason ${shellQuote(why)}` : ''}`;
  const steps = [
    ...newBlockers.map((b) => ({
      todo: rerun(b.key, reason),
      run: async () => {
        await ctx.jira.linkIssues(blocksType, b.key, item.key, { verify: !ctx.dryRun });
        return `linked ${b.key} blocks ${item.key}`;
      },
    })),
    ...newWaits.map(({ ref, cr }) => ({
      todo: rerun(ref, flagReason),
      run: async () => {
        await addWait(ctx, item.key, cr);
        return `${item.key} waits on ${label(cr)}`;
      },
    })),
  ];
  let flagged = false;
  if (!item.flagged && blocking.length > 0) {
    steps.push({
      todo: rerun(refs.join(','), reason),
      run: async () => {
        flagged = await setFlag(ctx, item.key, true, flagReason);
        return flagged ? `flagged ${item.key}` : `${item.key} not flagged (no Flagged field)`;
      },
    });
  }
  await finishSteps(ctx, [], steps);
  if (steps.length) afterWrite(ctx);

  const parts = [];
  if (newBlockers.length) parts.push(`blocked by ${newBlockers.map((b) => b.key).join(', ')}`);
  if (newWaits.length) parts.push(`waiting on ${newWaits.map(({ cr }) => label(cr)).join(', ')}`);
  if (flagged) parts.push('flagged');
  ctx.out(`${item.key}: ${parts.join('; ') || 'already up to date'}`);
  return 0;
}

// The wait `ref` names: the wait with that URL, else the one the code host's
// parse of the ref points at. parseRef reads nothing, so a wait can be removed
// with the code host down (the unconfigured host parses nothing: URL only).
async function findWait(ctx, waits, ref) {
  const sameUrl = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const direct = waits.find((w) => sameUrl(w.url, ref));
  if (direct) return direct;
  const parsed = ctx.codeHost.parseRef(ref, { defaultProject: await ctx.codeProject() });
  return (parsed && waits.find((w) => sameUrl(w.url, parsed.url))) || null;
}

async function unblock(args, deps) {
  const key = args.positionals[0];
  if (!key) throw new JacError(UNBLOCK_USAGE);
  const from = requireFlag(args.flags, 'from', UNBLOCK_USAGE);
  const ctx = await createContext(deps, args.flags);
  const { board, issue: item } = await loadIssue(ctx, key);
  assertTopLevelAllowed(item, ctx);

  let removal;
  let except;
  if (ISSUE_KEY.test(from)) {
    const wanted = from.toUpperCase();
    const link = blockedBy(item, ctx.config).find((l) => String(l.key).toUpperCase() === wanted);
    if (!link) throw new JacError(`${item.key} is not blocked by ${wanted}`);
    except = { exceptKey: wanted };
    removal = {
      todo: `remove the link "${wanted} blocks ${item.key}" in Jira`,
      run: async () => {
        await ctx.jira.unlink(link.id);
        return `${item.key} is no longer blocked by ${wanted}`;
      },
    };
  } else {
    const wait = await findWait(ctx, await listWaits(ctx, item.key), from);
    if (!wait) throw new JacError(`${item.key} is not waiting on ${from}`);
    except = { exceptWaitId: wait.id };
    removal = {
      todo: `remove the remote link "${wait.title}" from ${item.key} in Jira`,
      run: async () => {
        await removeWait(ctx, item.key, wait.id);
        return `${item.key} is no longer waiting on ${wait.title}`;
      },
    };
  }

  // Decided before the first write: the flag goes only when nothing else blocks.
  const steps = [removal];
  if (item.flagged && !(await stillBlocked(ctx, item, board, except))) {
    steps.push({
      todo: `clear Flagged on ${item.key} in Jira`,
      run: async () => ((await setFlag(ctx, item.key, false)) ? `cleared the flag on ${item.key}` : null),
    });
  }
  const written = [];
  await finishSteps(ctx, written, steps);
  afterWrite(ctx);
  for (const line of written.filter(Boolean)) ctx.out(line);
  return 0;
}

module.exports = { block, unblock };
