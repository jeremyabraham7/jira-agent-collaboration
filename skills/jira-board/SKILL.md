---
name: jira-board
description: Use when working in a repo with a .jira-agent.json, or when asked what to do next, to hand a pull/merge request to a reviewer, record a decision, ask someone for something, add work under an Epic, split an item that turned out to be several, block or unblock work, or keep the Jira board current. Reads and writes the team's Jira board through the jac CLI.
---

# Jira board (jac)

The team coordinates on a Jira Cloud board. `jac` reads it and makes guarded
writes; it reads the code host (GitHub or GitLab) and never writes to it. Run
it as `jac` (the plugin's `bin/` provides it; or `node bin/jac.js` from a checkout). Setup,
credentials and every flag: `README.md` and `REFERENCE.md` next to this skill.

## When to use it

- Start of a session or a check-in: `jac next` first. It lists what is late,
  what waits on you, yours, what you wait on, and what is ready to pick up.
- You begin work on your own or unassigned item or step: `jac start <key>`
  (moves it to its start status; takes it when unassigned). Ask before
  starting an item assigned to someone else. Already started: writes nothing.
- You open a pull/merge request, finish a review or verification, need an answer,
  record a decision, or depend on someone: record it with the commands below.
- "What is waiting on sam?": `jac next --for sam`. Not for planning: people create Epics in Jira.

## The board

- **Focus** = an Epic. **Item** = a standard issue under the Epic. **Step** =
  a sub-task of one item (jac only makes Verify steps). Items never nest.
- An **initiative** is a group of Epics in `.jira-agent.json`; the git branch
  picks it (`--initiative` overrides). A focus argument is a key (`TEAM-12`)
  or part of the Epic's summary.
- Facts live in fields, links and statuses: reporter, due date, start date,
  watchers, Blocks links, Flagged, fix versions. Never write a fact as a line
  in a description or comment; jac never reads one back.

| Kind | What it is | Create |
| --- | --- | --- |
| `work` | a piece of the build, about one pull/merge request; assignee = owner, unassigned = available | `jac add <focus> work "<summary>"` |
| `need` | one bounded ask of one person, assigned to them, dated | `jac add <focus> need "<summary>" --assignee sam --notes "..."` |
| `decision` | a key product decision for people to make, dated | `jac add <focus> decision "<summary>" --with alex,sam` |
| `verify` | a step: check an item, assigned to the verifier | `jac link <item> --hand-to sam --for verify` |

`--later` marks non-urgent polish: unassigned, undated work.

## Same work, new work, information

- The same work moves to the next person: change status (`link --hand-to`).
- New work gets a new item: a `work` item, a `need`, a `decision`.
- Information is a comment (`jac comment`; `jac note <focus>` for your own
  dated update line), never an item created just to say something happened.
- An item that turns out to be pieces that could each ship: `jac split TEAM-14 "<summary>" ...`
  (siblings under its Epic; `--in-order` when order matters, `--retitle "<what is left>"`).
  One deliverable with several pull/merge requests stays one item (`--part`). Much
  bigger: a person makes it an Epic in Jira. Small ordered chores: a checklist in its description.

## Team rules

- **Size the call.** Simple: fix it. Ours but bigger: a `work` item, never
  handed off as someone else's. Key product decisions go to people as a
  `decision`; `jac decide` needs `--by <person>`. Record what a person
  decided, never decide for them.
- **A question for a person is an assigned need**, never a comment on our own
  item. Check `jac open-loops` first: they may have answered.
- **Small calls** you make while building go in the pull/merge request
  description under `Placeholders:`, so a reviewer can overrule them.
- **Handoffs to product or design** are written in plain flow terms: who the
  person is, what they do and see, step by step.
- **Re-read the task** when a pull/merge request is opened, marked ready or
  merged: the issue, the Epic, comments since your last read (`link`, `done`,
  `decide` print them). Text cut short (`… (200 of 1,340 characters)`, `read
  the rest:`): read it all with `jac comments <key>` before you act.
- **Check who owns a branch before fixing on it**; hand an owner the change.
- **"Waiting on X" is only true while X's item or step is open.**
- **An answered review is closed in the same session**, after any follow-up
  item is created and seen in `jac next`.
- **What is opening comes before polish** (`jac opening`).
- **Follow-ups on active work are dated now**: the next working day or two.

## Pull/merge requests

The owner keeps the item; nobody is reassigned out of their own work.

1. Put the item's key, uppercase, in the title (`TEAM-14 Add the coupon field`)
   and, where you can, in the branch name. `link` refuses a title without it.
2. Pick one lane when it is ready (dry-run first):
   - Review: `jac link TEAM-14 --hand-to sam` moves the item to review with
     one comment to sam, and prints the `gh`/`glab` command when sam is not a
     requested reviewer yet. Run that command yourself.
   - Verify or UX check: `--hand-to sam --for verify [--env staging]` files a
     Verify step for sam. `--for ux-check` also needs `--hold "<why>"`.
   - Merge, no notice: plain `jac link TEAM-14`, merge, then `jac done TEAM-14`.
   - Merge and notify: `--notify sam --note "<what changed>"`.
   - Hold: `--hold "<why the merge must wait>"` flags the item. Unsure? Notify.
3. Recording a review that ran: `--self-review "<why>"` or `--reviewed <how>`.
4. The verifier finishes with `jac done <verify step>` (or `--changes "<what>"`
   to send the item back). The owner merges, then `jac done TEAM-14`.
5. A reviewer who requested changes runs `jac done TEAM-14 --changes "<line>"`
   (unless the team runs `sync-reviews --apply`): one pointer comment, the
   review stays on the pull/merge request. Approval writes nothing.
6. Several on one item: add `--part` to each hand-off that does not finish it
   (no move); back from review after one merged: `jac start TEAM-14 --resume`.

The ref defaults to the current branch's one open pull/merge request; give
`#41`, `!12`, `example/app#41` or a URL otherwise. `jac sync-reviews` (a lead's
command) reports open pull/merge requests against the board.

## Dependencies and waits

- `jac block TEAM-14 --on TEAM-13` records a Blocks link and flags the item.
  `--on '#57' --reason "<why>"` records a wait on a pull/merge request (a
  remote link) instead. `jac unblock TEAM-14 --from TEAM-13`.
- jac clears only a flag it set, and only when nothing blocks the item.
- Closing a blocker (`done`/`decide`) pings each item it unblocked.
- `jac drift` finds what drifted (late, flags with nothing blocking, waits on a
  merged pull/merge request, Epics out of step); `jac drift --fix` removes
  finished waits and orphan `jac.flag` marks.

## Scope: your board, not the whole project

- jac writes only to issues in scope: the configured Epics, their items and
  steps, and (when `scope.label` is set) issues of the project carrying that
  label, plus their sub-tasks. Anything else, including another project's
  issues, is `refused: … (override: --allow-outside)`, dry runs too.
- Reach for `--allow-outside` only when the person asked you to change that
  specific issue. Never to get a command through, never in a loop.
- `block <item> --on <other team's issue>` is fine: only the item must be in
  scope, and jac says the link shows on their issue too.
- Closing a blocker does not ping or unflag an outside issue; jac prints the
  comment it would have posted. Pass it on if the person wants.

## What jac never does

- Create or move an Epic. People (or a Jira Automation rule) do that; `drift`
  reports an Epic out of step with its items.
- Write to the code host: no review requests, title edits or merges. It prints
  the command for you.
- Comment to record a link: the development panel (or one remote link) is it.

## Norms

- Be concise: summary first, two lines on what it is and what is needed.
- Dates: `add` picks them and prints why. Pass `--due` (`YYYY-MM-DD`, `soon`,
  `next-decide-by`) only when you know better.
- Dry-run first: `--dry-run` prints a write's requests and sends nothing;
  `jac <command> --help` prints usage and runs nothing.
- A command that stops partway prints `written:` and `to finish:` lines. Run
  the `to finish:` lines; do not re-run an `add` (it would create the issue
  twice).
- `refused:` means a rule stopped the write; the message names the override.
  Use an override only when a person says so.
- `refused: this jac is X; this repository needs Y or newer` means the plugin
  copy is stale. Tell the person to run `claude plugin update
  jira-agent-collaboration@jira-agent-collaboration` in a shell (or `/plugin`
  -> Installed -> the plugin -> "Update now"), then `/reload-plugins`. Do not
  use `--allow-stale` unless they say the write is safe.
- Nudges (one stderr line starting `advice:`) never block: long text, a
  repeated comment, a decision with no `--with`, a need that reads like a
  handover or a small call, `--part` on several requests. Heed them.

## Daily commands

| Do | Command |
| --- | --- |
| What next | `jac next` |
| Begin work on an item | `jac start TEAM-14` |
| Who answered me / a whole thread | `jac open-loops` / `jac comments TEAM-14` |
| One focus / all | `jac focus TEAM-12` / `jac focuses` |
| Ask someone | `jac add TEAM-12 need "<summary>" --assignee sam --notes "..."` |
| Record a decision | `jac decide TEAM-20 --by alex --answer "..."` |
| Hand off a change | `jac link TEAM-14 --hand-to sam` |
| Close | `jac done TEAM-14 --note "..."` |
| Comment / own update | `jac comment TEAM-14 --text "..."` / `jac note TEAM-12 --text "..."` |
| Board health | `jac drift` |

## When to touch the board

Touch it when something changes for another person: a pull/merge request needs
eyes, you need an answer, you are blocked, or a decision was made. Do not
narrate routine progress; one dated `note` per focus when something notable
happens is enough.
