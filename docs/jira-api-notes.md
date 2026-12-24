# Jira Cloud REST API v3: verified notes for the CLI

Read on: **2026-11-23**. Every claim below comes from a page fetched that day.

How these notes were checked:
- REST reference pages: each `api-group-*` page linked below was downloaded (HTTP 200). Operation details were taken from Atlassian's official OpenAPI spec, which the reference pages are generated from: <https://developer.atlassian.com/cloud/jira/platform/swagger-v3.v3.json>. Distinctive phrases were spot-checked in the rendered HTML pages and matched (for example "Currently being removed", `update.parent.set.none`, "Edit own comments", `no-check`, `resolution/search`).
- JQL facts come from the support.atlassian.com JQL reference pages.
- ADF facts come from the developer.atlassian.com document-format pages.
- Items marked **UNVERIFIED** are ones the docs do not settle.

Abbreviations: `RG` = `https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-`, `OAS` = the OpenAPI spec above.

---

## 1. Auth, base URL, general conventions, rate limiting

**Auth**
- Basic auth uses `email:api_token`, base64-encoded, sent as `Authorization: Basic <b64>`. Password auth is deprecated.
- API tokens work even if the org has 2FA or SAML.
- The REST API applies the same permissions as the web UI. Unauthenticated calls run as anonymous.
- Jira does not send an auth challenge, so always send the header up front. Don't rely on a client's challenge/response flow.
- If CAPTCHA has been triggered, REST auth fails. The response then has header `X-Seraph-LoginReason: AUTHENTICATION_DENIED`.
- Base URL shown in the examples: `https://your-domain.atlassian.net/rest/api/3/...`.
- Source: https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/

**General conventions** (source: https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/)
- Paged responses use `startAt`, `maxResults`, `total` and `isLast`.
  - `total` and `isLast` are "not returned for all operations".
  - `total` may change while you page.
  - The server may cap `maxResults` below the value you request.
- Ordering: `orderBy=name`, `orderBy=+name` or `orderBy=-name`. Ascending is the default.
- `X-Atlassian-Token: no-check` is required on every `multipart/form-data` operation. Without it, XSRF protection blocks the request.
- The `X-AAccountId` response header carries the authenticated user's accountId.
- Timestamps come back as ISO 8601 in the system default user time zone.

**Rate limiting** (source: https://developer.atlassian.com/cloud/jira/platform/rate-limiting/, page "Last updated Nov 23, 2026")
- Jira runs three independent limits. Every one of them answers with **HTTP 429**.
  1. **Points-based hourly quota.** It applies to Forge, Connect and OAuth 2.0 (3LO) apps. The page says: "API token-based traffic is not affected by this change, and will continue to be governed by existing burst rate limits." For a basic-auth CLI, this quota does not apply.
     - Cost model: base 1 point, plus 1 per core object read (issues, projects), plus 2 per identity object (users, groups). Writes cost 1 point.
     - Default quota: 65,000 points per hour (global pool), reset at the top of each UTC hour.
  2. **Burst limit per tenant, per endpoint.** This is a token bucket keyed by path and method.
     - Default steady-state rates: GET 100 rps, POST 100 rps, PUT 50 rps, DELETE 50 rps.
     - Some endpoints have their own rates, for example `GET /issue/{key}` 150 and `GET /issue/{key}/changelog` 200.
     - Reason header: `RateLimit-Reason: jira-burst-based`.
  3. **Per-issue write limit:** 20 writes per 2 s and 100 writes per 30 s on a single issue. Reason header: `RateLimit-Reason: jira-per-issue-on-write`.
- Response headers:
  - `Retry-After` (seconds). Sent only on 429. Some 503 responses also carry it.
  - `X-RateLimit-Limit` and `X-RateLimit-Remaining`.
  - `X-RateLimit-Reset` (ISO 8601). Sent only on 429.
  - `X-RateLimit-NearLimit` (`true` when less than 20% remains).
  - `RateLimit-Reason`. Values: `jira-quota-global-based`, `jira-quota-tenant-based`, `jira-burst-based`, `jira-per-issue-on-write`.
  - Beta headers `Beta-RateLimit` and `Beta-RateLimit-Policy` are informational only.
- Recommended client behavior: honor `Retry-After` as the minimum delay, use exponential backoff with jitter (factor 0.7–1.3), and cap retries (the example uses 4). The page says: "Only retry if the API is idempotent and the response includes a Retry-After header."
- The user-search endpoints also have "a collective rate limit for the tenant" and can return 429. Source: `RG`user-search/.

---

## 2. Searching with JQL

**Current endpoints**
- `GET /rest/api/3/search/jql` and `POST /rest/api/3/search/jql` ("enhanced search").
- **Deprecated:** `GET /rest/api/3/search` and `POST /rest/api/3/search`. Both are labeled "Currently being removed", with a link to changelog `#CHANGE-2046`. That changelog anchor is filled in by script; its text was not retrievable, so it is **UNVERIFIED** in detail.
- Source: `RG`issue-search/ and the OAS operations `searchAndReconsileIssuesUsingJql`, `searchAndReconsileIssuesUsingJqlPost` and `countIssues`.

**Request parameters** (GET query string; the POST body is `SearchAndReconcileRequestBean` with the same names)
- `jql`: must be a **bounded** query. `order by key desc` alone is rejected. `assignee = currentUser() order by key` is accepted. ORDER BY allows at most 7 fields.
- `nextPageToken`: leave it out on the first page.
- `maxResults`: default 50. "API may return fewer items per page where a large number of fields... are requested". The parameter description also says "It returns max 5000 issues", which reads as a per-page ceiling reachable only with `id`/`key` fields.
- `fields`: comma-separated, and can be repeated. Accepts `*all`, `*navigable`, `id`, field names, and `-field` to exclude one. **The default is `id` only**, unlike GET issue, which defaults to all fields.
- `expand`: a comma-delimited string. Values: `renderedFields`, `names`, `schema`, `transitions`, `operations`, `editmeta`, `changelog`, `versionedRepresentations`.
- `properties` (up to 5), `fieldsByKeys`, `failFast`.
- `reconcileIssues`: up to 50 issue ids. Use it for read-after-write consistency. "Recent updates might not be immediately visible in the returned search results."
- `includeArchivedProjects`: default false.
- The old `startAt` and `validateQuery` parameters are gone.

**Response** (`SearchAndReconcileResults`)
- `issues[]`, `nextPageToken`, `isLast`, `names`, `schema`, `warnings` (experimental).
- **There is no `total`.**
- On the last page `nextPageToken` is absent or null. The token expires after 7 days.

**Counting**
- `POST /rest/api/3/search/approximate-count`, body `{"jql": "..."}`, returns `{"count": 153}`.
- The count is an estimate, and the JQL must be bounded.

**Permissions:** an issue is included only if the caller has *Browse projects* for its project, plus issue-level security permission where that is configured.

**JQL support** (sources: https://support.atlassian.com/jira-software-cloud/docs/jql-fields/ and https://support.atlassian.com/jira-software-cloud/docs/jql-functions/; the pages now say "work item" and "work type" where they used to say "issue")

| Clause | Verdict | Evidence |
|---|---|---|
| `parent = KEY` | Yes | Parent field: operators `=`, `!=`, `IN`, `NOT IN`. Search by key or ID. "works for both team-managed and company-managed spaces". Example `parent = TEST-1234`. |
| `parent in (A,B)` | Yes | `IN` is a supported operator on Parent. |
| `issuetype in subTaskIssueTypes()` | Documented under new names | The page documents `subtaskWorkTypes()` (supported field: Type, operators `IN` and `NOT IN`, example `workType in subtaskWorkTypes()`), plus `standardWorkTypes()`. The Type field's syntax is `type` with alias `workType`. The old names `issuetype` and `subTaskIssueTypes()` no longer appear on either page: **UNVERIFIED** whether they still parse. Alternative: `hierarchyLevel = -1` (subtasks), `0` (standard), `1` (epic level). |
| `watcher = currentUser()` | Yes | Watcher field supports `currentUser()` with `=` and `!=`. You can only find issues where you have *View Voters and Watchers*, unless you are the watcher yourself. |
| `labels = x` | Yes | Operators `=`, `!=`, `IS`, `IS NOT`, `IN`, `NOT IN`. Example `labels = "x"`. |
| `duedate < now()` | Yes | Field `due`, alias `dueDate`. `now()` example: `duedate < now() and status not in (closed, resolved)`. Due is date-only. Formats `"yyyy/MM/dd"` and `"yyyy-MM-dd"`, or relative `"w"`/`"d"`. |
| `updated >= -7d` | Yes, but quote it | The page says: "Be sure to use quote-marks ("); if you omit the quote-marks, the number you supply will be interpreted as milliseconds after epoch". Write `updated >= "-7d"`. Units: w, d, h, m (default m). |
| `statusCategory = Done` | Mentioned, no reference entry | The jql-fields page names it only in passing ("use the statusCategory field (a work item is resolved when statusCategory = Done)"). There is no field section with its operators: **partially verified**. |
| Epic Link | Retired | "As of February 2024, Epic link function has been retired in favor of Parent." Existing filters still work. |

---

## 3. Create issue: `POST /rest/api/3/issue`

Source: `RG`issues/ (OAS `createIssue`).

**Body:** `{ "fields": {...}, "update": {...}, "transition"?, "properties"? }`. Fields shown in the official example:
- `"project": {"id": "10000"}`
- `"issuetype": {"id": "10000"}`
- `"summary": "..."`
- `"description": <ADF doc>`
- `"parent": {"key": "PROJ-123"}`
- `"labels": ["bugfix", "blitz_test"]`
- `"duedate": "2019-05-11"`
- `"priority": {"id": ...}`
- `"assignee": {"id": "5b10..."}`

Notes on the example and on these fields:
- The example uses `id` inside `assignee` and `reporter`. The assign endpoint (section 10) uses `{"accountId": ...}`.
- The example shows only the `id` form for project and issue type. **UNVERIFIED**: whether `project.key` and `issuetype.name` are accepted. The spec treats these values as free-form JSON and does not list them.
- `description`, `environment` and textarea custom fields take **ADF**. Single-line `textfield` custom fields take a plain string.
- `duedate`: the docs give no format statement, only the example `"2019-05-11"` (that is, YYYY-MM-DD).

**Subtasks** (quoted from the description)
- "`issueType` must be set to a subtask issue type" and "`parent` must contain the ID or key of the parent issue."
- "In a next-gen project any issue may be made a child providing that the parent and child are members of the same project."

**Epic children in company-managed projects**
- The REST reference does not spell this out.
- Atlassian's deprecation notice (KonstantinK, 2021-11-30, community.developer.atlassian.com/t/54048) says: "For issues in both company-managed and team-managed projects, provide the `parent` field (where applicable) for issues of all types." It also says to read `parent` instead of Epic Link / Parent Link. The removal deadline was 30 Nov 2022.
- This is official, but a community announcement, not the reference page.

**Response:** `201 {"id": "10000", "key": "ED-24", "self": ".../issue/10000", "transition"?: {...}, "watchers"?: {...}}`

**Errors**
- 400: missing or invalid fields, a field not allowed for the issue type, or a subtask in a different project from its parent.
- 401, 403.
- 422: a configuration problem.
- The query parameter `preferFieldAssociatedErrors` (experimental) returns more errors in `errors` and fewer in `errorMessages`.

**Permissions:** *Browse projects* and *Create issues*.

**Create metadata**
- `GET /rest/api/3/issue/createmeta/{projectIdOrKey}/issuetypes`: paged with `startAt` and `maxResults` (default 50, max 200). Returns `issueTypes[]` with `{id, name, subtask, ...}` plus `total`.
- `GET /rest/api/3/issue/createmeta/{projectIdOrKey}/issuetypes/{issueTypeId}`: paged the same way. Returns `fields[]` with `{fieldId, key, name, required, hasDefaultValue, operations, schema, allowedValues?}`.
- The old `GET /rest/api/3/issue/createmeta` (`expand=projects.issuetypes.fields`) is **DEPRECATED** (changelog `#CHANGE-1304`).
- Permission: *Create issues*.

---

## 4. Edit issue: `PUT /rest/api/3/issue/{issueIdOrKey}`

Source: `RG`issues/ (OAS `editIssue`).

**Body**
- `fields` sets values outright: `{"fields": {"summary": "..."}}`.
- `update` applies operations per field. Official example: `"update": {"labels": [{"add": "triaged"}, {"remove": "blocker"}], "summary": [{"set": "..."}]}`.
- A field cannot appear in both `fields` and `update`. (The docs state this for transitions, section 6. Treat it as true here as well.)

**Query parameters**
- `notifyUsers` (default true). Setting it false requires *Administer Jira* or *Administer project*. Without that permission, the parameter "is ignored" (no error).
- `returnIssue` (default false). When true, the response is 200 with the issue, and `expand` applies.
- `overrideScreenSecurity` and `overrideEditableFlag` are for apps only.

**Responses:** 204 normally; 200 if `returnIssue=true`; 400 (invalid or non-editable field); 403; 404; 409 (conflicting update); 422.

**Behavior notes**
- Transitions are ignored by this endpoint. Use the transitions endpoint.
- This endpoint "doesn't check screen configurations".
- **Parent:** "may be set by key or ID. For standard issue types, the parent may be removed by setting `update.parent.set.none` to true."

**Permissions:** *Browse projects* and *Edit issues*.

**Edit metadata:** `GET /rest/api/3/issue/{issueIdOrKey}/editmeta` returns `fields{fieldId: {required, operations[], allowedValues, schema, name, key}}`. The description lists 9 conditions that decide whether a field appears, including screen, field config, workflow-step editable, *Edit issues*, and workflow properties.

---

## 5. Get issue and changelog

**`GET /rest/api/3/issue/{issueIdOrKey}`** (source: `RG`issues/, OAS `getIssue`)
- Parameters:
  - `fields`: default `*all`. Accepts `*navigable`, a field list, or `-field`.
  - `fieldsByKeys`.
  - `expand`: comma list. `renderedFields`, `names`, `schema`, `transitions`, `editmeta`, `changelog` ("a list of recent updates ... starting from the most recent"), `versionedRepresentations` (with this one, `fields` is ignored).
  - `properties`, `updateHistory`, `failFast`.
- If the key doesn't match exactly, Jira does a case-insensitive lookup and follows moved issues. It returns the issue found, not a redirect, so the `key` in the response may differ from the one requested.
- Responses: 404 if the issue is not found or not visible.
- Permission: *Browse projects*, plus issue security where configured.

**`GET /rest/api/3/issue/{issueIdOrKey}/changelog`**
- Paged with `startAt` and `maxResults` (default 100).
- Sorted **oldest first**. Response `{startAt, maxResults, total, isLast, nextPage, values[]}`.
- `expand=changelog` on GET issue returns only "recent" entries, newest first; use this endpoint for the full history.
- There is also a burst limit for this endpoint: 200 rps.

---

## 6. Transitions

Source: `RG`issues/ (OAS `getTransitions` and `doTransition`).

**`GET /rest/api/3/issue/{issueIdOrKey}/transitions`**
- Parameters:
  - `expand=transitions.fields` returns the transition-screen fields (hidden fields are not returned).
  - `transitionId`.
  - `includeUnavailableTransitions` (default false).
  - `sortByOpsBarAndStatus`.
  - `skipRemoteOnlyCondition` (apps only).
- Response:
  ```json
  {"transitions": [{
    "id": "2", "name": "Close Issue", "hasScreen": false,
    "isAvailable": true, "isConditional": false, "isGlobal": false, "isInitial": false, "looped": "...",
    "to": {"id": "10000", "name": "In Progress", "description": "...", "iconUrl": "...", "self": "...",
           "statusCategory": {"id": 1, "key": "in-flight", "name": "In Progress", "colorName": "yellow"}},
    "fields": {"...": "..."}
  }]}
  ```
- Without *Transition issues*, the list comes back **empty, not as an error**. An unknown `transitionId` also returns an empty list.

**`POST /rest/api/3/issue/{issueIdOrKey}/transitions`**
- Official body example:
  ```json
  {"transition": {"id": "5"},
   "fields": {"resolution": {"name": "Fixed"}},
   "update": {"comment": [{"add": {"body": <ADF>}}]}}
  ```
- Responses:
  - 204 on success.
  - 400 if no transition was given, a field is not on the transition screen, or the same field is in both `fields` and `update`.
  - 404, 409 (conflict).
  - 413 if a per-issue limit is breached (comments, worklogs, attachments, links).
  - 422.
- Permissions: *Browse projects* and *Transition issues*.
- Observed on Jira Cloud: on a transition with no screen (`hasScreen: false`,
  no fields), the move is made, the answer is 204, and the comment in
  `update.comment` is silently dropped. The documentation does not say so.
  jac never sends `update.comment`: a move with a comment is the transition,
  then `POST /issue/{key}/comment`.

---

## 7. Comments

Source: `RG`issue-comments/.

**List: `GET /rest/api/3/issue/{issueIdOrKey}/comment`**
- Parameters: `startAt` (int64), `maxResults` (default 100), `orderBy` (`created`, `-created` or `+created`; any other value returns 400), `expand=renderedBody`.
- Response: `{startAt, maxResults, total, comments[]}`. Each comment has `{id, author{accountId, displayName}, body(ADF), created, updated, visibility?}`.
- Comments with restricted visibility are hidden unless the caller is in the group or role.

**Add: `POST .../comment`**
- Body: `{"body": <ADF>, "visibility"?: {"type": "role" | "group", "value" | "identifier": ...}}`.
- Responses: 201 returns the Comment; 413 if the per-issue limit is reached.
- Permissions: *Browse projects* and *Add comments*.

**Update: `PUT .../comment/{id}`**
- Body: same shape as add. Parameters: `notifyUsers` (default true), `expand`.
- Responses: 200. A permission failure returns **400** ("Returned if the user does not have permission to edit the comment"), not 403.
- Permissions: "*Edit all comments* ... to update any comment or *Edit own comments* to update comment created by the user". The caller must also be in any visibility group or role.
- Changing a child comment's visibility returns 400.

**Delete: `DELETE .../comment/{id}`**
- Permission: *Delete all comments* or *Delete own comments*.
- Responses: 204; 400 if not permitted.

**Defaults:** the permission scheme decides who has these permissions. Atlassian's admin page (https://support.atlassian.com/jira-cloud-administration/docs/voters-watchers-comment-and-attachment-permissions) defines both permissions but names no default grantees. "Only your own comments by default" is therefore **UNVERIFIED**.

---

## 8. Issue links

Sources: `RG`issue-links/ (fetched directly) and `RG`issue-link-types/.

**Create: `POST /rest/api/3/issueLink`**
- Body:
  ```json
  {"type": {"name": "Blocks"},
   "inwardIssue": {"key": "A-1"},
   "outwardIssue": {"key": "B-2"},
   "comment"?: {"body": <ADF>}}
  ```
  `type`, `inwardIssue` and `outwardIssue` are all required. The type can be given by `name` or `id`.
- Response: **201 with an empty body.** To get the link id, read `GET /issue/{key}?fields=issuelinks`.
- Creating a duplicate link still reports success.
- Errors: 404 if linking is disabled, an issue is not visible, or *Link issues* is missing; 413 if the per-issue link limit is reached.
- Permissions: *Browse* on both projects, and *Link issues* on the project of the "from (outward) issue".

**Which side is which**
- The docs call the **outward** issue the "from" issue: the optional comment is added to it, and *Link issues* is checked on its project.
- Link type example: `{"name": "Blocks", "inward": "Blocked by", "outward": "Blocks"}`.
- On a stored `IssueLink`, label `inwardIssue` with the type's `inward` text and `outwardIssue` with its `outward` text.
- **UNVERIFIED:** the docs never state outright which of `inwardIssue`/`outwardIssue` in the POST ends up as "X blocks Y". Confirm against a live site: create a link, then read `issuelinks` on both issues.

**Read: issue field `issuelinks`**
- An array of `{id, type{id, name, inward, outward}, inwardIssue | outwardIssue: {id, key, self, fields{status, ...}}}`.
- Each entry carries only the *other* issue, under `inwardIssue` or `outwardIssue`.

**Other link endpoints**
- `GET /rest/api/3/issueLink/{linkId}`.
- `DELETE /rest/api/3/issueLink/{linkId}`: returns 204 (200 is also listed). Requires *Browse* on both projects and *Link issues* on at least one.

**Link types: `GET /rest/api/3/issueLinkType`**
- Returns `{"issueLinkTypes": [{id, name, inward, outward, self}]}`.
- 404 if issue linking is disabled.

---

## 9. Watchers

Source: `RG`issue-watchers/. All three operations need the global option "Allow users to watch issues" to be on.

**List: `GET /rest/api/3/issue/{key}/watchers`**
- Returns `{isWatching, watchCount, watchers[{accountId, displayName, active}]}`.
- Seeing other watchers requires *View voters and watchers*.

**Add: `POST /rest/api/3/issue/{key}/watchers`**
- The body schema is a **JSON string**, the raw accountId: `"5b10ac8d82e05b22cc7d4ef5"`. It is not an object.
- "If no user is specified the calling user is added."
- Adding someone else requires *Manage watcher list*.
- Responses: 204, 400, 403, 404.

**Remove: `DELETE /rest/api/3/issue/{key}/watchers?accountId=...`**
- `accountId` is required; leaving it out returns 400. The `username` parameter has been removed.
- Removing someone else requires *Manage watcher list*.

---

## 10. Users and assignment

**`GET /rest/api/3/myself`** (source: `RG`myself/)
- Returns a User: `{accountId, accountType, active, displayName, emailAddress?, timeZone, ...}`.
- Optional `expand=groups,applicationRoles`.

**`GET /rest/api/3/user/search?query=...`** (source: `RG`user-search/)
- Matches on a prefix of `displayName` or `emailAddress`.
- Supply exactly one of `query`, `accountId` or `property`. Sending both `query` and `accountId` returns 400.
- Paging: `startAt` and `maxResults` (default 50), "up to the thousandth user".
- Returns only active users, as a **plain array** with no paging envelope.
- Privacy settings can hide `emailAddress`.
- Requires *Browse users and groups*. Without it, the result is **empty, not an error**.
- Has its own collective 429 rate limit.

**`GET /rest/api/3/user/assignable/search?query=...&issueKey=...`** (or `&project=...`)
- Filters to users who can be assigned. It can return fewer than `maxResults`.
- Requires *Browse users and groups* or *Assign issues*.

**`PUT /rest/api/3/issue/{key}/assignee`** (source: `RG`issues/)
- Body `{"accountId": "..."}`.
- `"-1"` assigns the project's default assignee. **`null` unassigns.**
- Intended for callers that have *Assign issues* but not *Edit issues*. Requires *Browse projects* and *Assign issues*.
- Responses: 204; 400 if the user is not found or the identifier is missing or ambiguous; 403; 404.

---

## 11. Project metadata

**`GET /rest/api/3/project/{projectIdOrKey}`** (source: `RG`projects/)
- The key is **case sensitive**.
- Response fields:
  - `style`: enum `classic` or `next-gen` (next-gen means team-managed).
  - `simplified`: boolean.
  - `projectTypeKey`: `software`, `service_desk`, `business` or `product_discovery`.
  - `issueTypes[]`: each `{id, name, subtask: bool, hierarchyLevel: int, ...}`. Issue types, description and lead are included by default.
- `expand` options: `description`, `issueTypes`, `lead`, `projectKeys`, `issueTypeHierarchy`.
- Responses: 404 if the project is not found or not visible.
- Permission: *Browse projects*.

**`GET /rest/api/3/project/{projectIdOrKey}/statuses`**
- Returns an array, one entry per issue type: `[{id, name, subtask, statuses[{id, name, description, iconUrl, statusCategory, scope}]}]`.

**`GET /rest/api/3/statuscategory`** (source: `RG`workflow-status-categories/)
- Returns `[{id, key, name, colorName, self}]`. Example values: `in-flight` "In Progress" (yellow) and `completed` (green).
- Every status object includes `statusCategory`, as in the transitions example.

---

## 12. Attachments: `POST /rest/api/3/issue/{issueIdOrKey}/attachments`

Sources: `RG`issue-attachments/ and the intro page.
- The body is `multipart/form-data` (RFC 1867). The form part **must be named `file`**. Repeat it to send several files.
- The header **`X-Atlassian-Token: no-check` is required**, "if not it is blocked".
- Response: **200** with an array of Attachment objects `{id, filename, mimeType, size, content, author, created, self}`.
- Errors: 403, 404; 413 for over the size limit, more than 60 files, or the per-issue limit.
- Permissions: *Browse projects* and *Create attachments*.
- The official Node example uses the third-party `form-data` package. For a zero-dependency CLI, build the multipart body by hand, or use Node 18+ global `FormData` with `Blob`. That second option is my inference, not from the docs.

---

## 13. Atlassian Document Format (ADF)

Sources:
- https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/
- the nodes `.../document/nodes/text/`, `.../nodes/bulletList/`, `.../nodes/listItem/` and `.../nodes/mention/`
- the mark `.../document/marks/link/`

**Root:** `{"version": 1, "type": "doc", "content": [...]}`. `version` is required at the root only.

**Node properties:** `type` (always), `content` (block nodes only), `attrs`, `marks`.

**Top-level blocks** include `paragraph`, `bulletList`, `orderedList`, `heading`, `codeBlock`, `blockquote`, `panel`, `rule`, `table`, `mediaSingle` and `expand`.

**`text`:** `{"type": "text", "text": "...", "marks"?: [...]}`
- **`text` must not be empty.**
- Allowed marks: `code`, `em`, `link`, `strike`, `strong`, `subsup`, `textColor`, `underline`.

**Link mark:** `{"type": "link", "attrs": {"href": "https://...", "title"?: "..."}}`. `href` is required.

**`bulletList`:** `content` holds one or more `listItem` nodes.

**`listItem`:** child of `bulletList` or `orderedList`. Its `content` must include at least one of: `paragraph` (no marks), `bulletList`, `orderedList`, `codeBlock` (no marks), `mediaSingle`.

**`mention`** (inline): `{"type": "mention", "attrs": {"id": "<accountId>", "text": "@Display Name", "userType"?: "DEFAULT" | "SPECIAL" | "APP", "accessLevel"?: ...}}`. `attrs.id` is required. `text` should include the leading `@`.

**Validation:** a JSON schema is published at http://go.atlassian.com/adf-json-schema, but the docs warn that "Marks and nodes included in the JSON schema may not be valid in this implementation."

---

## 14. Subtask to standard issue conversion, and changing the parent

**Edit endpoint**
- It documents no way to change an issue's type between subtask and standard.
- The parent can be set by key or ID.
- `update.parent.set.none: true` removes the parent "for standard issue types". That wording implies a subtask cannot simply drop its parent.
- Source: `RG`issues/.

**Bulk move: `POST /rest/api/3/bulk/issues/move`** (source: `RG`issue-bulk-operations/)
- Body: `{"sendBulkNotification": bool, "targetToSourcesMapping": {"<project>,<issueTypeId>[,<parentIdOrKey>]": {issueIdsOrKeys[], inferFieldDefaults, inferStatusDefaults, inferSubtaskTypeDefault, inferClassificationDefaults, targetStatus?, targetMandatoryFields?, ...}}}`.
- The parent part of the key is "Only required when the destination issueType is a subtask."
- Returns **201 `{"taskId": "..."}`**. The move runs asynchronously; poll `GET /rest/api/3/bulk/queue/{taskId}`.
- Supported scenarios listed: type A to type B (same or different project), and moving issues with their subtasks to a parent.
- The scenario list does not mention subtask ↔ standard explicitly. The key format, which takes a subtask target type plus a parent, suggests it can be done. **UNVERIFIED**: test on a live site.
- Permissions: global *Bulk change*, *Move issues* in the source project, *Create issues* in the destination project.
- The API is described as "an early version ... doesn't have full feature parity with the Bulk Move UI".

---

## 15. Resolutions

Source: `RG`issue-resolutions/.

**`GET /rest/api/3/resolution`** is **DEPRECATED**. It returns `[{id, name, description, self}]`.

**Replacement: `GET /rest/api/3/resolution/search`**
- Paged with `startAt`, `maxResults` (default 50), `id[]` and `onlyDefault`.
- Returns `{startAt, maxResults, total, isLast, values[{id, name, description, isDefault}]}`.
- "This returns resolutions from company-managed (classic) projects only."
- Permission: access to Jira.

**Setting a resolution on a transition**
- Pass `"fields": {"resolution": {"name": "Won't Do"}}` (or `{"id": ...}`) in the transition POST (section 6).
- This works only if the resolution field is on that transition's screen; otherwise the call returns 400.
- Check with `GET .../transitions?expand=transitions.fields`.

**Team-managed note:** the resolution field doesn't exist in service team-managed spaces. Use `statusCategory = Done` there. Source: the jql-fields page.

---

## 16. Endpoints added for the Jira-native model

Added: **2026-12-09**, for the Jira-native reshape
(`docs/superpowers/specs/2026-12-01-jira-native-reshape-design.md`). Unlike
sections 1-15, these pages were **not re-fetched** for this section: each entry
records what `lib/jira/api.js` sends and what it expects back. Everything below
is **UNVERIFIED** until checked on a live site, and each item is on the
README's "Not yet verified against a live site" list.

**Remote links** (`RG`issue-remote-links/)
- `GET /rest/api/3/issue/{key}/remotelink` lists an issue's remote links as an
  array of `{ id, globalId, relationship, object: { url, title } }`.
- `POST /rest/api/3/issue/{key}/remotelink` with
  `{ globalId, application: { name }, relationship, object: { url, title } }`
  creates one and answers `{ id }`. The docs describe a POST with an existing
  `globalId` as an update; jac does not rely on that.
- `PUT /rest/api/3/issue/{key}/remotelink/{linkId}` replaces one;
  `DELETE /rest/api/3/issue/{key}/remotelink/{linkId}` removes it.
- `GET .../remotelink?globalId=<id>` is documented as a filter, but its answer
  shape (object, array or 404) is unsettled, so jac never sends it: it lists
  every remote link and matches `globalId` itself, then PUTs by id or POSTs.
- jac's globalIds: `jac-wait:<lower-cased url>` (a wait, relationship
  `waits on`) and the lower-cased change-request URL (`link` with
  `codeHost.devPanel: false`, relationship `change request`).

**Issue entity properties** (`RG`issue-properties/)
- `GET /rest/api/3/issue/{key}/properties/{propertyKey}` answers
  `{ key, value }`, and 404 when the property is absent.
- `PUT` with the raw JSON value as the body sets it; `DELETE` removes it.
- jac stores `jac.flag` = `{ by: <accountId>, at: <ISO time> }` to mark a
  Flagged value as its own. The write is believed to need *Edit issues*; a 403
  or 404 on the PUT makes jac flag without the mark and warn.

**Transition screens and resolution** (sections 6 and 15)
- jac always reads `GET .../transitions?expand=transitions.fields` and picks
  the available transition whose `to.id` equals the configured target status
  id; names are never matched.
- When the closing transition's `fields` has `resolution`, jac sends
  `fields.resolution = { id }` from `resolutions.done` or `resolutions.wontDo`
  in the transition POST. The closing comment is a separate
  `POST /issue/{key}/comment` after it (never `update.comment`: see the
  transitions endpoint above). When the screen has no resolution field, jac
  sends none.
- A 4xx on the transition POST (validator, condition, required screen field)
  is reported with the transition name, the issue and Jira's messages; an
  `errors.resolution` entry adds a hint naming `resolutions.done`.

**Agile board** (`https://developer.atlassian.com/cloud/jira/software/rest/api-group-board/`)
- `GET /rest/agile/1.0/board?projectKeyOrId=<KEY>` answers
  `{ values: [{ id, name, type }] }` with `type` `scrum`, `kanban` or `simple`.
  This is a different API root from `/rest/api/3`. Only `init` reads it, to
  choose `dating.mode`.

**Field catalog** (`RG`issue-fields/)
- `GET /rest/api/3/field` answers every field as
  `{ id, name, custom, schema: { type, custom?, customId? } }`.
- `workflow discover` finds fields by `schema.custom`, never by name:
  - `com.pyxis.greenhopper.jira:gh-sprint` for the sprint field;
  - `com.atlassian.jira.plugin.system.customfieldtypes:datepicker` for the
    start date;
  - `com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes` for
    Flagged (set with `[{ "value": "Impediment" }]`);
  - custom fields with `schema.type` `user` for the reviewer field (listed,
    never proposed).
  Several candidates of one schema are listed as guesses and none is written.

**Create metadata `required`** (section 3)
- `GET /rest/api/3/issue/createmeta/{projectKey}/issuetypes/{issueTypeId}` is
  read once per type and cached for 24 hours by `add` and `link`; `doctor` and
  `workflow discover` read it fresh every run and delete that cache. jac keeps
  `{ fieldId, name, required, hasDefaultValue }`.
- `add` refuses when a field it would send is not in `fields[]` (not on the
  create screen), and when a field has `required: true`,
  `hasDefaultValue: false` and no value from jac, `--field` or
  `createDefaults`. `project`, `issuetype` and `reporter` never count as
  missing: Jira fills `reporter` with the caller when it is omitted, even where
  create metadata lists it as required with no default.

**Edit metadata** (section 4)
- `GET /rest/api/3/issue/{key}/editmeta` is the check, before any write, that a
  field jac will edit later in the same command (a Verify step's due date, the
  reviewer field in `verify.mode: "status"`) is on the edit screen. A status
  whose workflow step is not editable is believed to return no fields.

**Changelog** (section 5)
- `GET /rest/api/3/issue/{key}/changelog`, paged, is read for status history:
  `values[].items[]` entries with `fieldId: "status"` and status ids in
  `from`/`to`. `sync-reviews --apply` uses it to leave an item that was handed
  back.

---

## Corrections to likely-wrong assumptions

- **(a) WRONG.** `/rest/api/3/search` (GET and POST) is deprecated, "Currently being removed". Use `/rest/api/3/search/jql`:
  - pages with `nextPageToken` (no `startAt`);
  - returns **no `total`** (use `POST /search/approximate-count` for an estimate);
  - returns **only `id` by default** unless `fields` is set;
  - requires a bounded JQL query.
- **(b) MOSTLY RIGHT, with caveats.**
  - JQL `parent` officially works in both company- and team-managed spaces.
  - Setting `parent` on create/edit for epic children in company-managed projects is backed by Atlassian's 2021 deprecation notice, not the reference page itself.
  - `update.parent.set.none` removes a parent only on standard issue types.
  - Subtasks must use a subtask issue type.
- **(c) WRONG.** The watchers POST body is a raw JSON string (`"5b10..."`), not `{"accountId": ...}`. An empty body adds the caller. The DELETE takes `?accountId=` in the query string.
- **(d) UNVERIFIED / misleading.**
  - Editing a comment needs *Edit own comments* (own) or *Edit all comments* (anyone). Who holds these depends on the permission scheme; Atlassian's docs name no defaults.
  - A permission failure on comment edit returns **400**, not 403.
- **(e) CONSISTENT, not formally specified.** The only doc evidence is the create example `"duedate": "2019-05-11"`. JQL `due` also accepts `"yyyy/MM/dd"` and relative values.

**Other surprises**
- `GET /resolution` and `GET /issue/createmeta` are deprecated.
- `POST /issueLink` returns an empty 201.
- User search returns an empty list (no error) without *Browse users and groups*.
- An unquoted relative date in JQL is read as epoch milliseconds.
- The points quota does not apply to API-token traffic; burst and per-issue limits still do.
