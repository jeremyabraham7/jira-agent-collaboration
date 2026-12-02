---
name: jira-board
description: Use when working in a repo with a .jira-agent.json, or when asked what to do next, to record a decision, hand a PR to a reviewer, add an item to a focus, block or unblock work, or keep the Jira board current. Reads and writes the team's Jira board through the jac CLI.
---

# Jira board (jac)

The team coordinates in Jira Cloud. `jac` reads the board and makes guarded
writes. Run it as `jac` (or `node bin/jac.js` from the plugin checkout). Setup,
credentials and the full command list: `README.md` and `REFERENCE.md` next to
this skill.

## When to use it

- Start of a session or a check-in: `jac next --for me`.
- You open a PR, finish a Review, make or need a decision, depend on someone:
  record it with the commands below.
- Someone asks "what is waiting on me / on sam": `jac next --for sam`.
- Not for planning: people create Epics and focuses in Jira.

## The model

Initiative (Epic) > focus (Story or Task) > item (Sub-task). Items are flat.
The initiative comes from the git branch (`initiatives.*.branches`); pass
`--initiative` to override. A focus is a key (`TEAM-140`) or part of its
summary.

| Item kind | Prefix | Use |
| --- | --- | --- |
| decide | `Decide:` | key product decision; due = decide-by; `--with` people |
| work-through | `Work through:` | a topic to talk through; dated like Decide |
| need | `Need:` | one bounded ask of one person, assigned to them |
| dev | `Dev:` | PR-sized build item; assignee = owner; unassigned = available |
| review | `Review:` | review, UX check or verify of a PR, assigned to the reviewer |
| waiting-on | `Waiting on:` | external dependency |
| deploy | `Deploy:` | a deployment step |

## Same work, new work, information

- The same work moves to the next person: change status (Dev to In Review).
- New work gets a new item: a Need, a Review, a Decide.
- Information is a comment: `jac comment`, or `jac note <focus>` for your own
  dated update line.

Never create an item just to say something happened.

## The four rules (the tool refuses; override only when a person says so; rule 4 has no override)

1. People own the top level. Agents do not create Epics or focuses or edit
   their summary, description or fields. Override: `--allow-top-level`.
2. Do not rewrite other people's items (summary/description of an item whose
   assignee and reporter are both someone else). Commenting, assigning and
   transitioning are fine. Override: `--allow-others-item`.
3. A Dev item does not close while a linked Review is open. Override: `--force`.
4. Decisions are human. `jac decide` needs `--by <person>`: record what a
   person decided, never decide for them.

## Pull requests

The owner keeps the Dev item; the reviewer gets a Review sub-task (a sibling
under the same focus) linked to it. Nobody is reassigned out of their own work.

1. Open the PR, then hand it over (dry-run first):
   `jac link-pr <focus> --pr 123 --item TEAM-141 --hand-to sam [--for review|ux-check|verify|merge]`
   The Dev item moves to In Review and stays with its owner.
2. The reviewer finishes with
   `jac done TEAM-150 --note "..." --approved` or `--changes`. Approved
   comments on the Dev item "merge when green"; changes sends it back to In
   Progress.
3. The owner merges, then `jac done TEAM-141 --note "merged #123"`.
4. No reviewer needed: `--self-review --note "..."`. Recording which review
   ran: `--reviewed pr-review|superpowers --note "..."`.
5. `jac sync-reviews` reports open pull/merge requests against the board;
   `--apply` moves an item whose review is requested to in-review.

`link-pr` prints the re-read: comments by others since your last word. Read
them before you push on.

## Dependencies

- `jac block TEAM-141 --on TEAM-120` (or `--on-pr 99`) records a Blocks link
  and flags the item on the board (a flag already there is left alone).
  `--on-pr` adds a `Waiting on PR:` line and leaves the rest of the
  description untouched. `jac unblock TEAM-141 --from TEAM-120`.
- `next` and `focus` show a blocked marker per open blocker and per PR waited
  on, and "you are blocking" for your items that hold up someone else's.
- When a blocker closes (`done`/`decide`), the tool comments on each blocked
  item and mentions its assignee ("Unblocked: ...").
- Closed a blocker in the Jira UI? `jac drift` finds items never pinged;
  `jac drift --fix` sends the pings and clears flags the tool set.

## Norms

- Be concise: summary first, two lines on what it is and what is needed.
- Follow-ups carry a date. `add` dates everything and prints why; pass `--due`
  (`YYYY-MM-DD`, `soon`, `next-decide-by`) only when you know better.
- Size the call. Small decisions are made by whoever does the work and
  recorded in the PR; key product decisions go to a person as a Decide.
  Decisions are human: record them, never make them for someone.
- A Need is a bounded ask of one person, not a handover of your work.
- Dry-run first: every write takes `--dry-run`, which prints the request and
  sends nothing. Use it before any write you have not done before.
  `jac <command> --help` prints usage and never runs the command.
- A command that stops partway prints `written:` and `to finish:` lines. Do
  the remaining steps; do not re-run a create (it would duplicate the item).
- Nudges (one stderr line) are advice: long text, a repeated comment, a Decide
  with no `--with`. Heed them; they never block.

## Daily commands

| Do | Command |
| --- | --- |
| What next | `jac next --for me` |
| Who is waiting on me | `jac open-loops --for me` |
| One focus | `jac focus TEAM-140` / `jac focuses` |
| Add an item | `jac add TEAM-140 --kind need --name "..." --assignee sam --notes "..."` |
| Record a decision | `jac decide TEAM-151 --by alex --answer "..."` |
| Close an item | `jac done TEAM-141 --note "..."` |
| Comment / own update | `jac comment TEAM-141 --text "..."` / `jac note TEAM-140 --text "..."` |
| Assign | `jac assign TEAM-141 --to sam` |
| Board health | `jac drift` |

## When to touch the board

Touch it when something changes for another person: a PR needs eyes, you need
an answer, you are blocked, or a decision was made. Do not narrate routine
progress; one dated `note` per focus when something notable happens is enough.
Flags, hooks, config and troubleshooting are in `REFERENCE.md`.
