---
status: superseded
superseded_by: docs/superpowers/specs/2026-12-01-jira-native-reshape-design.md
created: 2026-11-23
implemented_by: feat/initial-build
---

# jira-agent-collaboration — design

> **Superseded on 2026-12-01** by [the Jira-native reshape](../specs/2026-12-01-jira-native-reshape-design.md). This describes the first build (sub-task items, summary prefixes, description metadata, GitHub only) and is kept as a record.

## Intent

A small, generic toolkit that lets a team of people, each driving AI coding
agents, coordinate work through **Jira Cloud** the way a well-run team would:
every ask has an owner and a date, decisions are recorded by people, PR reviews
are tracked items, and nobody has to remember to "go check the board". It
borrows the proven rules of an existing board tool built on another work
tracker (a CLI plus a Claude Code skill) and re-expresses them in Jira's model and
conventions.

It is company-neutral: no names, projects, dates or repo paths are baked in.
Everything specific lives in a per-repo config file plus per-user credentials.
It will be adopted first at a company on Jira Cloud (atlassian.net) where the
author has an API token.

## Goals

- One read command (`next --for <person>`) that tells a person or their agent
  what to do now, across every initiative the team runs in parallel.
- Guarded, dry-runnable writes that put items in the right place with the right
  shape, so agents can't sprawl the board.
- PR handoffs as owned items that keep the work with its author.
- A Claude Code plugin (skill + hooks) so any agent session in a configured repo
  knows the rules without being told.
- Works against whatever workflow the Jira project actually has (discovered, not
  assumed).

## Non-goals

- Jira Data Center / Server, ACLI as a backend (the transport layer leaves room
  for either later, nothing more).
- Jira Automation rules, Confluence, sprints, story points, velocity.
- Migrating data from another tracker.
- A UI. The Jira board is the UI.

## Anti-goals (failure even if it "works")

- Creating a new issue for every handoff (Jira teams read that as noise).
- Logic hidden where agents can't see or test it (e.g. Jira Automation).
- Any write that can't be previewed with `--dry-run`.
- Secrets in the repo or in output.
- Anything company- or person-specific in the code.

## Constraints

- Jira Cloud REST API v3; rich text is ADF (Atlassian Document Format).
- Auth: Basic `email:api_token`. Credentials from env (`JIRA_SITE`,
  `JIRA_EMAIL`, `JIRA_API_TOKEN`) or `~/.config/jira-agent/credentials.json`
  (mode 0600; the tool warns if it is group/world readable). Never printed.
- Node ≥ 20, **zero runtime dependencies** (global `fetch`), tests with
  `node --test`.
- GitHub access is optional and goes through the `gh` CLI if present.
- A private repository.

## Approaches considered

1. **Direct REST with an API token (chosen).** Full API coverage (changelog,
   transitions, links, due dates, comment edits), no extra binary, easy to fake
   in tests. Needs a token, which the author has.
2. **ACLI as the backend.** Works where tokens are blocked (browser login), but
   lacks change history, a due-date flag and a raw passthrough, and its JSON
   shapes are undocumented. Dropped once a token was confirmed; the transport
   interface keeps it possible.
3. **Lift ACLI's stored OAuth token.** Undocumented storage, scoped to ACLI's
   app, needs ACLI's secret to refresh, and can sidestep an admin's token
   policy. Rejected.

Board shape: the team board was chosen over "the whole effort lives inside one
Epic". Handoffs: **review sub-tasks** were chosen over passing the work item to
the reviewer, because the author must keep the item and see it through.

## The model

### Hierarchy (configurable issue type names)

| Concept | Jira | Config key |
| --- | --- | --- |
| Team board | one Jira project with its own board | `project` |
| Initiative (a few in parallel) | **Epic** | `hierarchy.initiative` (default `Epic`) |
| Focus | Story / Task under the Epic | `hierarchy.focus` (default `["Story","Task"]`) |
| Item | **Sub-task** of a focus | `hierarchy.item` (default `Subtask`) |

Sub-tasks cannot have children, so "keep items flat" is enforced by Jira.
A single-initiative setup is just a config with one initiative.

Initiatives are listed in config:

```json
"initiatives": {
  "checkout": { "epic": "TEAM-12", "branches": ["feat/checkout*"] }
}
```

`add`, `link-pr` and the hooks infer the initiative from the current git branch;
`--initiative` overrides. Commands that take a focus accept a key (`TEAM-140`)
or a fuzzy summary match within the initiative(s).

### Item kinds (summary prefix + a label)

| Prefix | Label | Use |
| --- | --- | --- |
| `Decide: ` | `kind-decide` | key product decision; due = decide-by; `With:` people |
| `Work through: ` | `kind-work-through` | a topic to talk through; same dating as Decide |
| `Waiting on: ` | `kind-waiting-on` | external dependency |
| `Need: ` | `kind-need` | a bounded ask of one person, assigned to them |
| `Dev: ` | `kind-dev` | PR-sized build item; assignee = owner; unassigned = available |
| `Review: ` | `kind-review` | a review/UX check/verify of a PR, assigned to the reviewer |
| `Deploy: ` | `kind-deploy` | a deployment step |

The label prefix is configurable (`labels.kindPrefix`, default `kind-`). Parsing
trusts the summary prefix first, the label second.

Description layout (ADF, written by the tool): first lines are metadata lines
the tool parses back — `With: a, b` (decisions), `Waiting on PR: <link>` (zero
or more), `Asked by <Name>, <date>.` (Need/Review) — then a two-line summary
(what it is, what is needed), then free text.

### Stages = workflow statuses (discovered)

`jac workflow discover` reads the project's statuses per issue type
(`GET /rest/api/3/project/{key}/statuses`) and sample transitions, then writes
a mapping into config that a person edits:

```json
"stages": {
  "backlog":    ["To Do", "Backlog"],
  "developing": ["In Progress"],
  "in-review":  ["In Review"],
  "testing":    ["Testing"],
  "done":       ["Done"]
},
"actions": {
  "start":           "In Progress",
  "submit-review":   "In Review",
  "request-changes": "In Progress",
  "approve":         "Approve",
  "close":           "Done"
}
```

**Per issue type (builder's call):** Epics, Stories/Tasks and Sub-tasks often run
on different workflows, so `actions` is keyed by level — `actions.item` (Dev and
Review sub-tasks) and `actions.focus` (sync-status) — each with the action names
above; `stages` stays one map from status name to stage (status names are global
in a site). `workflow discover` proposes both from what each issue type allows.

**Pre-flight (builder's call):** a multi-write command (`link-pr --hand-to`,
`done` on a Review) resolves every transition it will need *before* its first
write; if one is unavailable from the current status it prints why and writes
nothing. Remaining partial failures (network mid-sequence) print exactly what was
written and the command to finish.

**Unprefixed issues (builder's call):** the project may be shared with people not
using the tool. Sub-tasks without a known prefix/label are kind `other`: shown in
`focus` and counted by `next` if assigned, ignored by kind-specific logic and by
`sync-status`. Stories/Tasks outside every configured Epic are ignored, except a
`drift` line in team mode.

**Project type:** works for company- and team-managed projects; type names
(`Subtask` vs `Sub-task`), the start-date field and whether `duedate` is on the
sub-task screen are config/discovery outputs, not assumptions. If `duedate` is
not settable, `add` falls back to a `Due:` metadata line and warns once.

`actions` values are **transition names** (or target status names); at run time
the tool reads `GET /issue/{key}/transitions` and picks the transition whose
name matches, else whose target status matches. If none is available from the
current status it says so and changes nothing. Empty stages are fine (a
work-oriented board may only have backlog / developing / in-review / done).

### People

```json
"people": {
  "alex": { "accountId": "…", "name": "Alex Doe", "github": "alexd" }
}
```

`me` resolves via `GET /myself`. `jac users find <query>` prints accountIds to
fill config.

### Proposals and ideas: tabled

The target board is work-oriented, not a planning/prioritization board, so
there is no intake flow (no propose/accept/decline, no Proposed stage, no
purview routing). If a planning surface turns up later, the leading candidate is
a standing "Proposals & ideas" task with one sub-task per proposal (accept /
merge / decline / park as idea); it was discussed and deferred, not rejected.

## Rules the tool enforces (refusals, with an override flag)

1. **People own the top level.** Epics and focuses are created and edited by
   people in Jira. Agents work at the item level: they don't create Epics or
   focuses or edit their summary/description/fields (commenting, `note` and
   `sync-status` transitions are allowed). Override `--allow-top-level`, for
   when a person explicitly asks.
2. **Don't rewrite other people's items.** Summary/description edits on an item
   whose assignee and reporter are both someone else are refused; commenting,
   assigning and transitioning are allowed. Override `--allow-others-item`.
3. **A Dev item can't close while a linked Review is open** (`--force` overrides).
4. **Decisions are human:** `decide` requires `--by <person>`.

## Norms the tool nudges (one stderr line, never a refusal)

Thresholds in `config.nudges`: long comment (>700 chars) / description
(>1500); same text posted on another issue within 30 minutes (hash cache in the
OS temp dir); a Need whose name reads like a handover (Deliver/Implement/Build/
Own/Finish/Ship); a Decide without `--with`; a Decide/Need that reads like a
small call (`?` or " or "); a follow-up on a focus in motion dated more than 5
working days out.

## Dating (`add`)

Working days skip weekends and `config.holidays`. A focus is **in motion** when
its status maps to `developing`, `in-review` or `testing`, or someone holds an
open assigned Dev item on it.

| `--due` | Need / Dev / Review / Waiting on | Decide / Work through | Deploy |
| --- | --- | --- | --- |
| `YYYY-MM-DD` | that date | that date; start = 3 working days before (not before today) | that date |
| `soon` | next working day after today | start today, decide-by 2 working days out | next working day |
| `next-decide-by` | next batched decide-by weekday (`config.decideByWeekdays`, default Tue/Thu) | same, start 3 working days before | same |
| omitted, in motion | `soon` | `soon` | focus due date |
| omitted, not in motion | `soon` | `next-decide-by` | focus due date |

Due goes in `duedate`. Start goes in `config.fields.startDate` if set (e.g.
`customfield_10015`); otherwise an `Opens: <date>` metadata line. `add` prints
the date chosen and why.

## Pull request flow

PRs link to issues by key in branch/title (the GitHub for Jira app shows them on
the issue; the tool doesn't depend on it). The tool reads PRs with `gh` for the
repos in `config.github.repos`.

**Handoff — `link-pr <focus> --pr <n> --item <dev-key> --hand-to <p> [--for review|ux-check|verify|merge] [--env X]`:**

1. Comment on the Dev item and the focus: `PR #n (link): <title> — handed to <P> for a <purpose>.`
2. Transition the Dev item with `actions.submit-review`. It **stays assigned to
   its owner**.
3. Create (or reuse, if an open one for that PR+person exists — then comment
   "Asked again") a sibling sub-task under the same focus:
   `Review: <purpose> PR #n — <title>`, assigned to the reviewer, due `soon`,
   description: `Asked by <owner>, <date>.` / `PR: <link>` / `Needed: …` /
   `Work item: <dev-key>`; issue link (type `config.links.review`, default
   `Relates`) to the Dev item; add the owner as a watcher.

Other forms: `--self-review --note` (comment only, owner merges and closes),
`--reviewed pr-review|superpowers --note` (records which review ran), plain
`link-pr` (link comment only). Every form prints the **re-read**: comments by
others on the item and focus since the caller's last comment, so the PR is
checked against the latest asks.

**Handback — `done <review-key> --note "…" [--approved | --changes]`:**

One of `--approved` / `--changes` is required on a Review item.

- `--approved`: transition review with `actions.approve` (fallback `close`);
  comment on the Dev item `Approved by <P>: <note> — merge when checks are green.`
- `--changes`: close the review item; transition the Dev item with
  `actions.request-changes`; comment `Changes requested by <P>: <note>`.
- The owner is the Dev item's assignee (fallback: the `Asked by` line). The
  owner already watches the Dev item, so Jira notifies them; no new item.
- If the PR is already merged/closed, nothing is transitioned on the Dev item;
  the review just closes with the note.

**Merge:** the owner runs `done <dev-key> --note "merged #n"` → `actions.close`.
Refused while a linked Review is open (rule 3).

`block <key> --on <key,…>` creates "Blocks" links; `--on-pr <n>` adds a
`Waiting on PR:` line; `next`/`focus` show ⛔ while the line is there.

### Dependencies (a must-have)

Jira stores "Blocks" links but does little with them: they show in the issue's
linked-work section, in JQL, and as Timeline arrows between Epics/children; a
board card shows nothing and nobody is told when a blocker finishes. The tool
supplies what other trackers do natively:

- `block <key> --on <key,…>` creates "Blocks" links (any two issues, across
  focuses and initiatives); `unblock <key> --from <key>` removes one.
- **Flag on the board:** when an item gains its first open blocker, set the
  project's Flagged field (discovered via editmeta; `config.fields.flagged`);
  clear it when the last blocker closes. Skipped with a one-time note if the
  field is absent. The tool only clears flags it set (it records that in a
  `Flagged by jac: blocked by …` comment) so a person's manual flag survives.
- **Unblocked ping:** `done`/`decide` on an item that blocks others comments on
  each blocked item, @mentioning its assignee: `Unblocked: <key> (<summary>) is
  done.` — Jira notifies them.
- **Digests:** `next`/`focus` show `⛔ <key> <status>, <assignee>` per open
  blocker, and `next` lists "you are blocking" (open items of yours that block
  someone else's open item).
- **drift:** flagged-by-jac items with no open blocker; blocked items due before
  their blocker's due date; open items whose every blocker is done but that were
  never pinged (e.g. blocker closed in the Jira UI) — `drift --fix` sends the
  pings and clears flags.
- Closing in the Jira UI bypasses the ping; `drift` catches it, and the
  SessionStart hook's `next` read surfaces newly unblocked items.

`sync-prs [--dry-run]` files missing Review items for open PRs with requested
reviewers whose title/branch names an issue key in the project. Placement
(builder's call): a key that is a Dev item → the Review goes under its focus and
links to it; a key that is a focus → under that focus, linked to nothing; any
other key or none → skipped and reported. The owner (`Asked by`) is the PR
author's person (`people.*.github`), never the person running the sync; a PR
author not in config is skipped and reported.

## Commands

| Command | Notes |
| --- | --- |
| `init` | write `.jira-agent.json` skeleton in the repo; checks credentials with `/myself` |
| `workflow discover` | statuses + transitions → proposed `stages`/`actions` (prints; `--write` updates config) |
| `users find <q>` | accountId lookup |
| `next [--for p] [--with a,b] [--days 7] [--json]` | assigned to you (overdue first, ⛔ blockers, linked open reviews on your Dev items); decisions open now / due; unassigned Dev ready to pick up; what you wait on; PRs waiting on you (gh); focuses in motion; grouped by initiative |
| `open-loops [--for p] [--days 7]` | comments by others since your last word on your assigned / reported / watched open items |
| `focus <focus>` / `focuses [--initiative x]` | one focus with items by kind, links, last 5 comments / one line per focus |
| `add <focus> --kind … --name "…" [--due …] [--assignee p] [--with a,b] [--notes "…"]` | creates a prefixed, labeled, dated sub-task |
| `done <key> --note "…"` | close Need/Dev/Deploy/Waiting on; Review handback (above) |
| `decide <key> --by p --answer "…"` | Decide/Work through only; comment + close; prints who in `With:` is not on record |
| `assign <key> --to p\|me\|none`, `comment <key> --text "…"` | |
| `link-pr …`, `block …`, `sync-prs` | above |
| `attach <key> <file> --summary "…"` | upload + short comment |
| `note <focus> --text "…"` | appends a dated line to the caller's own `Updates (<Name>)` comment on the focus (edited in place; Jira only lets authors edit their comments, so each person has one); `focus` shows all Updates comments merged by date |
| `drift [--json]` | overdue, undated, decided-but-open, Decide without With, far-out follow-ups, open PRs not linked to any item, focuses in developing with no open PR, items outside any initiative, column mismatches |
| `sync-status [--dry-run]` | derives each focus's stage from its items (assigned open Dev or open PR → developing; all Dev done + open Review/test items → testing; else leave) and transitions it |

Every write accepts `--dry-run` (prints method, path, body; sends nothing;
reads still run). Global: `--json` on reads, `--fresh` bypasses the 5-minute
snapshot cache (OS temp dir, keyed by site+project; any write clears it).

## Jira API facts (verified against the docs, 2026-11-23)

Source of truth: [`docs/jira-api-notes.md`](../../jira-api-notes.md), compiled
from Atlassian's REST v3 reference and OpenAPI spec with citations. The design
depends on these points; the builder reads that file before writing the REST
transport and the fake.

- **Search is `POST /rest/api/3/search/jql`** (the old `/search` is being
  removed): `nextPageToken` pagination, no `total`, returns only `id` unless
  `fields` is given, rejects unbounded JQL. Every query the tool emits is
  bounded (project + parent/assignee/etc.).
- **JQL relative dates are quoted** (`updated >= "-7d"`). Issue types are
  selected by name with `type in (...)` (the Type field's documented name),
  using the configured type names; neither `subTaskIssueTypes()` (renamed in
  the docs) nor `hierarchyLevel` (no JQL reference lists it) is used.
- **Create with ids, not names.** `workflow discover`/`init` resolve project id
  and issue type ids (`GET /project/{key}`, per-project createmeta
  `/issue/createmeta/{project}/issuetypes/{id}`) into config; createmeta also
  tells us whether `duedate`/start date are settable on Sub-task.
- **Watchers:** `POST /issue/{key}/watchers` body is a raw JSON string
  accountId; DELETE takes `?accountId=`.
- **Issue links:** `POST /issueLink` returns 201 with an empty body. Direction is
  derived at run time from `GET /issueLinkType` (inward/outward phrases) rather
  than assumed; `doctor` prints the resolved direction for "Blocks" so it is
  checked on the real site once.
- **Resolutions:** `GET /resolution/search` (old endpoint deprecated).
- **Comment edits** need "Edit own/all comments" and fail with **400**, not 403;
  `note` reports that plainly.
- **User search** returns an empty list (not an error) without "Browse users";
  `users find` says so when empty.
- **Rate limits:** retry on 429 honoring `Retry-After` (bounded attempts,
  print `RateLimit-Reason`); writes run sequentially.
- **Sub-task ↔ standard issue conversion is not supported** in a documented way;
  the tool never needs it.

## Text and links

`lib/adf.js` converts a small Markdown subset (paragraphs, `[text](url)`,
bullet lists, `@alias` mentions → ADF mention nodes with accountId) to ADF, and
ADF back to plain text for reading and parsing. Bare `PR #n` in text is
auto-linked using `config.github.defaultRepo`; issue keys are left as text
(Jira smart-links them).

## Packaging

```
.claude-plugin/plugin.json        # Claude Code plugin manifest
skills/jira-board/SKILL.md        # the rules + daily commands (short)
skills/jira-board/REFERENCE.md    # every command, examples
hooks/hooks.json, session-start.js, stop.js
bin/jac.js                        # CLI entry
lib/                              # config, credentials, transport/{rest,fake}, adf,
                                  # model (kinds, metadata lines), dating, nudges,
                                  # github, snapshot, commands/*
config.example.json
tests/
README.md                         # install, setup (token, init, discover), concepts
```

Install: clone, `node bin/jac.js init` in the target repo, or add as a Claude
Code plugin (`/plugin install` from the local path / marketplace). The
SessionStart hook prints one line (`3 items on you, 1 review waiting`) when the
cwd has `.jira-agent.json` and credentials exist; silent otherwise.
`JAC_QUIET=1` silences. The Stop hook is advisory: if the session's branch maps
to an initiative and a PR was opened without `link-pr`, it reminds once.

## Testing

- Pure units: dating, kinds/metadata parsing, ADF round-trip, nudges, stage
  derivation, transition selection.
- Commands against `transport/fake.js`: an in-memory Jira implementing just the
  endpoints the REST transport uses (search via a tiny JQL subset the tool
  emits, issue CRUD, transitions, comments, links, watchers, myself, project
  statuses), seeded from fixtures shaped like real v3 responses.
- `gh` is injected so PR logic is testable without network.
- A manual `jac doctor` smoke check against the real site (read-only: myself,
  project, statuses, one search).
- **No live site during the build (builder's call):** everything is built and
  tested offline against the fake. The first live run is the user's: `doctor`,
  then `workflow discover`, then writes with `--dry-run` before real ones.

## Left to the builder

File/module split inside `lib/`, exact JQL strings, output formatting details,
fixture contents, the precise fuzzy-match algorithm, how the fake parses JQL
(only the shapes the tool emits).

## As built

Shipped as `feat/initial-build`. Durable knowledge now lives in `README.md` and
`skills/jira-board/`; this section records where the build differs from the
design above.

- `plugin.json` has no `hooks` field. Installed plugins auto-load
  `hooks/hooks.json`, and naming the standard path reportedly loads it twice.
  Verify on a real install (README, "Verify on your site").
- SessionStart runs on `startup` only. The Stop hook prints its reminder as
  `{"systemMessage": "…"}`, which Claude Code shows to the user (plain Stop-hook
  stdout is shown to no one). It settles an unmapped branch from the local
  config with no request, and a branch with no open PR or with every PR on the
  board sets a 30-minute "checked" marker. Its once-a-day and recently-checked
  markers live in the OS temp dir.
- `npm test` is `node --test` (auto-discovery); the `node --test tests/` form
  fails on Node 24.
- Epic children (and drift's focuses outside any initiative) are fetched with
  `type in (<configured focus types>)`. `hierarchyLevel` was dropped: no JQL
  reference lists it, and every command depends on this query, so `doctor`
  reports a rejected epic-children query as a failure. `issueLinkType` JQL
  acceptance is unverified; `doctor` runs one bounded query and reports ok or
  warn.
- Rewrites never round-trip text. `block --on-pr` reads the description's raw
  ADF and inserts one `Waiting on PR:` paragraph after the leading metadata
  paragraphs, sending every other node back untouched (media, tables, smart
  links, formatting). `note` appends a list item to the Updates comment's own
  ADF. `adfToText` renders smart links (`inlineCard`, `blockCard`,
  `embedCard`) as their URL, so a `Waiting on PR:` link pasted in the Jira
  editor parses.
- `block` leaves an existing flag alone (no `setFlag`, no jac marker), so a
  person's manual flag is never taken over and later cleared.
- `next` and `focus` show `⛔ PR #n` per `Waiting on PR:` line; `next` lists
  such items under Waiting on. jac does not check whether the PR merged: the
  wait shows until someone removes the line. `focus` shows one ⛔ per open
  blocker; both judge blockers by the snapshot (`deps.openBlockers`).
- Watchers are best-effort (`lib/watchers.js`): a permission refusal (400,
  401, 403) on adding or listing watchers warns and the command goes on, since
  adding others needs "Manage watcher list". `doctor` checks
  `MANAGE_WATCHERS`, `VIEW_VOTERS_AND_WATCHERS`, `LINK_ISSUES` and
  `TRANSITION_ISSUES` through `/mypermissions` and warns on each missing one.
- `add` and `done` use the PR flow's partial-progress report: a failure after
  the first write prints `written: …` and `to finish: …` (and `add` drops the
  snapshot cache right after the create), so nobody re-runs into a duplicate.
- `done <review>` on a Review with no Dev item (sync-prs places one under the
  focus when the PR names only the focus key) comments the verdict on the
  focus, @mentioning the `Asked by` person when configured, then closes the
  Review. Once the PR is merged or closed, neither verdict flag is needed.
- `drift`'s never-pinged check compares a ping with when the blocker closed
  (`statuscategorychangedate`, in the snapshot fields as `statusChangedAt`),
  not its `updated`.
- An item's `due` is its duedate field, else its description's `Due:` line.
- `<command> --help` prints the command's usage from `lib/cli/help.js` and
  returns before any context is built: no config, credentials or network.
- When `.jira-agent.json` names a `site` whose host differs from the
  credentials' site, every command (and `doctor`) refuses before any request.
- The snapshot cache file is written 0600 and stores a hash of the config; a
  config edit makes it stale.
- Added JQL helpers and `gh` wrappers the spec implied: `focusesOutside`
  (drift, items outside any initiative), `withLinkType` (doctor link
  direction), `github.listRecentPrs` and `github.prsForBranch`.
- Jira timestamps (`...+0000`) are normalized by `parseJiraTime`; created,
  updated and comment times go through it.
- Link direction is detected in the API layer (`jira.linkIssues`), not by
  `doctor`: after the POST it reads the link back, deletes and recreates a
  reversed one, and warns once to set the new `links.swapDirection` key, which
  skips that round trip. `doctor` only prints the blocker side of an existing
  Blocks link. The first `block` or `link-pr --hand-to` surfaces the warning.
- `.claude-plugin/marketplace.json` added so the clone can be installed as a
  one-plugin marketplace.
- An empty Markdown description is omitted from create and edit calls rather
  than sent as empty ADF (acceptance unverified).
- `Waiting on PR:` lines render as `text (url)`, `PR #12 (url)` or a bare URL
  (smart link) after ADF to text; the parser accepts all three and
  `owner/repo#n`.
- The snapshot makes a third search (epics by key) to fill each initiative's
  Epic; one extra request per snapshot.
- `resolveFocus` prefers an exact case-insensitive summary match over
  substring matches.
- `next --with a,b` treats the assignee as in the room (`With:` plus assignee).
  A Decide with no `Opens:` counts as open now. `next --for X` narrows "due to
  be decided" to decisions with X in `With:` or assigned to X; the team view
  shows all. `next --days` is accepted and reserved.
- `actions` is keyed by level (`actions.item`, `actions.focus`), as the
  per-issue-type note above says.
- `drift` and `sync-status` were built in a parallel change; their behavior is
  as in the Commands and Dependencies sections.
