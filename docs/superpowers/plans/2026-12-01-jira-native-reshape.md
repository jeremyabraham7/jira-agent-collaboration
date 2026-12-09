---
status: implemented
created: 2026-12-01
implemented_by: feat/initial-build
spec: docs/superpowers/specs/2026-12-01-jira-native-reshape-design.md
supersedes: docs/superpowers/plans/2026-11-23-jira-agent-collaboration.md
---

# jac Jira-Native Reshape Implementation Plan

> Historical: shipped in feat/initial-build (draft pull request #1). The README and `skills/jira-board/REFERENCE.md` are the current reference.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move jac onto Jira's own constructs (Epic > standard issue > step, kind by type or label, facts in fields and links, workflow by id with resolution, sprint-aware dating) and put GitHub and GitLab behind one code-host boundary.

**Architecture:** A new model (`board`, `types`, `stage`, `lateness`, `find`) and a new `lib/codehost/` boundary are built beside the old model. Commands are then ported one at a time, each switching to the new board and the code-host interface together and rewriting its own tests. The last code task deletes the old model. The suite is green after every task.

**Tech Stack:** Node >= 20 (CommonJS), global `fetch`, `node:test` + `node:assert/strict`, `gh` and `glab` CLIs (optional, via `child_process.execFile`).

**Spec:** `docs/superpowers/specs/2026-12-01-jira-native-reshape-design.md`. API facts: `docs/jira-api-notes.md`. Executors read both.

## Why this order

The old fixture (`tests/fixtures/team-board.json`) and old snapshot are shared by every command test, so the model cannot be swapped in one step without a red suite. Instead:

1. **Phase 0** makes the baseline green (12 tests are canceled today) and lands fixes that do not depend on the reshape.
2. **Phase 1** builds the code-host boundary as a library with no command wiring. Nothing else changes, so nothing breaks.
3. **Phase 2** builds the Jira foundation beside the old one: config keys, fake Jira features, API methods, the new model and a new fixture.
4. **Phase 3** ports commands. Each task moves one command (or a small group) to `ctx.board()` and `ctx.codeHost`, deletes or rewrites that command's old tests, and moves its line from the old end-to-end dry-run test to the new one. Porting a command to the new model and to the code-host interface in the same task avoids touching every command twice.
5. **Phase 4** deletes the old model and writes the documentation.

## Global Constraints

- Node >= 20, `"type": "commonjs"`, zero runtime and dev dependencies. Tests: `node --test` (whole suite) or `node --test tests/<file>`.
- Jira Cloud REST v3 only; rich text is ADF; search is `POST /rest/api/3/search/jql` with `nextPageToken`.
- Every write accepts `--dry-run`: prints `DRY RUN <METHOD> <path>` plus the JSON body and sends nothing. There is no delete command for issues.
- No company, person, product or repository names in code, examples or docs. Examples use `TEAM-...`, `alex`, `sam`, `jo`, `example.atlassian.net`, `example/app`, `group/sub/app`, `gitlab.example.com`.
- U.S. English everywhere. No effort or time estimates in any document.
- Nothing matches Jira statuses, issue types, link types or fields by name. Ids only; names are for display.
- No fact is read from description or comment prose. `lib/model/meta.js` is not imported by any new or ported file.
- jac never writes to the code host and never moves an Epic's status.
- Comment budget (spec section 14): a ported command posts a comment only where the spec lists one.
- User-facing text uses the adapter's noun and reference (`PR #12`, `MR !12`); code and config say `changeRequest` / `cr` / `codeHost`.
- New and ported code reads `ctx.board()` and `ctx.codeHost`; it never reads `ctx.snapshot()` or `ctx.gh`.
- While both models exist: every command a task ports is removed from `tests/e2e/dry-run.test.js` and added to `tests/e2e/dry-run-v2.test.js` in that task. `tests/docs.test.js` requires a `### ... <name>` heading in `skills/jira-board/REFERENCE.md` for every key of `COMMANDS`; a task that adds a command adds a one-line heading stub (Task 26 writes the real text). Hidden aliases live in a separate `ALIASES` map in `lib/cli/main.js`, not in `COMMANDS`.
- Dates in tests are pinned: `JAC_TODAY=2026-11-23`, `JAC_NOW=2026-11-23T12:00:00.000Z`.
- **Commits:** one commit per task unless a task says otherwise. Every commit carries the repository owner's configured git identity only, with no `Co-Authored-By`, session-link or other attribution trailers. Do not push.

## Review Focus

1. **A change request that names two item keys.** `sync-reviews` and `link` (when the item is inferred) must report it and place nothing (tests in Tasks 17 and 20).
2. **Jira rejects a closing transition** (validator, condition or missing resolution) part-way through a command. Nothing else is written and the message names the transition and the issue (tests in Tasks 8 and 15).
3. **A self-managed GitLab remote with nested groups** (`git@gitlab.example.com:group/sub/app.git`). The project is `group/sub/app` and URLs use `/-/merge_requests/<iid>` (tests in Tasks 3 and 5).
4. **The code-host CLI is missing, logged out or hangs.** Read commands still print the Jira data with one "unavailable" line; hooks return nothing within their bound (tests in Tasks 4, 18 and 23).
5. **An issue jac's config does not know:** unmapped status, unknown type, no sprint field, assignee not in `people`. Every read command renders it (stage from category, kind `other`, display name) instead of throwing (tests in Tasks 8 and 10).

---

## Phase 0 — Baseline

### Task 1: Green baseline for hooks

Today `node --test` reports `# pass 324` and `# cancelled 12`. `boundedBy` un-references its timer, so the test that hands it a never-settling promise empties the event loop and Node cancels the rest of `tests/hooks.test.js`.

**Files:**
- Modify: `hooks/common.js` (`boundedBy`)
- Test: `tests/hooks.test.js` (no test is rewritten; the 12 canceled ones must now run)

**Interfaces:**
- Produces: `boundedBy(work, timeoutMs) -> Promise<value|null>`; the timer is cleared when `work` settles and is not un-referenced.

- [ ] **Step 1: Confirm the failure.** Run `node --test tests/hooks.test.js`. Expected: `# cancelled 12`, error "Promise resolution is still pending but the event loop has already resolved".
- [ ] **Step 2: Add a test** in `tests/hooks.test.js`:

```js
test('boundedBy resolves null on timeout with nothing else keeping the loop alive', async () => {
  const { boundedBy } = require('../hooks/common');
  assert.equal(await boundedBy(new Promise(() => {}), 20), null);
  assert.equal(await boundedBy(Promise.resolve('x'), 20), 'x');
  assert.equal(await boundedBy(Promise.reject(new Error('no')), 20), null);
});
```

- [ ] **Step 3: Remove the `timer.unref()` call** in `boundedBy`; keep `clearTimeout` on both settle paths.
- [ ] **Step 4: Run** `node --test`. Expected: `# cancelled 0`, `# fail 0`, 337 tests pass.
- [ ] **Step 5: Commit** `fix: keep the hook timeout timer referenced`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 2: Transport, exec and re-read fixes

**Files:**
- Create: `lib/time.js` (move `parseJiraTime` here; `lib/model/snapshot.js` re-exports it)
- Create: `lib/exec.js`
- Modify: `lib/transport/rest.js`, `lib/reread.js`, `lib/cli/context.js`, `lib/commands/setup.js` (use `lib/exec.js`)
- Test: `tests/exec.test.js` (new), `tests/transport/rest.test.js`, `tests/commands/link-pr.test.js` (one new re-read case)

**Interfaces:**
- Produces: `promisedExec(execFile, cwd, { timeoutMs = 15000, maxBuffer = 10 * 1024 * 1024 } = {}) -> ((cmd, args, opts?) => Promise<string>) | null`. A timed-out call rejects with an error whose `code` is `'ETIMEDOUT'`.
- Produces: `parseJiraTime(value) -> number|null` from `lib/time.js`.
- Produces: `rereadLines(ctx, keys, { since })` where the cutoff per issue is `Math.max(lastMine ?? -Infinity, toMs(since) ?? -Infinity)`, falling back to seven days when both are absent.

- [ ] **Step 1: Write failing tests.**

```js
// tests/exec.test.js
test('promisedExec passes timeout and maxBuffer and rejects on timeout', async () => {
  const seen = [];
  const execFile = (cmd, args, opts, cb) => { seen.push(opts); cb(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' })); };
  const exec = promisedExec(execFile, '/repo', { timeoutMs: 50 });
  await assert.rejects(exec('gh', ['auth', 'status']), (e) => e.code === 'ETIMEDOUT');
  assert.equal(seen[0].timeout, 50);
  assert.equal(seen[0].cwd, '/repo');
});

// tests/transport/rest.test.js
test('a 503 on POST /issue is not retried; a 503 on GET and on POST /search/jql is', async () => {
  // fetch double answers 503 once then 200; assert call counts: POST /issue -> 1 call and a JiraError(503);
  // GET /myself -> 2 calls; POST /rest/api/3/search/jql -> 2 calls.
});
test('a 429 on POST /issue is retried', async () => { /* 2 calls, resolves */ });
```

```js
// tests/commands/link-pr.test.js
test('re-read cutoff is the later of my last comment and the recorded read time', async () => {
  // my comment at 2026-11-20T10:00Z; sam comments at 2026-11-21T10:00Z and 2026-11-22T10:00Z;
  // PR body "Task read through: 2026-11-21T12:00:00.000Z" -> only the 2026-11-22 comment is printed.
});
```

- [ ] **Step 2: Run** `node --test tests/exec.test.js tests/transport/rest.test.js tests/commands/link-pr.test.js`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** In `rest.js`, retry 503 only when the method is GET, PUT or DELETE, or `isReadRequest(method, path)` from `lib/transport/dry-run.js` is true; 429 is always retried. Replace both private `promisedExec` copies with `lib/exec.js`.
- [ ] **Step 4: Run** `node --test`. Expected: all pass, `# cancelled 0`.
- [ ] **Step 5: Commit** `fix: exec timeouts, no POST retry on 503, re-read cutoff`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

---

## Phase 1 — Code-host boundary (library only)

### Task 3: Code-host core, fake and conformance suite

**Files:**
- Create: `lib/codehost/core.js`, `lib/codehost/fake.js`
- Create: `tests/codehost/core.test.js`, `tests/codehost/conformance.js`, `tests/codehost/fake.test.js`

**Interfaces:**
- Produces (`core.js`):
  - `keysOf({ title, sourceBranch }, projectKey) -> string[]` (case-insensitive match, uppercased, first-seen order, title before branch; the body is never read).
  - `parseRemote(url) -> { host, project } | null` for `git@h:a/b.git`, `ssh://git@h:22/a/b/c.git`, `https://h/a/b/c.git`, with or without `.git`.
  - `detectProvider(host) -> 'github' | 'gitlab' | null` (`github.com`, `gitlab.com` only).
  - `emptyChangeRequest() -> ChangeRequest` with every field of spec section 9 set to its empty value (`reviewers: []`, `approval: null`, `mergeability: 'unknown'`, `checks: 'unknown'`, `size: null`, `autoMerge: false`).
  - `NOUNS = { github: { short: 'PR', long: 'pull request' }, gitlab: { short: 'MR', long: 'merge request' } }`.
- Produces (`fake.js`): `createFakeCodeHost({ provider = 'github', host, project = 'example/app', changeRequests = [], me = null, unavailable = null, hang = false } = {}) -> CodeHost`, where `CodeHost` is:

```js
{
  provider, host, noun,                    // noun = NOUNS[provider]
  unavailableReason,                       // string|null, set by available()
  available(): Promise<boolean>,
  whoami(): Promise<{ login }|null>,
  resolveProject(cwd): Promise<{ host, project }|null>,
  listOpen(project, { limit = 100 } = {}): Promise<ChangeRequest[]>,
  listUpdatedSince(project, isoDate): Promise<ChangeRequest[]>,
  forBranch(project, branch): Promise<ChangeRequest[]>,       // open only
  get(project, id, { detail = false } = {}): Promise<ChangeRequest>,
  parseRef(text, { defaultProject } = {}): { host, project, id, url } | null,
  urlFor(project, id): string,
  shortRef(project, id): string,           // "example/app#12" | "group/sub/app!12"
  label(id): string,                       // "PR #12" | "MR !12"
  requestReviewCommand(project, id, login): string,
}
```

  Every read method throws `JacError('<long noun>s unavailable: <reason>')` when `available()` is false.
- Produces (`tests/codehost/conformance.js`): `runConformance(name, makeHost)` where `makeHost({ changeRequests }) -> CodeHost`; it registers `node:test` tests named `"<name>: ..."`.

- [ ] **Step 1: Write failing tests.**

```js
// tests/codehost/core.test.js
test('parseRemote keeps every path segment', () => {
  assert.deepEqual(parseRemote('git@gitlab.example.com:group/sub/app.git'), { host: 'gitlab.example.com', project: 'group/sub/app' });
  assert.deepEqual(parseRemote('ssh://git@gitlab.example.com:2222/group/sub/app.git'), { host: 'gitlab.example.com', project: 'group/sub/app' });
  assert.deepEqual(parseRemote('https://github.com/example/app'), { host: 'github.com', project: 'example/app' });
  assert.equal(parseRemote('not a remote'), null);
});
test('keysOf reads title then branch, uppercases, ignores the body and lookalikes', () => {
  assert.deepEqual(keysOf({ title: 'TEAM-11 build the form', sourceBranch: 'feat/team-12-form', body: 'TEAM-99' }, 'TEAM'), ['TEAM-11', 'TEAM-12']);
  assert.deepEqual(keysOf({ title: 'XTEAM-11 and TEAM-1a', sourceBranch: '' }, 'TEAM'), []);
});
```

```js
// tests/codehost/conformance.js (each runs for every adapter)
// "<name>: parseRef round-trips urlFor and shortRef"   parseRef(urlFor(p, 12)) -> { project: p, id: 12 }, same for shortRef
// "<name>: parseRef accepts a bare id, #12 and !12 with a defaultProject, and returns null for prose"
// "<name>: every ChangeRequest has every key of emptyChangeRequest() and state in open|merged|closed"
// "<name>: forBranch returns only open change requests for that source branch"
// "<name>: listUpdatedSince includes merged and closed ones updated on or after the date"
// "<name>: label and noun match the provider"
```

```js
// tests/codehost/fake.test.js
runConformance('fake github', (o) => createFakeCodeHost({ provider: 'github', project: 'example/app', ...o }));
runConformance('fake gitlab', (o) => createFakeCodeHost({ provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app', ...o }));
test('an unavailable fake throws from reads with the long noun', async () => {
  const host = createFakeCodeHost({ provider: 'gitlab', unavailable: 'glab is not installed' });
  assert.equal(await host.available(), false);
  await assert.rejects(host.listOpen('group/sub/app'), /merge requests unavailable: glab is not installed/);
});
test('gitlab urls and refs use the merge request shape', () => {
  const host = createFakeCodeHost({ provider: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/app' });
  assert.equal(host.urlFor('group/sub/app', 12), 'https://gitlab.example.com/group/sub/app/-/merge_requests/12');
  assert.equal(host.shortRef('group/sub/app', 12), 'group/sub/app!12');
  assert.equal(host.label(12), 'MR !12');
});
```

- [ ] **Step 2: Run** `node --test tests/codehost/`. Expected: FAIL, modules not found.
- [ ] **Step 3: Implement** `core.js` and `fake.js`. Put `parseRef`, `urlFor`, `shortRef` and `label` in `core.js` as `refTools(provider, host)` so both real adapters reuse them.
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: code-host core, fake and conformance suite`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 4: GitHub adapter

**Files:**
- Create: `lib/codehost/github.js`
- Create: `tests/codehost/github.test.js`, `tests/codehost/fixtures/gh-pr-list.json`, `gh-pr-view.json` (each `{ "recorded": false, "argv": [...], "stdout": ... }`)

**Interfaces:**
- Consumes: `refTools`, `keysOf`, `emptyChangeRequest`, `NOUNS` (Task 3); `exec(cmd, args) -> Promise<string>` (Task 2).
- Produces: `createGithubHost({ exec, host = 'github.com', projectKey }) -> CodeHost`.
- Argument lists (asserted exactly):
  - available: `['auth', 'status', '--hostname', host]`
  - whoami: `['api', 'user', '--hostname', host]`
  - listOpen: `['pr', 'list', '--repo', R, '--state', 'open', '--limit', String(limit), '--json', SUMMARY]`
  - listUpdatedSince: `['pr', 'list', '--repo', R, '--state', 'all', '--search', 'updated:>=' + date, '--limit', '100', '--json', SUMMARY]`
  - forBranch: `['pr', 'list', '--repo', R, '--head', branch, '--state', 'open', '--json', SUMMARY]`
  - get: `['pr', 'view', String(id), '--repo', R, '--json', detail ? DETAIL : SUMMARY]`
  - `R` is `project` on github.com and `host + '/' + project` otherwise.
  - `SUMMARY = 'number,title,url,body,author,headRefName,baseRefName,state,isDraft,createdAt,updatedAt,mergedAt,closedAt,labels,reviewRequests,latestReviews,reviewDecision'`
  - `DETAIL = SUMMARY + ',mergeable,mergeStateStatus,statusCheckRollup,autoMergeRequest,additions,deletions,changedFiles'`
- Mapping: `state` OPEN/MERGED/CLOSED -> open/merged/closed. `reviewers` = `reviewRequests` (`login || slug || name`, state `requested`) plus `latestReviews` (APPROVED -> `approved`, CHANGES_REQUESTED -> `changes_requested`, else `reviewed`), one entry per login, a newer review replacing a request. `approval` = `{ approved: reviewDecision === 'APPROVED', required: null, left: null }`, or null when `reviewDecision` is empty. `mergeability`: `mergeable === 'CONFLICTING'` -> `conflict`; else `mergeStateStatus` BEHIND -> `behind`, BLOCKED -> `blocked`, CLEAN/HAS_HOOKS/UNSTABLE -> `clean`, UNKNOWN -> `checking`; absent -> `unknown`. `checks`: any FAILURE/ERROR/TIMED_OUT/CANCELLED -> `failure`; else any PENDING/IN_PROGRESS/QUEUED/EXPECTED -> `pending`; else non-empty -> `success`; empty array -> `none`; absent -> `unknown`. `size` = `{ files: changedFiles, additions, deletions }` when detail was asked, else null. `requestReviewCommand` -> `gh pr edit <id> --repo <R> --add-reviewer <login>`.

- [ ] **Step 1: Write failing tests.**

```js
runConformance('github adapter', ({ changeRequests }) => createGithubHost({ exec: replay(changeRequests), projectKey: 'TEAM' }));
test('listOpen sends the exact gh arguments and normalizes a pull request', async () => {
  const seen = [];
  const host = createGithubHost({ exec: record(seen, fixture('gh-pr-list.json')), projectKey: 'TEAM' });
  const [cr] = await host.listOpen('example/app');
  assert.deepEqual(seen[1], ['pr', 'list', '--repo', 'example/app', '--state', 'open', '--limit', '100', '--json', SUMMARY]);
  assert.equal(cr.provider, 'github'); assert.equal(cr.id, 41); assert.equal(cr.state, 'open');
  assert.deepEqual(cr.keys, ['TEAM-11']);
  assert.deepEqual(cr.reviewers, [{ login: 'alex-r', state: 'requested' }]);
});
test('detail maps conflicts, failing checks, auto-merge and size', async () => { /* gh-pr-view.json -> mergeability 'conflict', checks 'failure', autoMerge true, size { files: 3, additions: 120, deletions: 4 } */ });
test('a missing gh is "not installed"; any other auth failure is "not authenticated"; a timeout is "timed out"', async () => {
  const missing = createGithubHost({ exec: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } });
  assert.equal(await missing.available(), false);
  assert.equal(missing.unavailableReason, 'gh is not installed');
  // code 'ETIMEDOUT' -> 'gh timed out'; other -> 'gh is not authenticated for github.com (run "gh auth login")'
});
test('available runs once however many reads follow', async () => { /* count 'auth' calls === 1 */ });
test('a GitHub Enterprise host is passed to gh and used in urls', () => { /* host 'ghe.example.com' -> urlFor 'https://ghe.example.com/example/app/pull/12', R 'ghe.example.com/example/app' */ });
```

  `replay(changeRequests)` in the test file turns normalized fixtures back into raw `gh` JSON so the conformance suite can drive the adapter.
- [ ] **Step 2: Run** `node --test tests/codehost/github.test.js`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `createGithubHost`.
- [ ] **Step 4: Run** `node --test`. Expected: all pass. (`lib/github.js` and `tests/github.test.js` stay until Task 25.)
- [ ] **Step 5: Commit** `feat: GitHub code-host adapter`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 5: GitLab adapter

**Files:**
- Create: `lib/codehost/gitlab.js`
- Create: `tests/codehost/gitlab.test.js`, `tests/codehost/fixtures/glab-mr-list.json`, `glab-mr-get.json`, `glab-mr-approvals.json`, `glab-mr-approvals-ce.json` (each `{ "recorded": false, ... }`)

**Interfaces:**
- Consumes: Task 3 core; Task 2 exec.
- Produces: `createGitlabHost({ exec, host = 'gitlab.com', projectKey, lineCounts = false }) -> CodeHost`.
- All reads are `glab api <path> --hostname <host>`; lists add `--paginate`. `enc = encodeURIComponent(project)`.
  - available: `['auth', 'status', '--hostname', host]`
  - whoami: `['api', 'user', '--hostname', host]` -> `.username`
  - listOpen: `projects/${enc}/merge_requests?state=opened&per_page=100`
  - listUpdatedSince: `projects/${enc}/merge_requests?state=all&updated_after=${iso}&per_page=100`
  - forBranch: `projects/${enc}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}`
  - get: `projects/${enc}/merge_requests/${id}`; with `detail` also `projects/${enc}/merge_requests/${id}/approvals`; with `lineCounts` also `projects/${enc}/merge_requests/${id}/diffs?per_page=100`.
- Mapping: `state` opened/locked -> `open`, merged -> `merged`, closed -> `closed`. `draft` from the `draft` boolean only. `reviewers[].state`: `approved` -> `approved`, `requested_changes` -> `changes_requested`, `reviewed` -> `reviewed`, anything else -> `requested`. `approval` = `{ approved, required: approvals_required ?? null, left: approvals_left ?? null }` (null without detail). `mergeability` from `detailed_merge_status`: `mergeable` -> `clean`; `conflict` -> `conflict`; `need_rebase` -> `behind`; `checking`/`unchecked`/`preparing` -> `checking`; absent -> `unknown`; anything else -> `blocked`. The raw value is kept as `cr.mergeDetail`. `checks` from `head_pipeline.status`: `success` -> `success`; `failed`/`canceled` -> `failure`; `running`/`pending`/`created`/`waiting_for_resource`/`preparing`/`scheduled`/`manual` -> `pending`; no pipeline -> `none`. `autoMerge` = `merge_when_pipeline_succeeds === true`. `size` = `{ files, additions: null, deletions: null }` where `files` is `parseInt(changes_count)` (`"1000+"` -> 1000); with `lineCounts`, additions and deletions are counted from diff lines starting `+`/`-` (not `+++`/`---`). `requestReviewCommand` -> `glab mr update <id> --repo <project> --reviewer <login>`.

- [ ] **Step 1: Write failing tests.**

```js
runConformance('gitlab adapter', ({ changeRequests }) => createGitlabHost({ exec: replay(changeRequests), host: 'gitlab.example.com', projectKey: 'TEAM' }));
test('listOpen encodes a nested project path and paginates', async () => {
  const seen = [];
  const host = createGitlabHost({ exec: record(seen, fixture('glab-mr-list.json')), host: 'gitlab.example.com', projectKey: 'TEAM' });
  const [cr] = await host.listOpen('group/sub/app');
  assert.deepEqual(seen[1], ['api', 'projects/group%2Fsub%2Fapp/merge_requests?state=opened&per_page=100', '--hostname', 'gitlab.example.com', '--paginate']);
  assert.equal(cr.url, 'https://gitlab.example.com/group/sub/app/-/merge_requests/12');
  assert.equal(cr.author.login, 'sam-o'); assert.equal(cr.sourceBranch, 'feat/TEAM-11-form');
});
test('approvals without approvals_required leave required and left null', async () => { /* glab-mr-approvals-ce.json -> { approved: true, required: null, left: null } */ });
test('changes_count "1000+" is 1000 files with null line counts unless lineCounts is on', async () => {});
test('detailed_merge_status maps conflict, need_rebase, checking and unknown values', async () => { /* 'jira_association_missing' -> 'blocked', mergeDetail kept */ });
test('a merge request with no pipeline reports checks "none"', async () => {});
test('unavailable reasons name glab and the host', async () => { /* 'glab is not installed' | 'glab timed out' | 'glab is not authenticated for gitlab.example.com (run "glab auth login --hostname gitlab.example.com")' */ });
```

- [ ] **Step 2: Run** `node --test tests/codehost/gitlab.test.js`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `createGitlabHost`.
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: GitLab code-host adapter`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

---

## Phase 2 — Jira foundation (beside the old model)

### Task 6: Config v2 and code-host selection

**Files:**
- Modify: `lib/config.js`, `lib/model/people.js`, `lib/cli/context.js`, `tests/helpers.js`
- Create: `lib/codehost/index.js`
- Test: `tests/config.test.js`, `tests/model/people.test.js`, `tests/codehost/index.test.js` (new)

**Interfaces:**
- Produces: new default keys, merged beside the old ones (old keys stay until Task 25):

```js
{
  baseUrl: null,
  types: { focus: null, work: [], task: null, decision: null, step: null },   // each { id, name }
  statuses: {},                       // "<id>": { name, category, stage }
  actions: { work: { start: null, 'submit-review': null, 'submit-verify': null, 'request-changes': null, close: null },
             step: { start: null, close: null } },                           // values are status ids (old keys item/focus stay beside these)
  resolutions: { done: null, wontDo: null },
  labels: { kindPrefix: 'kind-', need: 'jac-need', decision: 'jac-decision', verify: 'jac-verify', later: 'later' },
  fields: { startDate: null, flagged: null, sprint: null, reviewer: null },
  dating: { mode: 'dates' },
  verify: { mode: 'subtask' },
  codeHost: { provider: null, host: null, projects: [], defaultProject: null, devPanel: false,
              major: { lines: 400, files: 20, sensitivePaths: [] } },
  createDefaults: {},
  tool: { minVersion: null },
}
```

- `initiatives.<name>` accepts `epics: [keys]` (new) or `epic: key` (old); normalized to carry both `epics` (array) and `epic` (first key) until Task 25.
- `links.blocks` accepts a string or `{ id, name }`; normalized to `{ id, name }` with `id: null` for a string. Add `blocksName(config) -> string` and export it; old readers of `config.links.blocks` switch to it in this task.
- Validation (`ConfigError` naming the key): `dating.mode` in `sprint|dates`; `verify.mode` in `subtask|status`; `codeHost.provider` in `null|github|gitlab`; a stage in `statuses.*.stage` must be one of `backlog|developing|in-review|verifying|done`.
- `resolvePerson` and `entries` return `login` (`p.login || p.github || null`) and keep `github` as an alias of it until Task 25.
- `createCodeHost({ config, exec, remoteUrl }) -> CodeHost` (`lib/codehost/index.js`): provider = `config.codeHost.provider` or `detectProvider(parseRemote(remoteUrl).host)`; host = `config.codeHost.host` or the remote host; when no provider can be determined it returns a host whose `available()` is false with reason `'no code host configured (set codeHost.provider in .jira-agent.json)'`.
- `ctx.codeHost` (from `deps.codeHost` or `createCodeHost`) and `ctx.codeProject() -> Promise<string|null>` (the current repository's remote project when it is in `codeHost.projects` or that list is empty, else `codeHost.defaultProject`, else `projects[0]`). The remote URL comes from `git remote get-url origin` through `lib/exec.js`.

- [ ] **Step 1: Write failing tests.**

```js
test('v2 defaults are present and old keys still load', () => {
  const c = normalizeConfig({ initiatives: { Launch: { epic: 'TEAM-1' } } });
  assert.deepEqual(c.initiatives.Launch.epics, ['TEAM-1']);
  assert.equal(c.dating.mode, 'dates'); assert.equal(c.labels.need, 'jac-need');
  assert.deepEqual(c.links.blocks, { id: null, name: 'Blocks' });
});
test('an invalid dating.mode, verify.mode, codeHost.provider or stage is a ConfigError naming the key', () => {
  assert.throws(() => normalizeConfig({ dating: { mode: 'weekly' } }), /dating\.mode/);
});
test('createCodeHost picks the adapter from config, then from the remote', async () => {
  assert.equal(createCodeHost({ config: cfg({ provider: 'gitlab', host: 'gitlab.example.com' }), exec }).provider, 'gitlab');
  assert.equal(createCodeHost({ config: cfg({}), exec, remoteUrl: 'git@github.com:example/app.git' }).provider, 'github');
  const none = createCodeHost({ config: cfg({}), exec, remoteUrl: 'git@code.example.com:a/b.git' });
  assert.equal(await none.available(), false);
  assert.match(none.unavailableReason, /set codeHost\.provider/);
});
test('codeProject prefers the current remote over defaultProject', async () => { /* remote example/web in projects [example/app, example/web], defaultProject example/app -> 'example/web' */ });
```

- [ ] **Step 2: Run** `node --test tests/config.test.js tests/codehost/index.test.js tests/model/people.test.js`. Expected: new tests fail.
- [ ] **Step 3: Implement.** Add to `tests/helpers.js` (leave `BOARD_CONFIG` untouched) `epicConfig(extra)` (normalized deep copy with a shallow overlay) and:

```js
const EPIC_CONFIG = {
  site: 'fake.atlassian.net',
  project: { key: 'TEAM', id: '10000' },
  types: {
    focus: { id: '10001', name: 'Epic' },
    work: [{ id: '10002', name: 'Story' }, { id: '10003', name: 'Task' }, { id: '10005', name: 'Bug' }],
    task: { id: '10003', name: 'Task' }, decision: null, step: { id: '10004', name: 'Sub-task' },
  },
  initiatives: {
    Launch: { epics: ['TEAM-1', 'TEAM-2'], branches: ['feat/launch-*'] },
    Platform: { epics: ['TEAM-3'], branches: ['feat/platform/*'] },
  },
  statuses: {
    10100: { name: 'To Do', category: 'new', stage: 'backlog' },
    10101: { name: 'In Progress', category: 'indeterminate', stage: 'developing' },
    10102: { name: 'In Review', category: 'indeterminate', stage: 'in-review' },
    10104: { name: 'Verifying', category: 'indeterminate', stage: 'verifying' },
    10103: { name: 'Done', category: 'done', stage: 'done' },
  },
  actions: {
    work: { start: '10101', 'submit-review': '10102', 'submit-verify': '10104', 'request-changes': '10101', close: '10103' },
    step: { start: '10101', close: '10103' },
  },
  resolutions: { done: '10000', wontDo: '10001' },
  links: { blocks: { id: '10000', name: 'Blocks' } },
  fields: { flagged: 'customfield_10021', startDate: 'customfield_10015', sprint: 'customfield_10020', reviewer: null },
  people: {
    alex: { accountId: 'acc-alex', name: 'Alex Rivera', login: 'alex-r' },
    sam: { accountId: 'acc-sam', name: 'Sam Okafor', login: 'sam-o' },
    jo: { accountId: 'acc-jo', name: 'Jo Lindqvist', login: 'jo-l' },
  },
  codeHost: { provider: 'github', projects: ['example/app'], defaultProject: 'example/app', devPanel: false },
};
```
- [ ] **Step 4: Run** `node --test`. Expected: all pass (`tests/docs.test.js` checks `config.example.json` against defaults; add the new keys to `config.example.json` now).
- [ ] **Step 5: Commit** `feat: config v2 keys and code-host selection`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 7: Fake Jira features and the Epic board fixture

**Files:**
- Modify: `lib/transport/fake.js`, `lib/transport/fake/model.js`, `lib/transport/fake/fields.js`, `lib/transport/fake-jql.js`
- Create: `tests/fixtures/epic-board.json`
- Modify: `tests/helpers.js` (add `epicEnv`)
- Test: `tests/transport/fake.test.js`

**Interfaces:**
- Produces fake routes:
  - `GET|POST /issue/:key/remotelink`, `PUT|DELETE /issue/:key/remotelink/:id` (POST with an existing `globalId` updates and returns that id).
  - `GET /project/:key/versions`; `fixVersions` settable on create and edit by `{ id }`.
  - `GET /rest/agile/1.0/board?projectKeyOrId=` -> `{ values: [{ id, name, type }] }` from `seed.boards`.
  - `GET /field` -> `[{ id, name, custom, schema }]` from `seed.fieldCatalog`.
  - `GET /issue/:key/transitions?expand=transitions.fields` adds `fields` per transition from `seed.transitionScreens[<transitionId>]` (`{ resolution: { required: true } }`); `to` now carries `id` and `statusCategory.key`.
  - `POST /issue/:key/transitions` returns 400 `{ errors: { resolution: 'Resolution is required.' } }` when the screen requires it and none is sent; returns 400 `{ errorMessages: [seed.validators[<transitionId>]] }` when a validator is seeded.
  - `GET /issue/createmeta/:project/issuetypes/:typeId` returns `{ fieldId, name, required, hasDefaultValue, schema }` per field; `seed.createmetaFields[<type name>]` entries may be strings (not required) or objects.
  - `POST /issue` returns 400 naming each required field that is missing.
  - The sprint field (`seed.fields.sprint`) is stored per issue as an array of `{ id, name, state, endDate }` and returned as stored.
  - JQL: `type in (<ids>)`, `labels = "<x>"`, `labels in (...)`, `parent in (...)`, `fixVersion = "<name>"`.
- Produces `tests/fixtures/epic-board.json` (project TEAM, me `acc-alex`, now `2026-11-23T12:00:00.000Z`). Types: Epic 10001, Story 10002, Task 10003, Bug 10005, Sub-task 10004. Statuses: To Do 10100 (new), In Progress 10101, In Review 10102, Verifying 10104 (indeterminate), Done 10103 (done). Link types Blocks 10000, Relates 10001. Fields: flagged `customfield_10021`, startDate `customfield_10015`, sprint `customfield_10020`. Sprints: 7 "Sprint 7" closed, ended 2026-11-20; 8 "Sprint 8" active, ends 2026-12-04. Versions: 1.4 (releaseDate 2026-11-20, unreleased), 1.5 (releaseDate 2026-12-10). Resolutions: Done 10000, Won't Do 10001. Issues:

| Key | Type / kind | Parent | Status | Assignee | Notes |
|---|---|---|---|---|---|
| TEAM-1 | Epic (Launch) | – | In Progress | alex | due 2026-12-04 |
| TEAM-2 | Epic (Launch) | – | To Do | sam | start 2026-11-27 |
| TEAM-3 | Epic (Platform) | – | To Do | sam | start 2026-12-20 |
| TEAM-10 | Story, work | TEAM-1 | In Progress | sam | Sprint 8 |
| TEAM-11 | Story, work | TEAM-1 | In Review | sam | Sprint 8; watcher alex |
| TEAM-12 | Task, work | TEAM-1 | In Progress | sam | Sprint 7 only (late in sprint mode); fix version 1.4 |
| TEAM-13 | Task + `jac-need` | TEAM-1 | To Do | sam | reporter alex; due 2026-11-20 (late) |
| TEAM-14 | Task + `jac-decision` | TEAM-1 | To Do | alex | due 2026-11-26; watchers sam, pat |
| TEAM-15 | Bug, work | TEAM-1 | To Do | – | label `later` |
| TEAM-16 | Story, work | TEAM-1 | Done | sam | resolution Done |
| TEAM-17 | Story, work | TEAM-1 | In Progress | sam | flagged; Blocks link: TEAM-13 blocks TEAM-17 |
| TEAM-18 | Sub-task + `jac-verify` | TEAM-11 | To Do | jo | due 2026-11-24 |
| TEAM-19 | Sub-task (plain step) | TEAM-10 | To Do | sam | – |
| TEAM-20 | Task + `jac-decision` | TEAM-2 | To Do | alex | Blocks link: TEAM-20 blocks TEAM-2; due 2026-11-25 |
| TEAM-21 | Story, work | TEAM-2 | To Do | acc-pat | assignee not in config people |
| TEAM-22 | Task, work | TEAM-3 | Unknown status id 10199 "Parked" (indeterminate) | sam | status not in config |

  Workflows per type include every transition the tests need: Start (to 10101), Request review (to 10102), Verify (to 10104), Back to work (to 10101), Done (to 10103, screen requires `resolution` for Story/Task/Bug, none for Sub-task). The `_notes` block of the fixture restates this table.
- Produces in `tests/helpers.js`:
  - `epicEnv({ branch = null, remote = 'git@github.com:example/app.git', env = {}, mutate, codeHost } = {})`: like `boardEnv` but seeds `epic-board`, calls `mutate(seed, config)` with a deep copy of `EPIC_CONFIG` before writing it to `.jira-agent.json`, answers `git remote get-url origin` with `remote`, and sets `deps.codeHost` to `codeHost || fakeHost([])`. It also returns `jac(argv) -> Promise<{ code, stdout, stderr }>` (fresh output streams per call).
  - `cr(overrides) -> ChangeRequest`: `emptyChangeRequest()` with `provider: 'github'`, `host: 'github.com'`, `project: 'example/app'`, `state: 'open'`, `author: { login: 'sam-o' }`, `updatedAt: '2026-11-23T09:00:00.000Z'`, then the overrides, then `url` and `keys` computed when not given.
  - `fakeHost(changeRequests, options) -> CodeHost`: `createFakeCodeHost({ project: 'example/app', me: { login: 'alex-r' }, changeRequests, ...options })`.
  - `failOnce`, `writes`, `commentTexts`, `descriptionText`, `created(env)` (the record made by the last `POST /issue`), `stepsOf(env, key)`.

- [ ] **Step 1: Write failing tests** in `tests/transport/fake.test.js`:

```js
test('a remote link POST with an existing globalId updates in place', async () => {
  const a = await t.request('POST', '/rest/api/3/issue/TEAM-10/remotelink', { body: { globalId: 'g1', object: { url: 'https://x/1', title: 'one' } } });
  const b = await t.request('POST', '/rest/api/3/issue/TEAM-10/remotelink', { body: { globalId: 'g1', object: { url: 'https://x/1', title: 'two' } } });
  assert.equal(a.id, b.id);
  assert.equal((await t.request('GET', '/rest/api/3/issue/TEAM-10/remotelink')).length, 1);
});
test('transitions expand screen fields and a required resolution is enforced', async () => {
  const { transitions } = await t.request('GET', '/rest/api/3/issue/TEAM-10/transitions', { query: { expand: 'transitions.fields' } });
  const done = transitions.find((x) => x.to.id === '10103');
  assert.equal(done.fields.resolution.required, true);
  await assert.rejects(t.request('POST', '/rest/api/3/issue/TEAM-10/transitions', { body: { transition: { id: done.id } } }), /Resolution is required/);
});
test('a seeded validator rejects the transition with its message', async () => {});
test('createmeta reports required fields and POST /issue names a missing one', async () => {});
test('jql filters by type id, label, parent and fixVersion', async () => {});
test('the board endpoint and /field answer from the seed', async () => {});
test('epic-board loads and matches its _notes table', () => { /* spot-check TEAM-12 sprint, TEAM-18 parent, TEAM-22 status id */ });
```

- [ ] **Step 2: Run** `node --test tests/transport/fake.test.js`. Expected: new tests fail.
- [ ] **Step 3: Implement** the routes, the JQL clauses, the fixture and `epicEnv`. Old-fixture behavior (createmeta entries as plain strings, transitions without `expand`) must not change.
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `test: fake Jira remote links, screens, sprints, versions and the Epic board fixture`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 8: Model — kinds by type or label, stage by id

**Files:**
- Create: `lib/model/types.js`, `lib/model/stage.js`
- Modify: `lib/jira/api.js` (`getTransitions`, `doTransition` only)
- Test: `tests/model/types.test.js`, `tests/model/stage.test.js`, `tests/jira/api.test.js`

**Interfaces:**
- Produces (`types.js`):
  - `kindOf({ typeId, isSubtask, labels, parentIsItem }, config) -> 'work'|'need'|'decision'|'verify'|'step'|'other'` in the resolution order of spec section 2.
  - `createSpec(kind, { type } = {}, config) -> { typeId, labels: string[] }` for `work|need|decision|verify`; throws `JacError` naming the missing `types.*` key or an unknown `--type` (listing `types.work` names).
  - `kindClause(kind, config) -> string` (a JQL fragment, ids and labels only).
  - `KIND_LABEL = { work: 'Work', need: 'Need', decision: 'Decision', verify: 'Verify', step: 'Step', other: 'Other' }`.
- Produces on `jira`: `getTransitions(key, { withFields = false } = {})` (adds `expand=transitions.fields`; each transition is `{ id, name, to: { id, name, statusCategory }, fields? }`) and `doTransition(key, transitionId, { commentMd, fields } = {})` (`fields` goes in the request body's `fields`, in the same request as the comment).
- Produces (`stage.js`):
  - `stageOf({ statusId, statusCategory }, config) -> 'backlog'|'developing'|'in-review'|'verifying'|'done'`.
  - `pickTransition(transitions, targetStatusId) -> transition|null` (matches `String(t.to.id)`).
  - `resolveAction(jira, key, level, action, config, { wontDo = false } = {}) -> Promise<{ transition, fields, error }>`; `fields` is `{ resolution: { id } }` when the transition's screen has `resolution` and the action is `close`, else `{}`; `error` is a string and `transition` null when the action is unset or unavailable, or when the screen requires a resolution and `resolutions.done` (or `wontDo`) is unset. Never throws for an unavailable transition.
  - `explainRefusal(err, { key, transition }) -> JacError` whose message is `Jira refused "<transition name>" on <key>: <messages>. Nothing else was written.`

- [ ] **Step 1: Write failing tests.**

```js
test('kindOf follows type then label', () => {
  const c = epicConfig();
  assert.equal(kindOf({ typeId: '10002', labels: [] }, c), 'work');
  assert.equal(kindOf({ typeId: '10003', labels: ['jac-need'] }, c), 'need');
  assert.equal(kindOf({ typeId: '10003', labels: ['jac-decision'] }, c), 'decision');
  assert.equal(kindOf({ typeId: '10004', isSubtask: true, labels: ['jac-verify'], parentIsItem: true }, c), 'verify');
  assert.equal(kindOf({ typeId: '10004', isSubtask: true, labels: [], parentIsItem: true }, c), 'step');
  assert.equal(kindOf({ typeId: '19999', labels: [] }, c), 'other');
});
test('a Decision issue type wins over the label fallback', () => {
  const c = epicConfig({ types: { ...EPIC_CONFIG.types, decision: { id: '10006', name: 'Decision' } } });
  assert.equal(kindOf({ typeId: '10006', labels: [] }, c), 'decision');
  assert.deepEqual(createSpec('decision', {}, c), { typeId: '10006', labels: [] });
});
test('createSpec for need and label-decision uses types.task plus the label', () => {
  assert.deepEqual(createSpec('need', {}, epicConfig()), { typeId: '10003', labels: ['jac-need'] });
});
test('createSpec rejects an unknown --type and lists the configured work types', () => {
  assert.throws(() => createSpec('work', { type: 'Chore' }, epicConfig()), /Story, Task, Bug/);
});
test('stageOf uses the status id map, then the category', () => {
  assert.equal(stageOf({ statusId: '10102', statusCategory: 'indeterminate' }, epicConfig()), 'in-review');
  assert.equal(stageOf({ statusId: '10199', statusCategory: 'indeterminate' }, epicConfig()), 'developing');
  assert.equal(stageOf({ statusId: '10199', statusCategory: 'new' }, epicConfig()), 'backlog');
});
test('resolveAction adds the resolution when the close screen has it', async () => {
  const r = await resolveAction(jira, 'TEAM-10', 'work', 'close', epicConfig());
  assert.equal(r.transition.to.id, '10103');
  assert.deepEqual(r.fields, { resolution: { id: epicConfig().resolutions.done } });
});
test('resolveAction reports an unset resolution instead of sending a doomed transition', async () => {
  const r = await resolveAction(jira, 'TEAM-10', 'work', 'close', epicConfig({ resolutions: { done: null, wontDo: null } }));
  assert.equal(r.transition, null); assert.match(r.error, /resolutions\.done/);
});
test('resolveAction names the action and the available transitions when none matches', async () => {});
test('doTransition sends fields and the comment in one request', async () => { /* one POST whose body has transition, fields.resolution and update.comment */ });
test('explainRefusal names the transition, the issue and Jira\'s messages', () => {
  const e = explainRefusal(new JiraError(400, 'All checklist items must be complete.'), { key: 'TEAM-12', transition: { name: 'Done' } });
  assert.equal(e.message, 'Jira refused "Done" on TEAM-12: All checklist items must be complete. Nothing else was written.');
});
```

- [ ] **Step 2: Run** `node --test tests/model/types.test.js tests/model/stage.test.js tests/jira/api.test.js`. Expected: FAIL, modules not found.
- [ ] **Step 3: Implement.** `resolveAction` calls `jira.getTransitions(key, { withFields: true })`.
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: kinds by issue type or label, stages and actions by status id`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 9: Jira API — remote links, versions, boards, fields, create metadata, base URL

**Files:**
- Modify: `lib/jira/api.js`, `lib/jira/jql.js`, `lib/transport/rest.js`, `lib/credentials.js`, `lib/cli/context.js`
- Test: `tests/jira/api.test.js`, `tests/jira/jql.test.js`, `tests/transport/rest.test.js`, `tests/credentials.test.js`

**Interfaces:**
- Produces on `jira`:
  - `listRemoteLinks(key) -> [{ id, globalId, url, title, relationship }]`.
  - `upsertRemoteLink(key, { globalId, url, title, relationship, application = { name: 'jac' } }) -> { id, created }`: lists first; PUTs the existing id when one has that `globalId`, else POSTs.
  - `deleteRemoteLink(key, id)`.
  - `versions(projectKey) -> [{ id, name, released, releaseDate }]`.
  - `boards(projectKey) -> [{ id, name, type }]` (path `/rest/agile/1.0/board`, not under `/rest/api/3`).
  - `fieldCatalog() -> [{ id, name, custom, schema }]`.
  - `createMeta(typeId) -> [{ fieldId, name, required, hasDefaultValue }]`, cached in `<cacheDir>/jac-<site-host>-<projectKey>-createmeta.json` for 24 hours per type id (mode 0600); `createJira(transport, config, { warn, cacheDir, now })` gains the last two options.
  - `createIssue({ typeId, typeName, parentKey, summary, descriptionMd, assigneeId, reporterId, labels, due, start, fixVersionIds, extraFields })` (`typeName` still resolves through `issueTypeIds` until Task 25; `start` writes `config.fields.startDate`).
  - `linkIssues(type, fromKey, toKey)` where `type` is a name string or `{ id, name }` (id preferred in the POST body).
- Produces in `jql.js`: `itemsUnder(epicKeys, typeIds)`, `stepsUnder(itemKeys)`, `withLabel(projectKey, label)`, `devPanelProbe(projectKey)` (`project = "X" AND development[pullrequests].all > 0`), `epicsOutside(projectKey, epicTypeId, epicKeys)`. Type ids are emitted unquoted as numbers after validating `/^\d+$/`.
- Produces: `createRestTransport({ site, baseUrl, email, token, ... })` uses `baseUrl` (trailing slash trimmed) when given; `loadCredentials` reads `JIRA_BASE_URL` / `baseUrl`; `createContext` passes `config.baseUrl || credentials.baseUrl`.

- [ ] **Step 1: Write failing tests.**

```js
test('upsertRemoteLink creates once and updates after', async () => {
  const a = await jira.upsertRemoteLink('TEAM-10', { globalId: 'https://github.com/example/app/pull/41', url: 'https://github.com/example/app/pull/41', title: 'PR #41: form', relationship: 'change request' });
  const b = await jira.upsertRemoteLink('TEAM-10', { globalId: 'https://github.com/example/app/pull/41', url: 'https://github.com/example/app/pull/41', title: 'PR #41: form v2', relationship: 'change request' });
  assert.deepEqual([a.created, b.created], [true, false]); assert.equal(a.id, b.id);
  assert.equal((await jira.listRemoteLinks('TEAM-10'))[0].title, 'PR #41: form v2');
});
test('createMeta is fetched once per type within 24 hours and again after', async () => { /* count GET createmeta calls across two jira instances sharing cacheDir, then with now + 25h */ });
test('createIssue sets reporter, start date and fix versions', async () => {});
test('boards calls the agile path', async () => { /* calls includes GET /rest/agile/1.0/board */ });
test('a non-numeric type id never reaches a JQL string', () => { assert.throws(() => jql.itemsUnder(['TEAM-1'], ['10002 OR 1=1']), /type id/); });
test('baseUrl replaces the site as the request base', async () => { /* fetch double sees https://api.atlassian.com/ex/jira/abc/rest/api/3/myself */ });
```

- [ ] **Step 2: Run** the four test files. Expected: new tests fail.
- [ ] **Step 3: Implement.** The dry-run wrapper treats `GET` and the remote-link list as reads; `PUT|POST|DELETE .../remotelink` print as writes (extend `tests/transport/dry-run.test.js` with one case).
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: Jira API for remote links, versions, boards, create metadata and base URL`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 10: Model — the Epic board snapshot

**Files:**
- Create: `lib/model/board.js`, `lib/model/find.js`
- Modify: `lib/cli/context.js` (add `ctx.board`), `lib/guards.js`, `lib/deps.js`
- Test: `tests/model/board.test.js`, `tests/model/find.test.js`, `tests/guards.test.js`, `tests/deps.test.js`

**Interfaces:**
- Produces (`board.js`): `loadBoard(ctx, { fresh } = {}) -> Board`, `toIssue(raw, config, { parentIsItem } = {}) -> Issue`, `invalidateBoard(config, { cacheDir })`, `boardCacheFile(config, cacheDir)` (`jac-<site-host>-<projectKey>-board.json`, mode 0600, `config.cacheMinutes`, invalidated by a config hash).

```js
// Issue
{ key, id, summary, kind, typeId, issueType, isSubtask, status, statusId, statusCategory, stage, open,
  resolution,            // name|null
  assignee, reporter,    // { accountId, displayName }|null
  due, start,            // 'YYYY-MM-DD'|null
  sprints,               // [{ id, name, state, endDate }]
  releases,              // [{ id, name, released, releaseDate }]
  labels, parentKey, flagged, descriptionText, links, created, updated, statusChangedAt }
// Focus = Issue & { initiative, items: Item[] }      Item = Issue & { focusKey, initiative, steps: Issue[] }
// Board = { fetchedAt, initiatives: [{ name, focuses: Focus[] }], byKey, focuses(), items(), steps() }
```

  Three searches: the Epics (`key in`), their items (`jql.itemsUnder`, all `types.work`, `types.task` and `types.decision` ids), the items' sub-tasks (`jql.stepsUnder`, chunks of 50). Fields requested: the old base list plus `resolution`, `fixVersions`, and `fields.startDate`, `fields.flagged`, `fields.sprint` when set.
- Produces (`find.js`): `resolveFocus(board, token, { initiative })` (same matching rules as today, over Epics), `resolveItem(board, key) -> Item|Issue` (throws `JacError` naming what the key is when it is an Epic), `initiativeForBranch(branch, config)` (moved; `lib/model/initiative.js` re-exports it until Task 25), `focusForBranch(board, branch, codeHostKeys)`.
- Produces: `ctx.board({ fresh })` with the same memo and `--fresh` rules as `ctx.snapshot`; `ctx.invalidate()` clears both caches.
- Changes: `isTopLevel(issue, config)` is also true when `issue.typeId === config.types.focus.id`. `openBlockers`, `blocking` compare link type by `blocksName(config)` or by id when the link carries one, and accept a Board or a Snapshot (both expose `byKey`).

- [ ] **Step 1: Write failing tests.**

```js
test('the board is Epics > items > steps with kinds and stages', async () => {
  const board = await loadBoard(ctx);
  const launch = board.initiatives.find((i) => i.name === 'Launch');
  assert.deepEqual(launch.focuses.map((f) => f.key), ['TEAM-1', 'TEAM-2']);
  const t11 = board.byKey['TEAM-11'];
  assert.equal(t11.kind, 'work'); assert.equal(t11.stage, 'in-review'); assert.equal(t11.focusKey, 'TEAM-1');
  assert.deepEqual(t11.steps.map((s) => [s.key, s.kind]), [['TEAM-18', 'verify']]);
  assert.equal(board.byKey['TEAM-13'].kind, 'need'); assert.equal(board.byKey['TEAM-14'].kind, 'decision');
});
test('sprints, releases, start date and resolution come from fields', async () => {
  assert.deepEqual(board.byKey['TEAM-12'].sprints.map((s) => [s.name, s.state]), [['Sprint 7', 'closed']]);
  assert.equal(board.byKey['TEAM-12'].releases[0].name, '1.4');
  assert.equal(board.byKey['TEAM-2'].start, '2026-11-27'); assert.equal(board.byKey['TEAM-16'].resolution, 'Done');
});
test('an unmapped status, an unknown assignee and a missing sprint field do not throw', async () => {
  assert.equal(board.byKey['TEAM-22'].stage, 'developing');
  assert.equal(board.byKey['TEAM-21'].assignee.displayName, 'Pat Quinn');
  const noSprint = await loadBoard(ctxWith({ fields: { ...EPIC_CONFIG.fields, sprint: null } }), { fresh: true });
  assert.deepEqual(noSprint.byKey['TEAM-10'].sprints, []);
});
test('descriptions are never parsed for facts', async () => {
  // mutate TEAM-13's description to "Due: 2030-01-01\nAsked by Sam Okafor, 2026-11-01."
  assert.equal(board.byKey['TEAM-13'].due, '2026-11-20'); assert.equal(board.byKey['TEAM-13'].reporter.accountId, 'acc-alex');
});
test('the cache is reused within cacheMinutes and dropped on a config change or invalidate', async () => {});
test('resolveItem explains an Epic key; resolveFocus matches by key or name', () => {});
```

- [ ] **Step 2: Run** `node --test tests/model/board.test.js tests/model/find.test.js`. Expected: FAIL, modules not found.
- [ ] **Step 3: Implement.** Do not import `lib/model/meta.js`, `kinds.js`, `workflow.js` or `snapshot.js` from the new files (take `parseJiraTime` from `lib/time.js`).
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: Epic board snapshot`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 11: Model — standing (late, waiting, undated) and dating

**Files:**
- Create: `lib/model/standing.js`
- Modify: `lib/dating.js`
- Test: `tests/model/standing.test.js`, `tests/dating.test.js`

**Interfaces:**
- Produces: `standing(issue, { board, config, today, changeRequests = [] }) -> { state, waitingOn, reason }`, with `state` one of `closed|waiting|late|undated|backlog|on-track`, `waitingOn` an array of `{ accountId, displayName }` or `{ login }`, and `reason` a short phrase. Rules, first match wins:
  1. not open -> `closed`.
  2. stage `in-review` or `verifying` -> `waiting`; `waitingOn` = assignees of its open `verify` steps, else requested reviewers of an open change request whose `keys` include it (mapped to people by `login`), else `[]`.
  3. `due` before `today` -> `late` (`reason: 'due <date>'`).
  4. kind `work`, `dating.mode === 'sprint'`: no sprints -> `backlog`; every sprint `closed` or with `endDate` before `today` -> `late` (`reason: 'sprint <name> ended <date>'`); else `on-track`.
  5. kind `work`, `dating.mode === 'dates'`, no `due` -> `undated`.
  6. kinds `need|decision|verify` with no `due` -> `undated`.
  7. otherwise `on-track`.
  An issue with label `labels.later` and no assignee is `backlog` (after rule 1).
- Produces: `chooseDates({ kind, dueFlag, startFlag, focusDue, today, config }) -> { due, start, reason }` rewritten for the new kinds: `work` -> `dueFlag` when given, else `focusDue` in `dates` mode, else null in `sprint` mode (`reason: 'sprint-planned'`); `need` and `verify` -> next working day; `decision` -> next decide-by weekday, start three working days before, never before today. `--due` still accepts `YYYY-MM-DD`, `soon`, `next-working-day`, `next-decide-by`. The working-day helpers are unchanged. The old signature keeps working for the old kinds until Task 25 (keep the old function as `chooseDatesLegacy` and export both).

- [ ] **Step 1: Write failing tests.**

```js
test('in review is waiting on the verify step assignee, not late', () => {
  const s = standing(board.byKey['TEAM-11'], env);
  assert.equal(s.state, 'waiting'); assert.deepEqual(s.waitingOn.map((p) => p.accountId), ['acc-jo']);
});
test('in review with no step waits on the requested reviewers of its change request', () => {
  // remove TEAM-18; changeRequests: [{ keys: ['TEAM-11'], state: 'open', reviewers: [{ login: 'alex-r', state: 'requested' }] }]
  assert.deepEqual(standing(item, { ...env, changeRequests }).waitingOn.map((p) => p.accountId), ['acc-alex']);
});
test('sprint mode: work in an ended sprint is late; work in no sprint is backlog; work in the active sprint is on track', () => {
  const sprint = { ...env, config: epicConfig({ dating: { mode: 'sprint' } }) };
  assert.equal(standing(board.byKey['TEAM-12'], sprint).state, 'late');
  assert.equal(standing(board.byKey['TEAM-21'], sprint).state, 'backlog');
  assert.equal(standing(board.byKey['TEAM-10'], sprint).state, 'on-track');
});
test('dates mode: undated work is undated; a need past its due date is late in both modes', () => {
  assert.equal(standing(board.byKey['TEAM-10'], env).state, 'undated');
  assert.equal(standing(board.byKey['TEAM-13'], env).state, 'late');
});
test('a later-labeled unassigned item is backlog', () => { assert.equal(standing(board.byKey['TEAM-15'], env).state, 'backlog'); });
test('chooseDates gives work no date in sprint mode and the Epic due date in dates mode', () => {
  assert.equal(chooseDates({ kind: 'work', today: '2026-11-23', config: epicConfig({ dating: { mode: 'sprint' } }) }).due, null);
  assert.equal(chooseDates({ kind: 'work', focusDue: '2026-12-04', today: '2026-11-23', config: epicConfig() }).due, '2026-12-04');
  assert.equal(chooseDates({ kind: 'need', today: '2026-11-23', config: epicConfig() }).due, '2026-11-24');
});
```

- [ ] **Step 2: Run** `node --test tests/model/standing.test.js tests/dating.test.js`. Expected: new tests fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: sprint-aware standing and dating`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

---

## Phase 3 — Commands (each ports to the board and the code-host interface)

Shared rules for every task in this phase:

- The command module reads `ctx.board()` and `ctx.codeHost` only. Its old tests are deleted or rewritten onto `epicEnv` in the same task; the task's **Old tests** line says which.
- Move the command's entries from `tests/e2e/dry-run.test.js` to `tests/e2e/dry-run-v2.test.js` (create it in Task 12: same assertion as the old file, over `epicEnv`).
- Printing helpers go in `lib/commands/show.js` (created in Task 12); `lib/commands/render.js` stays for unported commands until Task 25.

### Task 12: Read commands — `focus`, `focuses`, `open-loops`

**Files:**
- Create: `lib/commands/show.js`, `tests/e2e/dry-run-v2.test.js`
- Modify: `lib/commands/focus.js`, `lib/commands/open-loops.js`, `lib/commands/lookup.js`
- Test: `tests/commands/focus.test.js`, `tests/commands/open-loops.test.js` (both rewritten)
- **Old tests:** rewrite both files onto `epicEnv`.

**Interfaces:**
- Produces (`show.js`): `oneLine`, `dateOf`, `timeOf` (moved), `issueLine(issue, { board, config, today, changeRequests }) -> string` (key, kind label, summary, assignee, standing phrase, release, flag and blocker marks), `standingText(standingResult, config) -> string` (`late: due 2026-11-20`, `waiting on Jo Lindqvist`, `undated`, `backlog`, ``), `blockerText`.
- Produces: `findIssue(ctx, key)` reads the board first and falls back to `jira.getIssue`, returning a `toIssue` object.
- `jac focus <focus>` prints the Epic line, then groups in this order: Decisions, Needs, Work (by stage: in-review and verifying first, then developing, backlog, done collapsed to a count), with steps indented under their item; then links and the recent comments split as today. `jac focuses` prints one line per Epic: key, summary, stage, open item count, counts of late and waiting, start and due. `--json` prints the board objects.

- [ ] **Step 1: Write failing tests.**

```js
test('focus groups by kind and indents steps under their item', async () => {
  const { stdout } = await env.jac(['focus', 'TEAM-1']);
  assert.match(stdout, /Decisions\n\s+TEAM-14 /);
  assert.match(stdout, /TEAM-11 .*waiting on Jo Lindqvist\n\s+TEAM-18 Verify/);
  assert.doesNotMatch(stdout, /Dev:|Need:|Decide:/);
});
test('focuses prints one line per Epic with late and waiting counts', async () => {
  assert.match((await env.jac(['focuses'])).stdout, /TEAM-1 .*1 late.*1 waiting/);
});
test('focus on an item key says what it is', async () => { /* exit 1, "TEAM-10 is an item under TEAM-1" */ });
test('open-loops lists comments by others since my last word on board issues', async () => {});
test('focus --json emits kind, stage, sprints and releases', async () => {});
```

- [ ] **Step 2: Run** `node --test tests/commands/focus.test.js tests/commands/open-loops.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: focus, focuses and open-loops read the Epic board`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 13: `add`

**Files:**
- Modify: `lib/commands/add.js`, `lib/nudges.js`, `lib/cli/args.js` (boolean flags `later`, `blocks-start`), `lib/cli/help.js`
- Test: `tests/commands/add.test.js` (rewritten), `tests/nudges.test.js`
- **Old tests:** rewrite `tests/commands/add.test.js`; in `tests/nudges.test.js` rewrite the `checkAdd` cases for the new kinds.

**Interfaces:**
- Consumes: `createSpec`, `chooseDates`, `jira.createMeta`, `jira.createIssue`, `resolveFocus`.
- Usage: `jac add <focus> <work|need|decision> "<summary>" [--type <name>] [--assignee <person>] [--asked-by <person>] [--due <date|soon|next-decide-by>] [--start <date>] [--with a,b] [--notes "<md>"] [--later] [--release <name>] [--blocks-start] [--field <id>=<value> ...]`. `--field` may repeat (`parseArgs` keeps the last value today; make repeated `--field` accumulate into an array).
- Behavior: creates a standard issue with `parent` = the Epic. `need` requires `--assignee`. `--with` people become watchers and are mentioned in one comment for `need` and `decision` only ("@sam @jo: <summary>"); `work` gets no comment. `--asked-by` sets `reporter` and is refused with a named message when the caller lacks `MODIFY_REPORTER`. `--later` adds `labels.later`, forbids `--assignee` and `--due`. `--release` resolves an existing version by name (error lists the unreleased ones). `--blocks-start` (decision only) links the decision Blocks the Epic and requires `--notes` to contain a line starting `Options` and a line starting `Recommendation`. Dates go to `duedate` and `fields.startDate`; when either is wanted but not on the create screen the command refuses and names the field. Required create fields jac does not set, with no default, no `--field` and no `createDefaults`, refuse with each field's name and id. The description is exactly `--notes`.
- Prints: `<KEY> <Kind>: <summary>` plus one line per fact set (due, start, release, watchers), then nudges.

- [ ] **Step 1: Write failing tests.**

```js
test('add work creates a Story under the Epic with no label, no prefix and no due date in sprint mode', async () => {
  const env = epicEnv({ mutate: (seed, config) => { config.dating = { mode: 'sprint' }; } });
  const { stdout } = await env.jac(['add', 'TEAM-1', 'work', 'Build the form', '--assignee', 'sam']);
  const made = created(env);
  assert.equal(made.type, 'Story'); assert.equal(made.parent, 'TEAM-1'); assert.equal(made.summary, 'Build the form');
  assert.deepEqual(made.labels, []); assert.equal(made.duedate, undefined);
  assert.match(stdout, /^TEAM-\d+ Work: Build the form/m);
});
test('add need is a labeled Task, assigned, dated next working day, reported by me, description is the notes only', async () => {
  await env.jac(['add', 'TEAM-1', 'need', 'Logo files', '--assignee', 'sam', '--notes', 'SVGs please']);
  const made = created(env);
  assert.deepEqual([made.type, made.labels, made.assignee, made.reporter, made.duedate], ['Task', ['jac-need'], 'acc-sam', 'acc-alex', '2026-11-24']);
  assert.equal(adfToText(made.description), 'SVGs please');
});
test('add need without --assignee is refused', async () => {});
test('--with adds watchers and one mention comment for a decision, none for work', async () => {});
test('--asked-by sets the reporter; without Modify Reporter it refuses and creates nothing', async () => {});
test('a required create field jac does not set is named; --field supplies it', async () => {
  // createmeta for Story requires customfield_10050 "Team"
  const r = await env.jac(['add', 'TEAM-1', 'work', 'x']);
  assert.equal(r.code, 1); assert.match(r.stderr, /Team \(customfield_10050\)/); assert.equal(writes(env).length, 0);
  assert.equal((await env.jac(['add', 'TEAM-1', 'work', 'x', '--field', 'customfield_10050={"id":"7"}'])).code, 0);
});
test('--due when the due date field is not on the create screen refuses and names the field', async () => {});
test('--blocks-start needs Options and Recommendation in the notes, then links Blocks to the Epic', async () => {});
test('--later sets the label and refuses --assignee and --due', async () => {});
test('--release sets an existing version and lists the choices for an unknown one', async () => {});
test('--dry-run prints the create and sends no write', async () => {});
```

- [ ] **Step 2: Run** `node --test tests/commands/add.test.js tests/nudges.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: add creates typed issues with facts in fields`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 14: `assign`, `comment`, `attach`, `note`, `release`

**Files:**
- Modify: `lib/commands/simple.js`, `lib/cli/main.js` (add `release`), `skills/jira-board/REFERENCE.md` (heading stub for `release`)
- Test: `tests/commands/simple.test.js` (rewritten onto `epicEnv`)
- **Old tests:** rewrite `tests/commands/simple.test.js`.

**Interfaces:**
- `assign`, `comment`, `attach`, `note` keep their behavior; they resolve issues through `findIssue` (Task 12) and `note` targets an Epic.
- New `jac release <name> <key...>`: sets `fixVersions` to the named existing version on each work item (guard: `assertMayRewrite` does not apply; refuse Epics and steps with a named message); prints one line per key; unknown version lists unreleased names.

- [ ] **Step 1: Write failing tests** (`release sets the version on each key and refuses an Epic`, `release with an unknown name lists unreleased versions`, plus the four existing behaviors asserted on `epic-board` keys).
- [ ] **Step 2: Run** `node --test tests/commands/simple.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: release command; simple commands on the Epic board`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 15: `done` and `decide`

**Files:**
- Modify: `lib/commands/done.js`, `lib/commands/decide.js`, `lib/deps.js` (`notifyUnblocked` over the board), `lib/cli/args.js` (boolean `wont-do`)
- Create: `lib/commands/steps.js`
- Test: `tests/commands/done-decide.test.js` (rewritten)
- **Old tests:** rewrite `tests/commands/done-decide.test.js`; delete `tests/commands/review-done.test.js` (its Verify-step equivalents are added here).

**Interfaces:**
- Produces (`steps.js`): `runSteps(ctx, steps) -> Promise<void>` where each step is `{ describe, run }`; on a failure it prints what was written and what remains (moved from `lib/commands/review.js`), and `preflight(ctx, wants) -> Promise<resolved[]>` which resolves every `{ key, level, action, wontDo }` with `resolveAction` and throws one `JacError` listing every unavailable one before any write.
- `jac done <key> [--note "<text>"] [--changes "<what>"] [--force]`:
  - Already in the Done category: prints `<key> is already closed` and any open steps, exits 0, writes nothing.
  - A work item with an open step: refused (`override: 'force'`), naming the steps.
  - Close = one transition carrying resolution (when the screen has it) and the note as the comment in the same request. A Jira 400 is rethrown through `explainRefusal`.
  - A `verify` step: closes the step and posts one comment on the parent item mentioning its assignee (`Verified by <me>.` plus the note). With `--changes`: closes the step, moves the parent with `request-changes`, and the comment is `Changes requested by <me>: <what>`. Both transitions are preflighted.
  - After a real close: clears jac's flag on issues this was the last open blocker of and pings their assignees (existing behavior).
  - Before writing, prints `rereadLines(ctx, [key, focusKey])` (comments by others since the caller's last read).
- `jac decide <key> --by <person> --answer "<text>" [--wont-do]`: only for kind `decision`; one transition with the comment `Decided by <name>: <answer>` and the resolution (`resolutions.wontDo` with `--wont-do`); prints the re-read first; an already-closed decision exits 0 with `already decided` and the resolution.

- [ ] **Step 1: Write failing tests.**

```js
test('done closes with the resolution and the note in one transition request', async () => {
  await env.jac(['done', 'TEAM-10', '--note', 'merged', '--force']);
  const posts = writes(env).filter((c) => c.path.endsWith('/issue/TEAM-10/transitions'));
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body.fields, { resolution: { id: '10000' } });
  assert.match(adfToText(posts[0].body.update.comment[0].add.body), /merged/);
  assert.equal(env.state.issueByKey('TEAM-10').resolution.name, 'Done');
});
test('done on an item with an open step is refused and names the step', async () => {
  const r = await env.jac(['done', 'TEAM-11']);
  assert.equal(r.code, 3); assert.match(r.stderr, /TEAM-18/); assert.match(r.stderr, /--force/); assert.equal(writes(env).length, 0);
});
test('done on an already closed item exits 0, writes nothing and still reports an open step', async () => {});
test('a validator refusal names the transition and the issue and writes nothing else', async () => {
  // seed.validators[<Done transition id>] = 'All checklist items must be complete.'
  const r = await env.jac(['done', 'TEAM-12', '--note', 'x']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Jira refused "Done" on TEAM-12: All checklist items must be complete\. Nothing else was written\./);
});
test('done on a verify step closes it and mentions the item owner once', async () => {
  await env.jac(['done', 'TEAM-18']);
  assert.equal(env.state.issueByKey('TEAM-18').statusCategory, 'done');
  assert.deepEqual(commentTexts(env, 'TEAM-11'), ['@Sam Okafor Verified by Alex Rivera.']);
});
test('done --changes on a verify step closes it and moves the item back to developing', async () => {});
test('done --changes preflights both transitions: if the item cannot go back, nothing is written', async () => {});
test('done prints comments by others since my last read before closing', async () => {});
test('closing the last blocker clears the jac flag and pings the blocked assignee', async () => { /* TEAM-13 blocks TEAM-17 */ });
test('decide records the answer, resolves Done, and --wont-do resolves with resolutions.wontDo', async () => {});
test('decide on a non-decision is an error; on a closed decision it exits 0', async () => {});
```

- [ ] **Step 2: Run** `node --test tests/commands/done-decide.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.** `lib/commands/review.js` is still imported by the unported `link-pr`; leave it and stop importing it from `done.js`.
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: done and decide with resolution, idempotence and the open-step guard`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 16: `block` and `unblock`

**Files:**
- Modify: `lib/commands/block.js`, `lib/deps.js` (`setFlag(ctx, key, on, reason)` keeps its marker comment; reason text is caller-supplied)
- Create: `lib/waits.js`
- Test: `tests/commands/block.test.js` (rewritten), `tests/deps.test.js`
- **Old tests:** rewrite `tests/commands/block.test.js`; in `tests/deps.test.js` rewrite cases that read `meta.waitingOnPrs`.

**Interfaces:**
- Produces (`waits.js`): `WAIT_PREFIX = 'jac-wait:'`, `waitGlobalId(url)`, `listWaits(ctx, key) -> Promise<[{ id, url, title }]>` (remote links whose `globalId` starts with the prefix), `addWait(ctx, key, cr | { url, title })`, `removeWait(ctx, key, id)`.
- `jac block <key> --on <ref>[,<ref>...] [--reason "<text>"] [--project <p>]`: each ref is classified by shape: an issue key of the project -> Blocks link (blocker outward) by link type id; anything `ctx.codeHost.parseRef` accepts -> a wait remote link titled `<label>: <title>` (title from `codeHost.get` when available, else the short ref) with relationship `waits on`. With no issue-key ref, `--reason` is required. Sets Flagged with the comment `Flagged by jac: <reason or "blocked by <refs>">`.
- `jac unblock <key> --from <ref>`: removes the link or the wait; clears jac's flag only when no open blocker and no wait remains.

- [ ] **Step 1: Write failing tests.**

```js
test('block --on an issue key creates a Blocks link by id and flags with one comment', async () => {
  await env.jac(['block', 'TEAM-10', '--on', 'TEAM-13']);
  const link = writes(env).find((c) => c.path.endsWith('/issueLink'));
  assert.equal(link.body.type.id, '10000');
  assert.equal(env.state.issueByKey('TEAM-10').flagged, true);
  assert.equal(commentTexts(env, 'TEAM-10').length, 1);
});
test('block --on a change request writes a wait remote link, not a description line', async () => {
  await env.jac(['block', 'TEAM-10', '--on', '#57', '--reason', 'needs the API change']);
  const [wait] = await listWaits(ctx, 'TEAM-10');
  assert.equal(wait.url, 'https://github.com/example/app/pull/57');
  assert.equal(descriptionText(env, 'TEAM-10'), before);
});
test('block on a merge request ref uses the gitlab shape', async () => { /* gitlab fake, --on '!12' -> .../-/merge_requests/12, title "MR !12: ..." */ });
test('block with only a change request and no --reason is an error', async () => {});
test('block still records the wait when the code host is unavailable, titled by the short ref', async () => {});
test('unblock removes the wait and clears the flag only when nothing else blocks', async () => {});
test('unblock leaves a flag jac did not set', async () => {});
```

- [ ] **Step 2: Run** `node --test tests/commands/block.test.js tests/deps.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: block on issue keys or change requests through links`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 17: `link` (replaces `link-pr`)

**Files:**
- Create: `lib/commands/link.js`, `lib/commands/handoff.js`
- Delete: `lib/commands/link-pr.js`, `lib/commands/pr/review-item.js`, `lib/commands/pr/progress.js`, `lib/commands/review.js` (move `createProgress`/`guarded` into `lib/commands/steps.js` if `link.js` needs them)
- Modify: `lib/cli/main.js` (`link` in `COMMANDS`; `ALIASES = { 'link-pr': 'link', 'link-mr': 'link' }` resolved before dispatch and absent from help), `lib/cli/args.js`, `lib/cli/help.js`, `lib/reread.js` (reads `cr.body`), `skills/jira-board/REFERENCE.md` (rename the `link-pr` heading stub to `link`)
- Test: `tests/commands/link.test.js` (new), `tests/cli/main.test.js`
- **Old tests:** delete `tests/commands/link-pr.test.js` (move the Task 2 re-read cutoff case into `link.test.js`) and `tests/commands/pr-helpers.js` (its board-independent helpers already live in `tests/helpers.js` since Task 7). Old tests that still import `pr-helpers.js` (`sync-prs`, `sync-status`, `next`, `drift`, the old e2e file) keep a copy named `tests/commands/legacy-pr-helpers.js` until their own tasks delete them.

**Interfaces:**
- Usage: `jac link <item> [<ref>] [--hand-to <person>] [--for review|verify|ux-check] [--env <name>] [--hold "<why>"] [--notify <person> --note "<what changed>"] [--self-review "<why>"] [--reviewed <how>] [--project <p>]`.
- Resolution: `ref` defaults to the single open change request for the current branch (`codeHost.forBranch`); none or several is an error listing them. The change request must be readable; an unavailable code host is an error for `link` (it cannot check the key).
- Key rule: the item's key must appear uppercase in `cr.title`; otherwise refuse with `title must contain <KEY>, e.g. "<KEY> <title>"` and write nothing. Warn (do not refuse) when `cr.sourceBranch` lacks the key (uppercase on gitlab, any case on github).
- Plain link: when `codeHost.devPanel` is false, `jira.upsertRemoteLink(item, { globalId: cr.url, url: cr.url, title: '<label>: <title>', relationship: 'change request', application: { name: <provider display name> } })`; when true, no write. Prints the re-read block and the three lanes with the exact commands. No comment in either case.
- `--hand-to <p>` (default `--for review`): refuses a draft change request; preflights `work/submit-review` unless the item is already in `in-review`; one transition; one comment `@<p> please review <label>: <title> (<url>)`; then prints whether `<p>`'s login is among `cr.reviewers` and, if not, `host.requestReviewCommand(...)`. Repeating it when the item is already in review and the last handoff comment is the caller's posts nothing and prints `already handed to <p>`.
- `--for verify|ux-check` (`handoff.js`: `fileVerify(ctx, { item, verifier, purpose, env, cr }) -> { key, created }`): `ux-check` requires `--hold`. `verify.mode === 'subtask'`: an open verify step for that verifier under the item is reused (and its due date moved to the next working day when it is overdue); else create `types.step` + `labels.verify`, summary `<Verify|UX check>: <item summary>`, assignee, due next working day, description = what to check, the change request label and URL, and `--env`. `verify.mode === 'status'`: move the item with `work/submit-verify` and set `fields.reviewer`. No comment in either mode.
- `--hold "<why>"`: `setFlag(ctx, item, true, why)`.
- `--notify <p> --note "<text>"`: one comment `@<p> <label> changed: <text>`; `--note` is required with `--notify`.
- `--self-review "<why>"` / `--reviewed <how>`: one comment (`Self-reviewed: <why>` / `Reviewed with <how>.`).

- [ ] **Step 1: Write failing tests.**

```js
test('link refuses when the title lacks the uppercase key and writes nothing', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 41, title: 'build the form', sourceBranch: 'feat/team-10-form' })]) });
  const r = await env.jac(['link', 'TEAM-10', '41']);
  assert.equal(r.code, 1); assert.match(r.stderr, /title must contain TEAM-10/); assert.equal(writes(env).length, 0);
});
test('plain link writes one remote link keyed by the url, no comment, and is repeatable', async () => {
  await env.jac(['link', 'TEAM-10', '41']); await env.jac(['link', 'TEAM-10', '41']);
  assert.equal((await ctx.jira.listRemoteLinks('TEAM-10')).length, 1);
  assert.deepEqual(commentTexts(env, 'TEAM-10'), []);
});
test('with devPanel true a plain link writes nothing', async () => {});
test('link with no ref uses the open change request of the current branch; two candidates is an error', async () => {});
test('--hand-to moves the item to In Review, posts one mention, and prints the request-review command when the reviewer is not requested', async () => {
  const r = await env.jac(['link', 'TEAM-10', '41', '--hand-to', 'jo']);
  assert.equal(env.state.issueByKey('TEAM-10').status, 'In Review');
  assert.deepEqual(commentTexts(env, 'TEAM-10'), ['@Jo Lindqvist please review PR #41: TEAM-10 build the form (https://github.com/example/app/pull/41)']);
  assert.match(r.stdout, /gh pr edit 41 --repo example\/app --add-reviewer jo-l/);
  assert.equal(stepsOf(env, 'TEAM-10').filter(isVerify).length, 0);
});
test('--hand-to twice posts one comment', async () => {});
test('--hand-to refuses a draft', async () => {});
test('--hand-to writes nothing when the review transition is unavailable', async () => {});
test('--for verify files one assigned Verify step due the next working day and posts no comment', async () => {});
test('--for verify again moves an overdue step to the next working day instead of filing another', async () => {});
test('--for ux-check without --hold is refused; with it the item is flagged with the reason', async () => {});
test('verify.mode status moves the item to Verifying and sets the reviewer field', async () => {});
test('--notify posts one mention comment and requires --note', async () => {});
test('on gitlab the comment says MR !12 and the command is glab', async () => {});
test('the legacy aliases link-pr and link-mr run link and are absent from help', async () => {});
test('link prints the re-read with the later-of cutoff', async () => {});
```

- [ ] **Step 2: Run** `node --test tests/commands/link.test.js tests/cli/main.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: link replaces link-pr; reviews through workflow and Verify steps`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 18: `next`

**Files:**
- Modify: `lib/commands/next.js`
- Create: `lib/commands/crs.js`
- Test: `tests/commands/next.test.js` (rewritten)
- **Old tests:** rewrite `tests/commands/next.test.js`.

**Interfaces:**
- Produces (`crs.js`): `loadChangeRequests(ctx, { detail = false } = {}) -> Promise<{ list, unavailable, error }>` over every `codeHost.projects` entry (or `ctx.codeProject()` when the list is empty); never throws; `unavailable` is the host's reason. `crForItem(list, key)`, `itemKeysOf(cr, board)` (keys that are items on the board).
- `jac next [--for <person>] [--with a,b] [--json]` sections, in order, empty ones omitted:
  1. **Late** — the person's open issues with standing `late`.
  2. **Waiting on you** — verify steps assigned to them; needs and decisions assigned to them; change requests where their login is a `requested` reviewer and the item is on the board.
  3. **Yours** — their other open issues with standing `on-track` or `undated`, in-sprint first.
  4. **Waiting on others** — their items with standing `waiting`, each with who.
  5. **Ready to pick up** — unassigned `work` items in `backlog` stage that are in an active sprint (sprint mode) or under an Epic in the Done-excluded, started state (dates mode), excluding `later`.
  6. **Change requests** — their open ones with one hint each from `{ draft, conflict, failing checks, approved }`.
  When the code host is unavailable: sections 1, 3, 5 print fully, and one line `<long noun>s unavailable: <reason>` replaces the code-host parts. `--json` keys: `late`, `waitingOnYou`, `yours`, `waitingOnOthers`, `ready`, `changeRequests`, `codeHostUnavailable`.

- [ ] **Step 1: Write failing tests.**

```js
test('next --for sam separates late, yours and waiting on others', async () => {
  const j = JSON.parse((await env.jac(['next', '--for', 'sam', '--json'])).stdout);
  assert.deepEqual(j.late.map((i) => i.key), ['TEAM-13']);
  assert.deepEqual(j.waitingOnOthers.map((i) => [i.key, i.waitingOn[0].displayName]), [['TEAM-11', 'Jo Lindqvist']]);
  assert.ok(!j.late.some((i) => i.key === 'TEAM-11'));
});
test('next --for jo lists the verify step under waiting on you', async () => {});
test('next --for alex lists a change request where alex is a requested reviewer', async () => {});
test('sprint mode puts ended-sprint work in late and excludes backlog from yours', async () => {});
test('ready to pick up excludes later-labeled items', async () => {});
test('an unavailable code host prints one line and every Jira section', async () => {
  const env = epicEnv({ codeHost: createFakeCodeHost({ unavailable: 'gh is not installed' }) });
  const { stdout, code } = await env.jac(['next', '--for', 'sam']);
  assert.equal(code, 0); assert.match(stdout, /pull requests unavailable: gh is not installed/); assert.match(stdout, /TEAM-13/);
});
test('a hanging code host does not hang next', async () => { /* fake with hang: true rejects ETIMEDOUT -> same single line */ });
```

- [ ] **Step 2: Run** `node --test tests/commands/next.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: next with waiting, sprint-aware lateness and code-host change requests`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 19: `drift`; remove `sync-status`

**Files:**
- Modify: `lib/commands/drift.js`, `lib/cli/main.js` (remove `sync-status`), `lib/cli/args.js` (boolean `sizes`), `skills/jira-board/REFERENCE.md` (remove the `sync-status` heading)
- Delete: `lib/commands/sync-status.js`
- Test: `tests/commands/drift.test.js` (rewritten)
- **Old tests:** rewrite `tests/commands/drift.test.js`; delete `tests/commands/sync-status.test.js`.

**Interfaces:**
- Produces: `driftReport(ctx, { sizes = false } = {}) -> Promise<{ groups, fixes }>`; `TITLES` maps group ids to headings. Groups, in print order:
  - `late`, `undated` (from `standing`), `flagged-stale` (flagged with no open blocker and no wait).
  - `epic-mismatch`: an Epic in category `new` with an item past `backlog`; an open Epic whose items are all closed (at least one item); a closed Epic with open items. Text says who should move it; jac does not.
  - `outside`: Epics of the project not in any initiative (`jql.epicsOutside`).
  - `wait-over`: a wait whose change request is merged or closed (fixable).
  - `release-overdue`: a version past `releaseDate`, unreleased, with open items.
  - `cr-not-on-board`, `cr-ambiguous` (two or more item keys), `cr-approved-unmerged` (approved, open, not draft, not `autoMerge`), `cr-conflict`, `cr-checks-failing`, `cr-idle-draft` (draft, `updatedAt` older than 5 working days), `cr-major-unreviewed` (no reviewers and no approval, and files >= `major.files` or additions + deletions >= `major.lines` or a changed path matching `major.sensitivePaths`), `cr-merged-open-verify` (merged change request whose item has an open verify step).
  - On GitLab, `cr-approved-unmerged` lines end with `(at least one approval; this project has no required approvals)` when `approval.required` is null, and `cr-major-unreviewed` uses file count only unless `--sizes`.
- `jac drift --fix` applies only `wait-over` (remove the wait; clear jac's flag when nothing else blocks). When the code host is unavailable the `cr-*` and `wait-over` groups are replaced by one line.

- [ ] **Step 1: Write failing tests** (one per group, each asserting the exact key set, for example):

```js
test('epic-mismatch: an Epic still in To Do with an item in progress', async () => {
  // TEAM-2 To Do; mutate TEAM-21 to In Progress
  assert.deepEqual(keys(report.groups['epic-mismatch']), ['TEAM-2']);
  assert.equal(writes(env).length, 0);
});
test('wait-over is fixable: --fix removes the wait and clears the jac flag', async () => {});
test('cr-ambiguous lists a change request naming two item keys and it appears in no other cr group', async () => {});
test('cr-approved-unmerged skips auto-merge and adds the tier note on gitlab without required approvals', async () => {});
test('cr-major-unreviewed uses lines on github and files on gitlab', async () => {});
test('release-overdue names version 1.4 and its open item TEAM-12', async () => {});
test('sync-status is no longer a command', async () => { assert.equal((await env.jac(['sync-status'])).code, 2); });
```

- [ ] **Step 2: Run** `node --test tests/commands/drift.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: drift reports mismatches and code-host signals; remove sync-status`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 20: `sync-reviews` (replaces `sync-prs`)

**Files:**
- Create: `lib/commands/sync-reviews.js`
- Delete: `lib/commands/sync-prs.js`
- Modify: `lib/cli/main.js` (`sync-reviews`; `ALIASES['sync-prs'] = 'sync-reviews'`), `lib/cli/args.js` (boolean `apply`), `skills/jira-board/REFERENCE.md` (rename the heading stub)
- Test: `tests/commands/sync-reviews.test.js` (new)
- **Old tests:** delete `tests/commands/sync-prs.test.js`.

**Interfaces:**
- `jac sync-reviews [--apply] [--include-drafts]`: for each open change request, classify: `unplaced` (no item key), `ambiguous` (two or more item keys), `needs-handoff` (one item key, reviewers requested, item stage `backlog` or `developing`), `in-step` (item already `in-review`/`verifying`). Prints one line per change request in the first three classes with the `jac link` command to run. `--apply` moves each `needs-handoff` item with `work/submit-review` and writes nothing else (no comment, no step). Exits 1 with one line when the code host is unavailable.

- [ ] **Step 1: Write failing tests.**

```js
test('a change request naming two item keys is reported and never applied', async () => {
  const env = epicEnv({ codeHost: fakeHost([cr({ id: 9, title: 'TEAM-10 TEAM-12 shared fix', reviewers: [{ login: 'jo-l', state: 'requested' }] })]) });
  const r = await env.jac(['sync-reviews', '--apply']);
  assert.match(r.stdout, /PR #9 names TEAM-10 and TEAM-12/); assert.equal(writes(env).length, 0);
});
test('--apply moves a single-key item to In Review and posts nothing', async () => {});
test('without --apply nothing is written', async () => {});
test('drafts are skipped unless --include-drafts', async () => {});
```

- [ ] **Step 2: Run** `node --test tests/commands/sync-reviews.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: sync-reviews reports and places only on one unambiguous key`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 21: `opening`

**Files:**
- Create: `lib/commands/opening.js`
- Modify: `lib/cli/main.js`, `skills/jira-board/REFERENCE.md` (heading stub)
- Test: `tests/commands/opening.test.js` (new)

**Interfaces:**
- `jac opening [--days <n>] [--json]` (default 10 working days): Epics in category `new` whose `start` is on or before `addWorkingDays(today, n)` (past start dates included, marked `overdue to start`), ordered by start date. For each: open decisions and needs under it, issues with an open Blocks link into the Epic or any of its items, and flagged items, each with assignee and standing. An Epic with no blocker prints `nothing blocking`. Epics with no start date are listed last under `No start date` only with `--all`.

- [ ] **Step 1: Write failing tests.**

```js
test('opening lists TEAM-2 with the decision that blocks its start and omits TEAM-3', async () => {
  const j = JSON.parse((await env.jac(['opening', '--json'])).stdout);
  assert.deepEqual(j.map((e) => e.key), ['TEAM-2']);
  assert.deepEqual(j[0].blockers.map((b) => [b.key, b.kind]), [['TEAM-20', 'decision']]);
});
test('--days 30 includes TEAM-3 after TEAM-2', async () => {});
test('an Epic already in progress is not opening', async () => {});
```

- [ ] **Step 2: Run** `node --test tests/commands/opening.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: opening view`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 22: `init`, `workflow discover`, `doctor`

**Files:**
- Modify: `lib/commands/setup.js` (split into `lib/commands/setup/init.js`, `discover.js`, `doctor.js` with `setup.js` re-exporting, since the file is 464 lines and every part changes)
- Test: `tests/commands/setup.test.js` (rewritten)
- **Old tests:** rewrite `tests/commands/setup.test.js`.

**Interfaces:**
- `init --project <KEY>` writes: `site`, `project`, `types` (focus = the level 1 type; `work` = level 0 types named Story, Task, Bug that exist, in that order, else every level 0 type; `task` = Task if present else the first work type; `decision` = a level 0 type named Decision if present else null; `step` = the sub-task type), `codeHost.provider|host|projects|defaultProject` from `git remote get-url origin` (unknown host: provider null plus a printed instruction), `dating.mode` (`sprint` when any board for the project has type `scrum`, else `dates`), `people` with the caller. Refuses to overwrite.
- `workflow discover [--write]` proposes and (with `--write`) merges: `statuses` (id -> name, category, stage; stage guessed from category and, as a display-only heuristic, from the name for `in-review` and `verifying`, each guess listed as "guessed"), `actions.work.*` and `actions.step.*` as target status ids, `resolutions.done` and `wontDo` (by resolution name `Done` and `Won't Do` as a proposal marked guessed, listing all choices), `links.blocks` as `{ id, name }`, `fields.flagged` (schema custom `com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes` named in the catalog with the single option, else by id from config), `fields.startDate`, `fields.sprint` (schema custom `com.pyxis.greenhopper.jira:gh-sprint`), `fields.reviewer` (left null; listed candidates of schema type `user`), and `verify.mode` (`status` only when a `verifying` stage and `fields.reviewer` are both set). A hand-set value is never overwritten.
- `doctor` lines are `ok  |warn|fail <text>` as today. Checks listed in spec section 11, plus an `Assumptions` block: remote-link upsert not relied on (ok, static), dev-panel probe (`jql.devPanelProbe`: hits -> `ok   development panel has data; set codeHost.devPanel true`; none or a rejected query -> `warn`), sprint field readable, resolution visible on the close screen, `tool.minVersion` satisfied. Code-host checks: `available()`, each `codeHost.projects` entry readable (`listOpen(project, { limit: 1 })`), `whoami()` maps to a person. On GitLab, try `glab api projects/<enc>/integrations/jira`; warn when `commit_events`/`merge_requests_events` transitions are enabled (`jira_issue_transition_automatic` or `jira_issue_transition_id` set); a failed read is a `warn could not read`. Exit 1 only when a `fail` line was printed. Credentials never appear.

- [ ] **Step 1: Write failing tests.**

```js
test('init writes type ids, the code host from the remote and dating.mode from the board type', async () => {
  // seed.boards = [{ id: 1, name: 'TEAM board', type: 'scrum' }]; remote git@gitlab.example.com:group/sub/app.git
  const written = readConfig(env);
  assert.deepEqual(written.types.focus, { id: '10001', name: 'Epic' });
  assert.deepEqual(written.types.work.map((t) => t.name), ['Story', 'Task', 'Bug']);
  assert.equal(written.types.decision, null); assert.equal(written.dating.mode, 'sprint');
  assert.equal(written.codeHost.provider, null); assert.equal(written.codeHost.host, 'gitlab.example.com');
  assert.deepEqual(written.codeHost.projects, ['group/sub/app']);
});
test('init on gitlab.com sets provider gitlab; on github.com github', async () => {});
test('discover proposes statuses and actions by id and finds the sprint and flagged fields by schema', async () => {});
test('discover --write keeps hand-set values and unions the rest', async () => {});
test('doctor is all ok on a healthy board and prints an Assumptions block', async () => {});
test('doctor warns for each missing permission and only warns for MODIFY_REPORTER', async () => {});
test('doctor reports an unavailable code host as a warn with its reason and still exits 0', async () => {});
test('doctor warns when the GitLab Jira integration has transitions enabled', async () => {});
test('doctor fails when an action status id is not a status of the project', async () => {});
test('doctor never prints credentials', async () => {});
```

- [ ] **Step 2: Run** `node --test tests/commands/setup.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: init, discovery and doctor by id with code-host and assumption checks`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 23: Hooks

**Files:**
- Modify: `hooks/session-start.js`, `hooks/stop.js`, `hooks/hooks.json`
- Test: `tests/hooks.test.js` (rewritten), `tests/plugin.test.js`
- **Old tests:** rewrite `tests/hooks.test.js` (drop every `gh` argument assertion and the comment-text matching cases); update the matcher assertion in `tests/plugin.test.js`.

**Interfaces:**
- `hooks.json`: SessionStart `"matcher": "startup|resume|clear"`.
- `sessionStart(deps, { timeoutMs })` -> one string or null: `jac: <n> late, <n> waiting on you, <n> yours — jac next` then, when the caller has open change requests, `open <noun>s: <labels> — re-read the task before you open, mark ready or merge (jac open-loops)`.
- `stop(deps, { timeoutMs })` -> one string or null. For the current branch (skip when it maps to no initiative, there is no config, `JAC_QUIET` is set, or the once-per-branch-per-day marker is fresh): `ctx.codeProject()`, `codeHost.forBranch`; a change request is on the board when `itemKeysOf(cr, board).length > 0`. Not on the board -> `jac: <label> isn't on the board — put <KEY> in its title, then: jac link <KEY>`. On the board and the item is `developing` with an undrafted change request -> `jac: <label> is open for <KEY> — pick a lane: jac link <KEY> --hand-to <person> | --notify <person> --note "..." | --hold "..."`. The caller has a verify step assigned whose parent's change request merged -> `jac: <step> looks finished — jac done <step>`. No Jira comment or description is read.

- [ ] **Step 1: Write failing tests.**

```js
test('stop reminds once per branch per day for a change request with no item key', async () => {
  const e = hookEnv({ branch: 'feat/launch-form', crs: [cr({ id: 57, title: 'Checkout form', sourceBranch: 'feat/launch-form' })] });
  assert.equal(await stop(e.deps), "jac: PR #57 isn't on the board — put <KEY> in its title, then: jac link <KEY>");
  assert.equal(await stop(e.deps), null);
});
test('stop is silent about the board when the title carries an item key, whatever comments say', async () => {});
test('stop uses the current repository remote, not the configured default project', async () => { /* remote example/web; forBranch called with 'example/web' */ });
test('stop says MR !12 on gitlab', async () => {});
test('stop suggests the lanes for an open change request whose item is still developing', async () => {});
test('stop is silent for an unmapped branch, no config, JAC_QUIET, an unavailable or hanging code host, and errors', async () => {});
test('stop does no code-host work while the marker is fresh', async () => {});
test('session-start prints counts and the re-read pointer; null with no config; null after the timeout', async () => {});
test('hooks.json runs SessionStart on startup, resume and clear', () => {
  assert.equal(hooks.hooks.SessionStart[0].matcher, 'startup|resume|clear');
});
```

- [ ] **Step 2: Run** `node --test tests/hooks.test.js tests/plugin.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: hooks detect change requests by key and run on resume and clear`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 24: Stale-copy guard

**Files:**
- Create: `lib/version.js`
- Modify: `lib/cli/context.js`, `lib/transport/dry-run.js` (export `isReadRequest`, already exported), `lib/cli/args.js` (boolean `allow-stale`)
- Test: `tests/version.test.js` (new), `tests/cli/main.test.js`

**Interfaces:**
- Produces: `compareVersions(a, b) -> -1|0|1` (numeric dotted, missing parts are 0; a non-numeric part throws `ConfigError('tool.minVersion ...')`), `toolVersion() -> string` (from `package.json`), `staleness(config) -> { stale, have, want }`.
- `createContext`: when stale and `--allow-stale` is not set, the transport is wrapped so any non-read request throws `RefusalError('this jac is <have>; this repository needs <want> or newer', { override: 'allow-stale', hint: 'update the jira-agent-collaboration plugin' })`; reads print one `warning:` line once per process. `--dry-run` writes are still printed (nothing is sent either way).

- [ ] **Step 1: Write failing tests.**

```js
test('compareVersions orders dotted numbers', () => {
  assert.equal(compareVersions('0.2.0', '0.10.0'), -1); assert.equal(compareVersions('1.0', '1.0.0'), 0);
});
test('a stale copy refuses a write, names both versions and the override, and sends nothing', async () => {
  const env = epicEnv({ mutate: (seed, config) => { config.tool = { minVersion: '99.0.0' }; } });
  const r = await env.jac(['comment', 'TEAM-10', '--text', 'x']);
  assert.equal(r.code, 3); assert.match(r.stderr, /needs 99\.0\.0 or newer/); assert.match(r.stderr, /--allow-stale/);
  assert.equal(writes(env).length, 0);
});
test('a stale copy still reads, with one warning', async () => {});
test('--allow-stale lets the write through', async () => {});
```

- [ ] **Step 2: Run** `node --test tests/version.test.js tests/cli/main.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: refuse writes from a jac older than tool.minVersion`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

---

## Phase 4 — Cutover and documentation

### Task 25: Delete the old model

**Files:**
- Delete: `lib/model/snapshot.js`, `lib/model/kinds.js`, `lib/model/meta.js`, `lib/model/workflow.js`, `lib/model/initiative.js`, `lib/github.js`, `lib/commands/render.js`, `lib/commands/pr/` (if anything remains)
- Delete: `tests/model/snapshot.test.js`, `tests/model/kinds.test.js`, `tests/model/meta.test.js`, `tests/model/workflow.test.js`, `tests/github.test.js`, `tests/commands/legacy-pr-helpers.js`, `tests/e2e/dry-run.test.js`, `tests/fixtures/team-board.json`, `tests/fixtures/basic-project.json` (if no test loads it)
- Modify: `lib/config.js` (remove `hierarchy`, `issueTypeIds`, `stages`, `actions.item`, `actions.focus`, `labels.kindPrefix`, `links.review`, `github`, `initiatives.*.epic`; a config that still has any of them throws `ConfigError('<key> is from an older jac; run "jac init" and "jac workflow discover --write"')`), `lib/model/people.js` (drop `github`), `lib/cli/context.js` (drop `ctx.gh`, `ctx.snapshot`), `lib/guards.js`, `lib/deps.js`, `lib/dating.js` (drop `chooseDatesLegacy`), `lib/jira/api.js` (drop `typeName`, `defaultRepoUrl`), `lib/jira/jql.js` (drop unused builders), `lib/adf.js` (the bare `PR #n` shortcut becomes: a token `ctx.codeHost.parseRef` accepts links to `urlFor`; `mdToAdf` takes `opts.linkRef(text) -> url|null`), `tests/helpers.js` (drop `BOARD_CONFIG`, `boardConfig`, `boardEnv`; rename nothing), `tests/docs.test.js` (DOCS list: add the two new documents)
- Test: `tests/config.test.js`, `tests/adf.test.js`, `tests/e2e/dry-run-v2.test.js` (rename to `tests/e2e/dry-run.test.js`; it must now cover every writing command: `add` x3 kinds, `done`, `decide`, `assign`, `comment`, `note`, `attach`, `release`, `link` plain / `--hand-to` / `--for verify` / `--notify` / `--hold`, `block`, `unblock`, `drift --fix`, `sync-reviews --apply`)

**Interfaces:**
- Produces: no module under `lib/` or `hooks/` requires a deleted file; `grep -rn "snapshot()\|ctx\.gh\|model/meta\|model/kinds\|github\.repos\|kindPrefix\|hierarchy\." lib hooks` prints nothing.

- [ ] **Step 1: Write failing tests.**

```js
test('a config with an old key is rejected with the re-init instruction', () => {
  assert.throws(() => normalizeConfig({ hierarchy: { initiative: 'Epic' } }), /hierarchy is from an older jac; run "jac init"/);
  assert.throws(() => normalizeConfig({ github: { repos: [] } }), /github is from an older jac/);
});
test('a change request reference in markdown links through the code host', () => {
  const doc = mdToAdf('see PR #12', { linkRef: (t) => (t === 'PR #12' ? 'https://github.com/example/app/pull/12' : null) });
  assert.equal(firstLink(doc).attrs.href, 'https://github.com/example/app/pull/12');
});
test('no source file reads the old model', () => { /* walk lib/ and hooks/, assert no require of the deleted paths and no "ctx.snapshot" or "ctx.gh" */ });
```

- [ ] **Step 2: Run** `node --test`. Expected: the new tests fail.
- [ ] **Step 3: Delete and trim** as listed.
- [ ] **Step 4: Run** `node --test`. Expected: all pass, `# cancelled 0`. Run the grep above; expected: no output.
- [ ] **Step 5: Commit** `refactor: remove the sub-task model, description metadata and the GitHub-only client`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.

### Task 26: Documentation & drift

**Files:**
- Modify: `README.md`, `skills/jira-board/SKILL.md`, `skills/jira-board/REFERENCE.md`, `config.example.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `docs/jira-api-notes.md`, `lib/cli/help.js`, `lib/cli/main.js` (`SUMMARIES`), this plan and its spec (frontmatter)
- Test: `tests/docs.test.js`, `tests/plugin.test.js`

- [ ] **Step 1: Write failing tests** in `tests/docs.test.js`:

```js
test('docs use the new vocabulary and none of the removed one', () => {
  for (const rel of ['README.md', 'skills/jira-board/SKILL.md', 'skills/jira-board/REFERENCE.md']) {
    assert.doesNotMatch(read(rel), /link-pr|sync-prs|sync-status|--on-pr|Waiting on PR:|Asked by .*,|kind-dev|github\.repos/, rel);
  }
  assert.match(read('skills/jira-board/SKILL.md'), /pull\/merge request/);
});
test('the README lists every unverified assumption from the spec', () => {
  // each first-column cell of spec section 15 appears verbatim under "## Not yet verified against a live site"
});
test('SKILL.md states each team rule', () => {
  for (const phrase of ['assigned need', 'Placeholders:', 'plain flow terms', 'Re-read the task', 'who owns a branch', 'opening comes before polish']) {
    assert.ok(read('skills/jira-board/SKILL.md').includes(phrase), phrase);
  }
});
test('config.example.json validates and sets every default key', () => {});
```

- [ ] **Step 2: Run** `node --test tests/docs.test.js`. Expected: FAIL.
- [ ] **Step 3: Write the documentation.**
  - **README:** what jac puts on a Jira board (the hierarchy and kinds tables); setup for GitHub and for GitLab (CLI, login, self-managed host, `codeHost` keys); the key-in-title rule; the three lanes; GitLab's Jira integration ("comments on, transitions off") and GitHub for Jira; the standard Jira Automation rule for moving an Epic when its items finish, with the note that jac never moves Epics; required fields, workflow validators and conditions; the comment budget; sprint and dates modes; scoped tokens and `baseUrl`; `tool.minVersion`; the "Not yet verified against a live site" table.
  - **SKILL.md** (at most 180 lines): when to use; `next` first; the kinds; the team rules of spec section 12; the lanes; what jac never does (move Epics, write to the code host, comment to record a link).
  - **REFERENCE.md:** real text for every command heading (the stubs from earlier tasks), every config key, the hooks, discovery and doctor output, GitLab tier caveats.
  - **config.example.json:** the full v2 shape with example ids.
  - **Manifests:** descriptions say "pull/merge request reminder".
  - **`docs/jira-api-notes.md`:** add remote links, transition screens and resolution, the Agile board endpoint, `/field` schemas, create metadata `required`.
- [ ] **Step 4: Assess drift.** Read every changed command's `--help` text and `SUMMARIES` line against REFERENCE.md; fix either side. Search the repository for `PR` used where the provider noun or "pull/merge request" belongs.
- [ ] **Step 5: Flip the lifecycle.** Set `status: implemented` and `implemented_by` (the branch or pull request) in this plan and in the spec, and add the banner "Historical: shipped in <ref>. The README and `skills/jira-board/REFERENCE.md` are the current reference." under each title. Confirm the two 2026-11-23 documents still say `status: superseded`.
- [ ] **Step 6: Run** `node --test`. Expected: all pass, `# cancelled 0`.
- [ ] **Step 7: Commit** `docs: Jira-native model, code hosts and unverified assumptions`. Owner's git identity only; no `Co-Authored-By`, session-link or other attribution trailers.
