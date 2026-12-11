'use strict';
// jac agents-snippet: prints a short Markdown block a team pastes into its
// repository's AGENTS.md or CLAUDE.md. Static text only: it reads no config,
// sends no request and writes no file (init never writes agent instructions
// either). Command how-to stays in the jira-board skill, which updates with the
// plugin; a copy in a repository would drift. The block carries only what must
// hold in every session, plus a place for the team's own rules.

const SNIPPET = [
  '## Jira board (jac)',
  '',
  'This repository coordinates its work on a Jira board with jac.',
  '',
  '- Run `jac next` at the start of a session.',
  '- The jira-board skill (from the jira-agent-collaboration plugin) is the reference for jac\'s commands; do not copy command documentation into this file.',
  '- Put the item\'s key (for example TEAM-123) in every pull/merge request title.',
  '- Team rules: <list the few rules that must hold in every session here, or link your conventions document>',
];

function run(args, deps) {
  deps.stdout.write(`${SNIPPET.join('\n')}\n`);
  return 0;
}

module.exports = { run, SNIPPET };
