---
status: superseded
superseded_by: docs/superpowers/specs/2026-12-01-jira-native-reshape-design.md
created: 2026-11-23
implemented_by: feat/initial-build
spec: docs/superpowers/specs/2026-11-23-jira-agent-collaboration-design.md
---

# jira-agent-collaboration Implementation Plan

> **Superseded on 2026-12-01** by [the Jira-native reshape](../specs/2026-12-01-jira-native-reshape-design.md). This describes the first build (sub-task items, summary prefixes, description metadata, GitHub only) and is kept as a record.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A zero-dependency Node CLI (`jac`) plus Claude Code plugin that lets a team and their agents coordinate work in Jira Cloud: digests, guarded item writes, PR review handoffs as linked sub-tasks, and dependency tracking.

**Architecture:** A thin REST transport (with a dry-run wrapper and an in-memory fake Jira for tests) under a Jira API layer; a pure "model" layer (kinds, metadata lines, dating, nudges, workflow mapping); a snapshot that reads one or more initiatives into plain objects; commands that read the snapshot and write through the API layer. Everything specific to a company lives in `.jira-agent.json` and user credentials.

**Tech Stack:** Node ≥ 20 (CommonJS), global `fetch`, `node:test` + `node:assert/strict`, `gh` CLI (optional, via `child_process.execFileSync`).

**Spec:** `docs/superpowers/specs/2026-11-23-jira-agent-collaboration-design.md`. API facts: `docs/jira-api-notes.md` (read it before Tasks 3–5).

## Global Constraints

- Node ≥ 20, `"type": "commonjs"`, **zero runtime and dev dependencies**; tests run with `node --test` (script `npm test` = `node --test tests/`).
- Jira Cloud REST v3 only; rich text is ADF; search is `POST /rest/api/3/search/jql` with `nextPageToken`.
- Credentials: env `JIRA_SITE`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, else `~/.config/jira-agent/credentials.json` `{site,email,token}`. The token never appears in any output, error or dry-run print.
- Every write accepts `--dry-run`: prints `DRY RUN <METHOD> <path>` + JSON body, sends nothing; reads (GET and the read-only POSTs `/rest/api/3/search/jql`, `/rest/api/3/search/approximate-count`) still run.
- No company, person, product or repo names in code, examples or docs; examples use `TEAM-…`, `alex`, `sam`, `example.atlassian.net`.
- US English everywhere.
- Repo config file name: `.jira-agent.json`, found by walking up from cwd.
- Snapshot cache: `os.tmpdir()/jac-<site-host>-<projectKey>-snapshot.json`, 5 minutes (`config.cacheMinutes`); `--fresh` bypasses; any real write deletes it.
- Today is injectable: `JAC_TODAY=YYYY-MM-DD` env (tests), else local date.
- Commit after each task; messages `feat: …` / `test: …` / `docs: …`. Commits carry the repository owner's git identity only: no `Co-Authored-By` or session-link trailers.

## Review Focus

1. **Search results over one page** — `search()` must follow `nextPageToken` until absent and return every issue (test in Task 5).
2. **HTTP 429 with `Retry-After`** — the transport waits and retries (max 4 attempts), then throws a `JiraError` naming `RateLimit-Reason` (test in Task 3).
3. **A needed transition unavailable mid-command** — `link-pr --hand-to` and `done <review>` must write nothing when any transition they need is unavailable (tests in Task 12).
4. **Dry-run leaks** — under `--dry-run`, no non-read request reaches the transport, while searches still do (tests in Task 3 and an end-to-end in Task 10).
5. **People and issues the config doesn't know** — an assignee accountId not in `people`, an unprefixed sub-task, an issue with no description: every read command renders them (display name / kind `other` / empty meta) instead of throwing (tests in Tasks 6 and 8).

---

## File structure

```
package.json                     bin {"jac": "bin/jac.js"}, scripts.test
bin/jac.js                       #!/usr/bin/env node → require('../lib/cli/main').main()
lib/errors.js                    JacError, ConfigError, JiraError, RefusalError
lib/cli/args.js                  parseArgs(argv) → {command, sub, positionals, flags}
lib/cli/main.js                  run(argv, deps) → exit code; builds ctx; dispatch table
lib/cli/context.js               createContext(deps, flags) → ctx
lib/config.js                    loadConfig, normalizeConfig, findConfigPath
lib/credentials.js               loadCredentials
lib/transport/rest.js            createRestTransport
lib/transport/dry-run.js         withDryRun
lib/transport/fake.js            createFakeJira (test double; also used by README examples)
lib/transport/fake-jql.js        parseJql / matchJql for the fake
lib/jira/api.js                  createJira(transport, config)
lib/jira/jql.js                  JQL builders (the only place JQL strings are made)
lib/adf.js                       mdToAdf, adfToText
lib/model/kinds.js               KINDS, kindOf, prefixFor, labelFor
lib/model/meta.js                parseMeta, buildDescriptionMd
lib/model/people.js              resolvePerson, personLabel
lib/model/workflow.js            stageOf, pickTransition, resolveAction
lib/model/snapshot.js            loadSnapshot, toItem, invalidateSnapshot
lib/model/initiative.js          initiativeForBranch, resolveFocus
lib/dating.js                    date helpers + chooseDates
lib/nudges.js                    nudge checks
lib/guards.js                    assertTopLevelAllowed, assertMayRewrite
lib/github.js                    createGithub
lib/commands/<name>.js           one file per command (or small group)
hooks/hooks.json, hooks/session-start.js, hooks/stop.js
.claude-plugin/plugin.json
skills/jira-board/SKILL.md, skills/jira-board/REFERENCE.md
config.example.json, README.md
tests/fixtures/*.json, tests/helpers.js, tests/**/*.test.js
```

### Shared shapes (all tasks use these names)

```js
// Normalized config (lib/config.js)
{ site, project: { key, id }, hierarchy: { initiative: 'Epic', focus: ['Story','Task'], item: 'Subtask' },
  issueTypeIds: { /* name → id */ }, initiatives: { [name]: { epic, branches: [] } },
  stages: { backlog: [], developing: [], 'in-review': [], testing: [], done: [] },
  actions: { item: { start, 'submit-review', 'request-changes', approve, close }, focus: { start, close, 'submit-review' } },
  people: { [alias]: { accountId, name, github } }, labels: { kindPrefix: 'kind-' },
  links: { review: 'Relates', blocks: 'Blocks' }, fields: { startDate: null, flagged: null },
  github: { repos: [], defaultRepo: null }, holidays: [], decideByWeekdays: [2, 4],
  nudges: { commentChars: 700, descriptionChars: 1500, duplicateMinutes: 30, duplicateMinChars: 80, farOutWorkingDays: 5 },
  cacheMinutes: 5 }

// Item (lib/model/snapshot.js toItem)
{ key, id, summary, name, kind, status, stage, statusCategory /* 'new'|'indeterminate'|'done' */,
  open /* statusCategory !== 'done' */, assignee /* {accountId, displayName}|null */, reporter, due, created, updated,
  labels, parentKey, issueType, flagged, descriptionText,
  meta: { with: [], waitingOnPrs: [{ repo, number, url }], askedBy: { name, date } | null, opens: null, due: null, workItem: null, pr: null },
  links: [{ id, type, direction /* 'inward'|'outward' */, phrase, key, summary, status, statusCategory }] }

// Focus = Item fields + { items: Item[], initiative, epicKey }
// Snapshot: { fetchedAt, initiatives: [{ name, epicKey, epic, focuses: Focus[] }], byKey: { [key]: Item|Focus }, other: Item[] }

// ctx (lib/cli/context.js)
{ config, jira, gh, me /* {accountId, displayName} */, today /* 'YYYY-MM-DD' */, now /* Date */,
  out(line), warn(line), dryRun, flags, branch, snapshot({ fresh }) , invalidate() }
```

---

### Task 1: Scaffold, args, config, credentials

**Files:**
- Create: `package.json`, `bin/jac.js`, `lib/errors.js`, `lib/cli/args.js`, `lib/cli/main.js` (help + dispatch skeleton), `lib/config.js`, `lib/credentials.js`, `config.example.json`, `tests/helpers.js`
- Test: `tests/cli/args.test.js`, `tests/config.test.js`, `tests/credentials.test.js`

**Interfaces:**
- Produces: `parseArgs(argv: string[]) → { command, sub, positionals, flags }` (flags: `--x y`, `--x=y`, boolean `--x`, repeated flags last-wins, `--with a,b` stays a string); `loadConfig({ cwd }) → { config, path }`; `normalizeConfig(raw) → config` (fills every default in Shared shapes); `findConfigPath(cwd) → string|null`; `loadCredentials({ env, home, fs }) → { site, email, token, source, warnings: string[] }`; error classes `JacError(message, { hint })`, `ConfigError`, `JiraError(status, message, { errors, reason })`, `RefusalError(message, { override })`; `run(argv, deps) → Promise<number>` with `deps = { env, cwd, stdout, stderr, fetch, exec, transport? }`; `tests/helpers.js` exports `capture()` → `{ stdout, stderr, text() }`.

- [ ] **Step 1: Write failing tests**

```js
test('parseArgs splits command, sub, positionals and flags', () => {
  assert.deepEqual(parseArgs(['link-pr','TEAM-1','--pr','12','--hand-to','sam','--dry-run']),
    { command:'link-pr', sub:null, positionals:['TEAM-1'], flags:{ pr:'12', 'hand-to':'sam', 'dry-run':true } });
  assert.equal(parseArgs(['workflow','discover']).sub, 'discover'); // only for commands in SUBCOMMAND_GROUPS = ['workflow','users']
});
test('loadConfig walks up to .jira-agent.json and fills defaults', ...);  // nested tmp dir; config.labels.kindPrefix === 'kind-'; config.nudges.commentChars === 700
test('loadConfig throws ConfigError naming the file when JSON is invalid', ...);
test('loadConfig throws ConfigError with hint "run jac init" when no file is found', ...);
test('normalizeConfig rejects an initiative without an epic key', ...);
test('loadCredentials prefers env over file', ...);
test('loadCredentials warns when the credentials file is group/world readable', ...); // mode 0o644 → warnings[0] matches /chmod 600/
test('loadCredentials error never includes the token', ...);  // partial env (no email) → message lacks the token value
test('jac --help exits 0 and lists commands', ...);
test('unknown command exits 2 with a suggestion', ...);
```

- [ ] **Step 2: Run `npm test` — expect failures (modules missing).**
- [ ] **Step 3: Implement.** `main()` catches `JacError`s and prints `error: <message>` (+ `hint: …`) to stderr, exit 1; `RefusalError` prints `refused: <message> (override: --<flag>)`, exit 3; unknown errors print the stack only when `JAC_DEBUG=1`. `config.example.json` holds the full shape from the spec with placeholder values.
- [ ] **Step 4: Run `npm test` — all pass.**
- [ ] **Step 5: Commit** `feat: scaffold CLI, config and credentials`.

---

### Task 2: ADF conversion

**Files:** Create `lib/adf.js`; Test `tests/adf.test.js`

**Interfaces:**
- Produces: `mdToAdf(text: string, { people, defaultRepoUrl }) → ADF doc`; `adfToText(doc) → string`.

Supported Markdown subset: paragraphs (blank-line separated), single newlines inside a paragraph → `hardBreak`, `- ` bullet lists, `[text](url)` → text with `link` mark, `**bold**` → `strong`, `` `code` `` → `code` mark, `@alias` (alias in `people`) → `mention` node `{ id: accountId, text: '@Name' }`, bare `PR #123` (not already inside a link) → link to `<defaultRepoUrl>/pull/123` when `defaultRepoUrl` is set. `adfToText` renders paragraphs separated by `\n\n`, list items as `- `, links as `text (url)` unless text equals url, mentions as their `text`, hardBreak as `\n`, and ignores unknown nodes' structure but keeps their text.

- [ ] **Step 1: Failing tests**

```js
test('paragraphs, hard breaks and lists', ...);           // 'a\nb\n\n- x\n- y' → doc.content[0].content has hardBreak; content[1].type === 'bulletList'
test('links become link marks', ...);                       // marks: [{ type:'link', attrs:{ href:'https://x' } }]
test('@alias becomes a mention with accountId', ...);       // { type:'mention', attrs:{ id:'acc-alex', text:'@Alex Doe' } }
test('unknown @word stays text', ...);
test('bare PR #12 links to the default repo', ...);         // href 'https://github.com/o/r/pull/12'
test('PR #12 already inside a link is not double-linked', ...);
test('adfToText round-trips the metadata lines', ...);      // mdToAdf('With: Alex, Sam\nAsked by Sam, 2026-11-23.\n\nBody') → adfToText starts with 'With: Alex, Sam\nAsked by Sam, 2026-11-23.'
test('adfToText handles null/undefined/empty doc', ...);    // returns ''
```

- [ ] **Step 2: Run, expect FAIL.** - [ ] **Step 3: Implement.** - [ ] **Step 4: Run, PASS.** - [ ] **Step 5: Commit** `feat: markdown-subset to ADF and back`.

---

### Task 3: REST transport and dry-run wrapper

**Files:** Create `lib/transport/rest.js`, `lib/transport/dry-run.js`; Test `tests/transport/rest.test.js`, `tests/transport/dry-run.test.js`

**Interfaces:**
- Produces: Transport = `{ request(method, path, { query, body, rawJsonString, form, headers }) → Promise<any> }` (returns parsed JSON or `null` for empty bodies; `rawJsonString` sends that exact string as the JSON body — used by watchers). `createRestTransport({ site, email, token, fetch, sleep, log })`; `withDryRun(transport, { print }) → Transport`; `isReadRequest(method, path) → boolean`.

Rules: base `https://<site>` (accept `site` with or without scheme); header `Authorization: Basic base64(email:token)`, `Accept: application/json`; JSON bodies get `Content-Type: application/json`; `form` (attachments) sends `FormData` with header `X-Atlassian-Token: no-check`. On 429 or 503: wait `Retry-After` seconds (default 2, cap 30) via injected `sleep`, retry up to 4 attempts total, then throw `JiraError(429, 'rate limited by Jira', { reason: <RateLimit-Reason header> })`. Non-2xx: parse `{ errorMessages, errors }` into `JiraError(status, joinedMessage, { errors })`; 401 message `authentication failed — check JIRA_EMAIL / JIRA_API_TOKEN` (never the token). Dry-run: non-read requests print `DRY RUN <METHOD> <path>` and the pretty JSON body (or `<multipart: filename>`), then return a stub: POST `/rest/api/3/issue` → `{ id: 'dry-run', key: 'DRY-RUN-<n>' }`, POST comment → `{ id: 'dry-run' }`, everything else `null`.

- [ ] **Step 1: Failing tests** (inject a fake `fetch` returning `Response` objects)

```js
test('sends basic auth and JSON', ...);                       // header equals 'Basic ' + base64('me@x.io:tok')
test('retries 429 honoring Retry-After then succeeds', ...);  // sleeps recorded [3000]; 2 fetch calls
test('gives up after 4 attempts with RateLimit-Reason', ...); // JiraError status 429, reason 'jira-burst-based'
test('maps errorMessages/errors into JiraError', ...);
test('401 message never contains the token', ...);
test('rawJsonString is sent verbatim', ...);                  // body === '"acc-1"'
test('empty 201/204 body resolves to null', ...);
test('dry-run passes GET and POST /search/jql through', ...);
test('dry-run blocks POST /issue and returns a stub key', ...); // inner transport saw 0 calls; printed 'DRY RUN POST /rest/api/3/issue'
test('dry-run blocks PUT, DELETE and attachments', ...);
```

- [ ] **Step 2–4: FAIL → implement → PASS.** - [ ] **Step 5: Commit** `feat: REST transport with retries and dry-run`.

---

### Task 4: In-memory fake Jira

**Files:** Create `lib/transport/fake.js`, `lib/transport/fake-jql.js`, `tests/fixtures/basic-project.json`; Test `tests/transport/fake.test.js`

**Interfaces:**
- Consumes: Transport shape (Task 3).
- Produces: `createFakeJira(seed) → { transport, state, calls }` where `calls` records `{ method, path, body }`; `seed` = `{ me, users: [{accountId, displayName, emailAddress}], project: {id, key, style}, issueTypes: [{id, name, subtask, hierarchyLevel}], statuses: [{id, name, statusCategory}], workflows: { [issueTypeName]: { [fromStatus]: [{ id, name, to }] } }, linkTypes: [{id, name, inward, outward}], fields: { flagged: 'customfield_10021'|null, startDate: … }, createmetaFields: { [issueTypeName]: [fieldId…] }, issues: [{ key, type, summary, status, parent, assignee, reporter, labels, duedate, description(md), created, updated, comments: [{author, body(md), created}], links: [{type, outward|inward: key}], watchers: [] }], now }`. `loadFixture(name)` in `tests/helpers.js` returns a deep copy of `tests/fixtures/<name>.json`.

Endpoints implemented (exact paths from the API notes): GET `/myself`; GET `/user/search`; GET `/project/{key}`; GET `/project/{key}/statuses`; GET `/issue/createmeta/{project}/issuetypes/{typeId}`; GET `/issue/{key}/editmeta`; POST `/search/jql` (supports `jql`, `fields`, `maxResults` default 50, `nextPageToken` as a stringified offset); GET/POST/PUT `/issue/{key}` (fields, `update.labels` add/remove); GET `/issue/{key}/transitions`; POST `/issue/{key}/transitions` (rejects a transition not available from the current status with 400); GET/POST `/issue/{key}/comment`, PUT `/issue/{key}/comment/{id}` (400 if the caller is not the author); POST `/issueLink` (**outwardIssue is the "from" side: `{outwardIssue: A, inwardIssue: B, type: Blocks}` stores "A blocks B"**; 201 empty body), DELETE `/issueLink/{id}`; GET `/issueLinkType`; POST/DELETE `/issue/{key}/watchers`; PUT `/issue/{key}/assignee`; POST `/issue/{key}/attachments`; GET `/resolution/search`. Issue JSON returned in v3 shape: `fields.summary`, `fields.status.{name, statusCategory.key}`, `fields.issuetype.{id,name,subtask,hierarchyLevel}`, `fields.parent.key`, `fields.assignee.{accountId,displayName}`, `fields.description` (ADF via `mdToAdf`), `fields.issuelinks[]` (`{id, type, inwardIssue|outwardIssue: {key, fields:{summary,status}}}`), `fields.duedate`, `fields.labels`, `fields.created/updated`, the flagged custom field as `[{value:'Impediment'}]` or null.

JQL subset (`fake-jql.js`, must cover every string `lib/jira/jql.js` emits): clauses joined by `AND`, optional parenthesized `OR` groups; fields `project`, `parent`, `key`, `assignee`, `reporter`, `watcher`, `labels`, `status`, `statusCategory`, `hierarchyLevel`, `issuetype`, `duedate`, `updated`, `created`; operators `=`, `!=`, `in (…)`, `not in (…)`, `is EMPTY`, `is not EMPTY`, `<`, `<=`, `>`, `>=`; values: bare words, quoted strings, `currentUser()`, relative dates `"-7d"`, ISO dates; trailing `ORDER BY …` sorts by that field. Unsupported syntax throws so a new builder can't silently mismatch the fake.

- [ ] **Step 1: Failing tests**

```js
test('search paginates with nextPageToken', ...);        // 120 issues, maxResults 50 → 3 pages, last has no nextPageToken
test('search returns only id without fields', ...);
test('jql: parent in (…) AND statusCategory != Done', ...);
test('jql: updated >= "-7d" uses seed.now', ...);
test('jql: unsupported syntax throws', ...);
test('transition not available from current status → 400', ...);
test('POST /issueLink stores outward blocks inward and returns null', ...);
test('watchers POST takes a raw JSON string', ...);
test('comment edit by non-author → 400', ...);
test('create sub-task requires parent and returns {id,key,self}', ...);
```

- [ ] **Step 2–4.** - [ ] **Step 5: Commit** `test: in-memory fake Jira`.

---

### Task 5: Jira API layer and JQL builders

**Files:** Create `lib/jira/api.js`, `lib/jira/jql.js`; Test `tests/jira/api.test.js`, `tests/jira/jql.test.js`

**Interfaces:**
- Consumes: Transport (3), fake (4), `mdToAdf` (2).
- Produces: `createJira(transport, config) → jira` with:
  `search(jql, fields) → issue[]` (all pages, `maxResults: 100`); `getIssue(key, { fields, expand })`; `createIssue({ typeName, parentKey, summary, descriptionMd, assigneeId, labels, due, extraFields }) → { id, key }` (resolves `issuetype.id` from `config.issueTypeIds`, `project.id` from config; `due` → `duedate`); `editIssue(key, { fields, update })`; `getTransitions(key)`; `doTransition(key, transitionId, { commentMd })`; `addComment(key, md) → { id }`; `listComments(key) → [{ id, authorId, authorName, created, text }]` (paginated, oldest first); `updateComment(key, id, md)`; `linkIssues(typeName, fromKey, toKey)` ("fromKey <outward phrase> toKey"; sends `outwardIssue: fromKey, inwardIssue: toKey`, then reads `fromKey`'s issuelinks back and, if the link landed reversed, deletes it, recreates swapped and sets `jira.linkDirectionSwapped = true` and warns once `link direction on this site is reversed — set links.swapDirection: true`; honors `config.links.swapDirection`); `unlink(linkId)`; `linkTypes()`; `addWatcher(key, accountId)`; `assign(key, accountId|null)`; `myself()`; `findUsers(query)`; `project(key)`; `projectStatuses(key)`; `createmeta(projectKey, typeId) → fieldIds[]`; `editmeta(key)`; `attach(key, filePath)`; `resolutions()`.
- `jql.js` exports: `childrenOf(keys)`, `epicChildren(epicKeys, focusTypes)`, `assignedOpen(projectKey, accountId)`, `watchedOrReportedOpen(projectKey, accountId)`, `openSubtasksUpdatedSince(projectKey, days)`, `byKeys(keys)`, `blockedLinks(key)`. All values quoted; relative dates quoted (`"-7d"`); every query starts with `project = <KEY>` or `key in (…)` or `parent in (…)` (bounded).

- [ ] **Step 1: Failing tests** (against the fake)

```js
test('search returns all pages', ...);                          // 230 seeded → 230 returned
test('createIssue builds a sub-task payload with ids and ADF', ...); // calls[-1].body.fields.issuetype.id === '10003', parent.key, duedate, labels
test('linkIssues sends outward=from, inward=to', ...);
test('linkIssues repairs a reversed link and warns once', ...);  // fake option reverseLinks:true → final stored link reads A blocks B; warn count 1
test('listComments returns plain text oldest first', ...);
test('every jql builder output is accepted by the fake parser', ...);
test('jql relative dates are quoted', ...);                     // openSubtasksUpdatedSince('TEAM', 7) includes 'updated >= "-7d"'
```

- [ ] **Step 2–4.** - [ ] **Step 5: Commit** `feat: Jira API layer and JQL builders`.

---

### Task 6: Model — kinds, metadata, people, workflow

**Files:** Create `lib/model/kinds.js`, `lib/model/meta.js`, `lib/model/people.js`, `lib/model/workflow.js`; Test `tests/model/*.test.js`

**Interfaces:**
- Produces:
  - `KINDS = ['decide','work-through','waiting-on','need','dev','review','deploy']`; `PREFIX = { decide:'Decide: ', 'work-through':'Work through: ', 'waiting-on':'Waiting on: ', need:'Need: ', dev:'Dev: ', review:'Review: ', deploy:'Deploy: ' }`; `kindOf({ summary, labels }, config) → kind|'other'` (prefix first, case-insensitive; then label `<kindPrefix><kind>`); `nameOf(summary) → summary without prefix`; `labelFor(kind, config)`.
  - `parseMeta(text) → meta` (Shared shapes) reading leading lines: `With: a, b`, `Waiting on PR: <url or owner/repo#n>`, `Asked by <Name>, <YYYY-MM-DD>.`, `Opens: YYYY-MM-DD`, `Due: YYYY-MM-DD`, `Work item: KEY-n`, `PR: <url>`; stops at the first line matching none. `buildDescriptionMd({ meta, summaryLines, body }) → string` writes them back in that order.
  - `resolvePerson(token, config, me) → { alias, accountId, name, github }` (`me` → caller; alias; case-insensitive name; accountId) or throws `JacError` listing known aliases; `personLabel(accountObj|null, config) → string` (alias name if known, else Jira displayName, else `unassigned`).
  - `stageOf(statusName, config) → stage|null`; `pickTransition(transitions, actionValue) → transition|null` (exact name match, case-insensitive, else `to.name` match); `resolveAction(jira, key, level, action, config) → Promise<{ transition, error }>` (error string `"<action>" is not available on KEY from "<status>" (available: A, B)`; when the action is not configured: `actions.<level>.<action> is not set in .jira-agent.json`).

- [ ] **Step 1: Failing tests**

```js
test('kindOf trusts prefix, then label, else other', ...);
test('parseMeta reads leading metadata lines and stops at prose', ...);
test('parseMeta of empty/undefined text returns empty meta', ...);
test('buildDescriptionMd → parseMeta round-trip', ...);
test('resolvePerson by alias, name, me and accountId', ...);
test('personLabel falls back to Jira displayName for unknown accounts', ...); // Review Focus 5
test('pickTransition by name, then by target status', ...);
test('resolveAction reports available transitions when missing', ...);
```

- [ ] **Step 2–4.** - [ ] **Step 5: Commit** `feat: item kinds, metadata lines, people and workflow mapping`.

---

### Task 7: Dating and nudges

**Files:** Create `lib/dating.js`, `lib/nudges.js`; Test `tests/dating.test.js`, `tests/nudges.test.js`

**Interfaces:**
- Produces:
  - `isWorkingDay(date, holidays)`, `nextWorkingDay(date, holidays)` (strictly after), `addWorkingDays(date, n, holidays)`, `subtractWorkingDays(date, n, holidays)`, `workingDaysBetween(a, b, holidays)`, `nextDecideBy(today, weekdays, holidays)` (first date strictly after today whose weekday ∈ `weekdays` and is a working day). Dates are `'YYYY-MM-DD'` strings; arithmetic in UTC.
  - `chooseDates({ kind, dueFlag, startFlag, inMotion, focusDue, today, config }) → { due, start, reason }` implementing the spec table exactly (`dueFlag` ∈ `undefined | 'soon' | 'next-working-day' | 'next-decide-by' | 'YYYY-MM-DD'`; Decide/Work through start = 3 working days before due but not before today; `soon` decisions start today (next working day if today isn't one) with due 2 working days out; Deploy with no flag and no `focusDue` throws `JacError('--due is required: the focus has no due date')`). `reason` examples: `'follow-up on a focus in motion'`, `'next decide-by day'`, `'given'`, `'focus due date'`.
  - `nudges.js`: `checkText({ text, kind:'comment'|'description', config }) → string[]`; `checkDuplicate({ text, key, config, store }) → string[]` (store = JSON file `os.tmpdir()/jac-posted.json` of `{hash, key, at}`; tests inject a memory store); `checkAdd({ kind, name, withList, inMotion, due, today, config }) → string[]` (handover verbs `Deliver|Implement|Build|Own|Design and implement|Finish|Ship` on a Need; Decide/Work through without `--with`; Decide/Need containing `?` or ` or ` → small-call nudge; in motion and due more than `farOutWorkingDays` working days out). Messages as in the spec.

- [ ] **Step 1: Failing tests**

```js
test('nextWorkingDay skips weekend and holidays', ...);        // Fri 2026-12-24 with holiday 12-25 → 2026-12-28
test('across year end', ...);                                   // 2026-12-31 (Thu) + 2 working days, holiday 2027-01-01 → 2027-01-05
test('chooseDates: need, no flag, any focus → soon', ...);
test('chooseDates: decide, not in motion → next decide-by, start 3 working days before, not before today', ...);
test('chooseDates: decide soon → start today, due +2 working days', ...);
test('chooseDates: deploy defaults to focus due; throws without one', ...);
test('chooseDates: explicit date wins, reason "given"', ...);
test('nudges: long comment, duplicate within 30 minutes, handover Need, decide without with, small call, far out', ...);
```

- [ ] **Step 2–4.** - [ ] **Step 5: Commit** `feat: working-day dating and nudges`.

---

### Task 8: Snapshot, initiative resolution, context, and `focus` / `focuses`

**Files:** Create `lib/model/snapshot.js`, `lib/model/initiative.js`, `lib/cli/context.js`, `lib/commands/focus.js`, `tests/fixtures/team-board.json` (2 initiatives, 4 focuses, ~20 items of every kind incl. one unprefixed, one assignee not in config, one blocked item, one flagged item); Test `tests/model/snapshot.test.js`, `tests/commands/focus.test.js`

**Interfaces:**
- Consumes: jira (5), kinds/meta/people/workflow (6).
- Produces: `loadSnapshot(ctx, { fresh }) → Snapshot` (one search for focuses: `epicChildren`, one for items: `childrenOf(focusKeys)` chunked by 50, fields `summary,status,issuetype,parent,assignee,reporter,labels,duedate,created,updated,description,issuelinks,<flagged field>`); `toItem(issueJson, config) → Item`; `invalidateSnapshot(config)`; `initiativeForBranch(branch, config) → name|null` (glob `*` only); `resolveFocus(snapshot, token, { initiative }) → Focus` (key exact; else case-insensitive substring of summary within the initiative, or all initiatives if none; 0 matches → `JacError` listing nearest 5; >1 → `JacError` listing them); `createContext(deps, flags) → ctx` (Shared shapes; `branch` from `git rev-parse --abbrev-ref HEAD` via `deps.exec`, null on failure); `isInMotion(focus, config) → boolean` (stage ∈ developing/in-review/testing, or an open assigned Dev item).
- Commands: `focus <focus>` prints: header `<KEY> <summary> — <status> (<initiative>)`, due, then open items grouped in order Decide/Work through/Waiting on (by due), Need, Review, Dev, Deploy, Other; each line `  <KEY> [<kind>] <name> — <assignee> · due <date>[ · ⛔ <blockerKey> <status>, <assignee>][ · With: …]` plus the first summary line of its description indented; then `Updates` lines (from `Updates (<Name>)` comments, merged by date) and the last 5 other comments (`<date> <author>: <first 200 chars>`). `focuses [--initiative x]` prints one line per focus: `<KEY> <stage> <summary> — <open items> open, <assignee>`.

- [ ] **Step 1: Failing tests**

```js
test('snapshot groups focuses under initiatives and items under focuses', ...);
test('snapshot caches for cacheMinutes and --fresh bypasses', ...);   // second load makes 0 transport calls
test('toItem tolerates missing description, unknown assignee, unprefixed summary', ...); // Review Focus 5
test('initiativeForBranch matches globs', ...);
test('resolveFocus: key, unique fuzzy, ambiguous error, no-match error', ...);
test('focus prints items in kind order with blockers and summaries', ...);
test('focuses lists one line per focus with open counts', ...);
```

- [ ] **Step 2–4.** - [ ] **Step 5: Commit** `feat: snapshot, focus and focuses`.

---

### Task 9: `next` and `open-loops`

**Files:** Create `lib/commands/next.js`, `lib/commands/open-loops.js`, `lib/github.js` (read-only part); Test `tests/commands/next.test.js`, `tests/commands/open-loops.test.js`, `tests/github.test.js`

**Interfaces:**
- Consumes: snapshot (8), dating (7).
- Produces: `createGithub({ exec }) → { available, listOpenPrs(repo), viewPr(repo, number) }` (`gh pr list --repo R --state open --json number,title,url,author,headRefName,isDraft,reviewRequests,body --limit 100`; `gh pr view N --repo R --json number,title,url,author,state,mergedAt,body,headRefName`; `available=false` when `gh` is missing or unauthenticated, and callers print `(GitHub unavailable: <reason>)` once); `prKeys(pr, projectKey) → string[]` (issue keys in title, branch, body).
- `next [--for p] [--with a,b] [--days 7] [--json]`: sections, each omitted when empty, grouped by initiative inside: **Assigned to you** (overdue first, then by due; each with ⛔ blockers and, for Dev items, `waiting on <reviewer>'s review (<KEY>)` for open linked Reviews); **Reviews on you** (open Review items assigned to you); **You are blocking** (your open items that block someone else's open item); **Open for discussion now** (Decide/Work through with you in `With:` or assigned, whose `Opens` ≤ today ≤ due); **Due to be decided** (Decide/Work through due ≤ today + 2 working days); **Ready to pick up** (unassigned open Dev items); **Waiting on** (your Waiting on items and your items blocked by others); **PRs waiting on you** (open non-draft PRs in `config.github.repos` requesting your `github` login); **Focuses in motion** (one line each). `--with a,b` keeps only decisions whose `With:` includes every named person. `--json` prints the same structure as JSON. With no `--for`, the team view prints Ready to pick up, Due to be decided, Focuses in motion and all open PRs.
- `open-loops [--for p] [--days 7]`: for open items assigned to, reported by, or watched by the person (JQL `assignedOpen` + `watchedOrReportedOpen`), list comments by other people since the person's last comment on that item (else within `--days`), oldest first, `KEY <time UTC> <author>: <first 200 chars>`; one `listComments` per item, at most 6 concurrent.

- [ ] **Step 1: Failing tests**

```js
test('next --for alex lists assigned items, overdue first, with blockers', ...);
test('next shows a Dev item waiting on a linked open Review', ...);
test('next lists "you are blocking"', ...);
test('next --with alex,sam filters decisions', ...);
test('next team view without --for', ...);
test('next prints PRs requesting my review when gh is available, a single notice when not', ...);
test('next --json is valid JSON with the same sections', ...);
test('open-loops shows only others\' comments after my last one', ...);
test('github.prKeys finds keys in title, branch and body', ...);
```

- [ ] **Step 2–4.** - [ ] **Step 5: Commit** `feat: next and open-loops digests`.

---

### Task 10: Item writes and guards

**Files:** Create `lib/guards.js`, `lib/commands/add.js`, `lib/commands/done.js` (non-review path; Task 11/12 extend it), `lib/commands/decide.js`, `lib/commands/simple.js` (`assign`, `comment`, `attach`, `note`); Test `tests/guards.test.js`, `tests/commands/add.test.js`, `tests/commands/done-decide.test.js`, `tests/commands/simple.test.js`, `tests/e2e/dry-run.test.js`

**Interfaces:**
- Consumes: ctx, snapshot, model, dating, nudges, jira.
- Produces: `assertTopLevelAllowed(issue, ctx)` (throws `RefusalError(..., { override: 'allow-top-level' })` when the target is an Epic or focus and the operation edits summary/description/fields; comments, `note` and `sync-status` transitions are not checked); `assertMayRewrite(item, ctx)` (assignee and reporter both someone else → `RefusalError(..., { override: 'allow-others-item' })`); `closeItem(ctx, item, { note, action: 'close' }) → Promise<void>` (comment then transition; reused by Tasks 11–12); `afterWrite(ctx)` (invalidate snapshot).
- `add <focus> --kind K --name "…" [--due …] [--start …] [--assignee p] [--with a,b] [--notes "…"]`: Need requires `--assignee` and `--notes` (and prepends `Asked by <me name>, <today>.`); Decide/Work through write `With:` as the `--with` people plus the caller (deduplicated) and add those people as watchers; dates via `chooseDates`; if `duedate` isn't in createmeta for the item type → write `Due:` line and warn once; start → `config.fields.startDate` if set, else `Opens:` line; summary = prefix + name; labels `[labelFor(kind)]`; prints `created <KEY> <summary> — due <date> (<reason>)` and nudges to stderr.
- `done <key> --note "…"`: refuses Decide/Work through (`use decide`), focuses and Epics; Review items are delegated to Task 12's handler; others → `closeItem`.
- `decide <key> --by p --answer "…"`: Decide/Work through only; comment `Decided by <Name>, <today>: <answer>`; close; print ` — not on record: <names>` for `With:` people who neither decided nor commented on the item.
- `assign <key> --to p|me|none`; `comment <key> --text "…"` (nudges: long, duplicate); `attach <key> <file> --summary "…"` (warn if the file is inside the git repo or not `.md`; then comment `📎 Attached <name>: <summary>`); `note <focus> --text "…"`: find the caller's comment whose text starts `Updates (<my name>)`; append `- <today>: <text>` and `updateComment`; if none, create it; a 400 on update prints `cannot edit your Updates comment (Jira returned 400 — check "Edit own comments" permission); posted a new one` and creates a new comment.

- [ ] **Step 1: Failing tests**

```js
test('add need requires --assignee and --notes and prepends Asked by', ...);
test('add decide writes With:, watchers, start and decide-by', ...);
test('add falls back to a Due: line when duedate is not on the screen', ...);
test('add prints the date and reason, nudges go to stderr', ...);
test('done refuses decide items and focuses', ...);
test('decide records "Decided by" and lists who is not on record', ...);
test('assertMayRewrite refuses another person\'s item unless --allow-others-item', ...);
test('assertTopLevelAllowed refuses editing a focus unless --allow-top-level', ...);
test('note appends to my Updates comment, creates it when missing, recovers from 400', ...);
test('attach warns for repo files and non-markdown', ...);
test('e2e: every write command under --dry-run sends no write to the transport', ...); // Review Focus 4 — run add/done/decide/assign/comment/note via run(argv, deps) with the fake; assert calls contain only GET and POST /search/jql
```

- [ ] **Step 2–4.** - [ ] **Step 5: Commit** `feat: item writes with guards and nudges`.

---

### Task 11: Dependencies

**Files:** Create `lib/commands/block.js` (`block`, `unblock`), `lib/deps.js`; Modify `lib/commands/done.js`, `lib/commands/decide.js` (call `notifyUnblocked` after closing); Test `tests/commands/block.test.js`, `tests/deps.test.js`

**Interfaces:**
- Consumes: `jira.linkIssues`, `closeItem` (10), snapshot.
- Produces: `openBlockers(item, snapshot) → link[]` (inward "is blocked by" links whose other side is open); `blocking(item) → link[]`; `setFlag(ctx, key, on, reason)` (writes `config.fields.flagged`: on → `[{ value: 'Impediment' }]`, off → `null`; when setting, comment `Flagged by jac: blocked by <keys>`; when `config.fields.flagged` is null, warn once `no Flagged field configured — run jac workflow discover`); `isFlaggedByJac(comments) → boolean` (latest `Flagged by jac` comment newer than any `Flag cleared by jac`); `notifyUnblocked(ctx, closedItem) → keys[]` (for each item this one blocks that is still open and has no other open blocker: comment `@<alias or name> Unblocked: <KEY> (<summary>) is done.` with a mention when the assignee is known; clear the flag if jac set it, commenting `Flag cleared by jac`).
- `block <key> --on <k1,k2> [--on-pr <n>]`: create `config.links.blocks` links `blocker → key` for each; if `key` had no open blocker before, `setFlag(on)`; `--on-pr n` appends a `Waiting on PR: <url>` metadata line (idempotent) via `editIssue` description. `unblock <key> --from <k>`: delete that link; if no open blockers remain and jac flagged it, clear the flag.

- [ ] **Step 1: Failing tests**

```js
test('block creates Blocks links blocker→blocked and flags on first blocker', ...);
test('block --on-pr adds one Waiting on PR line (idempotent)', ...);
test('done on a blocker pings the blocked item assignee with a mention and clears the jac flag', ...);
test('done on one of two blockers pings nobody', ...);
test('a manually set flag is not cleared', ...);
test('no flagged field configured → links only, one warning', ...);
test('unblock removes the link and clears the jac flag when none remain', ...);
```

- [ ] **Step 2–4.** - [ ] **Step 5: Commit** `feat: dependency links, board flags and unblocked pings`.

---

### Task 12: PR flow — link-pr, review handback, sync-prs

**Files:** Create `lib/commands/link-pr.js`, `lib/commands/review.js` (review `done` handler), `lib/commands/sync-prs.js`, `lib/reread.js`; Modify `lib/commands/done.js` (route Review items; rule 3), `lib/github.js`; Test `tests/commands/link-pr.test.js`, `tests/commands/review-done.test.js`, `tests/commands/sync-prs.test.js`

**Interfaces:**
- Consumes: github (9), `resolveAction` (6), `closeItem` (10), `notifyUnblocked` (11).
- Produces: `rereadLines(ctx, keys, { since }) → string[]` (comments by others on those issues since the caller's last comment on each or `since`; header `Comments since your last read:` and footer `Task read through: <now ISO UTC>`); `PURPOSE = { review: 'review', 'ux-check': 'UX check', verify: 'verify', merge: 'merge' }`; `reviewItemName(purpose, pr) → 'Review: <PURPOSE> PR #<n> — <title without conventional prefix>'`; `parseReviewName(summary) → { purpose, number } | null`.
- `link-pr <focus> --pr <n> [--repo o/r] [--item <dev-key>] [--note "…"]` → comment on focus (and item) `PR #n (<url>): <title>`; then print the re-read.
- `… --hand-to p [--for review|ux-check|verify|merge] [--env X]` (requires `--item`): **pre-flight** — resolve `actions.item.submit-review` on the Dev item; if unavailable, print the error and write nothing. Then: comment on Dev item and focus `PR #n (<url>): <title> — handed to <Name> for a <purpose>.`; transition the Dev item (stays assigned to its owner); find an open Review sibling under the focus assigned to that person whose summary or meta names PR n → comment `Asked again by <me>, <today>` and stop; else create it (summary `reviewItemName`, assignee reviewer, due `soon`, description meta `Asked by <owner name>, <today>.`, `PR: <url>`, `Work item: <dev-key>`, summary lines `<title>.` / `Needed: <purpose text>` where review/ux-check say `a <purpose>. Approve it with jac done <key> --approved, or --changes with what to change.`, verify says `verify it on <env or 'the shared environment'> and report back here.`, merge says `merge it when the checks are green.`), link it to the Dev item with `config.links.review`, add the owner as watcher. A draft PR prints `draft PR — asks usually start when it is marked ready` and proceeds. Print the re-read.
- `… --self-review --note "…"` → comment `Self-reviewed by <me>, <today>: PR #n — <note>` on focus and item; prints `close it at merge: jac done <item> --note "merged"`. `… --reviewed pr-review|superpowers --note "…"` → comment `Reviewed with <x> by <me>, <today>: PR #n — <note>`. These two and `--hand-to` are mutually exclusive.
- `done <review-key> --note "…" (--approved|--changes)` (exactly one required; error otherwise): find the Dev item via meta `Work item:` else the review link; read PR state via `viewPr` (GitHub unavailable → treat as open and say so). **Pre-flight**: resolve `actions.item.approve` (fallback `close`) on the Review and, when the PR is open and `--changes`, `actions.item.request-changes` on the Dev item; any unavailable → error, nothing written. Approved: comment on the Dev item `Approved by <me>: <note> — merge when checks are green. (<review KEY>)`, transition the Review. Changes: comment `Changes requested by <me>: <note> (<review KEY>)` on the Dev item, transition the Dev item with request-changes, close the Review (`close` action). PR merged/closed: just close the Review with the note. Prints who was notified (the Dev item's assignee).
- Rule 3 in `done` for Dev items: open linked Review → `RefusalError('open review <KEY> on this item', { override: 'force' })`. After closing a Dev item, `notifyUnblocked`.
- `sync-prs [--include-drafts]`: for each open PR in `config.github.repos` with requested reviewers: keys via `prKeys`; first key that is a Dev item → place under its focus, link to it; a focus key → under that focus, no link; otherwise report `skipped #n: no issue key for this project`; owner = person whose `github` is the PR author (unknown → `skipped #n: author <login> not in people`); for each requested reviewer mapped in `people`, create the Review item as `--hand-to` does (idempotent) without transitioning anything. Prints a summary line per PR.

- [ ] **Step 1: Failing tests**

```js
test('hand-to creates a linked Review for the reviewer and keeps the Dev item with its owner', ...);
test('hand-to is idempotent: second run comments "Asked again"', ...);
test('hand-to writes nothing when submit-review is unavailable', ...);   // Review Focus 3: fake calls show no POST/PUT
test('done --approved comments on the Dev item and approves the Review', ...);
test('done --changes moves the Dev item back and closes the Review', ...);
test('done on a review requires exactly one of --approved/--changes', ...);
test('done --changes writes nothing when request-changes is unavailable', ...); // Review Focus 3
test('done on a review whose PR is merged only closes the Review', ...);
test('done on a Dev item with an open Review is refused unless --force', ...);
test('self-review and reviewed record comments, no Review item', ...);
test('re-read lists others\' comments since my last and prints Task read through', ...);
test('sync-prs files Reviews owned by the PR author and skips unknown keys/authors', ...);
```

- [ ] **Step 2–4.** - [ ] **Step 5: Commit** `feat: PR handoffs as linked review sub-tasks`.

---

### Task 13: `drift` and `sync-status`

**Files:** Create `lib/commands/drift.js`, `lib/commands/sync-status.js`; Test `tests/commands/drift.test.js`, `tests/commands/sync-status.test.js`

**Interfaces:**
- Consumes: snapshot, github, deps (11), workflow.
- Produces: `deriveStage(focus, prsForFocus) → 'developing'|'testing'|null` (open assigned Dev item or an open PR naming the focus or one of its Dev items → developing, except a focus already in testing stays (a PR alone never moves it out of testing); every Dev item done and an open Review item or an item whose name matches `/review|test|verify|acceptance|qa|sign-off/i` → testing; else null); `driftReport(ctx) → { [group]: string[] }`.
- `drift [--json] [--fix]` groups: overdue items; undated open items; Decide/Work through without `With:`; decided but still open (a `Decided by` comment on an open item); follow-ups dated far out on focuses in motion (created in the last 7 days, due > `farOutWorkingDays` working days after creation); open PRs (repos in config, open + merged last 14 days) whose keys match no issue on the board; focuses in developing with no open PR; Stories/Tasks in the project outside every configured Epic (team mode = more than one initiative); flagged-by-jac with no open blocker; blocked items due before a blocker's due; items whose every blocker is done but with no `Unblocked:` comment after the last blocker closed; column mismatches (`deriveStage` ≠ current stage). `--fix` only: sends the missing unblocked pings and clears stale jac flags (via `notifyUnblocked` / `setFlag`), honors `--dry-run`.
- `sync-status [--dry-run]`: for each focus where `deriveStage` differs from the current stage, resolve `actions.focus.start` (→ developing) or `actions.focus['submit-review']` (→ testing; skip when not configured) and transition; never moves out of done or into done; prints `KEY: <from> → <to>` or `KEY: cannot move to <stage>: <reason>`.

- [ ] **Step 1: Failing tests**

```js
test('drift reports each group from the team-board fixture', ...); // one assertion per group
test('drift --fix pings missed unblocks and clears stale flags', ...);
test('deriveStage rules incl. PR does not pull a focus out of testing', ...);
test('sync-status transitions mismatched focuses and reports unavailable transitions', ...);
test('sync-status never touches done focuses', ...);
```

- [ ] **Step 2–4.** - [ ] **Step 5: Commit** `feat: drift report and stage sync`.

---

### Task 14: Setup — init, workflow discover, users find, doctor

**Files:** Create `lib/commands/setup.js`; Test `tests/commands/setup.test.js`

**Interfaces:**
- Consumes: jira, config, credentials.
- Produces:
  - `init [--project KEY] [--force]`: verify credentials with `myself`; read `project(KEY)` (id, issue types with `subtask`/`hierarchyLevel`); write `.jira-agent.json` in the git root (or cwd) with `project`, `issueTypeIds`, `hierarchy` (Epic = hierarchyLevel 1, focus = level-0 standard types named Story/Task if present else all level-0, item = the subtask type), `people.<alias from me>`, empty `initiatives`, and defaults; refuses to overwrite without `--force`; never writes credentials. Prints next steps (`jac workflow discover --write`, add initiatives, `jac users find`).
  - `workflow discover [--write]`: `projectStatuses` → statuses per issue type; proposes `stages` by status category (`new` → backlog, `indeterminate` → developing unless the name matches `/review/i` → in-review or `/test|qa/i` → testing, `done` → done) and `actions` per level: for the item type and focus type, probe transitions on one existing open issue of that type (search, limit 1) and map `start` (to an indeterminate non-review status), `submit-review` (to a `/review/i` status), `request-changes` (from review back to the start status — a transition name if seen, else the target status name), `approve` (a transition named `/approve/i`, else to done), `close` (to done); detects the flagged field and start-date field ids from `editmeta` on that issue (field names `Flagged`, `Start date`); whether `duedate` is in createmeta for the item type. Prints the proposal as JSON with a `// unverified` note on anything guessed; `--write` merges into `.jira-agent.json` (keeps existing people/initiatives).
  - `users find <query>`: prints `accountId  displayName  email?`; empty result prints `no users found (an empty result can also mean you lack "Browse users and groups")`.
  - `doctor`: read-only: credentials source + warnings, `myself`, project reachable, configured issue types exist, every configured status name exists, every configured initiative Epic exists, one bounded search succeeds, the "Blocks" link type phrases, and the direction of one existing Blocks link if any (`TEAM-1 blocks TEAM-2 (outward side = blocker)`), `gh` availability. Each line `ok`/`warn`/`fail`; exit 1 on any fail.

- [ ] **Step 1: Failing tests**

```js
test('init writes config with project id, issue type ids and hierarchy; refuses overwrite', ...);
test('workflow discover proposes stages and actions from the fake workflows', ...);
test('workflow discover --write keeps people and initiatives', ...);
test('users find prints accountIds and explains empty results', ...);
test('doctor reports ok/warn/fail lines and exits 1 on a missing epic', ...);
```

- [ ] **Step 2–4.** - [ ] **Step 5: Commit** `feat: init, workflow discovery, user lookup and doctor`.

---

### Task 15: Plugin packaging, hooks, skill and documentation & drift

**Files:** Create `.claude-plugin/plugin.json`, `hooks/hooks.json`, `hooks/session-start.js`, `hooks/stop.js`, `skills/jira-board/SKILL.md`, `skills/jira-board/REFERENCE.md`, `README.md`; Modify `config.example.json`, `docs/superpowers/specs/2026-11-23-jira-agent-collaboration-design.md` (frontmatter), this plan's frontmatter; Test `tests/hooks.test.js`, `tests/docs.test.js`

**Interfaces:**
- Consumes: `run()` (1), `next` (9).
- Produces:
  - `plugin.json`: `{ name: 'jira-agent-collaboration', version: '0.1.0', description, hooks: './hooks/hooks.json' }` (follow the current Claude Code plugin manifest format; skills auto-discovered from `skills/`).
  - `session-start.js`: if cwd (or a parent) has `.jira-agent.json` and credentials load and `JAC_QUIET` is unset, run `next --for me --json` in-process with a 4-second timeout and print one line: `jac: <n> items on you (<overdue> overdue), <r> reviews waiting, <b> blocking others — run: jac next --for me`; silent on any failure or when everything is zero. `stop.js`: if the current branch maps to an initiative and `gh pr list --head <branch>` shows an open PR whose number appears in no comment on that initiative's items (snapshot cached read only), print once per branch per day `jac: PR #n isn't on the board — jac link-pr <focus> --pr n --item <key> --hand-to <person>`; never fails the session (exit 0 always).
  - `SKILL.md` (≤ 180 lines): when to use; setup pointer; the four rules; item kinds table; "same work moves, new work gets an item, information is a comment"; PR flow (owner keeps the Dev item, Review sub-task, approve/changes); dependencies; norms (concise, summary first, dated follow-ups, decisions are human, dry-run first); daily commands table; when to touch the board. `REFERENCE.md`: every command with flags and examples, dating table, config reference, hooks, troubleshooting (400 on comment edit, empty user search, link direction, rate limits). `README.md`: what it is, install (clone + `npm link` or `node bin/jac.js`; Claude Code plugin install), credentials setup (token creation, env or 0600 file), `init` → `workflow discover --write` → add initiatives/people → `doctor` → dry-run first, concepts, design decisions (why review sub-tasks, why no proposals, why REST over ACLI), and the deferred proposals note.
  - Documentation & drift: assess both spec and plan against what shipped; record any deviation in the spec under a new "As built" section; flip spec `status: implemented` and plan `status: implemented`; check that no added doc contains local machine paths or company/person names.

- [ ] **Step 1: Failing tests**

```js
test('session-start prints one line from next --json and is silent without config', ...);
test('session-start is silent with JAC_QUIET=1 and on errors', ...);
test('stop hook exits 0 and reminds once for an unlinked PR', ...);
test('plugin.json and hooks.json are valid and reference existing files', ...);
test('docs contain no absolute home paths and SKILL.md is ≤ 180 lines', ...);
test('every command in main dispatch is documented in REFERENCE.md', ...);
```

- [ ] **Step 2–4.** - [ ] **Step 5: Run the full suite `npm test` and `node bin/jac.js --help`; both succeed.**
- [ ] **Step 6: Commit** `docs: plugin packaging, skill, README; mark spec implemented`.
