'use strict';
const { parseArgs } = require('./args');
const { JacError, RefusalError } = require('./../errors');
const { commandHelp } = require('./help');

// Dispatch table: command name -> handler `(args, deps) => number|void|Promise`,
// or a module path (relative to this file) whose export is such a handler
// (`module.exports = (args, deps) => …`) or an object with a `run` function.
// To add a command, add one line here; a path is loaded lazily so a command that
// is not built yet only fails when invoked.
const COMMANDS = {
  init: (args, deps) => require('../commands/setup').init(args, deps),
  workflow: (args, deps) => require('../commands/setup').workflow(args, deps),
  users: (args, deps) => require('../commands/setup').users(args, deps),
  doctor: (args, deps) => require('../commands/setup').doctor(args, deps),
  'agents-snippet': '../commands/agents-snippet',
  next: '../commands/next',
  'open-loops': '../commands/open-loops',
  comments: '../commands/comments',
  focus: '../commands/focus',
  focuses: '../commands/focuses',
  add: '../commands/add',
  split: '../commands/split',
  start: '../commands/start',
  done: '../commands/done',
  decide: '../commands/decide',
  assign: (args, deps) => require('../commands/simple').assign(args, deps),
  comment: (args, deps) => require('../commands/simple').comment(args, deps),
  link: '../commands/link',
  block: (args, deps) => require('../commands/block').block(args, deps),
  unblock: (args, deps) => require('../commands/block').unblock(args, deps),
  'sync-reviews': '../commands/sync-reviews',
  attach: (args, deps) => require('../commands/simple').attach(args, deps),
  note: (args, deps) => require('../commands/simple').note(args, deps),
  release: (args, deps) => require('../commands/simple').release(args, deps),
  drift: '../commands/drift',
  opening: '../commands/opening',
};

// The closing line of a dry run that held back writes.
const DRY_RUN_CLOSING = 'dry run: nothing was written';

// Old names still dispatched (spec section 10), never listed in help.
const ALIASES = { 'link-pr': 'link', 'link-mr': 'link' };

// Removed commands: still unknown (exit 2), with one line saying what replaces them.
const REMOVED = {
  'sync-status': 'sync-status was removed: jac no longer moves Epics; "jac drift" reports an Epic whose status disagrees with its items.',
  'sync-prs': 'sync-prs was replaced by "jac sync-reviews": code review is not a Jira issue; it reports open pull/merge requests and --apply moves an item to in-review.',
};

const SUMMARIES = {
  init: 'write .jira-agent.json from the project\'s types, its boards and the git remote',
  workflow: 'workflow discover: propose status ids, actions, resolutions, the link type and field ids',
  users: 'users find <query>: look up an accountId',
  doctor: 'read-only check of the config against the live Jira site and the code host',
  'agents-snippet': 'print a short block for your AGENTS.md or CLAUDE.md (static text; writes nothing)',
  next: 'what to do next: late, waiting on you, yours, waiting on others, ready, pull/merge requests',
  'open-loops': 'comments by others since your last word',
  comments: 'an issue\'s comments in full, oldest first (read-only)',
  focus: 'one focus with its items, links and recent comments',
  focuses: 'one line per focus',
  add: 'create a work item, need or decision under a focus',
  split: 'split a work item into sibling items under its Epic: links, an optional order, one comment',
  start: 'start an item or step: move it to its start status and take it when nobody has it',
  done: 'close an item or step (a Verify step hands back to the owner; a need goes by way of review when only that closes)',
  decide: 'answer and close a decision (by way of review when only that closes)',
  assign: 'assign <key> --to person|me|none',
  comment: 'comment on an issue',
  link: 'attach a pull/merge request to an item and hand it to a reviewer or verifier',
  block: 'block <key> --on <refs> [--reason "<text>"]: record what blocks the item (issue keys or pull/merge requests) and flag it',
  unblock: 'unblock <key> --from <ref>: remove a blocker; the flag goes when nothing blocks',
  'sync-reviews': 'report open pull/merge requests against the board; --apply moves an item whose review is requested to in-review',
  attach: 'upload a file with a short comment',
  note: 'append a dated line to your Updates comment on a focus',
  release: 'add an existing fix version to work items (their other fix versions stay)',
  drift: 'report where the board and reality disagree; --fix removes finished waits and orphan flag marks',
  opening: 'Epics starting within N working days (default 10) and what blocks each start',
};

const HELP_FOOTER = [
  'Global flags: --json (reads), --fresh (skip the board cache), --dry-run (writes),',
  '  --allow-stale (write with a jac older than the repository\'s tool.minVersion),',
  '  --allow-outside (write to an issue outside this board\'s scope).',
  'Run "jac <command> --help" for command details.',
];

function helpText() {
  const width = Math.max(...Object.keys(COMMANDS).map((n) => n.length));
  const lines = ['Usage: jac <command> [args] [flags]', '', 'Commands:'];
  for (const name of Object.keys(COMMANDS)) lines.push(`  ${name.padEnd(width)}  ${SUMMARIES[name] || ''}`.trimEnd());
  lines.push('', ...HELP_FOOTER);
  return lines.join('\n') + '\n';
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

function suggest(name) {
  let best = null;
  let bestDistance = Infinity;
  for (const candidate of Object.keys(COMMANDS)) {
    const d = editDistance(name, candidate);
    if (d < bestDistance) { best = candidate; bestDistance = d; }
  }
  return bestDistance <= Math.max(2, Math.floor(name.length / 3)) ? best : null;
}

// Resolve a table entry to a handler function, or null when a module path has no file yet.
function resolveHandler(name) {
  const entry = COMMANDS[name];
  if (typeof entry === 'function') return entry;
  let mod;
  try {
    mod = require(entry);
  } catch (e) {
    if (e.code === 'MODULE_NOT_FOUND' && String(e.message).includes(entry)) return null;
    throw e;
  }
  return typeof mod === 'function' ? mod : mod.run;
}

function report(err, { stderr, env }) {
  if (err instanceof RefusalError) {
    stderr.write(`refused: ${err.message}${err.override ? ` (override: --${err.override})` : ''}\n`);
    if (err.hint) stderr.write(`hint: ${err.hint}\n`);
    return 3;
  }
  if (err instanceof JacError) {
    stderr.write(`error: ${err.message}\n`);
    if (err.hint) stderr.write(`hint: ${err.hint}\n`);
    return 1;
  }
  stderr.write(`error: ${err && err.message ? err.message : String(err)}\n`);
  if (env.JAC_DEBUG === '1' && err && err.stack) stderr.write(`${err.stack}\n`);
  return 1;
}

// run(argv, deps) -> exit code. Never calls process.exit; main() does.
// deps = { env, cwd, stdout, stderr, fetch, exec, transport? }
async function run(argv, deps) {
  const { stdout, stderr } = deps;
  const env = deps.env || {};
  try {
    const args = parseArgs(argv);
    if (Object.hasOwn(ALIASES, args.command || '')) args.command = ALIASES[args.command];
    if (!args.command) {
      stdout.write(helpText());
      return 0;
    }
    if (!Object.hasOwn(COMMANDS, args.command)) {
      const near = Object.hasOwn(REMOVED, args.command) ? null : suggest(args.command);
      stderr.write(`error: unknown command "${args.command}"${near ? `; did you mean "${near}"?` : ''}\n`);
      if (Object.hasOwn(REMOVED, args.command)) stderr.write(`${REMOVED[args.command]}\n`);
      stderr.write('Run "jac --help" to list commands.\n');
      return 2;
    }
    // Before dispatch: --help never builds a context, reads or writes.
    if (args.flags.help) {
      stdout.write(commandHelp(args.command, SUMMARIES[args.command]));
      return 0;
    }
    const handler = resolveHandler(args.command);
    if (!handler) {
      stderr.write(`error: command "${args.command}" is not implemented yet\n`);
      return 1;
    }
    // A dry run that held back at least one write says so once, last, so its
    // past-tense summary ("done TEAM-10") is not read as having happened. A
    // read under --dry-run held nothing back and gets no line. Under --json it
    // goes to stderr, with the printed writes, so stdout stays one document.
    // A command that fails after holding back a write gets the line too (a
    // dry run never writes); one that held nothing back gets none.
    const dryRunWrites = { count: 0 };
    const closeDryRun = () => {
      if (args.flags['dry-run'] && dryRunWrites.count > 0) {
        (args.flags.json ? stderr : stdout).write(`${DRY_RUN_CLOSING}\n`);
      }
    };
    let code;
    try {
      code = await handler(args, { ...deps, dryRunWrites });
    } finally {
      closeDryRun();
    }
    return Number.isInteger(code) ? code : 0;
  } catch (err) {
    return report(err, { stderr, env });
  }
}

async function main() {
  const code = await run(process.argv.slice(2), {
    env: process.env,
    cwd: process.cwd(),
    stdout: process.stdout,
    stderr: process.stderr,
    fetch: globalThis.fetch,
    exec: require('node:child_process').execFile,
  });
  process.exitCode = code;
}

module.exports = { run, main, COMMANDS, ALIASES, helpText, DRY_RUN_CLOSING };
