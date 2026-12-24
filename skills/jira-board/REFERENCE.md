# jac reference

Every command, its flags, the config keys, the hooks and troubleshooting. The
short rules are in `SKILL.md`; setup, code hosts and the list of assumptions
not yet checked on a live site are in the `README.md`.

## Conventions

- **Global flags:** `--json` (reads), `--fresh` (skip the board cache),
  `--dry-run` (writes: print each request's method, path and body and send
  nothing; reads still run; the command's own summary still prints in the
  past tense, so a dry run that held back a write ends with the line
  `dry run: nothing was written`, on stderr under `--json`), `--allow-stale` (write with a jac older than
  `tool.minVersion`), `--allow-outside` (write to an issue outside this
  board's scope, below). Any real write clears the board cache.
- **Scope:** `start`, `assign`, `comment`, `attach`, `release`, `done`, `decide`,
  `block`, `unblock` and `link` write only to an issue in scope: a configured
  Epic, an item under one or a sub-task of such an item; an issue of
  `project.key` carrying `scope.label` (when set); or a sub-task whose parent is
  either. Anything else, including any issue of another project, is refused
  (exit 3, override `--allow-outside`) before any write, under `--dry-run`
  too; `release` checks every key first, before the Epic and step rules. A
  second issue a command writes to is checked too (`done` on a Verify step
  checks the item it hands back to). A sub-task whose parent cannot be read is
  outside. An item under a configured Epic is in scope whatever its key's
  project. `done`, `decide`, `block`, `unblock` and `link` read the board fresh;
  the others may judge from the board cache (`cacheMinutes`, `--fresh` to
  skip it). `add` and `note` take their focus
  from the board only. Use `--allow-outside` only when the person asked you to
  change that specific issue. The `--allow-top-level` guard is separate.
- `jac <command> --help` prints that command's usage and runs nothing (no
  config, credentials or network).
- **Exit codes:** 0 done (including "already closed" and "nothing to do"); 1 an
  error (a usage error such as a missing argument or flag, a bad config, a
  Jira or code-host failure, a command that stopped partway, `doctor` with a
  `fail` line, `sync-reviews --apply` that could not move an item); 2 only an
  unknown or removed command (a removed one prints what replaced it); 3
  refused by a rule, printed as `refused: …`: a jac older than
  `tool.minVersion` (override `--allow-stale`), `init` over an existing config
  (no override), open steps on `done` (`--force`), `block`/`unblock` on an Epic
  (`--allow-top-level`), an issue outside this board's scope
  (`--allow-outside`).
- **Stopped partway:** a command with several writes that fails after the first
  (a network error, a screen that wants a field) prints `written: …` and a
  `to finish: …` line per step left, then exits 1. Most commands' `to finish:`
  line is the same command again, which skips what is already done. Never
  re-run an `add`: it would create the issue twice.
- **Refusals before writes:** every check that can fail (transitions, create
  and edit screens, permissions, the key in a title) runs before the first
  write, so a refusal leaves Jira untouched and says "nothing was written".
- **Site check:** every command refuses to run when `site` in
  `.jira-agent.json` and the credentials' site are different hosts.
- **Arguments:** a focus is an Epic key (`TEAM-12`) or part of its summary,
  within the branch's initiative (`--initiative <name>` overrides). A person is
  an alias from `people`, a full name, an accountId, or `me`. A change-request
  ref is a number (`41`, `#41`, `!12`) in the current project, a
  project-qualified ref (`example/app#41`, `group/sub/app!12`) or a URL.
- **Names in text:** jac writes `PR #41` (GitHub) or `MR !12` (GitLab) for the
  default project and `PR other/lib#41` for any other, so two numbers never
  read the same. In every comment and description jac writes, a reference in
  the host's form (`PR #12`, `example/app#12`, `MR !12`, `!12`,
  `group/sub/app!12`) becomes a link to it; a bare `#12` never links, and with
  no provider configured nothing links.
- **Code host unavailable:** when the CLI is missing, logged out or hangs (each
  call has a 15-second timeout), read commands print the Jira data and one
  `pull requests unavailable: <reason>` (or `merge requests …`) line.

## Setup commands

### init
`jac init --project <KEY>` writes `.jira-agent.json` at the git repository root
and never overwrites one: when the file exists (even one created while `init`
ran) it refuses with exit 3. There is no `--force`. It
reads your account, the project and its boards, and writes only these keys:

- `site`, `project` (`key`, `id`);
- `types`: `focus` = the hierarchy level 1 type (Epic); `work` = the level 0
  types named Story, Task and Bug that exist, in that order (when none
  exists, every level 0 type except Decision); `task` = Task, else the first
  work type; `decision` = a level 0 type named Decision, else `null`; `step` =
  the sub-task type. Each is `{ id, name }`;
- `codeHost` from `git remote get-url origin`: `provider`, `host`,
  `projects: [<project>]` and `defaultProject`. An unknown host gets
  `provider: null` and two lines: set `codeHost.provider`, and set
  `codeHost.host` if the remote names an SSH alias;
- `dating.mode`: `sprint` when any of the project's boards is Scrum, else
  `dates`;
- `people`: you, as `{ accountId, name }`, plus `login` from the code host's
  `whoami` when its CLI answers (otherwise it says why none was written);
- `initiatives: {}`.

It never writes `baseUrl`. Then it prints the next steps: `workflow discover
--write`, add `initiatives`, `users find`, `doctor`. A failed read writes
nothing.

### workflow discover
`jac workflow discover [--write]` reads the project's statuses, resolutions,
link types, field catalog and the transitions of up to 100 open issues per
level, then prints a proposal as JSON with `// notes`:

- `actions.work.*` and `actions.step.*`: the target status id of each action
  (`start`, `submit-review`, `submit-verify`, `request-changes`, `close`). To
  choose them, discover gives every status a working stage from its category
  (`new` backlog, `indeterminate` developing, `done` done), or `in-review` /
  `verifying` for an in-progress status whose name suggests review or
  verification (printed `// guessed`). One status in the action's stage is
  proposed; with several, the one a sampled transition reaches from the right
  stage; otherwise `null` with the candidates listed. Each level's closing
  transition screen is printed (`// close work: "Done" (31) screen: resolution
  (required)`).
- `statuses`: every project status. Only action targets are written with their
  `stage`, plus `backlog` for the one work-level status (a status of a
  `types.work` workflow) in category `new` when there is exactly one
  (`// guessed: statuses.<id>.stage backlog`). Every other status is written
  `{ name, category }` and listed on an `// unmapped (no stage written): …`
  line; a name-based stage guess is printed only for a status that keeps its
  stage. With several work-level `new` statuses a line says none was mapped.
  Read commands place an unmapped status by its category, but `sync-reviews
  --apply` never moves an item out of one, and its hand-back check counts a
  move only from a status with an explicit `in-review` or `verifying` stage.
  Add `"stage"` by hand to opt a status in (README, "Statuses jac maps, and
  unmapped ones").
- `resolutions.done` and `resolutions.wontDo`, matched by the names Done and
  Won't Do and marked guessed, with every choice listed.
- `links.blocks`: `{ id, name }` of the Blocks link type.
- `links.split`: `{ id, name }` of the link type named exactly "Issue split"
  (Jira Cloud's own), or `null` with a note when the site has none; `split`
  then makes no link. `--write` fills it only when absent or `null`; `false`
  (never link) is kept. jac never creates a link type.
- `fields.flagged`, `fields.startDate`, `fields.sprint`: found by field schema
  (multi-checkbox, date picker, sprint). One candidate is proposed; several are
  listed as guessed and none is proposed. `fields.reviewer` is never proposed:
  the user-picker candidates are listed for you to choose.
- `verify.mode`: `status` only when a verifying stage exists and
  `fields.reviewer` is already set; otherwise `subtask`.

`--write` merges the proposal into the file: a value already set is never
overwritten, and a guess among several candidates is never written. The result
is checked to load before it is written. It prints `written`, `kept (already
set)` and `not written` lists.

### users find
`jac users find <query>` prints `accountId  name  email` for each match, for
`people.<alias>.accountId`. It works before `init`. An empty result can mean
the query is too narrow or that you lack "Browse users and groups".

### doctor
`jac doctor` is read-only: it never writes to Jira, the code host or the config
file. It prints one `ok`, `warn` or `fail` line per check and exits 1 only when
a line is `fail`. Run it after setup and after any config change. It reads
create and edit screens fresh every run and deletes the 24-hour create-screen
cache `add` and `link` use (so does `workflow discover`), so after an admin
fixes a screen, `doctor`, `add` and `link` all see the fix.

- **Config and credentials:** the config loads (a `baseUrl` key in it is a
  `fail` explaining where it goes); `JIRA_BASE_URL` set but ignored (a `warn`);
  the credentials source and file mode; the request base host (never the
  token); the credentials' site matches `site`; `/myself` (a 401 hints at
  scoped tokens and `JIRA_BASE_URL`).
- **Project and types:** the project and `project.id`; each type id exists at
  the right hierarchy level; each kind resolves to a type and each kind label
  is one word; what is in scope (the configured Epics, plus `scope.label` when
  set) and whether `drift` searches for unlisted Epics (`drift.unlistedEpics`),
  read from the config; each configured Epic exists and has the `types.focus`
  type.
- **Statuses and actions:** each configured status id exists (unmapped project
  statuses are listed with the stage they get from their category); each
  action's target is a project status, in the level's workflow, in the
  expected stage, and reachable from the stage the action starts from: `ok …
  reachable from <statuses>` when a sampled transition from such a status goes
  there; `warn … is reached only from <statuses>; expected from <stages>` when
  it was seen only from elsewhere; `warn … could not verify (no issue in
  <stages> to sample)` when no open issue sits in a starting stage. Required: `work.submit-review`, `work.request-changes`,
  `work.close`, `step.close`, plus `work.submit-verify` in status mode.
  `work.start` and `step.start` are optional: `jac start` uses them (and
  `done`/`decide` use `work.start` on a way round to the close); an unset one
  is `ok … not set (…; start fails until it is set)`. When the sampled
  transitions reach `work.close` only from review, one more `ok` line says so:
  `close work: Done (10103) is reached only from In Review; done on a need and
  decide go through actions.work.start and submit-review to close`. The line
  can be missing even on such a workflow: doctor samples one open issue per
  status, so it needs an open issue in a backlog or developing status, a
  sampled transition into the close status, and transitions that could be
  read; a close that a condition hides from you is not listed either.
- **Resolutions:** both ids exist. Every distinct transition seen into the close
  status is checked: when its screen asks for a resolution, it must offer
  `resolutions.done` and, for work items, `resolutions.wontDo` (each a `fail`
  otherwise); a screen with no resolution field is `ok … Jira sets it`.
- **Link type:** the Blocks id exists, and for an existing Blocks link (found
  with `issueLinkType = "<outward description>"`) which side Jira shows as the
  blocker. `links.split`, when set, must be a link type of the site (`fail`
  otherwise: `split` would be refused); unset is an `ok` line saying `split`
  makes no link.
- **Fields and screens:** field ids exist (unset `flagged` or `startDate`
  warns; unset sprint fails in sprint mode; unset reviewer fails in status
  mode); the start date on each item type's create screen; Flagged on each
  item type's edit screen; in subtask mode the Sub-task create screen against
  what `link` sends and its edit screen for the due date; in status mode the
  reviewer field on the submit-verify transition screen or the edit screen.
- **Permissions:** `BROWSE_PROJECTS`, `CREATE_ISSUES`, `EDIT_ISSUES`,
  `TRANSITION_ISSUES`, `ADD_COMMENTS`, `EDIT_OWN_COMMENTS`, `ASSIGN_ISSUES`,
  `LINK_ISSUES` fail when missing; `MODIFY_REPORTER`, `MANAGE_WATCHERS`,
  `VIEW_VOTERS_AND_WATCHERS` warn. Each line says what the missing permission
  costs.
- **Item search** under the configured Epics.
- **Code host** (runs even when Jira could not be reached): the provider (a
  `warn` with the SSH-alias fix when none); a `codeHost.host` you have not
  allowed (a `fail` naming the host, the remote's host and how to allow it;
  see Configuration); people without a `login`; the CLI
  is present and logged in; each project is readable; your code-host login
  maps to a person; on GitLab, the Jira integration (a `warn` when it
  transitions issues, or `could not tell whether issue transitions are on`
  when its answer has no transition setting) and whether approvals are
  required. What could not be
  checked is named on a `warn … not checked` line.

Then an `Assumptions` block with the probes it can run without writing: the
resolution on a close screen, the sprint field readable as sprint objects,
whether the development panel has data (`ok … set codeHost.devPanel true`),
the `jac.flag` issue property readable and `EDIT_ISSUES` granted (a `warn`
even on a healthy board: writing it was not verified, since doctor is
read-only), the
remote-link upsert (not relied on), and `tool.minVersion` against this jac (a
`fail` when this jac is older).

### agents-snippet
`jac agents-snippet` prints a short Markdown block to paste into a
repository's `AGENTS.md` or `CLAUDE.md`: the repository coordinates work on a
Jira board with jac, run `jac next` at the start of a session, this skill is
the command reference (do not copy it), put the item key in pull/merge request
titles, and a place-holder line for the team's own rules. It is static text:
it reads no config, sends no request and writes no file. `init` names it in its
next steps and never writes agent instructions itself.

## Read commands

### next
`jac next [--for <person|me>] [--with a,b] [--json]`: one person's view (the
caller's without `--for`; there is no team view). Sections, empty ones left
out, each issue listed once in this order of precedence:

- **Late:** their open items and steps past due, or past every sprint in sprint
  mode.
- **Waiting on you:** Verify steps, needs and decisions assigned to them; items
  in review or verifying whose reviewer field names them, when no open Verify
  step names someone (status mode); their items in a developing status, or
  still in review, that an open pull/merge request asks changes on (a
  reviewer's latest state is changes requested: the review came back to them,
  or a part handed over with `link --part` asks for changes while another
  request keeps the item in review), with
  `changes requested on PR #44 by <reviewer>` and, in `--json`,
  `changesRequested: [{ name, url, by }]`, a login not in `people` shown as
  `<login> (not in people)` (a blocked or flagged one stays in Waiting on
  others). Known gaps: Verify-step hand-backs are not listed here; on GitLab
  the start-of-session digest does not show hand-backs, and an owner who is not
  the merge request's author does not see one; open pull/merge requests requesting their
  review that name an open item on the board. A request counts only when the
  reviewers' states were read: on GitLab `next` reads them in detail, and one
  still unread is left out.
- **Yours:** their other open items and steps, those in an active sprint first.
- **Waiting on others:** their items in review or verifying, blocked by an open
  Blocks link, or flagged, with who or what they wait on. An item in review
  waits on its open Verify steps' assignees, else its reviewer field, else the
  requested reviewers of its pull/merge requests; reviewers whose state was not
  read are never named (the line says `review state unknown: <logins>`).
  Waiting is never late.
- **Ready to pick up (unassigned):** unassigned backlog work, not `later`, in an active
  sprint (sprint mode) or under an Epic that has started (dates mode). It is
  the same list whoever `--for` names.
- **Their open pull/merge requests**, one hint each (draft, conflict, failing
  checks, approved).

Their backlog items are counted in one line. Epics are not listed (jac never
moves an Epic; `drift` reports Epic state). `--with a,b` keeps only issues on
which every named person is the assignee, the reviewer, the reporter or a
watcher. The code-host login is `people.<alias>.login`, or `whoami` for the
caller. `--json` keys: `for`, `today`, `late`, `waitingOnYou`, `yours`,
`waitingOnOthers`, `ready`, `changeRequests`, `backlog`, `codeHostUnavailable`
(the reason, or null).

### open-loops
`jac open-loops [--for <person|me>] [--days 7] [--json]` lists comments by
others since the person's last comment, on the open board issues (Epics, items
and steps) they are assigned to, reported or watch. Where they never
commented, the last `--days` days. Oldest first, one line each: `TEAM-14
2026-11-21 10:00 UTC Sam Roe: <text>`, the text on one line and cut at 200
characters with `… (200 of 1,340 characters)` (see "How comment text is
shown" under `comments`); after the list, when anything was cut, one line:
`Cut short above. Read in full: jac comments TEAM-14; jac comments TEAM-15`.
`--json` gives each comment's full text, line breaks kept: an array of `key`,
`summary`, `kind`, `time`, `author`, `text`.

### comments
`jac comments <key> [--last <n>] [--json]`: an issue's comments in full,
oldest first: an Epic, an item, a step, or any other issue Jira lets you see
(scope guards writes, and this never writes, so it reads outside the
configured Epics too). It reads only the comments: no board, no code host.
The first line is `TEAM-14: 3 comments`, then per comment `2026-11-21 10:00
UTC Sam Roe: <first line>` with its later lines indented two spaces. No
length cap. `--last <n>` (a positive whole number) keeps the newest `n`,
the first line saying `TEAM-14: 12 comments, the newest 3 shown (9 earlier
left out; drop --last to see them)`. No comments: `TEAM-14 has no comments.`
An unknown key fails with Jira's message, exit 1. `--json` prints
`{ key, total, omitted, comments }`, each comment as read (`id`, `authorId`,
`authorName`, `author`, `created`, `text`, `body` as Jira's document), never
cut.

**How comment text is shown.** Comments are other people's text, so text
output drops ANSI escape sequences, control characters and bidi override
and isolate controls (newlines and tabs stay; a carriage return, NEL, U+2028
and U+2029 become newlines; joiners and LRM/RLM stay); `--json` keeps the text as read
(JSON escapes control characters). Where several comments share a screen:

- `focus` and `open-loops`: one line each, cut at 200 characters (counted by
  character, never splitting one) with `… (200 of 1,340 characters)`; a
  comment of exactly 200 has no marker. One line after the list names the
  `jac comments <key>` to run.
- The re-read printed by `link`, `done`, `decide` and `start` ("Comments since
  your last read:"): each comment in full, line breaks kept, its later lines
  indented four spaces under `  TEAM-14 <time> <author>: <first line>`, so a
  comment line never stands at column zero beside jac's own lines (the
  `Task read through:` footer, `advice:`). One comment stops at 4000
  characters with `… (4,000 of 9,876 characters; read the rest: jac comments
  TEAM-14)`. All comments together stop at 20,000 characters: the newest are
  kept whole (the newest always shows), and one line first says how many
  older ones were left out and the `jac comments <key>` commands to read them.
  When the block is pasted into a pull/merge request body, `link` reads the
  cutoff back only from a `Task read through:` line at column zero (CRLF and
  trailing spaces allowed), ignores a time later than now, and takes the
  latest; a forged line inside a comment is indented and never counts.
- The SessionStart hook prints no comment text.

### focus / focuses
`jac focus <focus> [--initiative <name>] [--json]`: the Epic's status, start
and due date; its open items grouped as Decisions, Needs, Work (by stage: in
review, verifying, developing, backlog) and Other, each with its open steps
and its standing; closed items counted per group; the Epic's links; the
`Updates (<Name>)` lines; the last 5 other comments (both one line each, cut
at 200 characters with a marker and followed by `Cut short above. Read in
full: jac comments <focus key>` when any was cut); and the pull/merge
requests naming its issues. `--json` keys: `focus`, `items`, `updates`,
`comments`, `changeRequests`, `codeHostUnavailable`; its comment text is
never cut.

`jac focuses [--initiative <name>] [--json]`: one line per Epic: stage, open
items, late, waiting, start and due date.

### opening
`jac opening [--days <n>] [--json]` lists the Epics in a To Do (category
`new`) status whose start date (`fields.startDate`) falls within `n` working
days (default 10, at most 366), by start date; a start already past is marked `overdue to
start`, and Epics with no start date are left out. Under each, what blocks its
start, each issue once: open decisions and needs under it; open issues with a
Blocks link into the Epic or one of its open items; its flagged items. Each
blocker shows its assignee and standing, and an in-review blocker names its
requested reviewers from the code host (on GitLab read in detail; reviewers
whose state could not be read are not named). Read-only. With `--json`, stdout is a
bare array and the "code host unavailable" line goes to stderr (unlike `next`
and `focus`, which carry it in their JSON as `codeHostUnavailable`).

### drift
`jac drift [--json] [--fix] [--sizes]` reports where the board and reality
disagree, in these groups:

- **Late**, and **Open work with no due date** (dates mode).
- **Flagged with nothing blocking it**, saying whether the flag is jac's. Not
  fixed: a person decides whether the flag still means something.
- **jac's flag mark on an issue that is not flagged** (the `jac.flag` property
  alone; a flag set by hand later would be cleared as jac's).
- **Epic status disagrees with its items:** an Epic in To Do with an item past
  backlog, an open Epic whose items are all closed, a closed Epic with open
  items. It names who should move it; jac never does.
- **Epics outside every initiative** (open Epics of the project), only with
  `drift.unlistedEpics: true`; by default the project-wide search does not run
  (in a shared project those Epics are mostly other teams').
- **Waits on a pull/merge request that is merged or closed.**
- **Releases past their date with open items** (unreleased versions).
- From the code host, for open pull/merge requests: naming no item on the
  board; naming more than one item; and, for those naming exactly one (read in
  detail): approved but not merged, merge conflicts, failing checks, drafts
  idle more than 5 working days, looks major with no reviewer
  (`codeHost.major`); plus merged in the last 14 days while the item still has
  an open Verify step. GitLab lines add `GitLab: needs a rebase`,
  `discussions not resolved` or `Jira association missing`, and an approval on
  a project without required approvals says so.

**Foreign hosts.** A stored wait whose URL names a host other than
`codeHost.host` is never read: drift prints a warning naming that host
(`points at <host>, not <code host>: not followed`) and judges nothing about
it.

**Read scope.** Beyond the board, drift reads remote links (waits) only on
flagged issues, and the `jac.flag` property only on flagged issues with nothing
blocking them and on unflagged issues with a Blocks link into them. So a wait
on an issue whose flag a person cleared by hand, and an orphan mark on an issue
blocked only by a wait, go unseen. `block` always flags when it records a wait,
so both need a hand edit.

`--fix` reads the board fresh and repairs only two things, in Jira only, with no
comment: it removes a wait whose pull/merge request merged or closed (clearing
jac's flag when nothing else blocks the issue), and removes an orphan
`jac.flag` mark. It never changes an Epic (what it finds on one is reported for
a person) and never treats "could not read" as merged. With `--json`, what it
did goes to stderr. `--sizes` reads GitLab line counts (one call per merge
request). When the code host cannot be read, the Jira groups print and one line
replaces the code-host groups (`--fix` then only removes orphan marks); when
only some projects cannot be read, the line names them and the rest print.

## Write commands

### add
`jac add <focus> <work|need|decision> "<summary>" [--initiative <name>] [--type <name>] [--assignee <person>] [--asked-by <person>] [--due <date|soon|next-decide-by>] [--start <date>] [--with a,b] [--notes "<md>"] [--later] [--release <name>] [--blocks-start] [--field <id>=<value> ...]`

Creates one standard issue under the Epic and prints its key, kind, the date it
chose and why.

- **Kind:** `work` uses `--type` (a `types.work` name or id; default the
  first); `need` is `types.task` plus `labels.need`; `decision` is
  `types.decision`, else `types.task` plus `labels.decision`. `--type` is for
  work only.
- **People:** a need requires `--assignee`. The caller is the reporter;
  `--asked-by` makes someone else the reporter and needs the Modify Reporter
  permission (checked before the create). `--with` adds watchers; for a need
  or decision it also posts one ask comment mentioning them
  (`@alex @sam: <summary>`). Adding other people as watchers needs "Manage
  watcher list"; without it `add` warns and goes on.
- **Dates:** see Dating below. `--start` needs `fields.startDate`. `--later`
  (work only) adds `labels.later` and leaves the item unassigned and undated;
  it cannot be combined with `--assignee` or `--due`.
- **Release:** `--release <name>` sets an existing fix version.
- **`--blocks-start`** (decisions only) links the decision Blocks the Epic, so
  `opening` shows it. Its `--notes` must have a line starting `Options` and a
  line starting `Recommendation`, or `add` refuses.
- **Other fields:** `--field <id>=<value>` (repeatable; a value that parses as
  JSON is sent as JSON) and `createDefaults.<typeId>.<fieldId>` fill fields
  jac does not set. Neither may set a field jac manages (summary, parent,
  description, assignee, reporter, labels, due date, start date, fix versions,
  project, issue type).
- **Create screen:** before creating, `add` refuses, naming each field, when a
  field it would send is not on the type's create screen, or when the type
  requires a field with no value and no default (`reporter` excepted). Create
  metadata is cached per type for 24 hours.

### split
`jac split <item> "<summary>" ["<summary>" ...] [--in-order] [--retitle "<new summary>"] [--type <name>] [--assignee <person|none>] [--notes "<md>"] [--made <key>[,<key>...]] [--force] [--json] [--allow-outside]`

A work item that turns out to be several shippable pieces: the original keeps
the first piece, and each summary becomes a new work item beside it under the
same Epic. Stories never nest.

- **Creation:** the same path as `add` (scope label, `createDefaults`, dating,
  create-screen checks). Defaults: the original's issue type (`--type`
  overrides), its assignee (`--assignee <person|none>` overrides) and its
  unreleased fix versions (left off with a warning when Fix versions is not
  on the create screen). Each description begins `Split from TEAM-12
  (<original summary>).`, then `--notes` (the same on each). At most 10
  pieces.
- **Link:** with `links.split` set (an "Issue split" link type; `workflow
  discover` finds it), the original "split to" each new item. Without it, no
  link, and the output says so once. The type is read from the site first;
  jac never creates a link type.
- **`--in-order`:** the original, then the new items in the order given,
  chained with Blocks links. Nothing is flagged: `block` would flag every
  later piece and post a `Flagged by jac` comment on each. When a piece
  closes, `done` still pings the next one's assignee (`Unblocked: …`).
- **Comment:** one, on the original: `Split into TEAM-23 (Wallet buttons) and
  TEAM-24 (Saved cards).`, then `, to be done in that order after TEAM-12`
  with `--in-order`, `TEAM-12 is now "<new summary>".` with `--retitle`, and
  `Assigned to @Jo Lindqvist.` (a mention, shown by display name) only when
  the new items go to someone other than the original's assignee and other
  than you. Summaries and notes are plain text:
  nothing typed there becomes a mention or a link, and a summary's own
  parentheses are written as `[` `]` inside the comment, and the new title's
  double quotes as single quotes (spacing collapsed), so neither can end its
  part early. The comment is read back by position: the list, then the order
  clause, then the rename sentence; nothing inside a summary or a title is
  read as a clause. The rename sentence (and the printed `is now` line)
  appears only when the original has that title after the run: renamed now,
  or already so. A rename a split comment records is not made again; the
  output then says `<item> not renamed: …` with the reason.
  A split comment is recognized by its shape, whoever wrote it: a person's
  comment in that shape, or an edited one, can let a repair run with
  `--in-order` add Blocks links between the original and items that pass
  every `--made` check, and a deleted split comment makes the split look
  unfinished (a re-run posts it again).
- **`--retitle`** renames the original to what is left of it: jac's only edit
  of an existing summary. Checked against the edit screen first. Nothing else
  of the original changes: status, assignee, description, steps, existing
  links, pull/merge requests.
- **Refused before any write:** an Epic (a person turns a story into an Epic
  in Jira; jac never creates or moves one), a need, a decision, a step, a
  closed item, an item outside scope (`--allow-outside`), no summaries, an
  empty or repeated summary (case and spacing ignored), the original's own
  summary, a summary over 255 characters, and more than 10 pieces.
- **Repeats:** a summary that an open item under the Epic already has, or that
  a split comment on the original already names, is refused naming that item
  (exit 3; `--force` creates anyway). A split that stops partway prints
  `written:` and one `to finish:` line: the summaries not created yet plus
  `--made <keys>` for those that were. Running it creates only the rest, adds
  only missing links and posts the comment once. `--made` takes only open
  work items under the same Epic whose description begins `Split from <item>
  (`, in scope like the original (`--allow-outside`). A re-run against a
  split whose comment is already posted may only repair what that comment
  records: `--made` must name exactly its items in its order, with no new
  summary or `--assignee`; `--in-order` only when the comment has the order
  clause (and only then are missing Blocks links repaired; without it, only
  split links); `--retitle` only with the title the comment records. Anything
  else is refused before any write, naming what the earlier split recorded. A rename a split comment already records is not made
  again, so a later rename by a person stays. When a create times out, the
  `to finish:` line says to check Jira for it and gives the re-run for each
  answer: with it in `--made` and its summary removed, or as is. Two agents
  splitting the same item at once can each create the same pieces; the checks
  read before either writes, so remove the duplicates by hand.
  With no summary left to create, `--type`, `--notes` and `--force` are
  refused (they would do nothing), and the printed line leaves them out.
- `--dry-run` prints every write (new items as `DRY-RUN-1`, …); `--json`
  prints `{ original, epic, items, splitLink, inOrder, comment }` on stdout
  and the rest on stderr.

### start
`jac start <key> [--resume] [--allow-outside]` begins work on an item (`actions.work.start`)
or a step (`actions.step.start`): run it when you begin working on one that
is yours or unassigned. Ask before starting an item assigned to someone else.

- An issue in the backlog stage, or in another developing status (a parked
  one, say), moves to the start status. One already in the start status, or
  past it (in review, verifying), is left alone: it prints `already started`
  or `already past start` and exits 0 with nothing written. For a work item in
  review it also prints `jac start <item> --resume`.
- **`--resume`:** a work item in the in-review stage moves back to the start
  status (`actions.work.start`), with no comment: for an item with several
  pull/merge requests, after an earlier one that moved it to review merged.
  Assignee and scope as for a plain start. An item already in the start status
  is `already started`. Refused, writing nothing, on a step and on an item in
  any other stage (backlog, another developing status, verifying, done; the
  hint gives a plain `jac start` for a backlog or developing item); a closed
  issue and an Epic are refused as above. When open pull/merge requests name
  the item, one warning names them and the item still moves; a code host that
  cannot be read is said in a warning and never blocks the move. Works with
  `--dry-run` (and `--json`, which sends the printed writes to stderr). A
  resumed item is not moved back to review by `sync-reviews --apply` (its
  status history shows it left review); `link --hand-to` does that.
- A closed issue is refused, and so is an Epic (jac never moves one) and a
  step whose item is closed (reopen the item first). When the workflow has no
  transition from the current status to the start status, the error says so
  and names `actions.<level>.start` to check.
- An unassigned issue is also assigned to you (after the move); one assigned
  to someone else keeps its assignee and the output says who has it. When the
  assign fails after the move, `written:` and a `to finish:` line say what is left.
- With the action unset it fails and points at `jac workflow discover --write`.
- Prints comments by others since your last read first, like `done`.

### done
`jac done <key> [--note "…"] [--changes "<what>"] [--force] [--allow-outside]` closes a work item,
need, step or other issue with one transition carrying the resolution (when
the screen has the field), then posts the note as its own comment (the request
`jac comment` makes; Jira drops a comment sent inside a transition that has no
screen). Every comment below that goes with a move is posted the same way,
after the move.

- When the close lands and the note fails: `written: closed TEAM-12`, `to
  finish: jac comment TEAM-12 --text '<note>'`, exit 1 (a timeout adds the
  `outcome unknown` line).
- Already in the Done category: prints "already closed" (and any open step)
  and exits 0. With `--note`, when that comment from you is not on the issue,
  the line adds `; the note was not posted: jac comment …`. A Verify step
  always checks its hand-back on the item (`Verified by <you>.` with no
  flags) and says `the hand-back was not posted`; with `--changes` and the item
  never moved back, the line gives the move first: `TEAM-11 was not moved back
  and the hand-back was not posted: move TEAM-11 to In Progress in Jira, then
  jac comment …`. jac never posts on a closed issue by itself.
- A work item with an open step is refused (exit 3) unless `--force`, which
  closes the steps first. Every transition is resolved before the first write.
- A Verify step closes and one comment on its item mentions the owner:
  `Verified by <you>.`. With `--changes "<what>"` the item also moves back with
  `request-changes`, then the comment `Changes requested by <you>: <what>` is
  posted.
  When the item is already in the `request-changes` target status, only the
  comment is posted.
- In `verify.mode: "status"`, `done <item> --changes "<what>"` on an item in a
  verifying status moves it back, then posts the same comment.
- **Code-review hand-back:** `done <item> --changes "<what>"` on an item in
  review (a status `statuses` maps to the `in-review` stage; an unmapped status
  never is) moves it back with `request-changes`, then posts one comment
  mentioning the owner (the assignee):
  `Changes requested by <you> on PR #41: <what>`. The pull/merge request is
  named when the item has exactly one open one that jac can read; when there
  are several, or the code host cannot be read, the comment leaves it out
  rather than failing. The item is not closed or reassigned, and its open
  Verify steps stay open. When you hold an open Verify step on the item,
  `--changes` on the item is refused (nothing written, dry runs too) with
  `jac done <step> --changes "…"`: your step hands back and closes. An item already in the `request-changes` target
  status gets the comment alone. Handing back your own item is allowed.
  Use it as a reviewer who requested changes on the pull/merge request, when
  the team does not run `sync-reviews --apply`; write one line in Jira and keep
  the review itself on the pull/merge request.
- `--changes` on anything else is refused with the issue's status and stage.
  When the item already sits in the `request-changes` target status (a
  hand-back whose move landed and whose comment failed) and your hand-back is
  not on it, the hint adds the `jac comment` that posts it. In
  `verify.mode: "subtask"` an item in a verifying status is refused too: its
  Verify step hands back.
- An Epic is refused (jac never moves one); a decision goes to `decide`.
- **A need whose workflow closes only from review** (Done reachable only from
  In Review, as in many code workflows): when `close` is available, the close
  and the note as above, with no extra read. When it is not available from the
  current status, jac goes round through the configured actions only: after
  each status it tries `close`, then `actions.work.submit-review`, then
  `actions.work.start`, each at most once (To Do → In Progress → In Review →
  Done). It never takes a move to the current status or to a status already
  passed through, and never `start` once the issue is in review or verifying,
  so the way round never goes backwards or loops.
  - **Before any write** it refuses, with nothing written: a close that a
    workflow condition hides from you (read with Jira's
    `includeUnavailableTransitions`; it fails as before, with a hint about the
    condition); a close whose resolution (`resolutions.done`, or
    `resolutions.wontDo` for `decide --wont-do`) is not configured (hint: `jac
    workflow discover --write`); no first move (the error gives the status, the
    transitions available and what to fix); and an issue named by an open,
    non-draft pull/merge request (`TEAM-13 is named by the open PR #44`, hint
    `jac link TEAM-13 --hand-to <person>`: once it is in review the close is
    direct). A code host that cannot be read, or none configured, is one
    warning and the way round goes ahead.
  - **Later moves** cannot be resolved before the first write (Jira lists only
    the transitions out of the current status): a deliberate exception to
    "every transition is resolved before the first write". After each move jac
    reads the status back from Jira and the transitions again, and a later move
    can still be refused partway (a validator, a required field), explained as
    any Jira refusal. A stop after a write prints `written:` (with any steps
    `--force` closed), `TEAM-13 is now <status, as Jira has it>` and `to
    finish:` with the same command (keeping `--force`, `--allow-stale` and
    `--allow-outside`), which carries on from where the issue is. A dead end
    (no configured move leads on) prints no re-run: `TEAM-13 is now Parked: no
    configured move leads on to Done; move it to Done in Jira, then post the
    note: jac comment TEAM-13 --text …`, exit 1. An issue found closed on the
    way (by someone else, or a close that timed out but went through) prints
    `TEAM-13 is already closed (Done)` and exits 0, adding `the note was not
    posted: jac comment …` when the note is not on the issue.
  - The resolution rides only on the final close and the note is posted after
    it; the moves before it carry nothing (no comment, no reassignment). When
    the close lands and the note fails: `written:` names every move and the
    close, `to finish:` is the `jac comment`, exit 1. The Unblocked ping and
    the Epic suggestion come once, after the close. The output names the
    statuses passed through: `done TEAM-13 (by way of In Progress, In
    Review)`. Under `--dry-run` only the first move prints (after the steps
    `--force` would close), with `TEAM-13 cannot close from To Do: first to In
    Progress; the moves after that depend on the workflow`.
  - Jira automations or notifications on entering review can fire on the
    brief pass; a direct transition to Done in the workflow avoids the extra
    moves. While a stopped run leaves a need in review, `next` and `focus`
    show it `waiting: in review`; `sync-reviews` and the Stop hook go by
    pull/merge requests and ignore it.
- **A work item that cannot close from its status** is refused as before,
  never passed through review, with the hint `the workflow has no transition
  from <status> to Done; hand it to review with jac link <item> --hand-to
  <person>, or move it in Jira`.
- Prints comments by others since your last read first. Closing an issue that
  was the last open blocker of others pings each (`Unblocked: …`) and clears
  jac's flag on them. A blocked issue outside scope gets neither: one line,
  `not pinged: <key> is outside this board's scope; the comment jac would have
  posted: <text>`, gives the text to post yourself (`--allow-outside` pings it
  as before). Closing an Epic's last open item says the Epic may be ready to
  move.

### decide
`jac decide <key> --by <person> --answer "…" [--wont-do] [--allow-outside]` is for decisions
only. It closes the decision with `resolutions.done` (`resolutions.wontDo` with
`--wont-do`) on the transition, then posts the comment `Decided by <name>:
<answer>` (two requests, the close first; when the comment fails, `to finish:`
is its `jac comment`, exit 1). An already closed decision prints "already
decided", adding `; the answer was not posted: jac comment …` when no
`Decided by` comment is on it, or `by <name>, per its Decided by comment;
this answer was not recorded` when one with another answer is. Decisions are human:
`--by` names the person who decided. The Unblocked ping follows `done`'s scope
rule. A decision whose workflow closes only from review goes round as a need
does under `done` (same checks before any write, same moves, same partial-run,
dead-end and dry-run output; found closed, it prints `TEAM-14 already
decided (…)` and, when the answer is missing, the `jac comment` to post it): the resolution (`--wont-do` included) rides only on
the final close and `Decided by …` is posted after it, so nothing says decided before it is closed, and the output is
`decided TEAM-14 (Won't Do; by way of In Progress, In Review)`.

### assign / comment / attach / note
Each takes `--allow-outside` except `note` (its focus comes from the board).

- `jac assign <key> --to <person|me|none>`.
- `jac comment <key> ("…" | --text "…")` posts your text (markdown; `@alias`
  mentions the person). The text is the second argument or `--text`; both at
  once, or an unquoted text split over several arguments, is an error.
- `jac attach <key> <file> --summary "…"` uploads the file, then comments
  `📎 Attached <file>: <summary>`. It warns when the file is inside the git
  repository (commit it instead) or is not markdown.
- `jac note <focus> ("…" | --text "…") [--initiative <name>]` (the text as
  for `comment`; with `--text`, extra arguments are an unquoted focus name and
  are refused with a hint to quote it) appends `- <date>: <text>` to your own
  `Updates (<Name>)` comment on the Epic, edited in place (Jira lets only the
  author edit a comment, so each person has one). Earlier bullets are sent back
  as stored. Without "Edit own comments" Jira answers 400; `note` then posts a
  new comment and warns. Given an item or step key, `note` fails with a hint
  naming the `jac comment <key> --text "…"` command to run instead (the text
  cut to its first 60 characters).

### release
`jac release <name> <key...> [--allow-outside]` adds the existing version
`<name>` to each work item's fix versions (Jira's `update` add operation); the
versions it already has stay, and are printed (`TEAM-14 release 2.4 (also in
2.3)`). An item already in that release is skipped, a success. Epics and steps
are refused, and every key (kind and scope: one refusal names every outside
key) and the version are checked before the first write.

### link
`jac link <item> [<ref>] [--hand-to <person> [--part | --for review|verify|ux-check] [--env <name>]] [--hold "<why>"] [--notify <person> --note "<what changed>"] [--self-review "<why>" | --reviewed <how>] [--project <code-host project>] [--allow-outside]`

Attaches a pull/merge request to a work item and sets up its hand-off. The ref
defaults to the current branch's one open pull/merge request (`--project`
chooses the project it is read in). The command's old names still run it
as hidden aliases; their `--pr`, `--item` and `--repo` flags are refused with
the new form.

- **The key rule:** the item's key, uppercase, must be in the title, or `link`
  refuses with the title to use and writes nothing. A source branch without
  the key is a warning. A title naming other item keys too links this item
  only, with a warning. A draft cannot be handed to a reviewer.
- **The record:** with `codeHost.devPanel: false`, one remote link on the item
  (globalId the lower-cased URL, so a re-run updates it), titled
  `PR #41: <title>`; with `true`, nothing (the development panel shows it). No
  comment records a link.
- **Code review** (`--hand-to <person>`, `--for review` is the default): the
  item moves with `submit-review` (the owner stays assignee), then one comment
  is posted, `@sam please review PR #41: <title> (<url>)` (its own request
  after the move: Jira drops a comment sent inside a transition with no
  screen). When the move lands and the comment fails as the last write, `to
  finish:` is the `jac comment` that posts it; with writes still to do after
  it, or when it timed out (it may have been posted), the same `jac link`
  again, which finds the item in review, checks, and posts the comment once (a
  second re-run posts nothing). An item already in review whose
  hand-off comment is missing (for example from a release before 0.6.1) gets
  it the same way: re-run `jac link <item> <ref> --hand-to <person>`.
  jac then says whether sam is a reviewer on the code host, and when not,
  prints the command to request one (`gh pr edit 41 --repo example/app
  --add-reviewer samr`, `glab mr update 12 --repo group/sub/app --reviewer
  +samr`; every value in it is shell-quoted). Printing the command needs
  `people.sam.login`; without it jac says to request the review by hand.
- **One part of the item** (`--hand-to <person> --part`): for an item with
  several pull/merge requests, one that does not finish it. The same checks,
  record and hand-off comment, which ends `One part of the item: its status
  stays as it is.`, and no transition, whatever the item's status (no review
  transition is needed). The output says `<item> stays <status>: one part of
  the item, so its status was left alone`, and from the backlog gives the
  `jac start` command. `sync-reviews` then reports that pull/merge request as a
  part under review and never moves the item for it. A re-run posts nothing
  (`already handed to <person> (one part)`); a later plain `--hand-to` of the
  same request posts the plain comment and moves the item. Refused before any
  read without `--hand-to`, with `--for verify` or `--for ux-check`, with
  `--self-review` or `--reviewed`, and with a value (`--part=…`). When the
  item's comments (already read before the write) hand off parts for two or
  more different requests, one `advice:` line after the write suggests `jac
  split` if the pieces could ship separately.
- **Verify or UX check** (`--for verify`, `--for ux-check`): a Verify step
  under the item (`Verify: <summary>` or `UX check: <summary>`), assigned to
  the verifier, labeled `labels.verify`, due the next working day, its
  description naming the change and `--env`. No comment. The item does not
  move. Repeating it while the step is open and on time writes nothing; when
  the step is overdue it moves the due date to the next working day instead of
  filing another. `--for ux-check` requires `--hold`. With `verify.mode:
  "status"`, the item moves with `submit-verify` and `fields.reviewer` names
  the verifier (on the transition when its screen has the field, else by an
  edit checked against the edit screen first).
- **`--hold "<why>"`:** sets Flagged with the comment `Flagged by jac: <why>`
  and the `jac.flag` property. A flag someone else set is left alone.
- **`--notify <person> --note "<what changed>"`:** one comment,
  `@sam PR #41 changed: <what changed>`.
- **`--self-review "<why>"` / `--reviewed <how>`:** one comment,
  `Self-reviewed PR #41: <why>` or `PR #41 reviewed with <how>.`
- A plain `link` prints the three lanes to choose from next.
- With the code host unavailable, the link is still recorded under the short
  ref (`example/app#41`), the title, branch and draft checks are skipped, and
  one line says the change request could not be read and was not confirmed.
  With `codeHost.devPanel: true` it says it shows in the development panel only
  if its title has the item's key, and to check the title. `--hand-to` still
  hands off. With no provider configured, `link` refuses.
- A comment you already posted on the item, word for word, is not posted
  again, so re-running a `link` that stopped partway finishes it. A code-review
  hand-off with no move due (`--part`, or an item already in review) is
  skipped when you already posted the same text in the latest run of hand-offs
  of that kind for that pull/merge request (its hand-off comments from the
  newest back to the newest of the other kind, or to the newest hand-back
  naming the request). On an item in review, a plain hand-off also counts
  only when posted at or after the item's latest move into a status mapped
  `in-review` (one status-history read; when it cannot be read, the comment
  is posted with a warning). So a round-two hand-off whose comment failed or
  was lost is posted by the re-run even when round one's identical text is on
  the item. A `--part` hand-off reads no history (it never moves the item):
  its round ends only at a hand-back. Re-running the hand-offs to two
  reviewers posts nothing, while plain, then `--part`, then plain posts each
  time, and the latest one says whether the request is a part.
- Prints comments by others since your last read (or since the
  `Task read through:` time in the pull/merge request body, when later: a
  column-zero line, not in the future, the latest of several).

### sync-reviews
`jac sync-reviews [--apply] [--include-drafts]` is a lead's command, not a
daily one. It reports each open pull/merge request (drafts only with
`--include-drafts`) against the board by the item keys in its title and
branch:

- names no item: the `jac link` to run once the key is in the title;
- names two or more items: reported, nothing placed;
- its one item is closed: skipped; already in review or verifying: in step
  (an approved pull/merge request with its item in review is in step: approval
  writes nothing);
- its one item is in review, the pull/merge request is open and not a draft
  (not even with `--include-drafts`), and at least one reviewer's latest state
  is changes requested (a re-request or a later approval by that reviewer
  supersedes it): needs a hand-back, with the `jac done <item> --changes …` to
  run;
- its one item is in backlog or developing and a reviewer is requested: needs a
  hand-off, with the `jac link … --hand-to` to run;
- its one item is in backlog or developing and nobody is requested (an approval
  or a changes-requested review is an outcome, not a request): left as is;
- a part under review: the latest hand-off comment for the pull/merge request
  on the item (see below; whoever posted it) ends with `link --part`'s `One
  part of the item: its status stays as it is.` Reported as `one part of
  <item> under review`; `--apply` never moves the item for it. When the item
  is in review (moved by another request) and the part has changes requested,
  the line is `<reviewer> requested changes on one part of <item> (handed over
  with --part); <item> stays in review: the owner works on PR #41 without
  moving it`, counted as `part with changes requested`, never a hand-back, by
  a configured person or not. A later plain hand-off comment for the same URL
  supersedes a part. Decided per pull/merge request: another one naming the
  same item with a review requested still moves it. The comments are read once
  per item that may still move (shared with the hand-back check below), before
  any write; when they cannot be read the item is skipped with a warning (`not
  read`).

Hand-off and hand-back comments are read by their shape, as the comment reads
back. A hand-off starts the comment: an optional addressee (a mention, or the
name or alias of a configured person, or the item's assignee's display name),
then `please review PR #41 (<url>): ` (the form of every hand-off since 0.2.0,
plain or part); the pull/merge request is the one whose URL is that first
link. A `--notify` note, another request's title, or a remark such as
`please review PR #41 again` is not a hand-off. A hand-back is a comment whose
first line has `Changes requested by ` with no link before it, whatever the
addressee (renamed or reassigned since, or none) and whatever the reviewers'
names; every pull/merge request named after it on that line counts. That
reads a quoted `Changes requested by … PR #41 (<url>)` as a hand-back too,
which only means no move (the printed command), never a repeated one.

`--apply` moves an item named by exactly one key: each needs-hand-off item into
review with `work.submit-review`, writing nothing else (no comment, no step,
never the code host), and each needs-hand-back item back with
`work.request-changes`. A hand-back is the one write with a comment: after the
move, jac posts `@<owner> Changes requested by <reviewer> on PR #41 (<url>)`
(every pull/merge request asking changes on the item, in one comment; the
name links to the URL). When the move lands and the comment fails, the item's
line says `the comment for <owner> was not posted (<why>): jac comment …`,
`written:` and `to finish:` name it, and the run exits 1; a later run does not
move the item again (it has left review, and its status history shows the
hand-back) and posts nothing: only the printed `jac comment` does. It is a pointer: the review stays on the pull/merge
request, and nobody is reassigned. Only changes requested by a configured
person (`people.<alias>.login`) hand back automatically, even while another
configured reviewer approved. Changes requested only by a login not in
`people` (a bot, a drive-by reviewer) are reported as `to hand back by hand`,
with the `jac done … --changes` command, and never moved. A hand-back is also
not made for a flagged item (reported), nor for a pull/merge request already
handed back and not handed over since (`already handed back`): a comment on the
item handing it back (by the shape above) is newer than every hand-off of it
(the `link --hand-to` comment, plain or part). Comments match by URL, whoever
posted them and whatever name they use. So an item dragged back into review by hand stays put,
and a second round (re-requested, handed over again with `jac link … --hand-to`,
changes requested again) hands back again. A handed-back item is no longer in
review, so a second run writes nothing; once the author re-requests review, the
`jac link … --hand-to` it prints hands it over again. Hand-offs never move:

- an item handed back earlier: its Jira status history shows a move from a
  status mapped `in-review` or `verifying` to one that is not in-review,
  verifying or done (for example after `done --changes`). The to-status counts
  by its configured stage, else by its Jira category (`new` or
  `indeterminate` counts, `done` does not), and a status the config does not
  list counts. So a reopened item (In Review, Done, then In Progress) is placed
  again. A handed-back item is left for its owner, with the link command to
  hand it over again. An item moved back with `start --resume` leaves the same
  trace and is reported the same way;
- an item in a status the config does not map to backlog or developing (a
  custom "On Hold", say): reported by name;
- a flagged item;
- a merge request whose reviewer states could not be read (GitLab): skipped
  with a warning;
- a merge request the GitLab detail read shows merged, closed or a draft (a
  draft only without `--include-drafts`): skipped and said. On GitLab the
  merge requests of items in review are read in detail too; one whose
  reviewer states could not be read never hands back.

It reads the board fresh and does every read before the first write; an item
Jira will not move is reported, the others still move, and the exit code is 1.
A second clean run writes nothing. When the code host cannot be read at all,
nothing is synced (exit 1); when one project of several fails, the rest sync and
one line names it.

### block / unblock
`jac block <key> --on <ref>[,<ref>...] [--reason "<text>"] [--allow-top-level] [--allow-outside]`:

- An issue key of the project becomes a Blocks link (by link type id, the
  blocker outward). Jira is read back and a link stored reversed is repaired,
  with a warning to set `links.swapDirection: true`.
- A pull/merge request ref becomes a wait: a remote link with globalId
  `jac-wait:<url>` (lower-cased) and relationship `waits on`, titled
  `PR #57: <title>`. The stored URL and title keep the project's case as the
  host reports it (or as the ref spells it when the host cannot be read).
  `--reason` is required when no ref is an issue key.
- With the code host unavailable, the wait is still recorded, titled by the
  short ref (`example/app#57`), with one "unavailable" line. With no provider
  configured, a pull/merge request ref is refused.
- An unflagged item gets, in order, the `jac.flag` issue property, Flagged, and
  one comment `Flagged by jac: <reason or "blocked by <refs>">`. A flag already
  set without that property is someone else's: left alone, said in one line.
  If Jira refuses the property write, the flag is still set, jac warns, and
  the flag is not treated as jac's.
- Re-running writes nothing new and finishes a block that stopped partway.
- An Epic is refused (exit 3) unless `--allow-top-level`.
- The item must be in scope (`--allow-outside` otherwise). A blocker may be
  outside scope (another team's issue blocking yours is the usual case; it
  must still be an issue of `project.key`): `block` then says the Blocks link
  will also appear on that issue.

`jac unblock <key> --from <ref> [--allow-top-level] [--allow-outside]` removes that Blocks link or wait. Flagged and
the property are cleared, with no comment, only when the flag is jac's and no
open blocker and no wait remains. `done` and `decide` clear a blocked item's
flag by the same rule.

## Dating (`add`, `split`, `link`)

Working days skip weekends and `holidays`.

| Kind | `--due` omitted | Start |
| --- | --- | --- |
| work, sprint mode | none (the sprint plans it) | only `--start` |
| work, dates mode | the Epic's due date, else none | only `--start` |
| need | next working day | only `--start` |
| decision | next `decideByWeekdays` day | three working days before the due date, not before today (left off when the start field is not on the create screen) |
| Verify step (`link`) | next working day | none |

`--due` takes `YYYY-MM-DD`, `soon` (or `next-working-day`) or
`next-decide-by`. Due goes in the Due date field and start in
`fields.startDate`; when either field is not on the create screen, `add`
refuses and names it.

**Standing** (how `next`, `focus`, `opening` and `drift` judge an issue, first
match wins): closed; backlog (`later`, unassigned, To Do); waiting (in review
or verifying, on the Verify step's assignee, else the reviewer field, else the
requested reviewers; or blocked by an open Blocks link; or flagged); late (past
its due date; in sprint mode, open work whose sprints have all ended); in
sprint mode, work in no sprint is backlog, and with no sprint field nothing is
late; undated (dates-mode work, needs, decisions and Verify steps with no due
date); on track.

## Nudges

One stderr line starting `advice:`, never a refusal: the command has already
done its work. A comment over `nudges.commentChars` or a description over
`nudges.descriptionChars`; the same text posted on another issue within
`nudges.duplicateMinutes` (at least `duplicateMinChars` long); a need that
reads like a handover (Deliver, Implement, Build, Own, Finish, Ship); a
decision without `--with`; a need that reads like a small call (a question or
an "or"; not checked on decisions, and off with `nudges.smallCall: false`); a
`--due` more than `nudges.farOutWorkingDays` out on an Epic in progress; a
`link --part` on an item that already hands off parts for two or more
requests (suggests `jac split`). The README's Nudges section lists the
defaults.

## Configuration (`.jira-agent.json`)

Found by walking up from the current directory. See `config.example.json`.
Omitted keys take the defaults shown. Statuses, types, link types and fields are
ids; names are for display only.

| Key | Meaning |
| --- | --- |
| `site` | `example.atlassian.net`; commands refuse credentials for another site |
| `project.key`, `project.id` | the project key and numeric id |
| `types.focus` | `{ id, name }` of the Epic type |
| `types.work` | `[{ id, name }]`, the work item types; `add work --type` picks one, default the first |
| `types.task` | the type needs (and decisions without a Decision type) are created as |
| `types.decision` | a Decision type, or `null` (decisions are then `types.task` plus `labels.decision`) |
| `types.step` | the sub-task type, for Verify steps |
| `statuses` | `"<status id>": { name, category, stage }`; stage is `backlog`, `developing`, `in-review`, `verifying` or `done`. An unmapped status takes its category's stage. |
| `initiatives` | `"<name>": { epics: ["TEAM-12"], branches: ["feat/checkout*"] }`; jac reads only these Epics. `*` in a branch glob matches any run of characters. |
| `actions.work`, `actions.step` | target status ids for `start`, `submit-review`, `submit-verify` (work), `request-changes` (work), `close`. `start` is used only by `jac start` (optional; `start` fails with a hint while it is unset); `submit-review` by `link --hand-to` and `sync-reviews --apply`; `submit-verify` by `link --for verify` in status mode; `request-changes` by `done --changes`; `close` by `done` and `decide` |
| `resolutions.done`, `resolutions.wontDo` | resolution ids sent when a close screen has the field |
| `people` | `"<alias>": { accountId, name, login }`; `login` is the code-host login: letters, digits, `_`, `.` and `-`, not starting with `-` or `.` (anything else is a config error) |
| `labels` | `need` (`jac-need`), `decision` (`jac-decision`), `verify` (`jac-verify`), `later` (`later`); rename them to a team prefix (`team-a-need`) in a shared project |
| `scope.label` | a label (one word, unlike every kind label) or `null` (default). An issue of `project.key` carrying it is in scope, and jac adds it to every issue it creates. Never removed or edited on an existing issue |
| `links.blocks` | `{ id, name }` of the Blocks link type |
| `links.split` | optional: `{ id, name }` of the "Issue split" link type `split` uses (the original "split to" each new item); absent or `null`: not set, no link (`workflow discover --write` fills it); `false`: never link (discover keeps it). A name without an id is refused. Other keys under `links` are kept and ignored |
| `links.swapDirection` | `true` when `block` warns that link direction is reversed on your site; skips the read-back on each link |
| `fields.startDate`, `fields.flagged`, `fields.sprint`, `fields.reviewer` | custom field ids (`customfield_10015`) or `null` |
| `dating.mode` | `sprint` or `dates` (default `dates`) |
| `verify.mode` | `subtask` (Verify steps, default) or `status` (a verifying status plus `fields.reviewer`) |
| `codeHost.provider`, `codeHost.host` | `github` or `gitlab`, and the host; detected from the `origin` remote for `github.com` and `gitlab.com`. `host` is used only when it is the `origin` remote's host, `github.com`/`gitlab.com`, or a host you allowed (below); otherwise every command stops with a config error |
| `codeHost.projects`, `codeHost.defaultProject` | the projects jac reads, and the one a bare `#41` means. Each is a plain project path: GitHub exactly `owner/repo`, GitLab two or more segments (nested groups); segments are letters, digits, `_`, `.` and `-`, not starting with `-`, never `.` or `..`. A scheme, a host form or a `:` is a config error naming the key (checked at load, and against the provider's shape once it is known from the remote); `link --project` follows the same rule |
| `codeHost.devPanel` | `true` when Jira's development panel shows your pull/merge requests; `false` writes a remote link instead |
| `codeHost.major` | `{ lines: 400, files: 20, sensitivePaths: [] }`: when `drift` calls a change major |
| `createDefaults` | `"<type id>": { "<field id>": <value> }` for required fields jac does not set (not `labels`: jac sets them from the kind, `--later` and `scope.label`) |
| `drift.unlistedEpics` | `true` to have `drift` search the project for open Epics no initiative lists (default `false`) |
| `tool.minVersion` | the oldest jac allowed to write here (dotted numbers), or `null` |
| `holidays` | `YYYY-MM-DD` dates skipped as working days |
| `decideByWeekdays` | weekdays for decision due dates, 0 = Sunday (`[2, 4]`) |
| `nudges` | `commentChars` 700, `descriptionChars` 1500, `duplicateMinutes` 30, `duplicateMinChars` 80, `farOutWorkingDays` 5, `smallCall` true (a boolean; false turns the small-call nudge off). Other keys are not validated: an unknown one is ignored |
| `cacheMinutes` | board cache lifetime (5); any config edit also invalidates it |

**`codeHost.host` needs your allowance.** It decides where `gh`/`glab`
authenticate, and `.jira-agent.json` is checked in, so a host that is not the
`origin` remote's host or the provider's public host is refused with a config
error naming `codeHost.host`, the remote's host and how to allow it, before
any request (the hooks stay silent). Allow it for your user, outside the
repository: `export JAC_CODE_HOSTS=git.example.com` (comma-separated), or
`"codeHosts": ["git.example.com"]` in `~/.config/jira-agent/credentials.json`
(read even when the Jira credentials come from the environment). An SSH host
alias in the remote is the usual case: set `codeHost.host` to the real host
and allow it once per machine.

`baseUrl` is not a config key: a `baseUrl` in `.jira-agent.json` is an error.
Set `JIRA_BASE_URL` (honored only with all three `JIRA_*` credential variables)
or `"baseUrl"` in the credentials file; it must be https on the site's host or
`api.atlassian.com`.

**Coming from an older config:** a key from the sub-task model (`hierarchy`,
`issueTypeIds`, `stages`, `actions.item`, `actions.focus`, `labels.kindPrefix`,
`links.review`, `github`, `initiatives.<name>.epic`) is refused with
`<key> is from an older jac; move the old .jira-agent.json away, then run "jac init" and "jac workflow discover --write"`.
`jac init` refuses an existing file, so move it aside first, run those two
commands, and copy your `initiatives` and `people` back (an initiative is now `{ "epics": [...], "branches": [...] }`).
`people.<alias>.github` is refused with
`people.<alias>.github is from an older jac; rename it to "login"`.

**Environment:** `JIRA_SITE`, `JIRA_EMAIL`, `JIRA_API_TOKEN` (or
`~/.config/jira-agent/credentials.json`, mode 0600), `JIRA_BASE_URL`;
`JAC_CODE_HOSTS` (code hosts you allow `codeHost.host` to name);
`JAC_QUIET=1` silences the hooks; `JAC_DEBUG=1` prints stack traces;
`JAC_CACHE_DIR` moves the board cache, the create-metadata cache and the hook
markers (default: the OS temp dir).

## Hooks (Claude Code plugin)

Both hooks run only in a directory at or under one with a `.jira-agent.json`, are bounded at 4
seconds, are silent on any error and with `JAC_QUIET` set, always exit 0, and
detect pull/merge requests by key, never by text.

- **SessionStart** runs on `startup|resume|clear`. It prints one short block,
  computed like `jac next` without its detail reads:
  `jac: 1 late, 2 waiting on you, 3 yours — jac next` and, when you have open
  pull/merge requests, `open pull requests: PR #41 — re-read the task before
  you open, mark ready or merge (jac open-loops)`. When any of those names no
  item on the board (the Stop hook's rule: no key of an item, open or closed),
  one more line: `not on the board: PR #41 — put <KEY> in each title, then:
  jac link <KEY> example/app#41`, decided from the list already read (no extra
  request). Nothing when everything is zero. On GitLab the "waiting on you" count leaves out merge requests that
  ask for your review: their reviewer states need a detail read, and a request
  whose state was not read never counts.
- **Stop** runs after every turn, for a branch that matches an initiative's
  `branches`. When no initiative has a branch pattern, it covers every branch
  except the repository's default one, read locally: the branch `origin/HEAD`
  points at; else, with exactly one remote, that remote's HEAD; else `git
  config init.defaultBranch`; else `main` and `master`. When none of those
  finds the real default branch, the reminder fires there too: run `git
  remote set-head origin -a` once, or set branch patterns. A detached HEAD is
  never covered. `doctor` prints which mode is in effect.
  `add` and `focus` still pick an initiative by pattern only. For the branch's open pull/merge requests in the current
  repository's project, it reminds:
  1. one that names no item on the board: `jac: PR #41 isn't on the board —
     put <KEY> in its title, then: jac link <KEY> example/app#41`;
  2. one, not a draft, whose item is still developing: `jac: PR #41 is open for
     TEAM-14 — pick a lane: jac link TEAM-14 example/app#41 --hand-to <person>
     | --notify <person> --note "..." | --hold "..."`. It reads no Jira
     comment, so it cannot tell a request already handed over with
     `link --part` (its item stays developing) and still reminds about it;
  3. your open Verify step whose item's pull/merge request merged in the last
     14 days: `jac: TEAM-31 looks finished — jac done TEAM-31`.

  A branch it does not cover costs no request. Each check first writes
  a 30-minute "checked" marker, so a hanging or failing code host costs one
  bounded attempt per 30 minutes; after a reminder, a per-day marker keeps the
  branch quiet until the next day (when that marker cannot be written, the
  checked marker stays, so the reminder does not repeat every turn). The output is `{"systemMessage": …}`, which
  Claude Code shows to the person (the agent does not see it). Teams on
  `verify.mode: "status"` have no Verify steps, so they get no Verify-step
  reminder.
- Markers are files in `JAC_CACHE_DIR` (default the OS temp dir).
- `plugin.json` has no `hooks` field on purpose: installed plugins auto-load
  `hooks/hooks.json`, and naming it explicitly can load it twice.

## GitLab caveats

- Approvals: on a project without required approvals, approved means at least
  one approval, passing (or no) checks and a clean merge state; `drift` says so.
- Reviewer states come only from a detail read of `/reviewers`; when it fails
  they are unread: `sync-reviews` skips that merge request, and `next`,
  `focus` and `opening` name no reviewer from it (`review state unknown`).
- Size is a file count unless `drift --sizes`.
- The review-request command jac prints uses `--reviewer +<login>`, which adds
  a reviewer without removing the others.
- Use GitLab's Jira issue integration with comments on and transitions off.

## Troubleshooting

- **401 or 403:** check `JIRA_SITE`, email and token, then `jac doctor`. A
  scoped token needs `baseUrl` (see the README). The token is never printed.
- **400 on `note`:** Jira returns 400, not 403, when you lack "Edit own
  comments"; `note` posts a new comment instead.
- **`users find` returns nothing:** Jira returns an empty list, not an error,
  without "Browse users and groups" or when the query is too narrow.
- **"not available on TEAM-14 (available: …)":** the issue is in a status the
  configured action cannot leave. Fix `actions` (rerun `workflow discover`) or
  move it in Jira.
- **"Jira refused "<transition>" on TEAM-14: … Nothing else was written.":** a
  validator, condition or required screen field. A missing resolution names
  `resolutions.done`.
- **"… is not on the create screen":** add the field to the type's create
  screen, or leave the option off.
- **Link direction:** after each Blocks link, jac reads it back and repairs a
  reversed one, warning `link direction on this site is reversed — set
  links.swapDirection: true`. Set it to stop the extra round trip.
- **Watchers not added:** you lack "Manage watcher list" (`doctor` shows it).
  The issue was created; mention the person in a comment.
- **Rate limits (429) and 503:** retried with `Retry-After` up to 4 attempts; a
  503 only for reads and idempotent writes. Writes run one at a time.
- **`pull requests unavailable: …`:** install or log in to `gh`/`glab`, or set
  `codeHost.provider` and `codeHost.host` (an SSH alias in the remote needs
  `codeHost.host`, allowed with `JAC_CODE_HOSTS` or `codeHosts`).
- **`codeHost.host "…" in .jira-agent.json is not …`:** the checked-in config
  names a code host you have not allowed. If you trust it, allow it as the
  message says (`JAC_CODE_HOSTS` or `codeHosts` in the credentials file).
- **`Jira did not answer … within 60 s`:** one Jira request got no answer in
  time (each request has a 60-second limit). It is not retried and nothing
  more is sent. For a read, check your connection and re-run. For a write the
  message says it may or may not have been applied: check the issue in Jira
  before re-running. A command that stopped partway then prints
  `outcome unknown: …` after its `written:` line (never `written: nothing`)
  and its `to finish:` lines; skip any of them the issue already shows.
- **`… is on <host>, not <code host>`:** a pull/merge request URL on another
  host. jac reads change requests only on `codeHost.host` (see Configuration).
- **`codeHost.projects[0] is "…"; expected a … project path`:** a project in
  the config is not a plain path (`owner/repo` on GitHub, `group/sub/project`
  on GitLab): no scheme, no host, no `:`, no leading `-`. The host comes only
  from `codeHost.host`.
- **"this jac is X; this repository needs Y or newer":** update the plugin
  (`claude plugin update jira-agent-collaboration@jira-agent-collaboration`,
  then `/reload-plugins`), or pass `--allow-stale` when a person says the write
  is safe.
- **`add` or `link` still refuses after an admin fixed a create screen:** they
  cache each type's create screen for 24 hours in
  `jac-<site>-<project key>-createmeta.json` under `JAC_CACHE_DIR` (default:
  the OS temp directory). Run `jac doctor` (or `jac workflow discover`), which
  deletes that file, or delete it by hand; `--fresh` does not clear it.
- **Stale output:** `--fresh` skips the board cache.
