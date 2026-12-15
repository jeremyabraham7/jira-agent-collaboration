'use strict';
// The small write commands: assign, comment, attach, note, release. They read
// the Epic board (ctx.board()) through findBoardIssue and resolveFocus.

const fs = require('node:fs');
const path = require('node:path');
const { createContext } = require('../cli/context');
const { JacError, JiraError } = require('../errors');
const { afterWrite, isTopLevel } = require('../guards');
const { promisedExec } = require('../exec');
const { appendListItem } = require('../adf');
const { checkText, checkDuplicate, fileStore } = require('../nudges');
const { resolvePerson } = require('../model/people');
const { resolveFocus, initiativeForBranch } = require('../model/find');
const { assertInScope, assertAllInScope } = require('../scope');
const { findBoardIssue, requireFlag, myName, findRelease } = require('./lookup');
const { finishSteps } = require('./steps');
const { shellQuote } = require('./show');
const { cutChars } = require('../text');

function positional(args, usage) {
  const key = args.positionals[0];
  if (!key) throw new JacError(usage);
  return key;
}

// jac assign <key> --to person|me|none
async function assign(args, deps) {
  const usage = 'usage: jac assign <key> --to <person|me|none>';
  const key = positional(args, usage);
  const to = requireFlag(args.flags, 'to', usage);
  const ctx = await createContext(deps, args.flags);
  const issue = await findBoardIssue(ctx, key);
  await assertInScope(ctx, issue);
  const person = to.toLowerCase() === 'none' ? null : resolvePerson(to, ctx.config, ctx.me);
  await ctx.jira.assign(issue.key, person && person.accountId);
  afterWrite(ctx);
  ctx.out(person ? `assigned ${issue.key} to ${person.name}` : `unassigned ${issue.key}`);
  return 0;
}

// The duplicate-text memory lives beside the board cache. A dry run posts
// nothing, so it must not count as having posted.
function duplicateStore(ctx) {
  const store = fileStore(path.join(ctx.cacheDir, 'jac-posted.json'));
  return ctx.dryRun ? { read: store.read, write() {} } : store;
}

// The text of comment and note: the second argument or --text, not both. A
// text split over several arguments (unquoted) is refused rather than cut.
// `name` says what the first argument is: for note a focus name, which may be
// words, so with --text extra arguments mean an unquoted name.
function textOf(args, usage, { name = null } = {}) {
  const rest = args.positionals.slice(1);
  if (name && rest.length && args.flags.text !== undefined) {
    throw new JacError(`the ${name} is more than one argument`, {
      hint: `quote it: jac ${args.command} ${shellQuote(args.positionals.join(' '))} --text "…"`,
    });
  }
  if (rest.length > 1) {
    throw new JacError('the text is more than one argument', { hint: `quote it: jac ${args.command} ${args.positionals[0]} "…"` });
  }
  if (rest.length === 1) {
    if (args.flags.text !== undefined) throw new JacError('give the text once: as the second argument or as --text, not both', { hint: usage });
    if (rest[0].trim() === '') throw new JacError('the text is empty', { hint: usage });
    return rest[0].trim();
  }
  return requireFlag(args.flags, 'text', usage);
}

// jac comment <key> ("…" | --text "…")
async function comment(args, deps) {
  const usage = 'usage: jac comment <key> ("…" | --text "…")';
  const key = positional(args, usage);
  const text = textOf(args, usage);
  const ctx = await createContext(deps, args.flags);
  const issue = await findBoardIssue(ctx, key);
  await assertInScope(ctx, issue);
  await ctx.jira.addComment(issue.key, text);
  afterWrite(ctx);
  ctx.out(`commented ${issue.key}`);
  const nudges = [
    ...checkText({ text, kind: 'comment', config: ctx.config }),
    ...checkDuplicate({ text, key: issue.key, config: ctx.config, store: duplicateStore(ctx), now: ctx.now.getTime() }),
  ];
  for (const line of nudges) ctx.advise(line);
  return 0;
}

// The git root via deps.exec, or null when git cannot say.
async function gitRoot(exec, cwd) {
  const run = promisedExec(exec, cwd);
  if (!run) return null;
  try {
    return (await run('git', ['rev-parse', '--show-toplevel'])).trim() || null;
  } catch {
    return null;
  }
}

const isInside = (root, file) => {
  const rel = path.relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

// jac attach <key> <file> --summary "…"
async function attach(args, deps) {
  const usage = 'usage: jac attach <key> <file> --summary "…"';
  const key = positional(args, usage);
  if (!args.positionals[1]) throw new JacError(usage);
  const summary = requireFlag(args.flags, 'summary', usage);
  const file = path.resolve(deps.cwd || process.cwd(), args.positionals[1]);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new JacError(`no such file: ${file}`);
  const ctx = await createContext(deps, args.flags);
  const issue = await findBoardIssue(ctx, key);
  await assertInScope(ctx, issue);

  const root = await gitRoot(deps.exec, path.dirname(file));
  if (root && isInside(fs.realpathSync(root), fs.realpathSync(file))) {
    ctx.warn(`${path.basename(file)} is inside the git repo — attachments are for reports that should not be committed; commit it instead if it belongs in the repo`);
  }
  if (path.extname(file).toLowerCase() !== '.md') ctx.warn(`${path.basename(file)} is not markdown — a .md file is easiest for people and agents to read`);

  // Two writes. When the comment fails after the upload, finishSteps reports
  // the file as attached and gives the comment to post, so a retry does not
  // upload it twice. The upload alone is a write: the cache goes either way.
  const name = path.basename(file);
  const text = `📎 Attached ${name}: ${summary}`;
  const done = `attached ${name} to ${issue.key}`;
  try {
    await finishSteps(ctx, [], [
      { todo: `jac attach ${shellQuote(issue.key)} ${shellQuote(file)} --summary ${shellQuote(summary)}`, run: async () => { await ctx.jira.attach(issue.key, file); return done; } },
      { todo: `jac comment ${shellQuote(issue.key)} --text ${shellQuote(text)}`, run: async () => { await ctx.jira.addComment(issue.key, text); return `commented ${issue.key}`; } },
    ]);
  } finally {
    afterWrite(ctx);
  }
  ctx.out(done);
  return 0;
}

// The text echoed back in a hint: the first ECHO_CHARS characters, then `…`
// (lib/text.js cutChars, so a surrogate pair is never split). The caller's
// own text, inside a command to paste, so no counts are added to it.
const ECHO_CHARS = 60;
const echo = (text) => {
  const r = cutChars(text, ECHO_CHARS);
  return r.cut ? `${r.text}…` : r.text;
};

// The focus a note goes on. A key naming an item or step is refused with the
// command that comments on it (`add` keeps resolveFocus's plain error: the
// right fix there is the item's Epic, not a comment).
function noteFocus(board, token, { initiative, text }) {
  const hit = board.byKey[String(token || '').trim().toUpperCase()];
  try {
    return resolveFocus(board, token, { initiative });
  } catch (err) {
    if (!(err instanceof JacError) || !hit || !/, not a focus$/.test(err.message)) throw err;
    throw new JacError(err.message, {
      hint: `note is for a focus (an Epic); to comment on an item or step use jac comment ${shellQuote(hit.key)} --text ${shellQuote(echo(text))}`,
    });
  }
}

// jac note <focus> ("…" | --text "…"): one dated bullet in the caller's `Updates (<name>)`
// comment on the focus (the format `focus` reads back).
async function note(args, deps) {
  const usage = 'usage: jac note <focus> ("…" | --text "…")';
  const token = positional(args, usage);
  const text = textOf(args, usage, { name: 'focus name' });
  const ctx = await createContext(deps, args.flags);
  const initiative = typeof args.flags.initiative === 'string' ? args.flags.initiative : initiativeForBranch(ctx.branch, ctx.config);
  const focus = noteFocus(await ctx.board(), token, { initiative, text });
  const heading = `Updates (${myName(ctx)})`;
  const bullet = `- ${ctx.today}: ${text}`;

  const mine = (await ctx.jira.listComments(focus.key))
    .find((c) => c.authorId === ctx.me.accountId && String(c.text || '').split('\n')[0].trim().toLowerCase() === heading.toLowerCase());
  let posted = false;
  if (mine) {
    // The new bullet is added to the comment's own ADF; earlier bullets are
    // sent back as stored, never re-rendered from text (which would append
    // each link's URL again and flatten mentions on every edit).
    const [listItem] = ctx.jira.toAdf(bullet).content[0].content;
    try {
      await ctx.jira.putComment(focus.key, mine.id, appendListItem(mine.body, listItem));
      posted = true;
    } catch (e) {
      if (!(e instanceof JiraError) || e.status !== 400) throw e;
      ctx.warn('cannot edit your Updates comment (Jira returned 400 — check "Edit own comments" permission); posted a new one');
    }
  }
  if (!posted) await ctx.jira.addComment(focus.key, `${heading}\n\n${bullet}`);
  afterWrite(ctx);
  ctx.out(`noted ${focus.key}`);
  for (const line of checkText({ text, kind: 'comment', config: ctx.config })) ctx.advise(line);
  return 0;
}

// jac release <name> <key...>: adds one existing version to each work item's
// fix versions, keeping the ones it has (an issue may ship in more than one
// release, and another team may have set one). An issue already in the version
// is left alone. Epics and steps are refused (a release belongs to the items
// under an Epic, and a step ships with its item). Every key (its kind and its
// scope) and the version are checked before the first write.
async function release(args, deps) {
  const usage = 'usage: jac release <name> <key...>';
  const [rawName, ...rawKeys] = args.positionals;
  const name = String(rawName || '').trim();
  if (!name || rawKeys.length === 0) throw new JacError(usage);
  const ctx = await createContext(deps, args.flags);

  const found = [];
  for (const raw of rawKeys) {
    const issue = await findBoardIssue(ctx, raw);
    if (!found.some((i) => i.key === issue.key)) found.push(issue);
  }
  // Scope first: an outside key is refused for that, before its kind is judged.
  await assertAllInScope(ctx, found);
  const issues = [];
  for (const issue of found) {
    if (isTopLevel(issue, ctx.config)) {
      throw new JacError(`${issue.key} is an Epic (a focus); a release goes on its work items, not on the Epic`);
    }
    if (issue.isSubtask) {
      throw new JacError(`${issue.key} is a step under ${issue.parentKey}; set the release on ${issue.parentKey}`);
    }
    issues.push(issue);
  }
  const version = await findRelease(ctx, name);

  const steps = [];
  for (const issue of issues) {
    const current = issue.releases || [];
    if (current.some((r) => String(r.id) === String(version.id))) {
      ctx.out(`${issue.key} already in release ${version.name}`);
      continue;
    }
    const also = current.map((r) => r.name);
    const line = `${issue.key} release ${version.name}${also.length ? ` (also in ${also.join(', ')})` : ''}`;
    steps.push({
      todo: `jac release ${shellQuote(version.name)} ${shellQuote(issue.key)}`,
      async run() {
        await ctx.jira.addFixVersion(issue.key, version.id);
        ctx.out(line);
        return line;
      },
    });
  }
  try {
    await finishSteps(ctx, [], steps);
  } finally {
    if (steps.length) afterWrite(ctx);
  }
  return 0;
}

module.exports = { assign, comment, attach, note, release };
