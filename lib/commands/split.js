'use strict';
// jac split <item> "<summary>" ["<summary>" ...] [--in-order] [--retitle "<new summary>"]
//   [--type <name>] [--assignee <person|none>] [--notes "<md>"] [--made <key>[,<key>...]]
//   [--force] [--allow-outside]
//
// A story that turns out to be several: the original keeps the first piece,
// and each summary becomes a new sibling work item under the same Epic. Stories
// never nest, so nothing is created under the original, and jac never creates
// or moves an Epic (a person turns a story into an Epic in Jira).
//
// - Creation goes through add's path (add.planCreate): the same scope label,
//   createDefaults, dating rules and create-screen checks. Defaults: the
//   original's issue type (--type), the original's assignee (--assignee,
//   `none` for nobody) and the original's unreleased fix versions (left off,
//   with a warning, when the create screen has no Fix versions). Each
//   description begins `Split from TEAM-12 (<original summary>).`, then
//   --notes.
// - Each new item is linked from the original with links.split ("Issue
//   split": the original "split to" it) when configured; otherwise no link,
//   said once. The link type is read from the site before any write; jac
//   never creates one.
// - --in-order: the original, then the new items in the order given, chained
//   with Blocks links (as block and add --blocks-start link). Nothing is
//   flagged: block would flag every later piece and post a "Flagged by jac"
//   comment on each, paging their watchers about a wait that is only the
//   plan. When an earlier piece closes, done's Unblocked ping still tells the
//   next one's assignee.
// - One comment on the original (split-comment.js): `Split into TEAM-23 (…)
//   and TEAM-24 (…).`, the order clause, `TEAM-12 is now "<new summary>".`
//   with --retitle, and a mention only when the new items go to someone other
//   than the original's assignee (and not the caller).
// - --retitle renames the original (jac's only edit of an existing summary).
//   Nothing else of the original changes: status, assignee, description,
//   steps, its existing links and change requests.
//
// Every read and check runs before the first write. Repeats: a requested
// summary that an open sibling under the Epic already has, or that a split
// comment on the original already names, is refused naming that item
// (--force creates anyway). --made names the items an earlier run created: the
// to-finish line of a split that stopped partway passes them, so the re-run
// creates only the rest, adds only missing links and posts the comment once.

const { createContext } = require('../cli/context');
const { USAGE: HELP_USAGE } = require('../cli/help');
const { JacError, RefusalError } = require('../errors');
const { isTopLevel } = require('../guards');
const { mdToAdf } = require('../adf');
const { cleanLine, oneLine } = require('../text');
const { checkText } = require('../nudges');
const { toIssue, requestedFields } = require('../model/board');
const { blockedBy } = require('../model/blockers');
const { resolvePerson, personLabel } = require('../model/people');
const { KIND_LABEL } = require('../model/types');
const jql = require('../jira/jql');
const { loadIssue } = require('./done');
const { finishSteps, unknownOutcome } = require('./steps');
const { assertAllInScope } = require('../scope');
const { shellQuote } = require('./show');
const { planCreate } = require('./add');
const { splitCommentDoc, splitEntries, splitRetitle, splitRecord, inParens, inQuotes } = require('./split-comment');

const USAGE = `usage: ${HELP_USAGE.split}`;
const MAX_PIECES = 10;
const MAX_SUMMARY = 255; // Jira's summary limit
const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
const BOOLEANS = ['in-order', 'force'];
// Summaries compare with case and spacing ignored.
const norm = (s) => oneLine(s).toLowerCase();
const upper = (k) => String(k).toUpperCase();

function textFlag(flags, name, what) {
  const value = flags[name];
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim() === '') throw new JacError(`--${name} needs ${what}`, { hint: USAGE });
  return value.trim();
}

// A summary as Jira will store it: one clean line, within Jira's limit.
function summaryOf(raw, what) {
  const value = cleanLine(raw);
  if (!value) throw new JacError(`${what} is empty`, { hint: USAGE });
  const length = Array.from(value).length;
  if (length > MAX_SUMMARY) throw new JacError(`${what} is ${length} characters; Jira allows ${MAX_SUMMARY}`);
  return value;
}

// Validates the arguments before anything is read.
function parseOptions(args) {
  const { flags } = args;
  const [key, ...raw] = args.positionals;
  if (!key) throw new JacError(USAGE);
  for (const name of BOOLEANS) if (flags[name] !== undefined && flags[name] !== true) throw new JacError(`--${name} takes no value`, { hint: USAGE });
  const summaries = raw.map((s, i) => summaryOf(s, `summary ${i + 1}`));
  const madeText = textFlag(flags, 'made', 'the keys an earlier run of this split created');
  const made = madeText ? madeText.split(',').map((k) => k.trim()).filter(Boolean).map(upper) : [];
  const badKey = made.find((k) => !ISSUE_KEY.test(k));
  if (badKey) throw new JacError(`--made ${badKey} is not an issue key`, { hint: USAGE });
  if (new Set(made).size !== made.length) throw new JacError('--made names a key twice', { hint: USAGE });
  if (!summaries.length && !made.length) throw new JacError(USAGE);
  if (summaries.length + made.length > MAX_PIECES) {
    throw new JacError(`at most ${MAX_PIECES} pieces in one split (got ${summaries.length + made.length})`, {
      hint: 'a story this big is a set of stories under its own Epic, which a person makes in Jira',
    });
  }
  const seen = new Set();
  for (const s of summaries) {
    if (seen.has(norm(s))) throw new JacError(`"${s}" is given twice`, { hint: 'summaries compare with case and spacing ignored' });
    seen.add(norm(s));
  }
  // These shape only the items still to create: with none (a re-run that
  // only finishes links and the comment) they would do nothing.
  if (!summaries.length) {
    const idle = ['type', 'notes', 'force'].find((name) => flags[name] !== undefined);
    if (idle) throw new JacError(`--${idle} goes with a summary to create; --made alone only finishes the links and the comment`, { hint: USAGE });
  }
  const retitleText = textFlag(flags, 'retitle', 'the new summary of the original');
  const retitle = retitleText === null ? null : summaryOf(retitleText, '--retitle');
  if (retitle && seen.has(norm(retitle))) throw new JacError(`--retitle "${retitle}" is also a new summary`, { hint: 'the original keeps a piece of its own' });
  return {
    key: upper(key),
    summaries,
    made,
    retitle,
    inOrder: flags['in-order'] === true,
    force: flags.force === true,
    type: textFlag(flags, 'type', 'a work type name'),
    assignee: textFlag(flags, 'assignee', 'a person or none'),
    notes: textFlag(flags, 'notes', 'the notes (markdown)'),
  };
}

// The refusal for anything but an open work item (an Epic is refused before).
function refuseKind(item) {
  const add = 'add new items with jac add';
  if (item.isSubtask) {
    return new JacError(`${item.key} is a step: split works on a work item`, {
      hint: `split its item${item.parentKey ? ` ${item.parentKey}` : ''}, or keep small ordered chores as a checklist in the item's description`,
    });
  }
  if (item.kind === 'need') return new JacError(`${item.key} is a need: a need is one small ask, not split`, { hint: add });
  if (item.kind === 'decision') return new JacError(`${item.key} is a decision: decide it, or ${add}`);
  if (item.kind !== 'work') {
    return new JacError(`${item.key} is a ${item.issueType || 'issue'} that is not a work type: split works on work items (types.work)`, { hint: add });
  }
  if (!item.open) return new JacError(`${item.key} is closed (${item.status}): split works on an open item`, { hint: add });
  return null;
}

// The Epic as a focus ({ key, due, … }) and its items: from the board, else
// read (an original in scope by label or --allow-outside, under an Epic no
// initiative lists).
async function epicAndItems(ctx, board, epicKey) {
  const known = board.byKey[upper(epicKey)];
  if (known && Array.isArray(known.items)) return { focus: known, items: known.items };
  const fields = requestedFields(ctx.config);
  const focus = toIssue(await ctx.jira.getIssue(epicKey, { fields }), ctx.config);
  const items = (await ctx.jira.search(jql.childrenOf([focus.key]), fields))
    .map((raw) => toIssue(raw, ctx.config)).filter((i) => !i.isSubtask);
  return { focus, items };
}

// The description of a new item: the split line as plain text, then the notes
// as markdown without mentions (no people are given to the converter).
function descriptionOf(item, notes) {
  const head = { type: 'paragraph', content: [{ type: 'text', text: `Split from ${item.key} (${cleanLine(item.summary)}).` }] };
  const rest = notes ? mdToAdf(notes).content : [];
  return { version: 1, type: 'doc', content: [head, ...rest] };
}

// A recorded title (as the comment writes it) against a --retitle value.
const sameTitle = (a, b) => a !== null && a === inQuotes(b);

// The to-finish line: the summaries not created yet, every piece that exists
// as --made, and the flags that shape what is left.
function rerunLine(opts, item, pieces, flags, extraMade = null) {
  const left = pieces.filter((p) => !p.key);
  const parts = ['jac split', shellQuote(item.key), ...left.map((p) => shellQuote(p.summary))];
  const made = [...pieces.filter((p) => p.key).map((p) => p.key), ...(extraMade ? [extraMade] : [])];
  if (made.length) parts.push('--made', shellQuote(made.join(',')));
  if (opts.inOrder) parts.push('--in-order');
  // --type, --notes and --force shape only items still to create.
  const names = left.length ? ['type', 'assignee', 'notes', 'retitle'] : ['assignee', 'retitle'];
  for (const name of names) if (opts[name]) parts.push(`--${name}`, shellQuote(opts[name]));
  if (opts.force && left.length) parts.push('--force');
  if (flags['allow-outside']) parts.push('--allow-outside');
  return parts.join(' ');
}

async function run(args, deps) {
  const opts = parseOptions(args);
  const ctx = await createContext(deps, args.flags);
  const { config } = ctx;
  // Under --json stdout holds only the JSON document; every line goes to stderr.
  if (args.flags.json) ctx.out = (line) => { deps.stderr.write(`${line}\n`); };
  const blocks = config.links && config.links.blocks;
  if (opts.inOrder && !(blocks && blocks.id)) {
    throw new JacError('links.blocks.id is not set in .jira-agent.json (the Blocks link type id)', { hint: '--in-order records the order with Blocks links; jac workflow discover --write fills it in' });
  }

  // ---- reads and checks: nothing is written before the last of them ----
  const { board, issue: item } = await loadIssue(ctx, opts.key);
  if (isTopLevel(item, config)) {
    throw new JacError(`${item.key} is an Epic: split works on a work item; a person turns a story into an Epic in Jira; jac never creates or moves one`, {
      hint: `add items under it with jac add ${shellQuote(item.key)} work "<summary>"`,
    });
  }
  const refusal = refuseKind(item);
  if (refusal) throw refusal;
  const epicKey = item.focusKey || item.parentKey;
  if (!epicKey) throw new JacError(`${item.key} is under no Epic: split creates the new items under the original's Epic`);
  const own = opts.summaries.find((s) => norm(s) === norm(item.summary));
  if (own) throw new JacError(`"${own}" is ${item.key}'s own summary`, { hint: 'name only the new pieces; --retitle renames what is left of the original' });

  const { focus, items: siblings } = await epicAndItems(ctx, board, epicKey);
  const comments = await ctx.jira.listComments(item.key);
  const recorded = comments.map(splitEntries).filter(Boolean);
  const keyIs = (key) => (l) => upper(l.key) === upper(key);

  // --made: items an earlier run of THIS split created. Each must be an open
  // work item under the original's Epic, carry the `Split from` line, be in
  // scope like the original (--allow-outside), and not belong to an earlier
  // split already recorded in a comment (else a second comment would name an
  // old item). The one exception is a re-run of a split whose comment already
  // names every piece: it only finishes links, and posts no comment.
  const made = opts.made.map((key) => {
    const hit = siblings.find((s) => upper(s.key) === key);
    const hint = '--made names the items an earlier run of this split created (its to-finish line lists them)';
    if (!hit || !hit.open || hit.isSubtask || hit.key === item.key) throw new JacError(`--made ${key} is not an open item under ${focus.key}`, { hint });
    if (hit.kind !== 'work') throw new JacError(`--made ${key} is ${hit.kind === 'other' ? 'not of a work type' : `a ${hit.kind}`}, not a work item`, { hint });
    if (!String(hit.descriptionText || '').startsWith(`Split from ${item.key} (`)) {
      throw new JacError(`--made ${key}: its description does not begin "Split from ${item.key} ("`, { hint });
    }
    return hit;
  });
  // A --made item that a posted split comment already names belongs to that
  // finished split. A re-run against it may only repair what the comment
  // records: exactly its items in its order, --in-order only if it recorded
  // the order, --retitle only with the title it recorded, and nothing new.
  const records = comments.map((c) => splitRecord(c, item.key)).filter(Boolean);
  const named = made.find((m) => records.some((r) => r.keys.some((k) => upper(k) === m.key)));
  const earlier = named ? records.find((r) => r.keys.some((k) => upper(k) === named.key)) : null;
  if (earlier) {
    const said = `the earlier split of ${item.key} recorded ${earlier.keys.join(', ')} (${earlier.inOrder ? 'in order' : 'not in order'}, ${earlier.retitle === null ? 'no rename' : `renamed "${earlier.retitle}"`})`;
    const hint = `a re-run of it may only repair its links: jac split ${shellQuote(item.key)} --made ${shellQuote(earlier.keys.join(','))}${earlier.inOrder ? ' [--in-order]' : ''}`;
    if (opts.summaries.length) {
      throw new JacError(`--made ${named.key} belongs to an earlier split of ${item.key}, which recorded ${earlier.keys.join(', ')}; new pieces need a split of their own, without --made`, { hint });
    }
    if (made.map((m) => m.key).join(',') !== earlier.keys.map(upper).join(',')) {
      throw new JacError(`${said}; --made must name exactly those, in that order`, { hint });
    }
    if (opts.inOrder && !earlier.inOrder) throw new JacError(`--in-order: ${said.replace('recorded', 'was not recorded in order; it recorded')}`, { hint });
    if (opts.retitle && earlier.retitle === null) throw new JacError(`--retitle: the earlier split of ${item.key} recorded no rename`, { hint });
    if (opts.retitle && !sameTitle(earlier.retitle, opts.retitle)) throw new JacError(`--retitle: the earlier split of ${item.key} recorded "${earlier.retitle}"`, { hint });
    if (opts.assignee !== null) throw new JacError(`--assignee: the earlier split of ${item.key} is recorded; a re-run only repairs its links`, { hint: `change an item's assignee with jac assign; ${hint}` });
  }
  await assertAllInScope(ctx, made);

  let assignee;
  if (opts.assignee === null) assignee = item.assignee ? { accountId: item.assignee.accountId, name: personLabel(item.assignee, config) } : null;
  else if (opts.assignee.toLowerCase() === 'none') assignee = null;
  else {
    const person = resolvePerson(opts.assignee, config, ctx.me);
    assignee = { accountId: person.accountId, name: person.name };
  }
  const ownerId = item.assignee && item.assignee.accountId;
  const mention = assignee && assignee.accountId !== ownerId && assignee.accountId !== ctx.me.accountId ? assignee : null;
  const releases = (item.releases || []).filter((r) => !r.released);

  const plan = opts.summaries.length ? await planCreate(ctx, {
    kind: 'work', workType: opts.type || item.typeId, focus,
    sends: { description: true, assignee: Boolean(assignee) },
    optional: { fixVersions: releases.length > 0 },
  }) : null;
  const fixVersionIds = plan && !plan.dropped.includes('fixVersions') ? releases.map((r) => r.id) : [];

  // Link types as the site has them: the configured split type must exist.
  const splitConfig = config.links && config.links.split; // false: never link
  const linkTypes = splitConfig || opts.inOrder ? await ctx.jira.linkTypes() : [];
  const splitType = splitConfig ? linkTypes.find((t) => String(t.id) === String(splitConfig.id)) : null;
  if (splitConfig && !splitType) {
    throw new JacError(`links.split ${splitConfig.id} is not a link type on this site`, { hint: 'jac doctor checks it; jac workflow discover finds a link type named "Issue split"' });
  }
  const blocksType = opts.inOrder ? linkTypes.find((t) => String(t.id) === String(blocks.id)) : null;
  const blocksPhrase = (blocksType && blocksType.outward) || 'blocks';

  // A rename a split comment already records is not made again, so a
  // person's later rename survives a re-run.
  const recordedRename = opts.retitle ? comments.map((c) => splitRetitle(c, item.key)).find((t) => sameTitle(t, opts.retitle)) : undefined;
  const renames = Boolean(opts.retitle) && opts.retitle !== item.summary && recordedRename === undefined;
  // The rename is said (printed, and written in the comment) only when it is
  // true after this run: this run made it, or the summary already is the title.
  const renamedNow = Boolean(opts.retitle) && (renames || opts.retitle === item.summary);
  if (renames) {
    const meta = await ctx.jira.editmeta(item.key);
    if (!(meta && meta.fields && Object.hasOwn(meta.fields, 'summary'))) {
      throw new JacError(`Summary (summary) is not on the edit screen of ${item.key} (${item.issueType || 'its type'}): jac cannot rename it`, {
        hint: 'add the summary to the edit screen in Jira, or leave --retitle off and rename it by hand; nothing was written',
      });
    }
  }

  if (!opts.force) {
    const clashes = [];
    for (const s of opts.summaries) {
      const sibling = siblings.find((x) => x.open && x.key !== item.key && norm(x.summary) === norm(s));
      if (sibling) { clashes.push(`${sibling.key} (${cleanLine(sibling.summary)}) is already under ${focus.key}`); continue; }
      const named = recorded.flat().find((e) => norm(e.summary) === norm(inParens(s)));
      if (named) clashes.push(`${named.key} (${cleanLine(named.summary)}) was already split from ${item.key}`);
    }
    if (clashes.length) {
      throw new RefusalError(clashes.join('; '), {
        override: 'force',
        hint: 'nothing was written; if an earlier run of this split created it, pass it with --made; --force creates another anyway',
      });
    }
  }

  // ---- the pieces, in order: the ones an earlier run made, then the new ones ----
  const pieces = [
    ...made.map((m) => ({ key: m.key, summary: cleanLine(m.summary), issue: m, created: false })),
    ...opts.summaries.map((summary) => ({ key: null, summary, issue: null, created: true })),
  ];
  const hasSplitLink = (piece) => Boolean(piece.issue) && (item.links || []).some((l) => String(l.typeId) === String(splitType.id) && keyIs(piece.key)(l));
  const hasBlocks = (piece, prevKey) => Boolean(piece.issue) && blockedBy(piece.issue, config).some(keyIs(prevKey));
  const alreadyCommented = () => !pieces.some((p) => p.created)
    && recorded.some((entries) => pieces.every((p) => entries.some(keyIs(p.key))));

  // A create that timed out may or may not have happened: the line says to
  // look in Jira and gives the re-run for either answer.
  let unknown = null;
  const rerun = () => {
    if (!unknown) return rerunLine(opts, item, pieces, args.flags);
    const without = pieces.filter((p) => p !== unknown);
    const withIt = rerunLine(opts, item, without, args.flags, '<its key>');
    return `check Jira for "${unknown.summary}" under ${focus.key}: if it was created, run ${withIt}; if not, run ${rerunLine(opts, item, pieces, args.flags)}`;
  };
  const description = descriptionOf(item, opts.notes);
  const steps = [];
  pieces.forEach((piece, i) => {
    const prevKey = () => (i === 0 ? item.key : pieces[i - 1].key);
    if (!piece.key) {
      steps.push({
        todo: rerun,
        run: async () => {
          let created;
          try {
            created = await plan.create({ summary: piece.summary, description, assigneeId: assignee && assignee.accountId, fixVersionIds });
          } catch (err) {
            if (unknownOutcome(err)) unknown = piece;
            throw err;
          }
          piece.key = created.key;
          return `created ${created.key} ${piece.summary}`;
        },
      });
    }
    if (splitType && !hasSplitLink(piece)) {
      steps.push({
        todo: rerun,
        run: async () => {
          await ctx.jira.linkIssues(splitType, item.key, piece.key, { verify: !ctx.dryRun });
          return `linked ${item.key} ${splitType.outward || splitType.name} ${piece.key}`;
        },
      });
    }
    if (opts.inOrder && !hasBlocks(piece, prevKey())) {
      steps.push({
        todo: rerun,
        run: async () => {
          await ctx.jira.linkIssues(blocks, prevKey(), piece.key, { verify: !ctx.dryRun });
          return `linked ${prevKey()} ${blocksPhrase} ${piece.key}`;
        },
      });
    }
  });
  if (renames) {
    steps.push({
      todo: rerun,
      run: async () => {
        await ctx.jira.editIssue(item.key, { fields: { summary: opts.retitle } });
        return `renamed ${item.key}`;
      },
    });
  }
  let commentText = null;
  const commenting = !alreadyCommented();
  if (commenting) {
    steps.push({
      todo: rerun,
      run: async () => {
        const doc = splitCommentDoc({ originalKey: item.key, pieces, inOrder: opts.inOrder, retitle: renamedNow ? opts.retitle : null }, mention);
        await ctx.jira.addComment(item.key, doc);
        commentText = ctx.jira.commentText(doc);
        return `commented on ${item.key}`;
      },
    });
  }
  await finishSteps(ctx, [], steps);
  if (steps.length) ctx.invalidate();

  // ---- report ----
  const who = (piece) => (piece.issue ? personLabel(piece.issue.assignee, config) : (assignee ? assignee.name : 'unassigned'));
  ctx.out(`${item.key} split into:`);
  for (const piece of pieces) ctx.out(`  ${piece.key} ${KIND_LABEL.work}: ${piece.summary} — ${who(piece)}`);
  if (plan && plan.due) ctx.out(`  due: ${plan.due} (${plan.dates.reason})`);
  if (opts.inOrder) ctx.out(`  in order: ${[item.key, ...pieces.map((p) => p.key)].join(', ')} (Blocks links; nothing is flagged)`);
  if (renamedNow) ctx.out(`  ${item.key} is now "${opts.retitle}"`);
  else if (opts.retitle) {
    ctx.out(`  ${item.key} not renamed: an earlier split comment records the rename to "${recordedRename}", and ${item.key} is "${cleanLine(item.summary)}" now (jac does not rename it again)`);
  }
  if (splitType) ctx.out(`  linked: ${item.key} ${splitType.outward || splitType.name} ${pieces.map((p) => p.key).join(', ')}`);
  else if (splitConfig === false) ctx.out('no split link: links.split is false (split never links)');
  else ctx.out('no split link: links.split is not set (jac workflow discover finds a link type named "Issue split"); jac never creates a link type');
  if (!commenting) ctx.out(`comment already posted on ${item.key}`);
  if (plan && plan.dropped.includes('fixVersions')) {
    ctx.warn(`left ${releases.map((r) => r.name).join(', ')} off the new items: Fix versions (fixVersions) is not on the create screen for ${plan.type}`);
  }
  if (opts.notes) for (const line of checkText({ text: opts.notes, kind: 'description', config })) ctx.advise(line);

  if (args.flags.json) {
    deps.stdout.write(`${JSON.stringify({
      original: { key: item.key, summary: item.summary, retitled: renamedNow ? opts.retitle : null },
      epic: focus.key,
      items: pieces.map((p) => ({ key: p.key, summary: p.summary, created: p.created, assignee: p.issue ? personLabel(p.issue.assignee, config) : (assignee ? assignee.name : null) })),
      splitLink: splitType ? splitType.name : null,
      inOrder: opts.inOrder,
      comment: commentText,
    }, null, 2)}\n`);
  }
  return 0;
}

module.exports = { run };
