'use strict';
// The small write commands: assign, comment, attach, note.

const fs = require('node:fs');
const path = require('node:path');
const { createContext } = require('../cli/context');
const { JacError, JiraError } = require('../errors');
const { afterWrite } = require('../guards');
const { appendListItem } = require('../adf');
const { checkText, checkDuplicate, fileStore } = require('../nudges');
const { resolvePerson } = require('../model/people');
const { resolveFocus, initiativeForBranch } = require('../model/initiative');
const { findIssue, requireFlag, myName } = require('./lookup');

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
  const issue = await findIssue(ctx, key);
  const person = to.toLowerCase() === 'none' ? null : resolvePerson(to, ctx.config, ctx.me);
  await ctx.jira.assign(issue.key, person && person.accountId);
  afterWrite(ctx);
  ctx.out(person ? `assigned ${issue.key} to ${person.name}` : `unassigned ${issue.key}`);
  return 0;
}

// The duplicate-text memory lives beside the snapshot cache. A dry run posts
// nothing, so it must not count as having posted.
function duplicateStore(ctx) {
  const store = fileStore(path.join(ctx.cacheDir, 'jac-posted.json'));
  return ctx.dryRun ? { read: store.read, write() {} } : store;
}

// jac comment <key> --text "…"
async function comment(args, deps) {
  const usage = 'usage: jac comment <key> --text "…"';
  const key = positional(args, usage);
  const text = requireFlag(args.flags, 'text', usage);
  const ctx = await createContext(deps, args.flags);
  const issue = await findIssue(ctx, key);
  await ctx.jira.addComment(issue.key, text);
  afterWrite(ctx);
  ctx.out(`commented ${issue.key}`);
  const nudges = [
    ...checkText({ text, kind: 'comment', config: ctx.config }),
    ...checkDuplicate({ text, key: issue.key, config: ctx.config, store: duplicateStore(ctx), now: ctx.now.getTime() }),
  ];
  for (const line of nudges) ctx.warn(line);
  return 0;
}

// The git root via deps.exec, or null when git cannot say.
function gitRoot(exec, cwd) {
  if (typeof exec !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      exec('git', ['rev-parse', '--show-toplevel'], { cwd }, (err, stdout) => resolve(err ? null : String(stdout || '').trim() || null));
    } catch {
      resolve(null);
    }
  });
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
  const issue = await findIssue(ctx, key);

  const root = await gitRoot(deps.exec, path.dirname(file));
  if (root && isInside(fs.realpathSync(root), fs.realpathSync(file))) {
    ctx.warn(`${path.basename(file)} is inside the git repo — attachments are for reports that should not be committed; commit it instead if it belongs in the repo`);
  }
  if (path.extname(file).toLowerCase() !== '.md') ctx.warn(`${path.basename(file)} is not markdown — a .md file is easiest for people and agents to read`);

  // The upload alone is a write: the cache goes even when the comment fails.
  try {
    await ctx.jira.attach(issue.key, file);
    await ctx.jira.addComment(issue.key, `📎 Attached ${path.basename(file)}: ${summary}`);
  } finally {
    afterWrite(ctx);
  }
  ctx.out(`attached ${path.basename(file)} to ${issue.key}`);
  return 0;
}

// jac note <focus> --text "…": one dated bullet in the caller's `Updates (<name>)`
// comment on the focus (the format `focus` reads back).
async function note(args, deps) {
  const usage = 'usage: jac note <focus> --text "…"';
  const token = positional(args, usage);
  const text = requireFlag(args.flags, 'text', usage);
  const ctx = await createContext(deps, args.flags);
  const initiative = typeof args.flags.initiative === 'string' ? args.flags.initiative : initiativeForBranch(ctx.branch, ctx.config);
  const focus = resolveFocus(await ctx.snapshot(), token, { initiative });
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
  for (const line of checkText({ text, kind: 'comment', config: ctx.config })) ctx.warn(line);
  return 0;
}

module.exports = { assign, comment, attach, note };
