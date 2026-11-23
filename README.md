# jira-agent-collaboration (`jac`)

A zero-dependency Node CLI and Claude Code plugin that lets a team, and the AI
agents each person drives, coordinate work in Jira Cloud. Every ask has an
owner and a date, decisions are recorded by people, PR reviews are tracked
items, and nobody has to remember to go check the board.

One read command (`jac next --for me`) says what to do now across every
initiative. Writes are guarded, can be previewed with `--dry-run`, and put
items in the right place with the right shape. The plugin's skill teaches any
agent session in a configured repo the team's rules.

Requires Node 20 or newer. No runtime dependencies. GitHub features use the
`gh` CLI when it is installed.

## Install

Clone the repo, then either run it in place:

```
node bin/jac.js --help
```

or put `jac` on your PATH:

```
npm link
jac --help
```

For Claude Code, install it as a plugin from the local clone. The repo carries
a one-plugin marketplace (`.claude-plugin/marketplace.json`), so inside Claude
Code run:

```
/plugin marketplace add <path-to-your-clone>
/plugin install jira-agent-collaboration@jira-agent-collaboration
```

(verify on first install; the command forms follow the current Claude Code
plugin docs). The plugin provides the `jira-board` skill and two hooks. The
session digest line says `run: jac next --for me`, which assumes `jac` is on
your PATH (`npm link`); otherwise run `node <path-to-your-clone>/bin/jac.js next --for me`.

## Credentials

1. Create an Atlassian API token: id.atlassian.com, Security, API tokens,
   Create API token. Copy it once.
2. Give `jac` three values, either as environment variables:

   ```
   export JIRA_SITE=example.atlassian.net
   export JIRA_EMAIL=you@example.com
   export JIRA_API_TOKEN=...
   ```

   or in `~/.config/jira-agent/credentials.json`:

   ```json
   { "site": "example.atlassian.net", "email": "you@example.com", "token": "..." }
   ```

   Run `chmod 600` on that file; `jac` warns when it is group or world
   readable. The token is never printed. If `.jira-agent.json` names a
   `site`, `jac` refuses to run with credentials for a different site.

## First run

```
jac init --project TEAM          # writes .jira-agent.json, checks credentials
jac workflow discover --write    # proposes stages/actions from your workflows
jac users find alex              # accountIds for people.* in the config
```

Then edit `.jira-agent.json` (see `config.example.json`): add your initiatives
(each is an Epic key plus branch patterns) and your people (accountId, name,
GitHub login). Run `jac doctor` until it is clean. Try writes with `--dry-run`
first, for example:

```
jac add TEAM-140 --kind need --name "Review the copy" --assignee sam --notes "Two lines on what you need." --dry-run
```

The reference for every command, the config keys and troubleshooting is
[`skills/jira-board/REFERENCE.md`](skills/jira-board/REFERENCE.md). The
short rules agents follow are in
[`skills/jira-board/SKILL.md`](skills/jira-board/SKILL.md).

## Concepts

- Hierarchy: an initiative is an Epic, a focus is a Story or Task under it,
  and an item is a Sub-task of a focus. Items cannot have children, so the
  board stays flat.
- Item kinds, by summary prefix plus a label: Decide, Work through, Need, Dev,
  Review, Waiting on, Deploy.
- Stages are your workflow statuses, mapped by `workflow discover` and edited
  by hand. Actions are the transitions the tool performs.
- Same work moves to the next person: change status. New work: a new item.
  Information: a comment.
- Four enforced rules, each with an override flag: people own the top level,
  do not rewrite other people's items, no closing a Dev item while a Review is
  open, decisions are human.
- Dependencies are Blocks links plus a flag on the board and an "Unblocked"
  comment when the blocker closes. `jac drift` catches what the Jira UI
  bypasses.
- The Claude Code hooks print one digest line at session start and an advisory
  reminder when a PR is not on the board.

## Design decisions

- Review sub-tasks, not reassignment. Handing a PR to a reviewer creates a
  linked `Review:` sub-task assigned to them and moves the Dev item to In
  Review while it stays with its owner. The author keeps the work and sees it
  through, a notification reaches the owner when the review finishes, and the
  reviewer has an item with a date. Creating a new issue per handoff reads as
  noise to Jira teams, so only the reviewer's ask is new.
- REST with an API token, not ACLI. REST covers change history, transitions,
  links, due dates, comment edits and a raw passthrough, needs no extra
  binary and is easy to fake in tests. The transport interface leaves room for
  another backend. Using another tool's stored OAuth token was rejected.
- Proposals and ideas are deferred. The target board is for work, not
  planning, so there is no intake flow. If a planning surface turns up, the
  leading candidate is a standing "Proposals & ideas" task with one sub-task
  per proposal.
- People own the top level. Epics and focuses are made in Jira by people;
  agents work at the item level.

## Verify on your site

The build was tested offline against an in-memory fake of Jira. Check these
once on your real site:

- Link direction: the first `jac block` or `link-pr --hand-to` reads the new
  link back, repairs it if Jira stored it reversed, and warns to set
  `links.swapDirection: true` (which skips the repair round trip). `jac doctor`
  prints which side is the blocker for an existing Blocks link, so you can
  compare it with the Jira UI.
- JQL acceptance: `doctor` runs the epic-children query
  (`parent in (...) AND type in (<focus types>)`), which every command depends
  on, so a rejection there is a `fail`. It also runs one bounded
  `issueLinkType` query; a `warn` there means `drift` and the link-direction
  check need attention.
- Permissions: `doctor` warns for each of `MANAGE_WATCHERS`,
  `VIEW_VOTERS_AND_WATCHERS`, `LINK_ISSUES` and `TRANSITION_ISSUES` you lack on
  the project. Without the watcher permissions (admin-only on many schemes),
  `add --with` and Review items still work but other people are not added as
  watchers; jac warns each time.
- Transition screens: if a configured close action has a screen with a
  required field (a "Resolve" screen asking for a resolution), `done` posts its
  note and then stops with `written:` / `to finish:` lines. Pick an action
  without a required screen, or finish the move in Jira.
- Stop-hook reminder: it is printed as a `systemMessage`, which Claude Code
  shows to the user. Open a PR on an initiative branch without `link-pr` and
  confirm the reminder appears after the next turn.
- Plugin hooks load: `plugin.json` deliberately has no `hooks` field, since
  installed plugins auto-load `hooks/hooks.json`. After installing, start a
  session in a configured repo and confirm the digest line appears; if the
  hooks do not load, add `"hooks": "./hooks/hooks.json"` to
  `.claude-plugin/plugin.json`.
- Workflow transitions, whether `duedate` is settable on sub-tasks, and the
  start-date and Flagged field ids come from `workflow discover` and `doctor`.

## Development

```
npm test
node bin/jac.js --help
```

Tests use `node --test` with the fake transport in `lib/transport/fake.js`;
nothing in the suite touches a network. The design and plan live in
`docs/superpowers/`, and the Jira API facts the design relies on, with
citations, in `docs/jira-api-notes.md`.
