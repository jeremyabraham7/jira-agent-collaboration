'use strict';

// Commands whose first positional is a subcommand (`jac workflow discover`).
const SUBCOMMAND_GROUPS = ['workflow', 'users'];

// Flags that never take a value: they must not consume the next token, so
// `jac done --dry-run TEAM-1` keeps TEAM-1 as a positional and dry-run === true.
// Add a command's boolean flag here when it is introduced.
const BOOLEAN_FLAGS = new Set([
  'json', 'fresh', 'dry-run', 'help', 'force',
  'include-drafts', 'write', 'wont-do',
  'allow-top-level', 'fix', 'later', 'blocks-start', 'sizes', 'apply',
  'allow-stale', 'allow-outside', 'part', 'resume', 'in-order',
]);

// Flags that may repeat: every occurrence is kept, in order, as an array.
const REPEATED_FLAGS = new Set(['field']);

// parseArgs(argv) -> { command, sub, positionals, flags }
// Flags: `--x y`, `--x=y`, bare `--x` (true). A repeated flag keeps the last value,
// except REPEATED_FLAGS, which are always arrays.
// A value is the next token unless that token starts with `--`; comma lists such as
// `--with a,b` stay strings for the command to split.
function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  const set = (name, value) => {
    if (REPEATED_FLAGS.has(name)) flags[name] = [...(flags[name] || []), value];
    else flags[name] = value;
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--') && token.length > 2) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        set(token.slice(2, eq), token.slice(eq + 1));
      } else if (!BOOLEAN_FLAGS.has(token.slice(2)) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        set(token.slice(2), argv[++i]);
      } else {
        set(token.slice(2), true);
      }
    } else {
      positionals.push(token);
    }
  }
  const command = positionals.length ? positionals.shift() : null;
  const sub = command && SUBCOMMAND_GROUPS.includes(command) && positionals.length ? positionals.shift() : null;
  return { command, sub, positionals, flags };
}

module.exports = { parseArgs, SUBCOMMAND_GROUPS, BOOLEAN_FLAGS, REPEATED_FLAGS };
