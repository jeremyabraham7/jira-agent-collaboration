---
status: implemented
created: 2026-12-01
implemented_by: feat/initial-build
supersedes: docs/superpowers/specs/2026-11-23-jira-agent-collaboration-design.md
plan: docs/superpowers/plans/2026-12-01-jira-native-reshape.md
---

# jac — Jira-native reshape and code-host boundary

> Historical: shipped in feat/initial-build (draft pull request #1). The README and `skills/jira-board/REFERENCE.md` are the current reference.

## Why

The first build (`2026-11-23` spec) carried the shape of a task-list tracker into
Jira: every unit of work was a sub-task typed by a prefix in its summary, facts
lived as text lines in descriptions and comments, every item got a due date, a
new issue was filed for every review, and pull requests were recorded as
comments. It also assumed GitHub.

Jira is built around typed work items and structure: issue types and hierarchy,
workflows with statuses and transitions, resolutions, issue links, the Flagged
field, the development panel, sprints and releases. This reshape moves jac onto
those constructs and puts everything code-host-specific behind one boundary so
GitLab works beside GitHub.

Nothing uses the tool yet. There is no backward compatibility and no data
migration: old config keys, command names and board shapes are replaced
outright.

## What stays

- Node >= 20, CommonJS, zero runtime and dev dependencies, tests with
  `node --test`.
- Jira Cloud REST v3, ADF rich text, `POST /rest/api/3/search/jql` with
  `nextPageToken`.
- Every write accepts `--dry-run`; there is no delete command.
- Guards on the top level and on other people's items, each with a named
  override flag.
- Credentials from the environment or a 0600 file, never printed.
- Hooks are advisory, bounded, and never block or fail a session.
- Company-neutral: nothing specific to a company, person, product or repository
  in code, examples or docs.

## Goals

1. The board a team sees in Jira looks like a normal Jira board: Epics, typed
   issues, statuses, links, releases. Nothing on it needs jac to be understood.
2. Every fact jac reads comes from a field, a link or a status, never from
   parsing prose.
3. jac adds few comments: handoffs, decisions and review outcomes only.
4. One code-host boundary; GitHub and GitLab are adapters behind it.
5. Works on team-managed and company-managed projects, Scrum and Kanban, by
   discovering ids rather than assuming names.

## Non-goals

- Bitbucket (the boundary leaves room; nothing is built).
- A propose/accept flow for top-level changes.
- More than one code host per board config.
- Moving Epic statuses, or any client-side roll-up of status.
- Jira Data Center / Server.
- Writing to the code host (see "Code host stays read-only").

## 1. Hierarchy

| jac term | Jira construct | Notes |
|---|---|---|
| Initiative | A named group of Epic keys in config, with branch globs | No Jira issue. A hierarchy level above Epic is not used. |
| Focus | Epic | The unit `next`, `focus` and `opening` talk about. |
| Item | A standard (level 0) issue whose `parent` is the Epic | Has its own sprint, rank, estimate and development panel. |
| Step | A sub-task of one item | Only for a step of that item. The default step is Verify. |

Sub-tasks are never used for independent work. An item is never a child of
another item.

## 2. Kinds

An item's kind comes from its issue type when the project has a matching type,
otherwise from one label. Summaries carry no prefix and are never parsed.

| Kind | Resolution order | Created as |
|---|---|---|
| `work` | type id in `types.work` and no jac kind label | The type named by `--type` (default: first of `types.work`) |
| `need` | label `labels.need` (default `jac-need`) | `types.task` + the label; assignee required; reporter is the asker |
| `decision` | type id equals `types.decision`, else label `labels.decision` (default `jac-decision`) | `types.decision` when set, else `types.task` + the label |
| `verify` (step) | sub-task with label `labels.verify` (default `jac-verify`) | `types.step` + the label |
| `step` | any other sub-task of an item | not created by jac |
| `other` | none of the above | not created by jac |

Things that stop being kinds:

- **Work through** folds into `decision`; its participants are watchers.
- **Review** is not an issue (section 5).
- **Deploy** is a fix version (section 8).
- **Waiting on** is a link plus the Flagged field (section 6).

A `later` label (default `later`) marks non-urgent polish: an unassigned,
undated item in a To Do status. `add --later` sets it. There is no "Later" list
item.

Kind and assignee filters are expressed in JQL (`labels = "jac-need"`,
`type in (10002, 10003)`), always by type id.

## 3. Facts live in fields and links

Descriptions are human prose. `lib/model/meta.js` and every metadata line are
removed.

| Fact | Old | New |
|---|---|---|
| Who asked | `Asked by <name>, <date>.` line | `reporter` (accountId). `--asked-by <person>` sets another reporter and needs the Modify Reporter permission. |
| Due | `Due:` line fallback | Due date field only. If the field is not on the create screen, refuse and name the field. |
| Opens | `Opens:` line | Start date field (`fields.startDate`) only, same refusal. |
| Participants | `With:` line | Watchers, plus accountId mentions in the one handoff or ask comment. |
| Related work item | `Work item:` line | The issue link or the sub-task's parent. |
| Change request | `PR:` line and comments | Development panel; remote link when the code-host app is absent (section 7). |
| External wait | `Waiting on PR:` line | Remote link with relationship `waits on` plus Flagged (section 6). |
| Decided | "Decided by" text search | Done status category plus resolution. |

Updates notes (one comment per person, edited in place) stay as they are.

## 4. Workflow

- **Ids, not names.** Config stores status ids with their name, category and
  stage: `statuses: { "<id>": { name, category, stage } }`. Stages are
  `backlog`, `developing`, `in-review`, `verifying`, `done`. A status the
  config does not map falls back to its category: `new` -> `backlog`,
  `indeterminate` -> `developing`, `done` -> `done`.
- **Actions are target status ids.** `actions.<level>.<action>` holds the id of
  the status the action moves to; the transition is the available one whose
  `to.id` matches. Levels: `work`, `step`. Actions: `start`, `submit-review`,
  `submit-verify`, `request-changes`, `close`.
- **Open or closed** is always the status category.
- **Resolution on close.** Transitions are read with `expand=transitions.fields`.
  When the closing transition's screen has `resolution`, jac sends
  `resolutions.done` (or `resolutions.wontDo` for `decide --wont-do`) in the
  same request as the closing comment. When the screen has no resolution field
  jac sends none (team-managed software projects set it automatically).
- **Refusals are reported plainly.** When Jira rejects a transition (validator,
  condition, required screen field), jac prints the transition name, the issue,
  Jira's messages and "nothing else was written". Every command that needs
  several transitions resolves all of them before the first write.
- **jac never moves an Epic.** `sync-status` is removed. `drift` reports an
  Epic whose status category disagrees with its items (all items done but Epic
  open; an item in progress but Epic in `new`). People or a Jira Automation
  rule move Epics; the README documents the standard rule.
- **`done` is idempotent.** An issue already in the Done category prints
  "already closed" and exits 0, and still reports any open step.
- **A work item with an open step does not close.** jac enforces this itself
  (override `--force`), because Jira's own sub-task blocking is configuration
  the tool cannot assume.

## 5. Reviews and verification

Code review is not a Jira issue.

- **Code review** (`link <item> --hand-to <person>`, `--for review` is the
  default): the item moves to the `in-review` stage, the owner stays assignee,
  and jac posts one comment that mentions the reviewer by accountId with the
  change request's title and reference. jac reports whether the reviewer is
  already requested on the code host and prints the exact `gh`/`glab` command
  when they are not.
- **Verify or UX check** (`--for verify` or `--for ux-check`): a Verify step
  under the item, assigned to the verifier, labeled `labels.verify`, due the
  next working day. The assignment is the notification; jac adds no comment.
  When the project has a verifying status and a reviewer user field
  (`verify.mode: "status"`, set by discovery), jac instead moves the item to
  the `verifying` stage and sets `fields.reviewer`.
- **`--for ux-check` requires `--hold "<why the merge must wait>"`.** If the
  merge need not wait, use `--notify`.
- **Outcome.** `done <verify step>` closes the step and mentions the owner.
  `done <verify step> --changes "<what>"` closes the step, moves the item back
  with `request-changes`, and mentions the owner with the text. `link <item>
  --reviewed <how>` and `--self-review "<why low risk>"` each record one
  comment.
- **Three lanes** for a change request that is ready:
  - *Merge, no notice*: plain `link`, then `done`.
  - *Merge and notify*: `link <item> --notify <person> --note "<what changed>"`
    posts one mention comment. Nothing waits on it.
  - *Hold*: `--hold "<why>"` sets Flagged with the reason as the flag comment.
  When unsure between hold and notify: notify.
- **Waiting is not late.** An item in the `in-review` or `verifying` stage is
  reported as waiting on the reviewer (the open Verify step's assignee, the
  reviewer field, or the code host's requested reviewers), not as late on its
  owner.
- **Re-asking.** Repeating a handoff whose Verify step is overdue moves that
  step's due date to the next working day instead of creating another step.

## 6. Dependencies and waits

- Issue-to-issue blocking is a Blocks link, addressed by link type id.
- `block <key> --on <ref...>`: each ref is an issue key (Blocks link) or a
  change-request reference or URL (a remote link with `globalId`
  `jac-wait:<url>` and relationship `waits on`). `--reason "<text>"` is
  required when no ref is an issue key.
- Blocking sets the Flagged field with the reason as a comment, and marks the
  flag as jac's so jac only clears flags it set.
- `unblock <key> --from <ref>` removes the link and clears jac's flag when no
  blocker remains.
- `drift` reports a wait whose change request has merged or closed;
  `drift --fix` removes that remote link and clears jac's flag.
- Closing an issue pings the assignees of issues it was the last open blocker
  of, as today.

## 7. Change requests

"Change request" is the internal word for a pull or merge request. User-facing
text uses the provider's own word and reference form: `PR #12` on GitHub,
`MR !12` on GitLab. Neutral docs say "pull/merge request".

- **The key is the link.** `link` requires the item's key, uppercase, in the
  change request's title, and refuses otherwise with the exact title to use.
  It warns when the source branch does not also contain the key (uppercase on
  GitLab, any case on GitHub), because a branch cannot always be renamed.
- **The development panel is the record.** jac posts no "linked" comment.
- **Remote-link fallback.** When `codeHost.devPanel` is `false`, `link` writes
  one remote link on the item with `globalId` equal to the change request URL,
  so repeating it updates rather than duplicates.
- **"On the board"** means the change request's keys (from title and source
  branch, matched case-insensitively and uppercased) include an item on the
  board. No comment or description text is searched.
- **Placement needs one unambiguous key.** When a change request names more
  than one item key, `sync-reviews` reports it and places nothing.

## 8. Dates, sprints and releases

- `dating.mode` is `sprint` or `dates`, detected at `init` from the board type
  (Scrum -> `sprint`, Kanban or none -> `dates`) and overridable.
- **Sprint mode.** Work items get no due date by default. A work item is late
  when it is open and every sprint it is in has ended. An open work item in no
  sprint is backlog, not drift.
- **Dates mode.** A work item's due date defaults to its Epic's due date when
  that is set, otherwise none. `drift` lists open work items with no due date.
- **Always dated**, in both modes: needs, decisions and Verify steps (defaults:
  next working day; decisions on the next decide-by weekday).
- **Start date** uses `fields.startDate`.
- **Releases replace Deploy items.** The snapshot reads `fixVersions`. `add
  --release <name>` and `release <name> <keys...>` set an existing version.
  `drift` reports a version past its release date, unreleased, with open
  items.
- **Opening view.** `opening [--days N]` ranks Epics that have not started and
  whose Start date falls within N working days (default 10), each with what
  blocks it: open decisions and needs under it, open Blocks links into it or
  its items, and flagged items. A decision that blocks a start is linked to the
  Epic with Blocks (`add decision --blocks-start`); its brief is its
  description and must contain an `Options` section and a `Recommendation`
  section or `add` refuses.

## 9. Code-host boundary

`lib/codehost/` holds an interface, two adapters and a fake. Commands and hooks
see only the interface.

**Normalized `ChangeRequest`:** `provider`, `host`, `project`, `id`, `url`,
`title`, `body`, `author.login`, `sourceBranch`, `targetBranch`, `state`
(`open` | `merged` | `closed`), `draft`, `createdAt`, `updatedAt`, `mergedAt`,
`closedAt`, `labels[]`, `reviewers[]` of `{ login, state }` with state
`requested` | `approved` | `changes_requested` | `reviewed`, `approval`
(`{ approved, required, left }` or null), `mergeability` (`clean` | `conflict`
| `behind` | `blocked` | `checking` | `unknown`), `checks` (`success` |
`failure` | `pending` | `none` | `unknown`), `autoMerge`, `size`
(`{ files, additions, deletions }` or null), `keys[]`.

**Interface:** `available()`, `whoami()`, `resolveProject(cwd)`,
`listOpen(project, { limit })`, `listUpdatedSince(project, isoDate)`,
`forBranch(project, branch)`, `get(project, id, { detail })`, `parseRef(text)`,
`urlFor(project, id)`, `shortRef(project, id)`, `requestReviewCommand(project,
id, login)`, and `noun` (`{ short, long }`).

**Adapters shell out.** GitHub uses `gh pr list/view --json`. GitLab uses
`glab api` against the documented REST endpoints (not `glab mr list`, whose
JSON is undocumented and which lacks state and updated-since filters). This
reuses the user's existing logins, including GitHub Enterprise and self-managed
GitLab, and jac stores no code-host tokens. Every call has a 15-second
timeout.

**Code host stays read-only.** jac never requests a review, edits a title or
merges. It prints the command for the person to run.

**Provider detection.** `codeHost.provider` and `codeHost.host` from config;
otherwise the `origin` remote's host (`github.com` -> github, `gitlab.com` ->
gitlab, anything else must be set in config; `init` asks). The project is the
remote's full path minus `.git`, every segment kept, so nested GitLab groups
work. Hooks and commands resolve the project from the current repository's
remote, falling back to `codeHost.defaultProject`.

**Config.** `codeHost: { provider, host, projects: [], defaultProject,
devPanel, major: { lines, files, sensitivePaths } }` replaces `github.*`.
`people.<alias>.login` replaces `people.<alias>.github`. `whoami()` supplies
"me" when the caller has no configured login.

**GitLab differences jac accounts for:**

- Approvals: on tiers without required approvals, "approved" means at least one
  approval, a passing pipeline and a mergeable state, and the report line says
  so. `approval.required` and `approval.left` are null where the API omits
  them.
- A pipeline is one aggregate status; a project with no CI reports `none`.
- Size is file count only (`size.additions` and `deletions` null) unless
  `drift --sizes` asks for line counts, which costs one call per merge request.
- An approved merge request set to auto-merge or in a merge train is not
  stalled (`autoMerge`).
- GitLab-only merge states (`need_rebase`, unresolved discussions, missing Jira
  association) are reported when present.

**Overlap with GitLab's own Jira integration.** That integration can comment on
a Jira issue whenever a key is mentioned and can transition issues on merge
(`Closes KEY-1`). jac therefore posts no link comments on any provider, `done`
is idempotent, and the docs say: comments on, transitions off; jac and people
own status. `doctor` reads the integration's settings when the token allows and
warns when transitions are enabled.

**Drift lines from the code host** (both providers): approved but unmerged,
conflicts, failing checks, idle draft, a large or sensitive change with no
reviewer ("looks major"), a merged change request whose item is still in
review with an open Verify step, and a wait on a change request that merged.
`config.codeHost.major` sets the thresholds.

## 10. Commands

| Command | Change |
|---|---|
| `next`, `open-loops`, `focus`, `focuses` | Read the new board; `next` gains "waiting on others" and sprint-aware lateness. |
| `add <focus> <work\|need\|decision> "<summary>"` | Creates a standard issue under the Epic. Flags: `--type`, `--assignee`, `--asked-by`, `--due`, `--start`, `--with`, `--notes`, `--later`, `--release`, `--blocks-start`, `--field <id>=<value>`. |
| `done`, `decide` | Resolution, idempotent, open-step guard, re-read printed on close. `decide --wont-do`. |
| `assign`, `comment`, `attach`, `note` | Unchanged behavior. |
| `link <item> [<ref>]` | Replaces `link-pr`. Flags: `--hand-to`, `--for`, `--env`, `--hold`, `--notify`, `--note`, `--self-review`, `--reviewed`, `--project`. Hidden aliases `link-pr`, `link-mr`. |
| `block`, `unblock` | `--on <ref>` accepts issue keys and change-request refs; `--on-pr` is gone. |
| `release <name> <keys...>` | New. Sets an existing fix version. |
| `opening` | New. |
| `sync-reviews [--apply]` | Replaces `sync-prs`. Reports; `--apply` only moves an item with one unambiguous key to `in-review`. A lead's command, not a daily one. |
| `drift [--fix] [--sizes]` | New groups from sections 4, 6, 8 and 9. |
| `sync-status` | Removed. |
| `init`, `workflow discover`, `users find`, `doctor` | Section 11. |

Hidden aliases are dispatched but not listed in help.

## 11. Setup, discovery and health

- **`init`** writes project id, type ids (`types.focus`, `types.work`,
  `types.task`, `types.decision` when a type named Decision exists,
  `types.step`), the code-host provider, host and project from the remote, and
  `dating.mode` from the board type.
- **`workflow discover`** records status ids with category and proposed stage,
  action target ids, each closing transition's screen fields, the resolution
  list, and the Flagged, Start date, Sprint and reviewer field ids found by
  field schema rather than English name.
- **`doctor`** checks: credentials and site; project and type ids; statuses
  and actions resolve; permissions `BROWSE_PROJECTS`, `CREATE_ISSUES`,
  `EDIT_ISSUES`, `TRANSITION_ISSUES`, `ADD_COMMENTS`, `EDIT_OWN_COMMENTS`,
  `ASSIGN_ISSUES`, `LINK_ISSUES`, and `MODIFY_REPORTER` (warn only); link type
  and direction; code-host CLI present and authenticated for the host; each
  configured project readable; the caller's login maps to a person; whether
  the development panel has data (probe below); GitLab Jira integration
  settings when readable.
- **Auth portability.** `baseUrl` (config or credentials) replaces
  `https://<site>` as the request base, for scoped API tokens and service
  accounts that must call `https://api.atlassian.com/ex/jira/<cloudId>`.
- **Required fields on create.** Create metadata is cached per type for 24
  hours. `add` refuses, naming each field, when the type requires a field jac
  does not set and no `--field` or `createDefaults.<typeId>.<fieldId>` supplies
  it.

## 12. Hooks and the skill

- **SessionStart** runs on `startup|resume|clear`. One short block: counts from
  `next --json`, a pointer to `open-loops`, and "your open change requests:
  re-read the task".
- **Stop** reminds, once per branch per day: a change request for this branch
  that is not on the board (with the `jac link` command), to re-read the task
  and pick a lane before a change request is opened, marked ready or merged,
  and that `done` on a finished Verify step hands it back.
- Both are bounded at 4 seconds, silent on any error, and detect change
  requests by key, never by text.
- **Stale-copy guard.** `.jira-agent.json` may set `tool.minVersion`. A jac
  older than that refuses writes (override `--allow-stale`) and warns on reads.
  The team raises the pin in the shared config when a release matters.
- **Skill text** gains the team rules, in tracker-neutral words:
  - Simple -> fix it. Ours but bigger -> a `work` item, never handed off as
    someone else's.
  - A question for a person is an assigned `need`, never a comment on our own
    item. Check `open-loops` first.
  - Small calls go in the change request description under `Placeholders:`.
  - Handoffs to product or design are written in plain flow terms.
  - Re-read the task when a change request is opened, marked ready or merged.
  - Check who owns a branch before fixing on it.
  - "Waiting on X" is only true while X's item or step is open.
  - An answered review is closed in the same session, after any follow-up item
    is created and seen in `next`.
  - What is opening comes before polish.
  - Follow-ups on active work are dated now.
- `done` and `decide` print the comments made by others since the caller's
  last read, as `link` already does.

## 13. Fixes carried in

- `boundedBy` no longer un-references its timer (the hook timeout test cancels
  the rest of its file today).
- Every `gh`, `glab` and `git` call has a timeout (15 seconds; hooks stay at 4).
- The re-read cutoff is the later of the caller's last comment and the recorded
  `Task read through:` time.
- A 503 is retried only for idempotent requests (GET, PUT, DELETE and the
  read-only search POSTs); a 429 is always retried.
- Create metadata is cached instead of fetched on every `add`.
- The Stop hook resolves the project from the current repository's remote
  instead of always using the configured default.

## 14. Notification budget

Every Jira comment notifies watchers, the assignee and the reporter. jac
comments only for: a code-review handoff, `--notify`, a flag reason, a recorded
review outcome, a decision's answer, a closing note, an Unblocked ping, and the
per-person Updates note (edited in place). It never comments to record a link.

## 15. Unverified against a live site

The tool has only run against the in-memory fake. Each item below is an
assumption the design isolates so a wrong guess is a config change or a
one-module fix.

| Assumption | Isolation |
|---|---|
| A repeated remote-link POST with the same `globalId` updates instead of duplicating | `jira.upsertRemoteLink` lists first and updates by id when one exists; it does not rely on the upsert. |
| Jira's `development[pullrequests]` JQL fields cover GitHub and GitLab data on Cloud | Used only by `doctor`'s probe. `codeHost.devPanel` is an explicit config value; the probe proposes it, a person confirms. |
| REST returns status, type and field names untranslated on non-English sites | Nothing matches on names; ids only. Fields are found by schema type. |
| Team-managed projects allow one sub-task type and let admins add a Decision type | `types.step` and `types.decision` are discovered per project; the label fallback needs no admin. |
| Jira blocks closing a parent with open sub-tasks (company-managed condition) | Not relied on; jac's own open-step guard enforces it. |
| The search `comment` field returns enough comments to avoid per-issue reads | Not used; comments are read per issue with a concurrency cap. |
| Sprint is a custom field with schema `com.pyxis.greenhopper.jira:gh-sprint` returning `{ id, name, state, endDate }` | `fields.sprint` is configurable; when unset or unreadable, sprint mode degrades to "no lateness" with a doctor warning. |
| The Agile board API reports `scrum` or `kanban` for the project's board | Only `init` uses it; `dating.mode` is a plain config value. |
| Scoped tokens work with Basic auth at the `api.atlassian.com/ex/jira/<cloudId>` base | `baseUrl` is configuration; `doctor` reports the 401 with that hint. |
| The resolution field appears in `expand=transitions.fields` when the screen has it | When Jira rejects a close for a missing resolution, the refusal message names `resolutions.done` and the transition. |
| `glab api` output and `glab auth status` exit codes behave as documented | All GitLab parsing is in `lib/codehost/gitlab.js`, tested against recorded output; recordings must come from real runs before the adapter is called verified. |
| `gh` JSON fields `reviewDecision`, `mergeStateStatus`, `statusCheckRollup`, `autoMergeRequest` have the documented shapes | Same, in `lib/codehost/github.js`. |
| GitLab links by an uppercase key in branch and title; GitHub's app is case-insensitive | `link` requires the uppercase key in the title on both providers. |
| `GET /projects/:id/integrations/jira` is readable with the user's token | `doctor` treats a failure as "could not read" and prints a note. |
| GitLab reviewer states and the approvals payload on each tier | Mapped in one function with an `unknown`/null fallback; tier caveats are printed with the line. |

`doctor` already runs read-only against the live site; it gains an
"Assumptions" section that runs the probes above that can be checked without
writing and prints which held. The README lists the same table.

## 16. Testing

- Command and hook tests use one fake code host over normalized
  `ChangeRequest` fixtures; they know nothing about `gh` or `glab` arguments.
- Each adapter has contract tests that replay raw CLI output through a fake
  `exec` and assert the exact argument list and the normalized result.
- A shared conformance suite runs against the fake and both adapters so the
  fake cannot drift from them.
- The fake Jira gains remote links, versions, the sprint field, the board
  endpoint, transition screens with required fields, validator refusals and
  `required` create metadata.
- Raw adapter fixtures are marked `"recorded": false` until replaced by output
  captured from a real run.
