# jira-agent-collaboration (`jac`)

A zero-dependency Node CLI and Claude Code plugin that lets a team, and the AI
agents each person drives, share one Jira Cloud board. The board stays a normal
Jira board: Epics, typed issues, statuses, links, releases. `jac` reads it and
makes guarded writes. It reads the team's code host (GitHub through `gh`,
GitLab through `glab`) and never writes to it.

One read command (`jac next`) says what to do now. Every write can be previewed
with `--dry-run`. The plugin's skill teaches any agent session in a configured
repository the team's rules, and two hooks put a short digest and a
pull/merge request reminder in front of the person.

**Status: jac has never run against a live Jira site, GitHub or GitLab.** It
was built and tested against an in-memory fake of Jira and a fake code host,
with hand-written CLI output. The assumptions that still need a live check are
listed under [Not yet verified against a live site](#not-yet-verified-against-a-live-site).
Run `jac doctor` (read-only) on your site first, and try every write with
`--dry-run`.

Requires Node 20 or newer. No runtime dependencies.

## Install

### As a Claude Code plugin (from GitHub)

Inside Claude Code:

```
/plugin marketplace add jeremyabraham7/jira-agent-collaboration
/plugin install jira-agent-collaboration@jira-agent-collaboration
```

In a session the install opens the plugin's details so you pick a scope. The
shell equivalents are `claude plugin marketplace add
jeremyabraham7/jira-agent-collaboration` and `claude plugin install
jira-agent-collaboration@jira-agent-collaboration` (user scope by default;
`--scope project` or `--scope local` to change it).

Add the marketplace as `owner/repo` or a git URL, never as a raw URL to
`marketplace.json`: the plugin's `source` is the relative path `./`, which
cannot resolve from a bare file URL.

The plugin provides the `jira-board` skill and two hooks. The hooks' lines say
`jac next`. The plugin's `bin/` folder holds an executable named `jac`, and
`claude plugin validate` lists it under `bin`. Claude Code adds a plugin's
`bin/` to the PATH of its shell, so `jac` should resolve inside Claude Code
sessions without `npm link`. This has not been confirmed in a live session; if
`jac` is not found there, run `npm link` (see "CLI only"), which is also how
you get `jac` in your own terminal outside Claude Code.

The manifest declares the Jira hosts jac calls directly (`*.atlassian.net`,
`api.atlassian.com`); the `gh` and `glab` CLIs it runs reach your own code
host.

### Keeping it up to date

Claude Code treats a new `version` in `.claude-plugin/plugin.json` as a new
release. If that string does not change, you stay on your cached copy however
many commits land. So you receive releases (see "Releasing"), not every merge.

- **Auto-update is off by default** for third-party marketplaces, and the
  marketplace file has no field to turn it on. Turn it on in `/plugin` ->
  Marketplaces tab -> select the marketplace -> turn auto-update on, or set
  `"autoUpdate": true` on the marketplace's `extraKnownMarketplaces` entry in a
  settings file (see "Team setup"). When on, Claude Code refreshes the
  marketplace and updates installed plugins in the background shortly after a
  session's first message (after a random delay of up to ten minutes).
- **Manual update:** `claude plugin update
  jira-agent-collaboration@jira-agent-collaboration`, or `/plugin` -> Installed
  -> the plugin -> "Update now". There is no update-everything command.
- **After an update mid-session, run `/reload-plugins`.** Hooks keep using the
  previous version's path until then. The new version also loads on the next
  launch.

jac refuses writes when it is older than the repository's `tool.minVersion`
(see below); the fix is the manual update above, then `/reload-plugins`.

### Pinning to a release

```
/plugin marketplace add jeremyabraham7/jira-agent-collaboration#v0.2.0
```

A tag, branch or full commit SHA after `#` pins the marketplace to that ref. It
then updates only to that ref's latest commit, so a tag pin stays put. Without
`#` the marketplace follows the default branch.

### Team setup

Commit this to a repository's `.claude/settings.json` so contributors are
offered the plugin:

```json
{
  "extraKnownMarketplaces": {
    "jira-agent-collaboration": {
      "source": { "source": "github", "repo": "jeremyabraham7/jira-agent-collaboration" },
      "autoUpdate": true
    }
  },
  "enabledPlugins": { "jira-agent-collaboration@jira-agent-collaboration": true }
}
```

A `github` source also accepts `"ref": "v0.2.0"` to pin. Two caveats: these
entries apply only in a folder the contributor has trusted, and
`enabledPlugins` does not install the plugin. Each contributor still runs
`claude plugin install jira-agent-collaboration@jira-agent-collaboration
--scope project` once.

### From a local clone (development)

A marketplace added from a local path loads its source files at every session
start regardless of version. That is right for developing jac and wrong for
receiving updates. Clone the repository, then inside Claude Code:

```
/plugin marketplace add <path-to-your-clone>
/plugin install jira-agent-collaboration@jira-agent-collaboration
```

`jac` should resolve in Claude Code sessions from the plugin's `bin/`, as
above; `npm link` (below) puts it on your own terminal's PATH.

### CLI only

Clone the repository, then either run it in place:

```
node bin/jac.js --help
```

or put `jac` on your PATH:

```
npm link
jac --help
```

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

   The environment wins when all three variables are set; otherwise the file is
   read. Run `chmod 600` on the file; `jac` warns when other users can read it.
   The token is never printed. When `.jira-agent.json` names a `site`, `jac`
   refuses to run with credentials for a different site. Each Jira request
   has a 60-second limit; one that gets no answer in time fails with
   `Jira did not answer … within 60 s` and is not retried. For a write the
   message says it may or may not have been applied: check the issue in Jira
   before re-running.

### Scoped tokens and `baseUrl`

By default requests go to `https://<site>`. A scoped API token or a service
account must call the Atlassian gateway instead,
`https://api.atlassian.com/ex/jira/<cloudId>`. Set that request base as
`baseUrl`:

- `baseUrl` comes only from your own setup: the `JIRA_BASE_URL` environment
  variable or a `"baseUrl"` key in `~/.config/jira-agent/credentials.json`.
- It is never read from `.jira-agent.json`. A checked-in file could otherwise
  send your credentials to a host the repository names, so a `baseUrl` key
  there is a config error that says where to put it instead.
- `JIRA_BASE_URL` is honored only when all three `JIRA_*` credential variables
  are set (the environment is used as a whole). With credentials from the file,
  put `baseUrl` in the file. `jac doctor` warns when `JIRA_BASE_URL` is set but
  ignored.
- It must use `https`, carry no user name or password, and its host must be
  either the credentials' site or `api.atlassian.com`. Anything else is a
  config error that never prints the token.

## First run

```
jac init --project TEAM          # writes .jira-agent.json
jac workflow discover --write    # status ids, actions, resolutions, link type, field ids
jac users find alex              # accountIds for people.* in the config
jac doctor                       # read-only check against the live site and the code host
```

`init` never overwrites an existing `.jira-agent.json` (it refuses, exit 3;
there is no `--force`). It writes the site, the project, the issue type ids,
the code host from the `origin` remote, `dating.mode` from the project's
boards, and you in `people`. `workflow discover --write` fills in what is unset
and never overwrites a value you set by hand; review what it proposes,
especially lines marked `guessed` and the `unmapped` list (see
[Statuses jac maps, and unmapped ones](#statuses-jac-maps-and-unmapped-ones)).

Then edit `.jira-agent.json` (see `config.example.json`):

- `initiatives`: each is a list of Epic keys plus the git branch patterns that
  work on them (`{ "epics": ["TEAM-12"], "branches": ["feat/checkout*"] }`).
  jac reads only the Epics listed here.
- `people`: an alias per person with their Jira `accountId`, display `name` and
  code-host `login` (`people.<alias>.login`).
- Sharing the Jira project with other teams: see
  [Scope: teams sharing a Jira project](#scope-teams-sharing-a-jira-project)
  (`scope.label`, kind labels with a team prefix).

Run `jac doctor` until it has no `fail` lines. Try writes with `--dry-run`
first:

```
jac add TEAM-12 need "Review the checkout copy" --assignee sam --notes "Two lines on what you need." --dry-run
```

A dry run prints each request it would send (`DRY RUN POST …`) and the
command's usual summary, then ends with `dry run: nothing was written` (on
stderr under `--json`, so stdout stays one JSON document). The line also
follows a dry run that fails after holding back a write. A read command, or a
refusal before any write, prints no such line.

The reference for every command, every config key, the hooks and
troubleshooting is [`skills/jira-board/REFERENCE.md`](skills/jira-board/REFERENCE.md).
The short rules agents follow are in
[`skills/jira-board/SKILL.md`](skills/jira-board/SKILL.md).

## In your repository's agent instructions

`init` writes only `.jira-agent.json`; it never touches `AGENTS.md`,
`CLAUDE.md` or `.claude/`. `jac agents-snippet` prints a short block you can
paste into your repository's agent instructions yourself.

Keep that block short. How to run each command lives in the `jira-board`
skill, which updates with the plugin; a copy of it in a repository goes stale
as soon as jac changes. A repository should carry only the few rules that must
hold in every session (run `jac next` first, put the item key in pull/merge
request titles, your team's hard rules) and a pointer to its own conventions
document.

## What jac puts on a Jira board

| jac term | Jira construct | Notes |
|---|---|---|
| Initiative | A named group of Epic keys in `.jira-agent.json`, with branch globs | Not a Jira issue. |
| Focus | Epic | What `next`, `focus` and `opening` talk about. People create Epics; jac never moves one. |
| Item | A standard issue whose parent is the Epic | Has its own sprint, rank, estimate and development panel. |
| Step | A sub-task of one item | Only for a step of that item. The step jac creates is Verify. |

An item is never a child of another item, and a sub-task is never independent
work.

An item's kind comes from its issue type when the project has a matching type,
otherwise from one label. Summaries carry no prefix; jac reads no fact from
one (a focus argument may match part of an Epic's summary).

| Kind | How jac recognizes it | How `add` creates it |
|---|---|---|
| `work` | type id in `types.work`, and no jac kind label | the type named by `--type` (default: the first of `types.work`) |
| `need` | label `labels.need` (default `jac-need`) | `types.task` plus the label; assignee required; the reporter is the asker |
| `decision` | type id `types.decision`, else label `labels.decision` (default `jac-decision`) | `types.decision` when set, else `types.task` plus the label |
| `verify` (step) | a sub-task with label `labels.verify` (default `jac-verify`) | made by `link --for verify`, not `add` |
| `step` | any other sub-task of an item | not created by jac |
| `other` | none of the above | not created by jac; still shown |

A `later` label (default `later`) marks non-urgent polish: an unassigned,
undated work item in a To Do status (`add --later`).

Facts live in fields, links and statuses, never in prose:

| Fact | Where it lives |
|---|---|
| Who asked | `reporter` (`add --asked-by` sets someone else and needs the Modify Reporter permission) |
| Due | the Due date field; `add` refuses when the field is not on the create screen |
| Opens | the start date field (`fields.startDate`), with the same refusal |
| Participants | watchers, plus mentions in the one ask comment (`add --with`) |
| Blocked by an issue | a Blocks link, by link type id |
| Waiting on a pull/merge request | a remote link (globalId `jac-wait:<url>`, relationship `waits on`) plus the Flagged field |
| Whose flag it is | the issue property `jac.flag`, set when jac flags and removed when jac clears |
| Change request | the development panel; a remote link when `codeHost.devPanel` is `false` |
| Decided | the Done status category plus a resolution |
| Release | fix versions; `release` adds one and keeps the others |
| Split from another item | an "Issue split" link from the original (`links.split`), plus the one split comment on it |

Descriptions are human prose. jac writes `--notes` into a new issue's
description and never reads a fact back from a description or a comment,
with one guard: `split --made` takes only items whose description begins with
the `Split from <key> (` line `split` itself wrote.

## Scope: teams sharing a Jira project

Several teams can share one Jira project, each running jac on its own Epics.
jac writes only to issues **in scope**:

- on the board: an Epic listed under an initiative, an item under one, or a
  sub-task of such an item;
- when `scope.label` is set, an issue of the configured project (`project.key`)
  that carries that label;
- a sub-task whose parent is in scope by either rule.

Everything else is outside, including every issue of another Jira project,
except an item parented under a configured Epic: that one is in scope even when
its key is in another project, as it is on the board.

**The guard.** `start`, `assign`, `comment`, `attach`, `release`, `done`, `decide`,
`block`, `unblock` and `link` refuse an issue outside scope before any write,
and under `--dry-run` too: `refused: TEAM-30 is outside this board's scope: it
is not under a configured Epic (override: --allow-outside)`, exit 3, with a
hint (list its Epic under an initiative, or add the scope label). `release`
checks every key before writing any. `--allow-outside` lets that one command
through, as jac behaved before the guard. A command that writes to a second
issue checks that one too: `done` on a Verify step refuses when the item it
hands back to is outside, even though the step itself carries the scope
label. A sub-task whose parent jac cannot read is refused as outside. `add` and `note` take their focus
from the board only, so they never reach outside. The top-level guard
(`--allow-top-level`) is separate: one flag never passes the other.

`start`, `done`, `decide`, `block`, `unblock` and `link` judge scope on a board read
fresh. `assign`, `comment`, `attach` and `release` may use the board cache, up
to `cacheMinutes` old (default 5), so an item moved under another team's Epic
within that window is still treated as in scope; `--fresh` reads it anew.

**Blockers.** `block TEAM-14 --on TEAM-80` is allowed when TEAM-80 is another
team's issue (being blocked by another team is the normal case); only the item
must be in scope, and the blocker must still be an issue of the project. jac
says when the Blocks link will also appear on the other team's issue.

**The Unblocked ping.** When `done` or `decide` closes an issue, each issue it
was the last open blocker of gets `Unblocked: …` and jac's flag cleared, but
only when that issue is in scope. For an outside issue jac posts nothing and
leaves the flag; it prints `not pinged: TEAM-80 is outside this board's scope;
the comment jac would have posted: <text>`, so you can post it yourself.
`--allow-outside` pings it as before.

**`scope.label`** (default `null`). Set it to a team label such as `"team-a"`
to bring issues outside the configured Epics into scope by labeling them, and
jac adds the label to every issue it creates (every `add` kind, plain work
items included, and the Verify step `link` files). jac never removes or edits
it on an existing issue; it never edits labels on an existing issue at all. It
must be one word and differ from every kind label. **The label is a
convenience against accidents, not a security boundary**: anyone who can edit
an issue can add the label and put it in your scope.

**Kind labels.** The kind labels can be renamed per team with `labels.need`,
`labels.decision`, `labels.verify` and `labels.later` (say `team-a-need`), so
two teams' needs and decisions do not read as each other's.

**`drift.unlistedEpics`** (default `false`). `drift` searches the whole project
for open Epics no initiative lists only when this is `true`. In a shared
project those Epics are mostly other teams', so the search is off unless you
opt in.

**What other teams still see.** Scope stops jac writing to their issues; it does
not hide yours. On your own issues they can see the labels jac sets (kind
labels and the scope label), the Flagged field, remote links (waits and
change requests), and `Flagged by jac: …` comments. A Blocks link from their
issue to yours shows on their issue too.

## Code hosts

jac reads pull requests (GitHub) or merge requests (GitLab) through the
provider's own CLI, so it uses your existing login (including GitHub
Enterprise and self-managed GitLab) and stores no code-host token. Every CLI
call has a 15-second timeout. When the CLI is missing, logged out or hangs,
read commands still print the Jira data with one `... unavailable: <reason>`
line.

jac never requests a review, edits a title or merges. Where something should
happen on the code host, it prints the exact command for you to run (for
example `gh pr edit 41 --repo example/app --add-reviewer samr`). Every value
in a printed command is shell-quoted, since logins and project names come from
the checked-in config.

### GitHub

1. Install `gh` and run `gh auth login` (for GitHub Enterprise:
   `gh auth login --hostname <host>`).
2. `jac init` reads the `origin` remote: `github.com` sets
   `codeHost.provider: "github"` and the project (`owner/repo`).
3. For GitHub Enterprise, set `codeHost.provider` to `"github"` and
   `codeHost.host` to the Enterprise host. When that is not the `origin`
   remote's host, allow it for your user (see "`codeHost.host` and your
   allowance" below).

### GitLab

1. Install `glab` and run `glab auth login` (for a self-managed instance:
   `glab auth login --hostname gitlab.example.com`).
2. `jac init` reads the `origin` remote: `gitlab.com` sets
   `codeHost.provider: "gitlab"`. Nested groups are kept whole: the remote
   `git@gitlab.example.com:group/sub/app.git` is the project `group/sub/app`.
3. For a self-managed instance, set `codeHost.provider` to `"gitlab"` and
   `codeHost.host` to its host (`gitlab.example.com`). When that is not the
   `origin` remote's host, allow it for your user (see below).

jac uses `glab api` against GitLab's REST endpoints, not `glab mr list`.

### `codeHost` keys

| Key | Meaning |
|---|---|
| `provider` | `"github"`, `"gitlab"` or `null`. Unset, it is detected from the `origin` remote's host: `github.com` or `gitlab.com`. Any other host must be set. |
| `host` | The code host's host name. Unset, it comes from the remote, else `github.com` / `gitlab.com`. Set, it must be the remote's host, `github.com` / `gitlab.com`, or a host you allowed (below). |
| `projects` | The projects jac reads (`["example/app"]`). Empty: the current repository's project. |
| `defaultProject` | The project a bare `#41` or `!12` refers to when the current repository's remote is not in `projects`. |
| `devPanel` | `true` when Jira's development panel shows your pull/merge requests (the GitHub for Jira or GitLab for Jira Cloud app is installed). `false` (default): `link` writes one remote link on the item instead. |
| `major` | `{ lines, files, sensitivePaths }`: when `drift` calls a change with no reviewer "major" (defaults 400 lines, 20 files, no paths). A path ending in `/` is a prefix; otherwise `*` matches within one path segment and `**` across segments. |

**SSH host aliases.** A remote such as `git@work-gitlab:group/app.git` names an
alias from `~/.ssh/config`, not the real host. jac cannot resolve it: set
`codeHost.host` to the real host (and `codeHost.provider`), and allow that host
as below. `init` and `doctor` both say so when they see an unknown host.

**`codeHost.host` and your allowance.** `codeHost.host` decides where `gh` and
`glab` authenticate (with `GH_ENTERPRISE_TOKEN` or `GITLAB_TOKEN` set, that
token goes there), and `.jira-agent.json` is checked in. So, as with the Jira
`baseUrl`, the file alone cannot choose it. jac uses `codeHost.host` only when
it is the `origin` remote's host, `github.com` / `gitlab.com`, or a host you
allowed outside the repository:

- `export JAC_CODE_HOSTS=git.example.com` (comma-separated for several), or
- `"codeHosts": ["git.example.com"]` in `~/.config/jira-agent/credentials.json`
  (read even when your Jira credentials come from the environment).

Otherwise every command stops before any request with a config error naming
`codeHost.host`, the remote's host and these two ways to allow it; the hooks
stay silent, and `jac doctor` prints it as a `fail` line. A team using an SSH
host alias allows the real host once per machine.

No other value can carry a host to `gh` or `glab` either. `codeHost.projects`
and `codeHost.defaultProject` must be plain project paths (`owner/repo` on
GitHub, `group/sub/project` on GitLab; no scheme, host form or `:`), checked
when the config loads and again when the provider is known; the adapters
check every project before running a CLI and pass only the allowed host. A
pull/merge request URL on another host (`link`, `block --on`) is refused
naming that host, `link --project` follows the project rule, and `drift`
reports a stored wait on another host without reading it.

Each person's code-host login goes in `people.<alias>.login`. A login is
letters, digits, `_`, `.` and `-`, not starting with `-` or `.`; anything else
is a config error naming the key, because the login is printed inside a
review-request command. It is how `next`
finds review requests for a person and how `link --hand-to` checks whether the
reviewer is already requested. For the caller, `whoami()` on the code host
supplies the login when `people` has none.

### The key is the link

`link` requires the item's key, uppercase, in the pull/merge request's title,
and refuses otherwise, printing the title to use. It warns when the source
branch does not contain the key too (uppercase on GitLab, any case on GitHub),
because a branch cannot always be renamed. "On the board" means a key in the
title or the source branch names an item on the board; no comment or
description text is searched. A pull/merge request that names two or more
items is reported, never placed.

### GitHub for Jira and GitLab's Jira integration

With the **GitHub for Jira** app (or the **GitLab for Jira Cloud** app)
installed, Jira's development panel shows each pull/merge request whose title
or branch carries the key. That is the record: set `codeHost.devPanel: true`
and `link` writes nothing for the link itself. `jac doctor` probes whether the
development panel has data and proposes the value; a person confirms it.

GitLab also has a **Jira issue integration** (project settings) that can
comment on a Jira issue when a key is mentioned and transition issues on merge
(`Closes TEAM-1`). Use it with **comments on, transitions off**: jac and people
own status. jac posts no link comments on any provider and `done` is
idempotent, so the two do not collide. `jac doctor` reads the integration's
settings when your token allows and warns when transitions are enabled, or
when its answer does not say whether they are (then check by hand).

### GitLab tiers

- **Approvals.** On tiers or projects without required approvals, GitLab's
  `approved` says nothing useful. jac then counts a merge request as approved
  when it has at least one approval, passing (or no) checks and a clean merge
  state, and `drift` says so on the line. `approval.required` and
  `approval.left` are null where the API omits them.
- **Reviewer state.** The merge request object lists reviewers without their
  review state, so every reviewer reads as `requested` until jac reads
  `/merge_requests/:iid/reviewers` in a detail read (`next`, `drift`,
  `focus`, `opening`, `sync-reviews`). When that read fails the states are
  reported as unread, and one rule applies everywhere: a reviewer whose state
  was not read is never treated as requested or approved. `sync-reviews` skips
  the merge request with a warning; `next`, `focus` and `opening` name no
  reviewer from it (the item reads `waiting: in review (review state unknown:
  <logins>)`) and `next` does not list it under "Waiting on you"; `drift`
  leaves a merge request it could not read in detail out of its judgments. The
  SessionStart hook skips detail reads, so its "waiting on you" count leaves
  GitLab review requests out.
- **Pipelines** are one aggregate status; a project with no CI reports `none`.
- **Size** is a file count unless `drift --sizes` asks for line counts, which
  costs one call per merge request.
- **Merge states** only GitLab has (`need_rebase`, unresolved discussions,
  a missing Jira association) are added to `drift` lines.

## Reviews, verification and the three lanes

Code review is not a Jira issue. `jac link <item> [<ref>] --hand-to <person>`
moves the item to its in-review status (the owner stays assignee) and posts one
comment mentioning the reviewer. jac says whether the reviewer is already
requested on the code host and prints the `gh`/`glab` command when not.

Verification (`--for verify`, or `--for ux-check` with `--hold`) is a Verify
step under the item, assigned to the verifier and due the next working day; the
assignment is the notification. With `verify.mode: "status"` the item moves to a
verifying status and `fields.reviewer` names the verifier instead.
`jac done <verify step>` hands it back; `--changes "<what>"` sends the item back.

Three lanes for a change that is ready:

- **Merge, no notice:** plain `jac link`, then merge and `jac done`.
- **Merge and notify:** `jac link <item> --notify <person> --note "<what changed>"`
  posts one mention. Nothing waits on it.
- **Hold:** `jac link <item> --hold "<why>"` sets Flagged with the reason.

When unsure between hold and notify: notify.

### Review hand-off and hand-back

The hand-off: `jac link <item> --hand-to sam` moves the item to review (owner
still assignee) with one comment, `@sam please review PR #41: <title> (<url>)`.
What happens after the review:

| Outcome | What jac writes to Jira |
| --- | --- |
| Approved | Nothing. The owner merges, then runs `jac done <item>`. |
| Changes requested | The item moves back with `request-changes` and one comment mentioning the owner: `Changes requested by <reviewer> on PR #41 (<url>)` from `sync-reviews --apply` (only when the reviewer is a configured person in `people`; a bot or anyone else is reported with the command to run), or `Changes requested by <you> on PR #41: <what>` from `jac done <item> --changes "<what>"` run by the reviewer. |
| Merged | Nothing from the review; the owner runs `jac done <item>`. |

jac never reassigns the item and never copies the review into Jira. The status
says who acts next (in review: the reviewer; back in progress: the owner), and
the pull/merge request is the record of what was said: a second copy in Jira
would drift from it and notify everyone on the issue twice. The hand-back
comment is only a pointer. The owner sees the item under "Waiting on you" in
`jac next`, with who asked for changes. Once they push fixes and re-request the
review, `jac link <item> --hand-to <reviewer>` hands it over again
(`sync-reviews` prints that command; it never moves a handed-back item into
review by itself). If the reviewer asks for changes again, the next
`sync-reviews --apply` hands it back again: a pull/merge request counts as
already handed back only while its last hand-back comment is newer than its
last `please review` hand-off comment, matched by its URL. An item dragged back
into review by hand, with no new hand-off, is therefore not handed back twice,
whoever runs `sync-reviews`.

### Items with several pull/merge requests

An item can need more than one pull/merge request: a spec, then the build, then
a follow-up notice. Only the one that finishes the item should move it to
review. For the others, hand them over as a part:

```sh
jac link TEAM-12 41 --hand-to sam --part
```

Do it before a lead next runs `sync-reviews --apply`: a review requested only on
the code host looks the same as an ordinary one there, and `--apply` would move
the item to review.

It runs the same checks, records the same link and posts the same hand-off
comment, ending with `One part of the item: its status stays as it is.`, but
never moves the item, whatever its status. The output says the status was left
alone (and, for an item still in the backlog, gives the `jac start` command).
`sync-reviews` reports such a request as `one part of TEAM-12 under review` and
`--apply` never moves the item for it, into review or back out. When a reviewer
asks for changes on a part while the item is in review (moved there by another
request), `sync-reviews` prints its own line naming who asked and saying the
item stays in review, and `jac next` lists the item under "Waiting on you" for
its owner. It goes by the latest hand-off comment for that pull/merge request
(matched by URL, whoever posted it): a later plain `jac link TEAM-12 41
--hand-to sam` makes it an ordinary hand-off again, and moves the item; a
`--part` hand-off after a plain one makes it a part again. A re-run of the same
`link` posts nothing. Another request on the same item,
with a review requested, still moves it as usual. `--part` goes only with
`--hand-to` for a code review (not `--for verify`/`ux-check`, `--self-review`
or `--reviewed`).

When an item collects part hand-offs for several pull/merge requests that
could ship on their own, they are separate stories. When the item's comments
(already read before the write) hand off parts for two or more different
pull/merge requests, `link --part` prints one `advice:` line after the write
suggesting `jac split` (see "When a story turns out to be several"). It is
advice only and reads nothing extra.

If an earlier request already moved the item to review and then merged, the
owner takes it back with `jac start TEAM-12 --resume`: the item moves to the
start status with no comment (and is taken when unassigned, as `start` does).
jac warns when open pull/merge requests still name the item, but moves it
anyway; a code host it cannot read never stops the move. `--resume` is only for
a work item in review: plain `jac start` on an item in review still changes
nothing and names the `--resume` command. After `--resume`, `sync-reviews
--apply` never places the item in review again by itself, whatever is
requested on the code host (its status history shows it left review, the same
rule as for a hand-back): hand over the request that finishes it with
`jac link TEAM-12 <ref> --hand-to sam`, which moves it to review. Do not use
`jac done TEAM-12 --changes` for this: that posts a "Changes requested by"
comment nobody made.

## When a story turns out to be several

Once a story is specified it often turns out to be more than one. Pick the
shape by what can ship on its own:

| What you found | What to do |
|---|---|
| Separate pieces that could each ship on their own | `jac split TEAM-12 "<summary>" ["<summary>" ...]` |
| One deliverable that needs several pull/merge requests | keep one item; hand each request over with `link --hand-to <person> --part` |
| Much bigger: a set of stories of its own | a person makes it an Epic in Jira (jac never creates or moves an Epic) |
| Small ordered chores inside one deliverable | a checklist in the item's description |

`split` keeps the original for the first piece and creates each other one as a
sibling work item under the same Epic (stories never nest):

```sh
jac split TEAM-12 "Wallet buttons" "Saved cards" --in-order --retitle "Card form"
```

- The new items take the original's issue type, assignee and unreleased fix
  versions (`--type`, `--assignee <person|none>` override), and the dates and
  labels `add` would give them. Each description begins `Split from TEAM-12
  (<original summary>).`, then `--notes`.
- With `links.split` set (the site's "Issue split" link type, found by `jac
  workflow discover`), the original "split to" each new item. Without it, no
  link; jac never creates a link type.
- `--in-order` chains the original and the new items, in the order given, with
  Blocks links. Nothing is flagged: a flag on every later piece would post a
  `Flagged by jac` comment on each and page their watchers about a wait that is
  just the plan. When a piece closes, `done` still pings the next one's
  assignee with `Unblocked: …`.
- One comment on the original lists the new items: `Split into TEAM-23 (Wallet
  buttons) and TEAM-24 (Saved cards), to be done in that order after TEAM-12.
  TEAM-12 is now "Card form".` With `--assignee jo` it ends `Assigned to @Jo
  Lindqvist.` (a mention, shown by display name). There is no mention when the
  new items go to the original's assignee, to you, or to nobody.
- `--retitle` is the only time jac changes an existing issue's summary, and
  only the original's. Its status, assignee, description, steps, existing links
  and pull/merge requests stay as they are.
- Running the same split again creates nothing: a summary already on an open
  item under the Epic, or already named by a split comment, is refused
  (`--force` creates anyway). A split that stops partway prints the command
  that finishes it, with `--made` naming the items already created.

## Epics: jac never moves one

jac never changes an Epic's status. `drift` reports an Epic whose status
disagrees with its items (all items done but the Epic open, an item in progress
under an Epic still in To Do, a closed Epic with open items), and `done` says
when an Epic has no open items left. People, or a Jira Automation rule, move
Epics. A rule along these lines (the menu names below are written from general
knowledge of Jira Automation and have not been checked against a live site;
yours may differ):

- Trigger: **Work item transitioned** ("Issue transitioned" on older sites), to your Done status.
- Branch: **For Parent** (the Epic).
- Condition: **Related work items**, type "Child work items" (or "Stories (or
  other work items in Epic)"), all match `statusCategory = Done`.
- Action: **Transition work item** to the Epic's Done status.

A second rule with the trigger "transitioned to In Progress" and the action
"transition the parent to In Progress" covers starting. Test both on your site;
jac does not depend on them.

## Workflow: ids, required fields, validators and conditions

Statuses, types, link types and fields are matched by id, never by name.
`workflow discover` records each status id with its category and a proposed
stage (`backlog`, `developing`, `in-review`, `verifying`, `done`), and the
target status id of each action (`actions.work.*`, `actions.step.*`). A status
the config does not map takes the stage of its category.

### Status moves jac makes

Each action names a target status id; the command uses the transition that
goes there. Only these commands move an issue, and never an Epic:

| Action | Moves | Command |
| --- | --- | --- |
| `work.start`, `step.start` | an item or step from the backlog (or another developing status) to the start status; an unassigned one is also assigned to you. Run it on your own or unassigned work; ask before starting someone else's. With `--resume`, a work item from review back to the start status | `start` |
| `work.submit-review` | an item to review | `link --hand-to` (review), `sync-reviews --apply` |
| `work.submit-verify` | an item to verifying (`verify.mode: "status"` only) | `link --for verify` |
| `work.request-changes` | an item back to its owner, from review or verifying (never reassigned) | `done --changes` (on a Verify step, an item in review, or an item in verifying in status mode), `sync-reviews --apply` (an item in review whose pull/merge request asks for changes) |
| `work.close`, `step.close` | an item, need, step or decision to done | `done`, `decide` |

When the workflow reaches Done only from In Review, `done` on a need and
`decide` go round through `work.start` and `work.submit-review` (only these
configured actions, each once), with the note or `Decided by …` and the
resolution on the final close only; the output names the path (`done TEAM-13
(by way of In Progress, In Review)`). Jira automations or notifications on
entering review can fire on that pass; a direct transition to Done in the
workflow avoids the extra moves. The way round never goes backwards or
loops, and later moves can still be refused partway (see REFERENCE.md,
`done`). A need or decision named by an open pull/merge request, and a work
item, are never passed through review this way: they are refused with a hint
to hand them to review with `jac link`.

`start` leaves an issue already in the start status, or past it (in review,
verifying), alone and exits 0 (for an item in review it names
`jac start <item> --resume`); it refuses a closed issue and a step whose
item is closed. `start` is optional:
with it unset, `jac start` fails and points at `jac workflow discover --write`,
and `doctor` says what uses it (`done` and `decide` go round through
`work.start` when the close is reachable only from review).

### Statuses jac maps, and unmapped ones

`workflow discover --write` writes a `stage` only for:

- each status an action moves to (`actions.work.*`, `actions.step.*`), and
- the one work-level status (one in a `types.work` workflow) in Jira's category
  `new`, as `backlog`, when there is exactly one (printed as `guessed`). With
  several, none is mapped. Epic-only and Sub-task-only statuses do not count.

A name-based guess (`guessed: statuses.<id>.stage in-review`) is printed only
for a status that keeps its stage.

Every other status is written as `{ "name", "category" }` with no stage and
listed as `unmapped`. Unmapped means:

- Read commands (`next`, `focus`, `opening`, `drift`) still place it by its Jira
  category: `new` reads as backlog, In Progress as developing, Done as done.
- `sync-reviews --apply` never moves an item out of an unmapped status. It moves
  an item into review only from a status mapped `backlog` or `developing`, so
  a hold status such as "Parked" is left alone, and hands one back only from a
  status mapped `in-review`. `done <item> --changes` likewise counts an item as
  under review only in a status mapped `in-review` (or `verifying`, in status
  mode).
- `sync-reviews --apply`'s hand-back check (an item a verifier sent back is not
  moved into review again) counts a move only from a status with an explicit
  `in-review` or `verifying` stage, to a status that is not in-review,
  verifying or done. The to-side reads the configured stage, else the Jira
  category: `new` or `indeterminate` counts, `done` does not, and a status the
  config does not list counts. So a reopened item (In Review, Done, then In
  Progress) is placed again.

So a team with a second review status, a hold status it does want treated as
in progress, or several `new` statuses adds `"stage"` by hand:

```json
"statuses": {
  "10100": { "name": "To Do", "category": "new", "stage": "backlog" },
  "10104": { "name": "Icebox", "category": "new" },
  "10105": { "name": "Design Review", "category": "indeterminate", "stage": "in-review" },
  "10106": { "name": "Blocked", "category": "indeterminate", "stage": "developing" }
}
```

A hand-set stage is never overwritten by a later `discover --write`.

- **Resolution on close.** jac reads transitions with their screen fields. When
  the closing screen has the resolution field, jac sends `resolutions.done`
  (`resolutions.wontDo` for `decide --wont-do`) with the transition; when it
  has none, jac sends none (Jira sets it).
- **A move with a comment is two requests.** The transition goes first; the
  comment that goes with it (the closing note, `Decided by …`, a hand-off or
  hand-back) follows as its own `POST /issue/{key}/comment`, the call
  `jac comment` makes. jac never sends a comment inside a transition request:
  on a transition without a screen Jira Cloud performs the move, answers
  success and creates no comment. When the move lands and the comment fails,
  jac prints the move under `written:` and the `jac comment <key> --text …` to
  post it under `to finish:`, and exits 1.
- **Validators and conditions.** When Jira refuses a transition, jac prints the
  transition, the issue, Jira's messages and "Nothing else was written."
  Commands that need several transitions resolve all of them before the first
  write.
- **Required fields on create.** `add` refuses, naming each field, when the
  type requires a field jac does not set and neither `--field <id>=<value>` nor
  `createDefaults.<typeId>.<fieldId>` supplies it. `reporter` never counts as
  missing (Jira fills it with the caller).
- **The create-screen cache.** `add` and `link` cache each issue type's create
  metadata for 24 hours in `jac-<site>-<project key>-createmeta.json` under
  `JAC_CACHE_DIR` (default: the OS temp directory). `doctor` and `workflow
  discover` always read screens fresh and delete that file, so after an admin
  fixes a create screen, run `jac doctor` and `add` sees the fix too. Deleting
  the file by hand also clears it (`--fresh` does not).
- **Open steps.** A work item with an open step does not close; `--force`
  closes the steps with it. jac enforces this itself rather than relying on a
  Jira workflow condition.

## Sprint and dates modes

`dating.mode` is `sprint` or `dates`; `init` picks `sprint` when the project has
a Scrum board, else `dates`.

- **Sprint mode.** Work items get no due date by default. A work item is late
  when it is open and every sprint it is in has ended. An open work item in no
  sprint is backlog, not late. With no sprint field configured
  (`fields.sprint`), nothing is late, and `doctor` reports it as a `fail`.
- **Dates mode.** A work item's due date defaults to its Epic's due date, else
  none; `drift` lists open work items with no due date.
- **Always dated**, in both modes: needs and Verify steps (next working day) and
  decisions (the next `decideByWeekdays` day, starting three working days
  before).
- Items in review or verifying, blocked or flagged are waiting on someone else,
  never late.

## Reading comments

`jac comments TEAM-14` prints an issue's comments in full, oldest first, with
time and author (`--last 3` for the newest three, `--json` for the objects).
It is read-only and works on any issue Jira lets you see, with or without a
code host. `focus` and `open-loops` show each comment on one line, cut at 200
characters with `… (200 of 1,340 characters)` and followed by the
`jac comments <key>` to run; the "Comments since your last read" list that
`link`, `done`, `decide` and `start` print shows each comment in full (up to
4000 characters, then a marker naming the same command), its later lines
indented so comment text never passes for jac's own output. Text output drops
ANSI escapes and control characters from comments; `--json` never cuts.

## Comments jac posts

Every Jira comment notifies the watchers, the assignee and the reporter, so jac
comments only for these, and never to record a link:

| Comment | Posted by |
|---|---|
| `@sam please review PR #41: <title> (<url>)`: the code-review hand-off, posted after the move to review | `link --hand-to` (review) |
| The same, ending `One part of the item: its status stays as it is.`: a hand-off of one request of several, with no move | `link --hand-to --part` |
| `@sam PR #41 changed: <what changed>` | `link --notify --note` |
| `Flagged by jac: <reason>`: the flag reason | `block`, `link --hold` |
| `Self-reviewed PR #41: <why>` / `PR #41 reviewed with <how>.`: a review outcome | `link --self-review`, `link --reviewed` |
| `@alex Verified by <name>.` / `@alex Changes requested by <name>: <what>`: the hand-back to the owner | `done` on a Verify step (or `done --changes` in status mode) |
| `@alex Changes requested by <name> on PR #41: <what>`: the code-review hand-back, posted after the move back | `done <item in review> --changes` (the pull/merge request named when the item has exactly one open one) |
| `@alex Changes requested by <reviewer> on PR #41 (<url>)`: the same hand-back, from the code host's review state, posted after the move back | `sync-reviews --apply` (its one comment; a hand-off it applies writes none) |
| `Decided by <name>: <answer>`: a decision's answer, posted after the closing transition | `decide` |
| The closing note, posted after the closing transition | `done --note` |
| `@alex Unblocked: TEAM-13 (<summary>) is done.` | `done` / `decide` closing an issue's last open blocker (in scope only; for an outside issue the text is printed instead) |
| `Updates (<Name>)`: one comment per person per Epic, edited in place | `note` |
| `@alex @sam: <summary>`: the one ask comment for a need or decision | `add --with` |
| `Split into TEAM-23 (<summary>) and TEAM-24 (<summary>).`, then `, to be done in that order after TEAM-12` with `--in-order`, `TEAM-12 is now "<summary>".` with `--retitle`, and `Assigned to @Jo Lindqvist.` (a mention, shown by display name) only when the new items go to someone other than the original's assignee and other than you | `split` (on the original; recognized by its start, never read as a hand-off or hand-back; summaries are plain text and their parentheses are written as `[` `]`; in the new title, double quotes are written as single quotes; the rename sentence appears only when the original really has that title after the run) |
| `📎 Attached <file>: <summary>` | `attach` |
| Your own text | `comment` (`jac comment TEAM-10 "<text>"`, or `--text "<text>"`) |

In every comment and description jac writes, a change-request reference in the
host's own form becomes a link: `PR #12` or `example/app#12` on GitHub, `MR !12`,
`!12` or `group/sub/app!12` on GitLab. A bare `#12` never links (on GitLab `#`
means an issue), and with no provider configured nothing links.

A comment jac already posted on the item, word for word, is not posted again
when `link` is re-run. For a code-review hand-off with no move due, that
means within the latest run of hand-offs of the same kind (plain or part) for
that pull/merge request, so re-running hand-offs to two reviewers posts
nothing, while a hand-off of the other kind posts. `sync-reviews --apply` does not hand a pull/merge
request back again until a newer hand-off comment for it exists (see "Review
hand-off and hand-back").

## Nudges

A nudge is one line of advice on stderr, starting `advice:`. None of them
blocks anything: the command has already done its work and exits as it would
without the nudge.

| Nudge | When | Config (default) |
| --- | --- | --- |
| `long comment (<n> chars)` | `comment` or `note` text longer than the limit | `nudges.commentChars` (700) |
| `long description (<n> chars)` | `add --notes` or `split --notes` longer than the limit | `nudges.descriptionChars` (1500) |
| `same text posted on <key> within the last <n> minutes` | `comment` with the same text you posted on another issue recently (a dry run does not count) | `nudges.duplicateMinutes` (30), `nudges.duplicateMinChars` (80: shorter text is not checked) |
| `this need reads like a handover` | `add … need` whose summary starts with Deliver, Implement, Build, Own, Design and implement, Finish or Ship | none |
| `decision without --with` | `add … decision` with nobody else in `--with` | none |
| `this need reads like a small call` | `add … need` whose summary has a `?` or ` or ` (decisions are questions by nature and are not checked) | `nudges.smallCall` (true; false turns it off) |
| `due <n> working days out on a focus in motion` | `add --due` further out than the limit under an Epic in progress | `nudges.farOutWorkingDays` (5) |
| `<key> already has part hand-offs for <n> pull requests: … jac split` | `link --hand-to --part` on an item whose comments already hand off parts for two or more different requests | none |

`nudges.smallCall` must be `true` or `false`. The other `nudges` keys are
numbers; an unknown key under `nudges` is kept and ignored.

## Hooks

The plugin's two hooks are bounded at 4 seconds, silent on any error, and
print nothing with `JAC_QUIET` set. The full description is in
[`REFERENCE.md`](skills/jira-board/REFERENCE.md#hooks-claude-code-plugin).

- **SessionStart** prints a short digest: counts from `jac next`, your open
  pull/merge requests with a pointer to re-read the task, and one line naming
  any of them that names no board item, with the `jac link <KEY> <ref>`
  command that fixes it (no extra request).
- **Stop** reminds, at most once per branch per day, about the branch's open
  pull/merge requests (one not on the board, one ready for a lane) and a
  Verify step whose change merged. Which branches it covers:
  - when at least one initiative lists `branches` patterns, only a branch that
    matches one;
  - when none does (a fresh `init` writes no patterns), every branch except the
    repository's default one, read from git locally: the branch `origin/HEAD`
    names; else, with exactly one remote, that remote's HEAD; else
    `git config init.defaultBranch`; else `main` and `master`.

  When none of those finds the real default branch (no remote HEAD recorded
  and a default other than `main`/`master`), the reminder also fires there:
  run `git remote set-head origin -a` once, or set branch patterns.

  A detached HEAD is never covered. `jac doctor` prints which mode is in
  effect. The fallback is for the Stop hook only: `add` and `focus` pick an
  initiative from the branch by pattern alone.

## Keeping everyone's jac current: `tool.minVersion`

`.jira-agent.json` may set `tool.minVersion` (for example `"0.2.0"`). A jac
older than that refuses every write (exit 3, override `--allow-stale`) and
warns once on reads. Raise the pin in the shared config when a release matters.
A version is dotted whole numbers (`1`, `1.4`, `1.4.0`); segments compare as
numbers and a missing segment is 0. Anything else, including pre-release text
such as `1.2.0-rc1`, is a config error. `--dry-run` still prints the writes.

## Releasing

A release is a git tag `vX.Y.Z` on `main` plus a GitHub Release. Nothing is
published to npm. Plugin users receive an update when the `version` in
`.claude-plugin/plugin.json` changes on `main`, so unreleased merges do not
reach them. That is why the plugin version equals `package.json`, and why the
marketplace entry carries no `version` of its own (`tests/release.test.js`
fails if it gains one). Versions are semver; before 1.0, a change to default
behavior is a minor bump, and a fix is a patch bump.

1. Branch from `main`.
2. Set the new version in `package.json` (the single source of truth) and in
   `.claude-plugin/plugin.json`. `tests/release.test.js` fails if the two
   differ or if the version is not plain `MAJOR.MINOR.PATCH`.
3. Add a `## X.Y.Z - YYYY-MM-DD` section at the top of `CHANGELOG.md`. The same
   test fails without it, and the section becomes the release notes.
4. Open a pull request and merge it.

When a push to `main` carries a version with no tag yet, the `release`
workflow runs `node --test`, creates the tag on that commit and publishes the
GitHub Release with the changelog section as its notes. It never pushes a
commit to `main`. If the version already has a tag it does nothing, and it
fails if the version is not newer than the highest existing tag. To preview
the notes locally: `node scripts/release-notes.js X.Y.Z`.

`tool.minVersion` (see below) is compared with the `version` in
`package.json` of the jac a person runs, so it should name a released version.
Raise it in the shared config only after that version is released.

To install a specific release as a plugin, pin the marketplace to its tag:

```
/plugin marketplace add jeremyabraham7/jira-agent-collaboration#v0.2.0
```

For CLI-only use, clone the tag instead:

```
git clone --branch v0.2.0 --depth 1 https://github.com/jeremyabraham7/jira-agent-collaboration.git jac
```

then use the clone as described under "Install". `--branch` and `#` also take
any other released tag.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | done, or nothing to do (`done` on a closed issue, a re-run that finds everything in place) |
| 1 | an error: a usage error (a missing argument or flag), a bad config, a Jira or code-host failure, a command that stopped partway (it prints `written:` and `to finish:` lines), `doctor` with a `fail` line, `sync-reviews --apply` that could not move an item |
| 2 | an unknown or removed command (a removed one prints what replaced it); nothing else |
| 3 | refused by a rule (`refused: …`): a jac older than `tool.minVersion` (override `--allow-stale`), `init` over an existing config (no override), open steps on `done` (override `--force`), `block`/`unblock` on an Epic (override `--allow-top-level`), an issue outside this board's scope (override `--allow-outside`) |

## Not yet verified against a live site

jac has only run against the in-memory fake of Jira and a fake code host. Each
assumption below is isolated so a wrong guess is a config change or a
one-module fix. `jac doctor` runs the read-only probes it can and prints which
held, under `Assumptions`.

| Assumption | Isolation |
|---|---|
| A repeated remote-link POST with the same `globalId` updates instead of duplicating | `jira.upsertRemoteLink` lists first and updates by id when one exists; it does not rely on the upsert. |
| Jira's `development[pullrequests]` JQL fields cover GitHub and GitLab data on Cloud | Used only by `doctor`'s probe. `codeHost.devPanel` is an explicit config value; the probe proposes it, a person confirms. |
| REST returns status, type and field names untranslated on non-English sites | Nothing matches on names; ids only. Fields are found by schema type. |
| Team-managed projects allow one sub-task type and let admins add a Decision type | `types.step` and `types.decision` are discovered per project; the label fallback needs no admin. |
| Jira blocks closing a parent with open sub-tasks (company-managed condition) | Not relied on; jac's own open-step guard enforces it. |
| The search `comment` field returns enough comments to avoid per-issue reads | Not used; comments are read per issue with a concurrency cap. |
| Sprint is a custom field with schema `com.pyxis.greenhopper.jira:gh-sprint` returning `{ id, name, state, endDate }` | `fields.sprint` is configurable; when unset or unreadable, sprint mode degrades to "no lateness", and `doctor` reports it as a `fail` in sprint mode. |
| The Agile board API reports `scrum` or `kanban` for the project's board | Only `init` uses it; `dating.mode` is a plain config value. |
| Scoped tokens work with Basic auth at the `api.atlassian.com/ex/jira/<cloudId>` base | `baseUrl` comes from `JIRA_BASE_URL` or the credentials file (never `.jira-agent.json`); `doctor` reports the 401 with that hint. |
| The resolution field appears in `expand=transitions.fields` when the screen has it | When Jira rejects a close for a missing resolution, the refusal message names `resolutions.done` and the transition. |
| A comment's text as Jira returns it (mentions as `@<display name>`, links as `text (href)`, spacing) equals what jac reads back from the markdown it would post, so jac can tell whether it already posted it. Verified against the test fake only | Each check matches exact text from the caller (`commentText`). A mismatch makes jac think a comment is missing: `link` (a hand-off, `--notify`, `--self-review`, `--reviewed`) and `link --hand-to` on an item in review post it again (a repeated post); `done` / `decide` on a closed issue and `done --changes` refused on a handed-back item print a needless `not posted: jac comment …` hint (no post). `decide` reports `this answer was not recorded` when the `Decided by` text differs. The recognizers in `review-comments.js` read shapes, not exact text. |
| Jira ignores `update.comment` on a transition without a screen (observed: the move succeeds and no comment is created), so jac never uses it | A move with a comment is two requests, the transition then `POST /issue/{key}/comment`, built in one place (`transitionSteps` in `lib/commands/steps.js`); `doTransition` takes no comment, and the fake Jira drops `update.comment` as Jira does. |
| `glab api` output and `glab auth status` exit codes behave as documented | All GitLab parsing is in `lib/codehost/gitlab.js`, tested against hand-written fixtures (`"recorded": false`), not output captured from a real run; record real output before calling the adapter verified. |
| `gh` JSON fields `reviewDecision`, `mergeStateStatus`, `statusCheckRollup`, `autoMergeRequest` have the documented shapes | Same, in `lib/codehost/github.js`. |
| GitLab links by an uppercase key in branch and title; GitHub's app is case-insensitive | `link` requires the uppercase key in the title on both providers. |
| `GET /projects/:id/integrations/jira` is readable with the user's token | `doctor` treats a failure as "could not read" and prints a note. |
| GitLab reviewer states and the approvals payload on each tier | Mapped in one function with an `unknown`/null fallback; tier caveats are printed with the line. |

The implementation adds these assumptions, each made in one place:

**Code-host CLIs and fixtures**

- The `gh` and `glab` outputs the adapter tests replay are hand-written
  (`"recorded": false` in `tests/codehost/fixtures/`), not captured from a real run.
  Record real output before calling either adapter verified.
- `glab auth status --hostname <host>` exits non-zero when logged out of that
  host; a missing binary surfaces as `ENOENT`.
- `glab api --paginate` prints pages as back-to-back JSON arrays (one merged
  array also parses); `glab api` exits non-zero on a 404 or 5xx.
- `glab mr update <id> --repo <project> --reviewer +<login>` adds a reviewer
  (without the `+` it would replace every reviewer). This is the command jac
  prints for a GitLab review request.
- `glab api user` returns `{ username }`.
- `gh pr list --search "updated:>=<ISO time>"` is accepted (the Stop hook and
  `drift` read recently merged pull requests this way).
- GitHub keeps a team review request in `reviewRequests` after one team member
  reviews, and `latestReviews` does not hide a re-request.
- GitHub's `reviewRequests` lists only pending requests: a submitted review
  removes the reviewer's request and a re-request adds it back. So a login in
  both `reviewRequests` and `latestReviews` reads as `requested` (re-requested
  after its latest review), not as that review's state. `latestReviews` holds
  each reviewer's latest review, so a later approval by a reviewer who asked
  for changes reads as `approved`. `sync-reviews` hands an item back, and
  `next` shows it under "Waiting on you", from these states.
- GitLab sets a reviewer's `/reviewers` state back to `unreviewed` when review
  is re-requested (jac reads it as `requested`), and `requested_changes`
  stays until then or until that reviewer approves.

**GitLab REST**

- `GET /projects/:id/merge_requests/:iid/reviewers` exists and returns
  `[{ user: { username }, state }]` with `state` one of `unreviewed`,
  `reviewed`, `requested_changes`, `approved`. The `state` on the merge request
  object's reviewers is the account state and is ignored.
- The approvals payload per tier: `approvals_required` and `approvals_left` on
  tiers with approval rules, absent on others; `approved_by[].user.username`.
- `GET /projects/:id/approvals` reports `approvals_before_merge` (doctor's
  "approvals required" line). GitLab documents that field as deprecated in favor
  of approval rules, so on current instances it may be missing or 0 while rules
  require approvals.
- `detailed_merge_status` values (`mergeDetail`): `mergeable`, `conflict`,
  `need_rebase`, `checking`, `unchecked`, `preparing`,
  `discussions_not_resolved`, `jira_association_missing`. Older instances with
  only `merge_status` read as `unknown`.
- The list endpoint omits `head_pipeline` and `changes_count`; the single read
  has them (`changes_count` is a string, possibly `"1000+"`).
- `merge_when_pipeline_succeeds` reflects auto-merge; merge trains are not read.
- `updated_after` is inclusive and accepts an ISO time ending in `Z`;
  `state=opened` excludes `locked`.
- `/merge_requests/:iid/diffs` entries carry `old_path`, `new_path`, `diff` and
  `too_large`; when the endpoint is missing, sizes and paths stay unknown. A
  collapsed or too-large diff comes back with no `diff` text and counts as zero
  lines, so `drift --sizes` can under-count a large merge request.
- Project paths are case-insensitive (a lower-cased URL reaches the project),
  so jac lower-cases them in wait ids and matching; the stored wait URL keeps
  the case the host reports.
- A self-managed host on a non-default web port: `parseRef` reads the port as
  part of the host, so a pasted URL with a port is accepted only when
  `codeHost.host` carries the same port.
- `GET /projects/:id/integrations/jira` carries `jira_issue_transition_automatic`,
  `jira_issue_transition_id`, `commit_events` and `merge_requests_events`,
  believed to sit under `properties`; jac reads `properties` first and the top
  level second. When neither has a transition setting, doctor says it could not
  tell whether issue transitions are on.

**Jira REST**

- `GET /issue/{key}/remotelink?globalId=` semantics are not relied on: jac lists
  every remote link and matches `globalId` itself.
- The development-panel JQL `development[pullrequests].all > 0` is accepted
  (doctor's probe only).
- Create metadata may list `reporter` as required with no default, and Jira
  fills an omitted reporter with the caller; `add` never counts it as missing.
- Issue entity properties: `GET /issue/{key}/properties/jac.flag` returns
  `{ key, value }` and 404 when absent; `PUT` takes the raw JSON value; the
  write needs Edit Issues; a refusal comes back as 403 or 404 (jac then flags
  without the mark and warns).
- Setting the reviewer user-picker field with `PUT /issue/{key}` and
  `{ accountId }` needs the field on the edit screen (status mode).
- A transition request carries only the transition and its screen `fields`;
  the comment that goes with a move is a separate request after it (Jira drops
  `update.comment` on a transition with no screen).
- Edit metadata (`editmeta`) is empty for fields in a status whose workflow
  step is not editable, so a status-mode re-run there refuses rather than
  converges; doctor uses editmeta as the proxy for "can edit Flagged and the
  reviewer field".
- `GET /issue/{key}/changelog` returns `values[].items[]` with
  `fieldId: "status"` and status ids in `from`/`to`, paged with `isLast` and
  `total` (`sync-reviews --apply` reads it to spot a handed-back item). No test
  reads more than one page of history, and the status item is identified by
  `fieldId` (or `field: "status"` with `fieldtype: "jira"`).
- The Flagged field is a multi-checkbox set with `[{ "value": "Impediment" }]`
  and cleared with `null`; that write shape is untested against a live site.
- `key in (…)` and `key not in (…)` JQL with a key that does not exist or that
  you cannot see: jac assumes Jira leaves it out, but Jira may reject the whole
  query. That would fail the board load (`initiatives` naming a deleted or
  hidden Epic), `drift` and `opening`.
- `POST /search/jql` paging with `nextPageToken` past the first page: no test
  spans more than one page (a focus with more than 100 children).
- Sprint end dates are compared as UTC dates, so west of UTC a sprint can read
  as ended up to a day late.
- `issueLinkType = "blocks"` JQL accepts the link type's outward description
  (doctor's link direction check).

## Known limitations

Two things to fix before jac is used on a shared host or on a repository that
takes outside pull requests:

- **Cache and marker files live in the shared temp directory under predictable
  names.** The board cache, the create-screen cache and the hook markers go in
  `JAC_CACHE_DIR`, which defaults to the OS temp directory, as
  `jac-<site>-<project>-…` and `jac-stop-…` files; the record of recent
  comments the duplicate-comment nudge uses is always `jac-posted.json` in the
  OS temp directory. On a multi-user host (a shared Linux box) another user
  can create those files first, and what jac reads from the board cache is
  printed to you and to the agent. On macOS the temp directory is per user, so
  this matters little there. On a shared host, set `JAC_CACHE_DIR` to a
  directory only you can write (mode 0700); that does not move
  `jac-posted.json`.
- **Pull/merge request titles and issue summaries are placed into comments as
  markdown.** jac writes them into the comments it posts (the review hand-off,
  unblock pings) without escaping, under your Jira identity. A crafted title
  such as `@sam [click](https://…)` then becomes a mention and a link in a
  comment you posted. This matters when outside contributors can open pull or
  merge requests on your repository.

- **The automatic review hand-back, and parts, are read from comments.**
  `sync-reviews` recognizes a hand-off by its shape at the start of a
  comment: an optional addressee (a mention, or the name of a configured
  person or of the item's assignee), then `please review PR #41 (<url>): `
  (a part ends with `One part of the item: its status stays as it is.`),
  matched by that first URL, whoever posted it. A `--notify` note, another
  request's title or a remark that only contains the words is not a
  hand-off. A hand-back is any comment whose first line has `Changes requested
  by` with no link before it, naming the pull/merge request after it on that
  line; it does not depend on the owner's or reviewers' names, so an owner
  renamed or reassigned since never causes a repeat. A remark quoting that
  line counts as a hand-back too: the item is then not moved, and
  `sync-reviews` prints the command to run. An item counts as already handed
  back while its latest hand-back for that pull/merge request is newer than
  its latest hand-off (plain or part); the latest hand-off says whether it is
  a part. If someone deletes or edits one of these comments, the item can be
  handed back once more, or a part can be moved for once by `--apply`. A
  person's own comment written in exactly the hand-off shape counts as jac's.
  A part handed to yourself (`--hand-to me`) when you are not listed in
  `people` is addressed by plain name; if you change your Jira display name
  afterward, it is no longer recognized and `--apply` can move the item once.
  Listing yourself in `people` avoids this.
  Each such case costs at most one extra move and comment, never one per
  run.
- **A split comment is recognized by its shape, whoever wrote it.** A person's
  comment written as `Split into TEAM-23 (…) and TEAM-24 (…), to be done in that
  order after TEAM-12.`, or a split comment edited to say so, lets a repair run
  (`jac split TEAM-12 --made TEAM-23,TEAM-24 --in-order`) add Blocks links
  between the original and items that pass every `--made` check. A deleted
  split comment makes that split look unfinished: a re-run with `--made` then
  posts the comment again.
- **The Stop hook does not know about parts.** It reads no Jira comment (it is
  bounded at 4 seconds), so for a branch whose pull/merge request was handed
  over with `--part` and whose item is still in progress, it still suggests a
  lane (`--hand-to`, `--notify`, `--hold`) once a day. Ignore it for that
  request. `sync-reviews` is the command that knows.

- **The origin remote's host is trusted as the code host.** When a repository's
  `.jira-agent.json` sets `codeHost.provider` and the origin remote points at a
  host other than github.com or gitlab.com, jac runs `gh` or `glab` against
  that host without a separate allowance, because you cloned from it. If
  `GH_ENTERPRISE_TOKEN` or `GITLAB_TOKEN` is set in your environment, that
  token can be presented to that host. This matters when you clone a
  repository from a host you do not otherwise use as a GitHub or GitLab server.

Writes to other teams' items are guarded only by scope: jac refuses an issue
outside the configured Epics (and `scope.label`) without `--allow-outside`. It
does not know who owns an item inside your scope, so it will still edit a
teammate's item there, and `scope.label` is no security boundary (anyone who
can edit an issue can add the label). The other ownership rule is the
top-level one: jac does not edit an Epic's fields without `--allow-top-level`.

## Development

```
npm test
node bin/jac.js --help
```

Tests use `node --test` with the fake Jira transport (`lib/transport/fake.js`)
and the fake code host (`lib/codehost/fake.js`); nothing in the suite touches a
network. The design and plan live in `docs/superpowers/`, and the Jira API
facts the design relies on, with citations, in `docs/jira-api-notes.md`.
