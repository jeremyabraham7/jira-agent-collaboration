# Changelog

Newest first. Versions follow semver; before 1.0, a change to default behavior
is a minor bump. See "Releasing" in the README.

## 0.6.1 - 2026-12-24

### Fixed

- **A comment that goes with a move is now always created.** Since 0.2.0, jac
  sent that comment inside the transition request (`update.comment`). On a
  workflow transition without a screen, Jira Cloud makes the move, answers
  success and silently creates no comment, and jac printed success. Lost that
  way:
  - the code-review hand-off of `jac link <item> <ref> --hand-to <person>` when
    it moved the item into review (since 0.2.0), so the reviewer was never
    mentioned. Hand-offs that only commented (an item already in review,
    `--part`) were posted;
  - the closing note of `jac done --note` and the answer of `jac decide`
    (`Decided by …`) (since 0.2.0);
  - the hand-back comment of `jac done <Verify step> --changes` and of
    `jac done <item> --changes` on a verifying item in verify.mode "status"
    (since 0.2.0), of `jac done <item> --changes` on an item in review (since
    0.4.0), and of `jac sync-reviews --apply` (since 0.4.0);
  - the note or answer of a need or decision closed by way of review (since
    0.5.0).

  Now the move is made first, then the comment is posted on its own, the way
  `jac comment` posts one. A comment such as `Decided by` or `please review`
  is never posted on an issue that did not move. When the move lands and the
  comment fails, `written:` names the move, `to finish:` gives the exact
  `jac comment <key> --text …` to run, and jac exits 1 (a timeout keeps the
  "outcome unknown" line; for a `link` hand-off it gives the `jac link`
  re-run, which checks first). `sync-reviews --apply` reports such an item on
  its line with the command; a later run does not move it again.
- **A re-run of `link --hand-to` on an item in review posts a hand-off that is
  missing from the current round.** A hand-off counts as already made only
  when it was posted at or after the item's latest move into review (one read
  of its status history, on this path only; when that read fails, the comment
  is posted, with a warning) and after the latest hand-back naming the
  request. Before, round one's identical comment made the re-run say
  `already handed to …` and post nothing. An immediate re-run, several
  reviewers on one request, and plain and part hand-offs behave as before; a
  `--part` hand-off reads no history and its round ends only at a hand-back.

  **For items already affected:**
  - An item in review whose reviewer was never asked: re-run
    `jac link <item> <ref> --hand-to <person>`. The item is in review, so it
    posts the hand-off comment once, even when an identical hand-off from an
    earlier round is on the item (it predates the item's latest move into
    review); a second re-run posts nothing.
  - Decisions closed with `jac decide` and notes given to `jac done`: those
    answers and notes were not recorded. Check the issues; `jac decide` or
    `jac done` with the same `--answer` or `--note` now says
    `the answer was not posted` (or `the note`) with the `jac comment` to run.
  - Items handed back by `done --changes` or `sync-reviews --apply` left review
    with no comment saying why; tell the owner, or post the hand-back with
    `jac comment`. Until a hand-back comment is on the item, `sync-reviews
    --apply` cannot tell it was handed back: if such an item is dragged back
    into review while the same changes stand, it is handed back again.

### Changed

- `done`, `decide` and the close by way of review, on an issue that is already
  closed, check for your note or answer: when that comment from you is not on
  the issue, the "already closed" / "already decided" line adds `; the note
  was not posted: jac comment …` (`the hand-back` for a Verify step, checked
  on its item, `Verified by <you>.` with no flags; when its item was never
  moved back, the move comes first). `decide` prints the command only when no
  `Decided by` comment is on the decision; when one with another answer is,
  it says who decided per that comment and that this answer was not
  recorded. jac never posts on a closed issue by itself.
- `done <item> --changes` refused because the item already sits in the
  request-changes status (a hand-back whose comment failed) gives the
  `jac comment` in its hint when your hand-back is not on the item.
- `--dry-run` of a move with a comment lists both writes: the transition, then
  `POST /issue/{key}/comment`.
- The written lines name the move and the comment separately (`TEAM-10 → In
  Review` and `asked Jo Lindqvist on TEAM-10`; `TEAM-11 → In Progress` and
  `commented on TEAM-11`).
- The test fake drops `update.comment` on a transition, as Jira Cloud does on
  a screenless one, and any test that sends it fails. `jira.doTransition`
  takes no comment.

## 0.6.0 - 2026-12-23

Behavior changes to know before upgrading:

- **A comment that starts with `Split into <KEY> (` is never read as a
  code-review hand-off, part or hand-back**, whatever else it says. `jac split`
  posts these; a person's comment that starts the same way is treated the same.
- **`link --hand-to --part` may print one `advice:` line** suggesting
  `jac split` when the item's comments already hand off parts for two or more
  different pull/merge requests. Advice only: the hand-off is written as
  before and no request is added.

### Added

- **`jac split <item> "<summary>" ["<summary>" ...]`** for a story that turns
  out to be several. The original keeps the first piece; each summary becomes
  a sibling work item under the same Epic, created through `add`'s path (scope
  label, `createDefaults`, dating, create-screen checks), with the original's
  issue type, assignee and unreleased fix versions by default (`--type`,
  `--assignee <person|none>`). Each description begins `Split from TEAM-12
  (<original summary>).`, then `--notes`. One plain-text comment on the
  original lists the new items (`Split into TEAM-23 (…) and TEAM-24 (…).`),
  mentioning someone only when the new items go to a person other than the
  original's assignee. At most 10 pieces.
- **`links.split`**: the site's "Issue split" link type. With it, the original
  "split to" each new item; without it, no link, said once. `workflow
  discover` proposes it by that exact name, `--write` fills it only when
  unset (absent or `null`), and `doctor` fails an id the site does not have.
  `false` opts out: split never links and discover keeps it. A name without
  an id is refused. jac never creates a link type.
- **`split --in-order`** chains the original and the new items with Blocks
  links. Nothing is flagged: flagging every later piece would post a
  `Flagged by jac` comment on each.
- **`split --retitle "<new summary>"`** renames the original to what is left
  of it, the first time jac edits an existing issue's summary (only with this
  flag, only on the item being split, checked against the edit screen first).
- **Repeats and partial runs:** a summary that an open item under the Epic
  already has, or that a split comment on the original already names, is
  refused naming that item (`--force` creates anyway). A split that stops
  partway prints `written:` and one shell-quoted `to finish:` line with
  `--made <keys>`, which creates only what is missing and posts the comment
  once. `--made` items must be open work items under the original's Epic, in
  scope (`--allow-outside`). A re-run against a split whose comment is
  posted only repairs what it records: its exact items in order, `--in-order`
  only if recorded, `--retitle` only with the recorded title. A rename
  a split comment already records is not made again. A create that timed out
  gets a line saying to check Jira, with the re-run for either answer. The
  comment is parsed by position (list, order clause, rename sentence), the
  new title's double quotes written as single quotes; the rename sentence and
  the `is now` line appear only when the original really has that title.
- README: "When a story turns out to be several" (split, `--part`, an Epic
  made by a person, or a checklist).

### Changed

- `add` and `split` share one creation path (`planCreate` in
  `lib/commands/add.js`); `add`'s behavior is unchanged.
- `jira.createIssue` takes a ready ADF `description`, and `jira.addComment`
  a ready ADF document, besides markdown.

## 0.5.0 - 2026-12-15

Behavior changes to know before upgrading:

- **`sync-reviews` now reads the comments of each item it may move into
  review**, not only of items it may hand back, and reports a pull/merge
  request handed over with `link --part` as `one part of <item> under review`.
  `--apply` never moves an item for such a request, into review or (when
  changes are requested) back out of it; another request on the same item can
  still move it. An item whose comments cannot be read is skipped with a
  warning and counted `not read`, where it used to be moved.
- **`sync-reviews` recognizes a hand-off by its shape at the start of a
  comment**, not by words found anywhere in it: an optional addressee, then
  `please review PR #41 (<url>): `, the change request being the one whose URL
  is that first link. Every hand-off jac has written since 0.2.0 matches. A
  `--notify` note, another request's title or a person's remark that merely
  contains `please review` and the URL no longer turns a part into an
  ordinary hand-off.
- **A hand-back is recognized without names.** Any comment whose first line has
  `Changes requested by` with no link before it counts as a hand-back of every
  pull/merge request named after it on that line, whatever the addressee
  (an owner renamed or reassigned since) or the reviewers' names (`;`
  included). Every hand-back written since 0.4.0 matches. A remark quoting
  such a line also counts: the item is not moved and the command is printed.
- **`jac next` lists an item of yours that is still in review under "Waiting on
  you"** when an open pull/merge request naming it has changes requested,
  leading with `changes requested on PR #44 by <reviewer>` and not also saying
  it waits on that reviewer. It used to sit under "Waiting on others". No new
  request is made.
- **`link --hand-to` on an item already in review goes by the latest run of
  hand-offs.** The comment is skipped when you already posted the same text
  among the latest hand-offs of the same kind (plain or part) for that pull/merge
  request: re-running hand-offs to two reviewers posts nothing, and after a
  `--part` hand-off of the same request a plain one posts again.
- **`done` on a need and `decide` go round through review when the workflow
  closes only from there.** Where Done is reachable only from In Review, they
  used to fail with `"close" is not available`, and a person moved the issue
  by hand. Now, when the close is not available from the current status, jac
  moves through the configured actions (after each status: close, then
  `work.submit-review`, then `work.start`, each once), with the note or
  `Decided by …` and the resolution on the final close only, and prints the
  path (`done TEAM-13 (by way of In Progress, In Review)`). A direct close is
  one request as before. The way round never moves to the current status or
  one already passed, and never back to the start status from review. Before
  any write it refuses a close hidden by a workflow condition, a resolution
  not configured, and an issue named by an open pull/merge request (hand it
  over with `jac link --hand-to`). The moves after the first cannot be
  resolved before the first write (Jira shows only the transitions from the
  current status) and can still be refused partway: a run that stops prints
  `written:`, the status as Jira has it, and a `to finish:` line that is the
  same command; a dead end says to move it in Jira instead; an issue found
  closed meanwhile is reported closed, exit 0. Jira automations or notifications on entering review can
  fire on the pass; a direct transition to Done in the workflow avoids it. A
  work item that cannot close from its status is refused as before, now with
  a hint to hand it to review with `jac link` or move it in Jira. `doctor`
  adds one `ok` line when the close is reachable only from review.
- **Comment text is never cut without saying so.** The "Comments since your
  last read" list (`link`, `done`, `decide`, `start`) prints each comment in
  full with its line breaks, later lines indented under the comment's first
  line, up to 4000 characters, then `… (4,000 of 9,876 characters; read the
  rest: jac comments TEAM-12)`. All comments together stop at 20,000
  characters, the newest kept, with one line naming how many older ones were
  left out and the `jac comments` to read them. It used to flatten each comment to one line
  and cut it at 200 characters with no sign. `focus` and `open-loops` still
  print one line per comment, but a cut ends `… (200 of 1,340 characters)`
  and one line after the list names the `jac comments <key>` to run.
- **`open-loops --json` gives each comment's full text**, line breaks kept,
  where it gave the first 200 characters on one line.
- **Text output drops ANSI escape sequences, control characters and bidi
  override controls from comments** (newlines and tabs stay; NEL, U+2028 and
  U+2029 become newlines); `--json` keeps the text as read.
- **`link` reads the `Task read through:` cutoff only from a line at column
  zero** of the pull/merge request body, ignores a time later than now, and
  takes the latest of several. A comment quoted in the re-read can no longer
  move it.
- **`jac start` on an item in review names `jac start <item> --resume`.** It
  still writes nothing and exits 0.
- **`jac start` refuses extra positional arguments** (`jac start TEAM-1
  TEAM-2`) with its usage line instead of ignoring them.

### Added

- `jac comments <key> [--last <n>] [--json]`: an issue's comments in full,
  oldest first, read-only, for any issue Jira shows you (Epic, item, step, or
  outside the configured Epics), with no code host needed. `--last <n>` keeps
  the newest `n` and says how many were left out.
- `jac link <item> [<ref>] --hand-to <person> --part`: a code-review hand-off
  for one of several pull/merge requests on an item, one that does not finish
  it. The same checks, record and hand-off comment as `--hand-to`, the comment
  ending with `One part of the item: its status stays as it is.`, and no status
  move whatever the item's status. The output says the status was left alone,
  and from the backlog gives the `jac start` command. A re-run posts nothing; a
  later plain `--hand-to` of the same request is not taken for a repeat and
  moves the item, and a `--part` after a plain hand-off posts again (the
  latest hand-off decides). `sync-reviews` reports the request as a part under
  review (`2 parts under review` in the summary) and never moves the item for
  it; when the part has changes requested while the item is in review, it says
  who asked and that the item stays in review (`part with changes
  requested`). Refused before any read without `--hand-to`, with
  `--for verify` or `--for ux-check`, and with `--self-review` or `--reviewed`.
- `jac start <item> --resume`: moves a work item in review back to the start
  status (`actions.work.start`), with no comment, so its owner can go on after
  an earlier request that moved it to review merged. Assignee and scope as for
  `start`. Refused on steps, Epics, closed issues and any stage but in-review;
  an item already in the start status is `already started`. Open pull/merge
  requests naming the item are one warning; a code host that cannot be read
  (or a project of several that cannot) is said in a warning and never blocks
  the move. `sync-reviews --apply` does not push a resumed item
  straight back (its status history shows it left review).
- README: "Items with several pull/merge requests", the part comment in the
  comments table, and the Stop hook's blind spot for parts under known
  limitations.

### Changed

- REFERENCE.md (`comments`, `open-loops`, `focus`, how comment text is shown),
  the README ("Reading comments"), the skill (read cut text with
  `jac comments`), `jac --help` and `jac comments --help`.
- The `note` hint that echoes your text never splits an emoji when it cuts.
- REFERENCE.md (`done`, `decide`, `doctor`), the README's status moves,
  `jac --help` for `done` and `decide`, and the dry-run table (a need and a
  decision under a workflow that closes only from review) cover the way round.
- REFERENCE.md (`link`, `start`, `sync-reviews`, the Stop hook), the skill's
  pull/merge request steps, `jac link --help` and `jac start --help` cover both
  flags. The dry-run table has entries for `link --part` and `start --resume`.

## 0.4.0 - 2026-12-14

Behavior changes to know before upgrading:

- **`sync-reviews --apply` can now move an item back and post one comment.**
  An item in review whose pull/merge request (open, not a draft, naming only
  that item) has a reviewer whose latest state is changes requested moves with
  `actions.work.request-changes`, and the transition carries one comment
  mentioning the owner: `Changes requested by <reviewer> on PR #41 (<url>)`.
  Until now `--apply` only moved items into review and never commented. Only
  changes requested by a configured person (`people`) hand back automatically;
  changes requested only by anyone else (a bot, say) are reported with the
  command to run. A flagged item is reported, not moved. A pull/merge request
  whose last hand-back comment is newer than its last `please review` hand-off
  comment (matched by URL, whoever posted) is not handed back again, so an item
  dragged back to review by hand is left alone while a second review round,
  handed over again with `jac link`, hands back again. Without `--apply` these
  show as `needs a hand-back` with the `jac done … --changes` command to run.
- **A GitHub reviewer who was re-requested reads as `requested`.** A login in
  both `reviewRequests` and `latestReviews` used to take its review's state; a
  pending request is newer than any review, so it now wins. `next`, `focus`,
  `opening` and `sync-reviews` see a re-requested reviewer as asked again.
- **`next` lists an item of yours under "Waiting on you"** when it is in a
  developing status and an open pull/merge request naming it has changes
  requested, with `changes requested on PR #44 by <reviewer>` (and
  `changesRequested` in `--json`). It used to sit in "Yours".
- **`done --changes` refusals name the status and stage** (`TEAM-12 is In
  Progress (stage developing): --changes hands back an item under review…`)
  instead of `--changes is only for a Verify step`.

### Added

- `jac done <item> --changes "<what>"` on an item in review (a status mapped
  to the `in-review` stage) hands it back: it moves with
  `actions.work.request-changes` and the transition carries one comment
  mentioning the owner, `Changes requested by <you> on PR #41: <what>` (the
  pull/merge request named when the item has exactly one open one jac can
  read). The item is not closed or reassigned, and its open Verify steps stay
  open. An item already in the request-changes status gets the comment alone.
  A caller holding an open Verify step on the item is refused and pointed at
  `jac done <step> --changes`.
- `sync-reviews` reports and (with `--apply`) makes the code-review hand-back
  described above. On GitLab the merge requests of items in review are read in
  detail; one whose reviewer states could not be read never hands back.
- README: "Review hand-off and hand-back", what each review outcome writes
  (approved: nothing; changes requested: a status move and one pointer
  comment; merged: the owner runs `done`).

### Changed

- The status-moves and comments tables in the README, the `done`, `next` and
  `sync-reviews` sections of REFERENCE.md, the skill's pull/merge request steps
  and `jac done --help` cover the hand-back.

## 0.3.0 - 2026-12-11

Behavior changes to know before upgrading:

- **A dry run now ends with `dry run: nothing was written`.** Every write
  command run with `--dry-run` still prints its usual summary, then this line,
  once, last (also when the command fails after holding back a write). With `--json` it goes to stderr, as do the printed requests (so
  `drift --fix --json --dry-run` keeps stdout to the JSON). A read command
  under `--dry-run` prints no such line.
- **Nudges are printed as `advice: …`** instead of `warning: …`. They still
  never block. Scripts that matched the old `warning:` lines need updating.
- **The small-call nudge no longer fires on decisions.** A decision is a
  question by nature; the nudge now applies to needs only, and reads `this
  need reads like a small call`.
- **The Stop reminder now covers repositories with no branch patterns.** When
  no initiative lists `branches`, the end-of-session reminder runs on every
  branch except the repository's default one (from `origin/HEAD`, the only
  remote's HEAD or `init.defaultBranch`, else `main` and `master`). With at least one pattern, only matching branches are
  covered, as before.
- **`next` titles its shared section `Ready to pick up (unassigned)`.** The
  list is the same for every `--for`.

### Added

- `jac start <key>`: moves an item (`actions.work.start`) or step
  (`actions.step.start`) to its start status and assigns it to you when it is
  unassigned. An issue already started, or further along, is left alone (exit
  0); a closed issue, a step of a closed item and an Epic are refused. Supports `--dry-run` and
  `--allow-outside`.
- `jac agents-snippet`: prints a short, static block to paste into a
  repository's `AGENTS.md` or `CLAUDE.md`. `init` mentions it and still writes
  only `.jira-agent.json`.
- `comment` and `note` take the text as a second argument
  (`jac comment TEAM-10 "text"`); `--text` still works, and giving both is an
  error.
- `nudges.smallCall` (default `true`) turns the small-call nudge off.
- The SessionStart digest adds one line when your open pull/merge requests
  name no board item, with the `jac link <KEY> <ref>` command to fix it. It
  makes no extra request.
- `doctor` says which branches the Stop reminder covers.
- README sections on nudges, hooks, and what to put in your repository's
  agent instructions.

### Changed

- An action missing from the config (`actions.<level>.<action> is not set`)
  now hints at `jac workflow discover --write` on every command that moves an
  issue.
- `doctor` says an unset `start` action matters only to `jac start`.
- `note` given an item or step key says note is for a focus and gives the
  `jac comment` command to run instead.
- `init`'s next steps show a real branch pattern (`"branches": ["feat/launch-*"]`)
  and say what branch patterns do.

## 0.2.0 - 2026-12-09

Behavior changes to know before upgrading:

- **Writes are limited to the board's scope.** `assign`, `comment`, `attach`,
  `release`, `done`, `decide`, `block`, `unblock` and `link` now refuse an
  issue that is not in scope (exit 3, before any write, also under
  `--dry-run`). Pass `--allow-outside` to act on one outside issue, as jac
  behaved before. See "Scope: teams sharing a Jira project" in the README.
- **`drift` no longer searches the whole project for Epics that no initiative
  lists.** That check is now opt-in with `drift.unlistedEpics: true`.
- **`release` adds the fix version instead of replacing the issue's fix
  versions.** An issue already in the version is a no-op success.
- **Unknown keys under `scope` and `drift` in the config are rejected** with a
  config error that names the key, so a typo no longer passes silently.
- **The Unblocked ping skips an issue outside scope.** jac posts nothing,
  leaves the flag, and prints the comment text so you can post it yourself.

### Added

- Write-scope guard and the `--allow-outside` flag on every command that
  writes to a named issue.
- `scope.label` (default `null`): issues of the configured project that carry
  the label are in scope, and jac adds the label to every issue it creates.
- `drift.unlistedEpics` (default `false`).
- `doctor` reports `scope.label` and `drift.unlistedEpics`.
- `LICENSE` (MIT), `SECURITY.md`, a test workflow and dependency updates for
  the workflow.
- This changelog and the release workflow.
- README install and update docs for the plugin: install from GitHub, turning
  on auto-update, manual update and `/reload-plugins`, pinning to a release,
  and team setup. Plugin users receive an update when the version in
  `plugin.json` changes on `main`, so unreleased merges do not reach them.
- `bin/jac`, so a plugin install provides the `jac` command that the hooks
  name (`bin/jac.js` still works). `npm link` is only for using `jac` in your
  own terminal.
- Manifest metadata (`author`, `homepage`, `repository`, a marketplace
  description and `network.hosts`).

### Changed

- `done` on a Verify step refuses when the item it hands back to is outside
  scope.
- A sub-task whose parent jac cannot read is refused as outside scope instead
  of showing the raw Jira error.
- Help lists `--allow-outside` for each command that takes it.
- The stale-copy hint now names the update command and `/reload-plugins`.

## 0.1.0 - 2026-11-23

Initial version: the Jira-native board model with GitHub and GitLab code
hosts, the `jac` command line, the session digest hooks, and the
`tool.minVersion` stale-copy guard.
