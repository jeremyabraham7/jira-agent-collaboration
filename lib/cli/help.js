'use strict';
// Per-command help for `jac <command> --help`. run() prints this and returns
// before any context is built, so --help never reads config, credentials or
// the network, and never writes. Usage lines match skills/jira-board/REFERENCE.md.

const USAGE = {
  init: 'jac init --project <KEY> [--force]',
  workflow: 'jac workflow discover [--write]',
  users: 'jac users find <query>',
  doctor: 'jac doctor',
  next: 'jac next [--for <person|me>] [--with a,b] [--json]',
  'open-loops': 'jac open-loops [--for <person|me>] [--days 7] [--json]',
  focus: 'jac focus <focus> [--initiative <name>] [--json]',
  focuses: 'jac focuses [--initiative <name>] [--json]',
  add: 'jac add <focus> <work|need|decision> "<summary>" [--type <name>] [--assignee <person>] [--asked-by <person>]'
    + ' [--due <date|soon|next-decide-by>] [--start <date>] [--with a,b] [--notes "<md>"] [--later] [--release <name>]'
    + ' [--blocks-start] [--field <id>=<value> ...]',
  done: 'jac done <key> [--note "…"] [--changes "<what>"] [--force]   (--changes: Verify steps only)',
  decide: 'jac decide <key> --by <person> --answer "…" [--wont-do]',
  assign: 'jac assign <key> --to <person|me|none>',
  comment: 'jac comment <key> --text "…"',
  'link-pr': 'jac link-pr <focus> --pr <n> [--repo owner/name] [--item <dev-key>] [--note "…"]'
    + ' [--hand-to <person> [--for review|ux-check|verify|merge] [--env X] | --self-review --note "…" | --reviewed pr-review|superpowers --note "…"]',
  block: 'jac block <key> --on <key[,key]> [--on-pr <number> [--repo owner/name]]',
  unblock: 'jac unblock <key> --from <key>',
  'sync-prs': 'jac sync-prs [--include-drafts]',
  attach: 'jac attach <key> <file> --summary "…"',
  note: 'jac note <focus> --text "…"',
  release: 'jac release <name> <key...>',
  drift: 'jac drift [--json] [--fix]',
  'sync-status': 'jac sync-status',
};

const READS = new Set(['doctor', 'next', 'open-loops', 'focus', 'focuses', 'users']);

// The help text for one command: summary, usage, the global flags that apply.
function commandHelp(name, summary) {
  const lines = [`jac ${name}: ${summary || ''}`.trimEnd(), '', `Usage: ${USAGE[name] || `jac ${name}`}`, ''];
  if (READS.has(name)) lines.push('Global flags: --fresh (skip the snapshot cache).');
  else lines.push('Global flags: --dry-run (print the writes, send none), --fresh (skip the snapshot cache).');
  lines.push('Details: skills/jira-board/REFERENCE.md.');
  return `${lines.join('\n')}\n`;
}

module.exports = { USAGE, commandHelp };
