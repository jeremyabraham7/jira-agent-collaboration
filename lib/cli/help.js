'use strict';
// Per-command help for `jac <command> --help`. run() prints this and returns
// before any context is built, so --help never reads config, credentials or
// the network, and never writes. Usage lines match skills/jira-board/REFERENCE.md.

const USAGE = {
  init: 'jac init --project <KEY>',
  workflow: 'jac workflow discover [--write]',
  users: 'jac users find <query>',
  doctor: 'jac doctor',
  'agents-snippet': 'jac agents-snippet',
  next: 'jac next [--for <person|me>] [--with a,b] [--json]',
  'open-loops': 'jac open-loops [--for <person|me>] [--days 7] [--json]',
  comments: 'jac comments <key> [--last <n>] [--json]',
  focus: 'jac focus <focus> [--initiative <name>] [--json]',
  focuses: 'jac focuses [--initiative <name>] [--json]',
  add: 'jac add <focus> <work|need|decision> "<summary>" [--initiative <name>] [--type <name>] [--assignee <person>] [--asked-by <person>]'
    + ' [--due <date|soon|next-decide-by>] [--start <date>] [--with a,b] [--notes "<md>"] [--later] [--release <name>]'
    + ' [--blocks-start] [--field <id>=<value> ...]',
  split: 'jac split <item> "<summary>" ["<summary>" ...] [--in-order] [--retitle "<new summary>"] [--type <name>] [--assignee <person|none>]'
    + ' [--notes "<md>"] [--made <key>[,<key>...]] [--force] [--json] [--allow-outside]',
  start: 'jac start <key> [--resume] [--allow-outside]   (--resume: move an item in review back to work)',
  done: 'jac done <key> [--note "…"] [--changes "<what>"] [--force] [--allow-outside]   (--changes: a Verify step, an item in review, or an item in Verifying with verify.mode "status")',
  decide: 'jac decide <key> --by <person> --answer "…" [--wont-do] [--allow-outside]',
  assign: 'jac assign <key> --to <person|me|none> [--allow-outside]',
  comment: 'jac comment <key> ("…" | --text "…") [--allow-outside]',
  link: 'jac link <item> [<ref>] [--hand-to <person> [--part | --for review|verify|ux-check] [--env <name>]] [--hold "<why>"]'
    + ' [--notify <person> --note "<what changed>"] [--self-review "<why>" | --reviewed <how>] [--project <code-host project>] [--allow-outside]',
  block: 'jac block <key> --on <ref>[,<ref>...] [--reason "<text>"] [--allow-top-level] [--allow-outside]',
  unblock: 'jac unblock <key> --from <ref> [--allow-top-level] [--allow-outside]',
  'sync-reviews': 'jac sync-reviews [--apply] [--include-drafts]',
  attach: 'jac attach <key> <file> --summary "…" [--allow-outside]',
  note: 'jac note <focus> ("…" | --text "…") [--initiative <name>]',
  release: 'jac release <name> <key...> [--allow-outside]',
  drift: 'jac drift [--json] [--fix] [--sizes]',
  opening: 'jac opening [--days <n>] [--json]',
};

// Commands no global flag applies to (static output: no config, no request).
const NO_FLAGS = new Set(['agents-snippet']);
const READS = new Set(['doctor', 'next', 'open-loops', 'focus', 'focuses', 'users', 'opening']);
// Reads that never touch the board, so no global flag applies.
const NO_BOARD_READS = new Set(['comments']);

// The help text for one command: summary, usage, the global flags that apply.
function commandHelp(name, summary) {
  const lines = [`jac ${name}: ${summary || ''}`.trimEnd(), '', `Usage: ${USAGE[name] || `jac ${name}`}`, ''];
  if (NO_FLAGS.has(name)) lines.push('No global flags apply.');
  else if (NO_BOARD_READS.has(name)) lines.push('Read-only; reads no board, so no global flag applies.');
  else if (READS.has(name)) lines.push('Global flags: --fresh (skip the board cache).');
  else lines.push('Global flags: --dry-run (print the writes, send none), --fresh (skip the board cache), --allow-stale (write with a jac older than tool.minVersion).');
  if (/--allow-outside/.test(USAGE[name] || '')) lines.push('--allow-outside writes to an issue outside this board\'s scope (not under a configured Epic, without scope.label, or in another project); use it only for an issue you were asked to change.');
  lines.push('Details: skills/jira-board/REFERENCE.md.');
  return `${lines.join('\n')}\n`;
}

module.exports = { USAGE, commandHelp };
