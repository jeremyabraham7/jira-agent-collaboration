# jac reference

Every command, its flags, dating, config, hooks and troubleshooting. The short
rules are in `SKILL.md`.

Global flags: `--json` (reads), `--fresh` (skip the 5-minute snapshot cache),
`--dry-run` (writes: print method, path and body, send nothing; reads still
run). Any write clears the cache. `jac <command> --help` prints that command's
usage and runs nothing (no config, credentials or network). Exit codes: 0 ok,
1 error, 2 unknown command, 3 refused by a rule (the message names the override
flag).

When a multi-write command stops partway (a network error, a transition screen
that wants a field), it prints `written: …` and one `to finish: …` line per step
left, then exits 1. Do those steps by hand; re-running a create would duplicate
the item.

Every command refuses to run when `site` in `.jira-agent.json` and the
credentials' site are different hosts, so a stray `JIRA_SITE` never writes to
the wrong Jira.

A focus argument is an issue key (`TEAM-140`) or part of its summary; the
initiative comes from the git branch, or `--initiative <name>`.

## Setup commands

### init
`jac init --project TEAM [--force]` writes a `.jira-agent.json` skeleton in the
repo root and checks the credentials against `/myself`. `--force` overwrites.

### workflow discover
`jac workflow discover [--write]` reads the project's statuses and transitions
per issue type and proposes `stages` and `actions`. Prints by default;
`--write` updates the config. Review the result by hand.

### users find
`jac users find <query>` prints matching people with their accountIds, for
`people.*.accountId`.

### doctor
`jac doctor` is a read-only health check against the live site. It prints one
`ok`, `warn` or `fail` line per check: the config file; credentials source and
file permissions; that the credentials' site matches `site` in the config;
`/myself`; the project and that `project.id` matches Jira;
each configured issue type exists and matches `issueTypeIds`; every status named
in `stages` exists in the project; each initiative's Epic resolves; a sample
search; your project permissions `MANAGE_WATCHERS`, `VIEW_VOTERS_AND_WATCHERS`,
`LINK_ISSUES` and `TRANSITION_ISSUES` (each missing one is a warning naming what
it costs); the epic-children query (a failure: every command runs it); that the
Blocks link type exists (and, if an existing Blocks link is found, which side
is the blocker); that the `issueLinkType` JQL form is accepted (a 400 is a
warning); and that `gh` is available.
Exit code 1 only when something `fail`s; `warn` does not fail. Run it after
setup and after any config change.

## Read commands

### next
`jac next [--for <person|me>] [--with a,b] [--json]`. Sections: assigned to the
person (overdue first, blockers, linked open reviews on their Dev items),
decisions open now or due, unassigned Dev items ready to pick up, what they
wait on (Waiting on items, open blockers, and `⛔ PR #n` for each
`Waiting on PR:` line), PRs waiting on them (via `gh`), "you are blocking", focuses in
motion. Grouped by initiative. Without `--for` it is the team view. With
`--for X`, "due to be decided" is limited to decisions with X in `With:` or
assigned to X. `--with a,b` treats the assignee as in the room. `--days` is
accepted and reserved.

### open-loops
`jac open-loops [--for <person|me>] [--days 7] [--json]` lists comments by
others since your last word on your assigned, reported or watched open items.

### focus / focuses
`jac focus <focus> [--initiative x] [--json]`: one focus with items by kind,
links, one ⛔ per open blocker and per `Waiting on PR:` line, and the last 5
comments (Updates comments merged by date).
`jac focuses [--initiative x]`: one line per focus.

### drift
`jac drift [--json] [--fix]`: overdue or undated items; decided-but-open;
Decide without `With:`; far-out follow-ups; open PRs not linked to any item;
focuses in developing with no open PR; items outside any initiative; board
column mismatches; flagged-by-jac items with no open blocker; blocked items due
before their blocker; unblocked items never pinged. `--fix` sends the missing
unblocked pings and clears the flags the tool set (with `--json`, what it did
goes to stderr). Read-only otherwise. "Never pinged" means no `Unblocked:`
comment after the blocker closed; later edits to the blocker do not count.

## Write commands

### add
`jac add <focus> --kind <kind> --name "..." [--due D] [--start D] [--assignee p] [--with a,b] [--notes "..."]`
Kinds: `decide`, `work-through`, `waiting-on`, `need`, `dev`, `review`,
`deploy`. Creates a prefixed, labeled, dated sub-task and prints the date it
chose and why. A Need requires `--assignee` and `--notes`. `--with` names the
people in the room for a Decide and adds them as watchers. Adding other people
as watchers needs the "Manage watcher list" permission; without it `add` warns
and goes on (the item exists), so @mention them in a comment. Example:
`jac add TEAM-140 --kind decide --name "Ship the new flow behind a flag" --with alex,sam`.

### done
`jac done <key> [--note "..."] [--changes "<what>"] [--force]`. Closes a work
item, need or step in one transition carrying the resolution and the note.
An issue already closed prints "already closed" and exits 0. A work item with
an open step is refused unless `--force`, which closes the steps first. On a
Verify step it closes the step and mentions the item's owner (`Verified by`);
`--changes` also moves the item back. Prints comments by others since your
last read first. Closing an issue that blocks others pings each blocked item.
Epics are never moved.

### decide
`jac decide <key> --by <person> --answer "..." [--wont-do]` for decisions
only: closes it with the resolution (Won't Do with `--wont-do`) and the comment
`Decided by <name>: <answer>`. Closing pings items it was blocking.

### assign / comment / attach / note
- `jac assign <key> --to <person|me|none>`
- `jac comment <key> --text "..."`
- `jac attach <key> <file> --summary "..."` uploads the file with a short comment.
- `jac note <focus> --text "..."` appends a dated line to your own
  `Updates (<Name>)` comment on the focus, edited in place (Jira lets only the
  author edit a comment, so each person has one). The new bullet is added to
  the comment as stored; earlier bullets are never re-rendered.

### release
- `jac release <name> <key...>`

### link-pr
`jac link-pr <focus> --pr <n> [--repo owner/name] [--item <dev-key>] [--note "..."]`
plus one mode:
- `--hand-to <person> --item <dev-key> [--for review|ux-check|verify|merge] [--env X]`:
  comments on the Dev item and focus, moves the Dev item to its
  `submit-review` action (it stays with its owner), and creates (or reuses, with
  an "Asked again" comment) a sibling `Review:` sub-task assigned to the
  reviewer, due `soon`, linked to the Dev item, owner added as watcher.
- `--self-review --note "..."`: a comment only; the owner merges and closes.
- `--reviewed pr-review|superpowers --note "..."`: records which review ran.
- No mode: a link comment only.
Every form prints the re-read of comments by others since your last. All the
transitions a multi-step form needs are resolved before the first write; if one
is unavailable it writes nothing and says why.

### sync-prs
`jac sync-prs [--include-drafts] [--dry-run]` files missing Review items for
open PRs (repos in `github.repos`) with requested reviewers, where the title,
branch or body names an issue key in the project. A Dev key puts the Review
under its focus, linked to it; a focus key puts it under that focus; anything
else is skipped and reported. The owner is the PR author's person
(`people.*.github`); an author not in config is skipped and reported.

### block / unblock
`jac block <key> --on <ref>[,<ref>...] [--reason "<text>"]`: an issue key of
the project becomes a Blocks link (by link type id); a pull or merge request
reference (`#12`, `!12`, `example/app#12`, a URL) becomes a remote link with
globalId `jac-wait:<url>` and relationship `waits on`, titled `PR #12: <title>`.
`--reason` is required when no ref is an issue key. With the code host
unavailable (or a read of it timing out) the wait is still recorded, titled by the short ref
(`example/app#12`), with one "unavailable" line; with no provider configured a
change-request ref is refused. An unflagged item gets Flagged, one comment
`Flagged by jac: <reason or "blocked by <refs>">`, and the issue property
`jac.flag` that marks the flag as jac's. A flag already set without that
property is left alone. Re-running writes nothing, and finishes a block that
stopped partway (its `to finish:` line is that re-run). `jac unblock <key> --from
<ref>` removes the link or the wait; Flagged (and the property) is cleared,
with no comment, only when the flag is jac's and no open blocker and no wait
remains. `done` and `decide` clear a blocked item's flag by the same rule.

### sync-status
`jac sync-status [--dry-run]` derives each focus's stage from its items
(assigned open Dev item or open PR: developing; all Dev done with open
Review/test items: testing; otherwise unchanged) and transitions the focus
using `actions.focus`. If `gh` fails, stages are derived from items alone.

## The four rules and overrides

| Rule | Override |
| --- | --- |
| No creating or editing Epics/focuses (summary, description, fields) | `--allow-top-level` |
| No rewriting an item whose assignee and reporter are both someone else | `--allow-others-item` |
| A Dev item cannot close while a linked Review is open | `--force` |
| `decide` requires `--by <person>` | none |

## Dating (`add`)

Working days skip weekends and `holidays`. A focus is in motion when its status
maps to `developing`, `in-review` or `testing`, or someone holds an open
assigned Dev item on it.

| `--due` | Need / Dev / Review / Waiting on | Decide / Work through | Deploy |
| --- | --- | --- | --- |
| `YYYY-MM-DD` | that date | that date; start 3 working days before (not before today) | that date |
| `soon` | next working day | start today, decide-by 2 working days out | next working day |
| `next-decide-by` | next `decideByWeekdays` day | same; start 3 working days before | same |
| omitted, focus in motion | `soon` | `soon` | focus due date |
| omitted, not in motion | `soon` | `next-decide-by` | focus due date |

Due goes in `duedate`. Start goes in `fields.startDate` if set, otherwise an
`Opens: <date>` line in the description. If `duedate` is not settable on the
sub-task screen, a `Due:` line is used and `add` warns once; every reader
(`next`, `focus`, `drift`) treats that line as the due date.

## Nudges

One stderr line, never a refusal: comment over `nudges.commentChars`;
description over `nudges.descriptionChars`; the same text posted on another
issue within `nudges.duplicateMinutes` (at least `duplicateMinChars` long);
a Need named like a handover (Deliver, Implement, Build, Own, Finish, Ship); a
Decide without `--with`; a Decide or Need that reads like a small call; a
follow-up on a focus in motion dated more than `nudges.farOutWorkingDays` out.

## Configuration (`.jira-agent.json`)

Found by walking up from the current directory. See `config.example.json`.
Keys omitted take the defaults shown.

| Key | Meaning |
| --- | --- |
| `site` | `example.atlassian.net`; commands refuse credentials for another host |
| `project.key`, `project.id` | project key and numeric id (`init`/`discover` fill these) |
| `hierarchy` | issue type names: `initiative` (`Epic`), `focus` (`["Story","Task"]`), `item` (`Subtask`) |
| `issueTypeIds` | type name to id, used for creates |
| `initiatives` | name to `{ epic: "TEAM-12", branches: ["feat/x*"] }`; `epic` is required |
| `stages` | status names per stage: `backlog`, `developing`, `in-review`, `testing`, `done` |
| `actions.item`, `actions.focus` | transition names (or target statuses) for `start`, `submit-review`, `request-changes`, `approve`, `close` (item) and `start`, `close`, `submit-review` (focus) |
| `people` | alias to `{ accountId, name, github }` |
| `labels.kindPrefix` | label prefix for kinds (`kind-`) |
| `links.review`, `links.blocks` | link type names (`Relates`, `Blocks`) |
| `links.swapDirection` | `true` when `jac block` warns that link direction is reversed on your site; skips the read-back and repair round trip on each link |
| `fields.startDate`, `fields.flagged` | custom field ids (e.g. `customfield_10015`), or `null` |
| `github.repos`, `github.defaultRepo` | repos `gh` reads; default for bare `PR #n` links |
| `holidays` | `YYYY-MM-DD` dates skipped as working days |
| `decideByWeekdays` | weekdays for batched decide-by dates, 0 = Sunday (`[2,4]`) |
| `nudges` | thresholds: `commentChars` 700, `descriptionChars` 1500, `duplicateMinutes` 30, `duplicateMinChars` 80, `farOutWorkingDays` 5 |
| `cacheMinutes` | snapshot cache lifetime (5); any config edit also invalidates it |

Environment: `JIRA_SITE`, `JIRA_EMAIL`, `JIRA_API_TOKEN` (or
`~/.config/jira-agent/credentials.json`, mode 0600), `JAC_QUIET=1` silences the
hooks, `JAC_DEBUG=1` prints stack traces, `JAC_CACHE_DIR` moves the cache and
hook markers (default: the OS temp dir).

## Hooks (Claude Code plugin)

- SessionStart runs on `startup` only (not resume, clear or compact). If the
  directory has a `.jira-agent.json` and credentials load, it prints one line:
  `jac: 3 items on you (1 overdue), 1 review waiting, 0 blocking others — run: jac next --for me`.
  Silent on any failure, on zeros, and with `JAC_QUIET` set. It reads with a
  4-second limit.
- Stop is advisory. If the branch maps to an initiative and an open PR
  (`gh pr list --head <branch>`) is not mentioned on the board, it prints
  `jac: PR #n isn't on the board — jac link-pr ...` once per branch per day,
  as a `{"systemMessage": …}` JSON object, which Claude Code shows to the user
  (the agent does not see it). A branch that maps to no initiative costs no
  network call; once the branch has no open PR, or every PR is on the board,
  it skips all network work for 30 minutes.
- Both always exit 0 and never fail a session. The once-a-day and
  recently-checked markers are files in the OS temp dir (`JAC_CACHE_DIR`).
- `plugin.json` has no `hooks` field on purpose: installed plugins auto-load
  `hooks/hooks.json`, and naming it explicitly can load it twice.

## Troubleshooting

- 401 or 403: check `JIRA_SITE`, email and token; run `jac doctor`. The tool
  never prints the token.
- 400 on `note` or comment edit: Jira returns 400, not 403, when you lack "Edit
  own comments" permission. Ask a Jira admin.
- `users find` returns nothing: Jira returns an empty list, not an error,
  without the "Browse users" permission or when the query is too narrow.
- Link direction: after each link is created (`block`, `link-pr --hand-to`) the
  tool reads it back and, if Jira stored it reversed, deletes and recreates it
  swapped, then warns `link direction on this site is reversed - set
  links.swapDirection: true`. Set that key to stop the extra round trip.
  `jac doctor` only prints which side is the blocker for an existing Blocks link.
- A command says no transition is available: the item is in a status the
  configured action cannot leave. Fix `actions` (rerun `workflow discover`) or
  move it in Jira.
- Rate limits (429) and 503: retried with `Retry-After` up to 4 attempts, then
  the error names the `RateLimit-Reason`; writes run one at a time.
- A warning that someone could not be added as a watcher: you lack "Manage
  watcher list" on the project (`jac doctor` shows it). The item was still
  created; @mention them in a comment, or ask a Jira admin for the permission.
- `doctor` fails the epic-children query: the site rejected
  `parent in (...) AND type in (...)`. Check that `hierarchy.focus` names the
  project's focus issue types exactly.
- `duedate` cannot be set: add the field to the sub-task screen, or accept the
  `Due:` line fallback.
- Stale output: `--fresh` skips the cache.
