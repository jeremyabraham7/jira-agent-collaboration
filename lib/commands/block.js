'use strict';
// jac block <key> --on <ref>[,<ref>...] [--reason "<text>"]
// jac unblock <key> --from <ref>
//
// Spec section 6. A ref is an issue key of the project (a Blocks link, by link
// type id, blocker outward) or anything the code host's parseRef accepts (a
// wait: a remote link `jac-wait:<url>`, relationship `waits on`, lib/waits.js).
// A change-request ref is read on the code host (which checks it and gives
// the title). With a provider configured but the host unavailable (CLI
// missing, logged out, hanging) the ref still parses and its URL still builds,
// so the wait is recorded under the short ref (`example/app#57`) and one
// "unavailable" line is printed. With no provider the ref cannot be parsed,
// so it is refused before any write. jac never writes to the code host.
//
// The flag (lib/deps.js): block sets Flagged, the reason comment `Flagged by
// jac: <reason or "blocked by <refs>">` and the jac.flag issue property when
// the item is not flagged and a ref blocks it (an open issue or a wait). A flag
// already there without the property is someone else's: left as is, said in
// one line. unblock clears only jac's flag (the property), with no comment,
// when nothing blocks the item after the removal.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { assertTopLevelAllowed, afterWrite } = require('../guards');
const { blockedBy, jacOwnsFlag, flagSteps, flagClearPlan } = require('../deps');
const { listWaits, addWait, removeWait, waitGlobalId } = require('../waits');
const { scopeOf } = require('../scope');
const { findBoardIssue, requireFlag } = require('./lookup');
const { finishSteps } = require('./steps');
const { loadIssue } = require('./done');
const { shellQuote, unavailableText } = require('./show');
const { unavailableReasonOf, foreignRefError } = require('./crs');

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

// Each change-request ref as [{ ref, id, url, target }], `target` being what
// addWait stores: the change request read from the code host (titled
// `PR #57: <title>`) or, with the host unavailable, { url, title: short ref }.
// Throws, before any write, when no provider is configured, a ref does not
// parse, or the available host does not find it. `unavailable` is the
// host's reason when it could not be read.
async function readChangeRequests(ctx, refs) {
  if (!refs.length) return { found: [], unavailable: null };
  const host = ctx.codeHost;
  if (!host.provider) {
    throw new JacError(`cannot check ${refs[0]}: ${unavailableText(host, host.unavailableReason)}`, {
      hint: 'set codeHost.provider in .jira-agent.json; blocking on an issue key works without it',
    });
  }
  let unavailable = (await host.available()) ? null : host.unavailableReason;
  const defaultProject = await ctx.codeProject();
  const found = [];
  for (const ref of refs) {
    const parsed = host.parseRef(ref, { defaultProject });
    if (!parsed) throw foreignRefError(host, ref) || notARef(ref, ctx);
    // Project paths are case-insensitive: the read uses one spelling, and
    // the wait's globalId and every match lower-case (lib/waits.js). The
    // stored URL and title keep the case the host reports, else the ref's.
    let target = null;
    if (!unavailable) {
      try {
        target = await host.get(parsed.project.toLowerCase(), parsed.id);
      } catch (err) {
        unavailable = unavailableReasonOf(err, host);
        if (!unavailable) throw err; // not found, or another refusal
      }
    }
    const url = (target && target.url) || host.urlFor(parsed.project, parsed.id);
    // The name in the wait title and the flag reason (codehost nameOf): `PR #57`
    // in the default project, `PR other/lib#57` elsewhere, as the ref spelled it.
    const name = host.nameOf(parsed.project, parsed.id, defaultProject);
    found.push({ ref, id: parsed.id, url, name, target: target ? { ...target, name } : { url, title: host.shortRef(parsed.project, parsed.id) } });
  }
  return { found, unavailable };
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
  const { found: changeRequests, unavailable } = await readChangeRequests(ctx, crRefs);

  const linked = new Set(blockedBy(item, config).map((l) => String(l.key).toUpperCase()));
  const recorded = new Set((changeRequests.length ? await listWaits(ctx, item.key) : []).map((w) => waitGlobalId(w.url)));
  const newBlockers = blockers.filter((b) => !linked.has(b.key));
  const newWaits = changeRequests.filter(({ url }) => {
    const id = waitGlobalId(url);
    if (recorded.has(id)) return false;
    recorded.add(id); // two refs to one change request add it once
    return true;
  });

  // The flag goes on when the item is not flagged and a ref blocks it, new or
  // already recorded, so a re-run after a failed flag write still sets it. A
  // flag already there is jac's only with the jac.flag property.
  const label = (cr) => cr.name;
  const blocking = [...blockers.filter((b) => b.open).map((b) => b.key), ...changeRequests.map(label)];
  const flagReason = reason || `blocked by ${blocking.join(', ')}`;
  const wantsFlag = !item.flagged && blocking.length > 0;
  const othersFlag = item.flagged && blocking.length > 0 && !(await jacOwnsFlag(ctx, item.key));

  // One re-run of this command finishes every link, wait and flag write it has
  // not done (see flagSteps), so that is the to-finish line they share.
  const rerun = `jac block ${shellQuote(item.key)} --on ${shellQuote(refs.join(','))}${reason ? ` --reason ${shellQuote(reason)}` : ''}`;
  const steps = [
    ...newBlockers.map((b) => ({
      todo: rerun,
      run: async () => {
        await ctx.jira.linkIssues(blocksType, b.key, item.key, { verify: !ctx.dryRun });
        return `linked ${b.key} blocks ${item.key}`;
      },
    })),
    ...newWaits.map((cr) => ({
      todo: rerun,
      run: async () => {
        await addWait(ctx, item.key, cr.target);
        return `${item.key} waits on ${label(cr)}`;
      },
    })),
  ];
  const flagging = wantsFlag ? flagSteps(ctx, item.key, flagReason, { rerun }) : [];
  steps.push(...flagging);
  if (unavailable) ctx.out(unavailableText(ctx.codeHost, unavailable));
  // Being blocked by another team's issue is the legitimate case, so a blocker
  // may be outside scope; the link shows on both issues, which is said first.
  for (const b of newBlockers) {
    if (!(await scopeOf(ctx, b)).inScope) ctx.out(`${b.key} is outside this board's scope: the "${blocksType.name || 'Blocks'}" link will also appear on ${b.key}`);
  }
  await finishSteps(ctx, [], steps);
  if (steps.length) afterWrite(ctx);

  const parts = [];
  if (newBlockers.length) parts.push(`blocked by ${newBlockers.map((b) => b.key).join(', ')}`);
  if (newWaits.length) parts.push(`waiting on ${newWaits.map(label).join(', ')}`);
  if (flagging.length) parts.push('flagged');
  ctx.out(`${item.key}: ${parts.join('; ') || 'already up to date'}`);
  if (othersFlag) ctx.out(`${item.key} is already flagged, not by jac: left as is`);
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

  // Decided before the first write: only jac's flag goes, and only when
  // nothing else blocks the item.
  const { steps: clearing, note } = await flagClearPlan(ctx, item, board, except);
  const written = [];
  await finishSteps(ctx, written, [removal, ...clearing]);
  afterWrite(ctx);
  for (const line of written) ctx.out(line);
  if (note) ctx.out(note);
  return 0;
}

module.exports = { block, unblock };
