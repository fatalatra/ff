# HTTP API

The default origin is `http://127.0.0.1:45991`. JSON errors have the shape
`{ "error": string, "code"?: string }`.

## Status and providers

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/status` | Version, data directory, provider health and counts |
| `GET` | `/api/providers` | Provider capabilities, health and models |
| `GET` | `/api/providers/:id/models` | Models for one provider |
| `POST` | `/api/system/pick-directory` | Open the native macOS directory picker (loopback only) |
| `POST` | `/api/system/pick-files` | Pick up to 10 files inside a registered environment (loopback only) |
| `POST` | `/api/system/reveal-path` | Reveal a registered project/environment or contained descendant in Finder (loopback only) |

`ProviderInfo.health.ok` is an admission signal: it says ff may attempt a run,
not that an upstream inference request has succeeded. Consumers must use
`health.readiness` when describing connectivity. The native GLM provider reports
`readiness: "configured"` after finding a credential because its polling health
check deliberately performs no network request. In that state
`health.credentialSource` is the fixed, non-secret source name (for example
`OpenCode Z.AI Coding Plan` or `FF_GLM_API_KEY`). A request can still be sent and
will surface any authentication or network failure through the normal turn.

The directory picker has no request body and returns either
`{ "status": "selected", "path": "/absolute/path" }` or
`{ "status": "cancelled" }`. The file picker accepts
`{ "environmentId": "env_..." }` and returns `paths` only after every selected
file is resolved and proven to be inside that environment. The reveal endpoint
accepts `{ "path": "/absolute/path" }`, or
`{ "path": "./relative/file", "environmentId": "env_..." }`. Supplying an
environment scopes absolute and relative targets to that environment. Every
target is canonicalized before authorization, so symlink escapes, arbitrary
paths and non-loopback requests are rejected. Tests inject these services and
never open native UI.

## Projects and environments

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/projects?limit=&cursor=` | Bounded project keyset page |
| `POST` | `/api/projects` | Add `{ path, name? }` and create checkout environment; canonical-path retries replay it |
| `GET` | `/api/projects/:id?limit=&cursor=` | Project with environments and a bounded thread page |
| `PATCH` | `/api/projects/:id` | Update name/provider/model defaults |
| `DELETE` | `/api/projects/:id` | Delete metadata when no managed worktree remains |
| `GET` | `/api/environments?projectId=` | List environments |
| `POST` | `/api/environments` | Create checkout/worktree environment |
| `DELETE` | `/api/environments/:id` | Remove an unused environment; dirty worktrees are preserved |

`POST /api/environments` accepts `projectId`, `kind` (`checkout` or
`worktree`), optional `branch`, and an optional 1–128 character
`clientRequestId`. The idempotency key is scoped to the project. The first
accepted creation returns `201`; retrying the same key after an interrupted
response returns the originally claimed environment with `200`. Reusing a key
with another normalized kind/branch payload returns
`409 idempotency_key_reused`. Worktree identity (environment ID, path, branch,
base commit and request digest) is committed as an intent before Git mutation;
retry and bounded startup recovery always resume that exact plan. A legacy
claim without a request digest fails closed with
`409 idempotency_recovery_unverifiable`.
`DELETE /api/environments/:id` also fails closed while any project creation
reservation is active, or while that environment has a planned/unclaimed
worktree intent, so deletion cannot race the final atomic owner claim. Removing
a claimed worktree retires its durable intent in the same SQLite transaction as
the environment row. Project deletion returns `409 worktree_recovery_incomplete`
while any planned, blocked, or otherwise
unretired worktree intent remains even if a crash happened before the
environment row was persisted; accepted thread mutations similarly reserve the
project until their asynchronous boundary has completed.

`GET /api/projects` returns
`{ "projects": Project[], "page": { "limit": number, "hasMore": boolean,
"nextCursor"?: string } }`. It defaults to 100 rows, accepts `limit` from 1
through 200, and orders projects by `updatedAt DESC, id DESC`. Its opaque,
exclusive cursor uses both keys, so equal timestamps cannot duplicate or skip
projects between unchanged pages. Invalid and oversized cursors return
`400 invalid_cursor`; SQL reads only `limit + 1` rows.

`GET /api/projects/:id` retains the top-level `project`, `environments`, and
`threads` fields, but `threads` is now a bounded keyset page. Its
`threadPage` metadata has `{ limit, hasMore, nextCursor? }`; pass the opaque
`nextCursor` back as `cursor` to fetch older threads.

## Threads

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/threads?projectId=&limit=&cursor=` | Bounded thread keyset page |
| `GET` | `/api/thread-history-search?projectId=&q=&limit=&cursor=` | Bounded text-only history search |
| `POST` | `/api/threads` | Create thread; `prompt` can immediately start it |
| `GET` | `/api/threads/:id?limit=&before=` | Thread plus a bounded transcript page, durable queue, live blocks and pending approval |
| `GET` | `/api/threads/:id/team-context?limit=` | Selected thread, mandatory Chief lineage, and a bounded team subtree |
| `POST` | `/api/threads/:id/fork` | Create an independent conversation branch from the durable transcript |
| `PATCH` | `/api/threads/:id` | Atomically rename, archive/restore, or change provider settings |
| `DELETE` | `/api/threads/:id` | Delete an idle thread with no direct children |
| `POST` | `/api/threads/:id/messages` | Immediately start `{ text, files?, clientMessageId? }` (requires an available thread/environment) |
| `GET` | `/api/threads/:id/queue` | Return `{ queue, total, complete }` for the bounded FIFO snapshot |
| `POST` | `/api/threads/:id/queue` | Add a durable `{ text, files?, clientMessageId? }` follow-up |
| `PATCH` | `/api/threads/:id/queue/:queuedTurnId` | Edit queued `text` and/or `files` |
| `DELETE` | `/api/threads/:id/queue/:queuedTurnId` | Remove a queued follow-up and return the authoritative bounded queue snapshot |
| `POST` | `/api/threads/:id/cancel` | Abort its active turn |
| `POST` | `/api/threads/:id/permission` | Resolve `{ requestId, decision }` |
| `GET` | `/api/threads/:id/diff[?scope=last_turn\|unstaged\|staged\|branch]` | Bounded read-only Git patch; omitted scope preserves the legacy combined workspace view |

Scoped diff responses add `scope` and `availability`; Branch also returns the
exact `baseRevision` when available. `unstaged` compares the worktree to the
index and includes untracked files, `staged` compares the index to `HEAD`, and
`branch` compares the merge base to `HEAD` without including uncommitted
changes. Managed worktrees use their durable creation revision as the Branch
base; ordinary checkouts use the configured local upstream and report
`availability: "unavailable"` when no base can be resolved. `last_turn` is
explicitly `best_effort`: until FF stores filesystem snapshots, it filters the
current `HEAD` patch to paths reported by the latest completed assistant tool
calls. Every scope retains the legacy JSON-byte truncation marker and never
mutates the repository index.

`GET /api/threads` returns
`{ "threads": Thread[], "page": { "limit": number, "hasMore": boolean,
"nextCursor"?: string } }`. `GET /api/projects/:id` exposes the same metadata
as `threadPage`. Both endpoints default to 100 rows and accept `limit` from 1
through 200. Rows are ordered by `updatedAt DESC, id DESC`; the opaque cursor
is exclusive, includes both keys, and is bound to the selected project scope.
This tie-breaker makes traversal deterministic even when many updates share a
timestamp. Invalid, oversized, or cross-scope cursors return
`400 invalid_cursor`. The SQL query reads at most `limit + 1` rows, so
`hasMore` never requires materializing the remaining thread history.

`GET /api/threads?projectId=:id&q=:title&limit=:n` searches titles across the
entire selected project, including chats older than the first list page and
archived chats. It performs literal substring matching with Unicode NFC
normalization and case-insensitive lowercase comparison; `%`, `_`, and `\\`
have no wildcard meaning. A nonblank `q` of at most 120 characters and a
`projectId` are required. Results retain `updatedAt DESC, id DESC` ordering and
return `{ threads, page: { limit, hasMore } }`; no cursor is provided. When
`hasMore` is true, the UI must say results are partial and offer query
refinement. The default limit is 50, maximum 200. Empty/oversized queries,
missing project scope, and a search cursor return `400 invalid_search`;
invalid limits return `400 invalid_limit`. SQL evaluates project titles, but
only materializes `limit + 1` matches and parses at most `limit` thread rows.

`GET /api/thread-history-search` is separate from the compatible title-search
route. It requires `projectId` and `q`, searches only user/assistant `text`
blocks plus titles, and returns a bounded escaped-text snippet and, for a text
hit, the message id/sequence and role. Tool inputs/outputs, reasoning and error
payloads are never indexed. It uses an opaque exclusive cursor bound to both the
project and normalized query; changing either makes an old cursor invalid.

`GET /api/threads/:id/team-context` repairs hierarchy context independently of
the ordinary newest-first thread page. It returns `{ selected, ancestors,
threads, chiefId?, limit, complete, hasMore, lineageIssue? }`. `ancestors` is
ordered from the resolved Chief/root to the selected thread's direct parent;
`threads` always includes both that full returned lineage and `selected`, even
when a caller requests `limit=1`. The effective `limit` in the response is
therefore raised when necessary for mandatory lineage. Remaining team rows are
selected by a cycle-safe recursive query capped at `limit + 1`. The requested
limit defaults to 100 and accepts 1–200; ancestor traversal has a separate hard
cap of 64.

Consumers must render the context as complete only when `complete` is `true`.
`hasMore: true` means known rows were omitted by a bound. A missing parent or a
cycle instead returns `complete: false`, `hasMore: false`, and `lineageIssue` of
`missing_parent` or `cycle`; hitting the ancestor cap reports
`ancestor_limit` with `hasMore: true`. This distinction prevents a corrupt or
partial hierarchy from being presented as a complete team. Invalid limits
return `400 invalid_limit`.

`POST /api/threads` accepts `projectId`, optional `environmentId`, `isolate`,
`providerId`, `model`, `reasoningEffort`, `permissionMode`, `mode`, `title`,
`parentId`, `prompt`, and an optional 1–128 character `clientRequestId`. The
idempotency key is project-scoped: the first creation returns `201` with
`{ thread, environment, created: true, message? }`; a retry returns the same
thread and original first message with `200` and `created: false`. Reusing the
key with a different payload returns `409 idempotency_key_reused` and never
starts another provider turn. Defaults are resolved before hashing, including
provider, model, effort, permission, mode and derived title. With `isolate`, the
worktree plan is committed before Git, then the thread and intent owner are
claimed atomically; an exact retry resumes the same environment and thread IDs.
The persisted mode is `chat`, `chief`, or `child`. New roots default to
`chat`; pass `mode: "chief"` to enable the Chief role. Supplying `parentId`
derives `child` mode (an explicit mode, when present, must also be `child`) and
inherits the parent's environment when none is selected. Only a root in
`chief` mode may be a parent; recursive child trees and children of normal chats
are rejected. Databases created before modes existed migrate legacy roots to
`chief` and parented threads to `child` to preserve their behavior.

When `permissionMode` is omitted, a root uses the configured safe default
(`ask` in a new installation), while every child defaults to `read_only` even
if its parent or the root default is more permissive. A caller must explicitly
request broader child access.

`GET /api/threads/:id` returns the newest 50 messages by default, still ordered
oldest-to-newest inside the page. `limit` accepts 1–200. When
`messagePage.hasMore` is true, request the next older page with
`before=messagePage.nextBeforeSequence`; the cursor is exclusive and based on
the durable message insertion sequence. Omitting both query parameters remains
compatible with older clients, which receive the latest bounded page plus the
optional `messagePage` metadata.

Only Chief sessions receive the orchestration role. GLM Chiefs can create direct
children through their tools after approval; ordinary chats cannot. Delete
children before deleting their Chief so durable runs are never silently
orphaned.

`POST /api/threads/:id/fork` accepts `{ title?, clientRequestId? }`. It creates
an `idle` thread in the same project and environment with the same provider,
model, reasoning effort, permission mode, usage totals and role. Durable
messages are copied in order with new message IDs and without
`clientMessageId` values; their blocks, timestamps and per-message usage remain
available as the visible historical prefix and as the bounded history fallback
for the fresh provider session. `providerSessionId`, `lastError`, live blocks,
pending approvals and every queued turn are deliberately not copied. A child
fork is a sibling under the same valid root Chief; a Chief or chat fork remains
a root, and a Chief's children are not duplicated. Archived, error and idle
sources may be forked, while running, permission-waiting, deleting and
reconfiguring sources return `409`. A new fork returns `201`; reusing the same
1–128 character `clientRequestId` for that source returns the original fork
with `200`, even when the first response was lost. Reusing that key with a
different normalized title is rejected with `409 idempotency_key_reused`.
Thread creation, transcript copying, request digest and the idempotency record
commit in one SQLite transaction.
The CLI exposes the same operation as
`ff thread fork <id> [--title <title>] [--request-id <id>]`; reuse
`--request-id` when retrying an invocation whose response was interrupted.

`PATCH /api/threads/:id` accepts
`{ title?, archived?, providerId?, model?, reasoningEffort?, permissionMode? }` and
requires at least one field. All supplied changes are validated and committed
atomically:

- `title` is trimmed and must contain 1-120 Unicode characters.
- `archived: true` archives an inactive thread; `archived: false` restores it
  to `idle`, or to `error` when its preserved `lastError` describes the last
  failed turn. Archived threads reject new messages until restored.
- `providerId` alone switches provider and selects that provider's declared
  default (or first exposed model). Model IDs are provider-scoped, so an
  accidentally matching source ID is never carried across providers.
- `providerId` with `model` validates the model against the target provider and
  applies the pair together. This is how one request explicitly switches, for
  example, from GLM to Grok Build or back.
- `model` alone is validated against and applied to the current provider.
- `permissionMode` alone leaves the provider and model unchanged.
- `reasoningEffort` is validated against the selected model's advertised
  `reasoningEfforts`. Invalid values leave the existing native session intact.

The fields may also be combined in any valid request. Reconfiguration keeps the
thread, transcript, usage, environment, mode, parent relationship and complete
Chief/child tree intact. Renaming or changing only archive state retains the
cached provider session and native session id. Changing any provider-session
setting disposes the cached session and clears its native session id, so the
next turn starts a fresh session with the selected settings and the recent text
transcript supplied as role-preserving, explicitly untrusted context. ACP
cumulative usage is checkpointed against that exact native session rather than
the thread's all-time aggregate, preventing double counting after daemon restart
or a GLM/Grok switch. The checkpoint is cleared with the session id.
Tool output remains in durable UI history but is not replayed into a recreated
provider process. Unknown providers, invalid provider/model/effort combinations, invalid
permission modes, and empty updates return `400` without partially changing the
thread. A configured but unhealthy target returns `503` with
`provider_unavailable`, also before session disposal or durable mutation.
Active, deleting, or already-reconfiguring threads return `409`; in particular,
a running or permission-waiting thread cannot be archived. A successful
response is the updated `Thread` object itself.

Permission modes are `ask`, `accept_edits`, `auto`, and `read_only`. `auto`
pre-approves GLM edits and shell tools and selects the ACP/Grok CLI's maximum
approval mode. It should only be used for trusted tasks because a worktree is not
a process or filesystem sandbox.

For safe retries, web clients should generate a new `clientMessageId` (1–128
characters) for each send intent and reuse it until delivery is confirmed. The
key is scoped to a thread and stored with the user message. The `202` response is
`{ message, started }`: `started` is true only when this request created a new
turn. Retrying an accepted key returns the same message with `started: false`
and does not create another provider turn, even if the first HTTP response was
lost or an originally attached path has since moved. The exact normalized
`text` and ordered lexical `files` list are hashed before file resolution;
reusing a key with different content returns `409 idempotency_key_reused`
without touching the filesystem. Legacy rows without a digest fail closed with
`409 idempotency_recovery_unverifiable`.

Follow-ups use the separate durable queue endpoints. `POST .../queue` returns
the created `QueuedTurn` with `201`; replaying a `clientMessageId` for an item
that is still pending or failed returns the same item with `200`. Queue and
direct-message keys share one namespace: cross-kind reuse returns
`idempotency_key_reused` when the stored digest proves a different operation,
and retrying an item already delivered to the agent returns
`queue_item_delivered` instead of creating a phantom queue row. Pending/failed
queue replays apply the same exact-payload and legacy fail-closed rules as
direct messages.
`PATCH` accepts at least one of `{ text?, files? }`; text must remain non-empty,
and `files: []` clears attachments. Updating a failed item resets it to pending
and explicitly retries it. `DELETE` returns `200` with `{ queue, total, complete }`,
so clients without realtime delivery can safely reveal the next row after a
partial legacy snapshot.

Visible queue items have status `pending` or `failed`. A failed item includes a
stable `errorCode` plus a bounded diagnostic; currently the codes are
`queued_attachment_unavailable`, `queue_environment_unavailable`, and
`queue_start_failed`. Delivered items become hidden durable tombstones with a
`deliveredMessageId`, preserving idempotency until their thread is deleted.

The oldest pending item starts automatically after the active turn settles. A
direct message cannot overtake pending work (`queue_pending`). The queue item is
marked delivered only after the normal send path reserves the environment and
durably accepts its user message. If another mutating thread owns a shared
checkout, the item stays pending and is retried when that environment becomes
free. A terminal attachment/environment/start error marks only that item failed
and processing continues with the next pending item, so one broken attachment
cannot block the FIFO tail forever. Queues and delivered tombstones survive
daemon restarts and are deleted transactionally with their thread. Archived or
deleting threads reject queue mutations with `409`; an archived queue remains
readable and resumes after the thread is restored.

## WebSocket

Connect to `/ws`. A new client receives lightweight project, environment,
thread, and turn lifecycle events. Heavy message, tool-stream, and queue
payloads are opt-in; subscribe to the threads currently being viewed:

```json
{ "type": "subscribe", "threadIds": ["thr_..."] }
```

Server events cover entity changes, completed messages, normalized provider
events, turn start/end, and complete queue snapshots via
`{ "type": "thread.queue_updated", "threadId": "thr_...", "queue": [...] }`.
The server acknowledges a valid subscription with `subscribed`; at most 256
unique thread IDs may be selected. Fetch the authoritative thread detail after
that acknowledgement to close the snapshot/subscription race. Inbound frames
are capped at 64 KiB. Every delivered frame has a monotonic
per-connection `eventSequence`, while `hello` also carries a `streamId` that
changes after daemon restart. Filtered events do not consume that connection's
sequence. In addition, every thread-scoped event carries a server-authoritative
per-thread `revision`. Thread detail includes the matching `snapshotRevision`.
When an HTTP snapshot races WebSocket delivery, buffer live events and apply
only revisions greater than the snapshot watermark; discard revisions less
than or equal to it. A client that falls more than 1 MiB behind is closed with code `1013`
instead of allowing unbounded buffering. Clients should reconnect and reload
thread detail after any close, sequence gap, or new `streamId`, because SQLite,
not WebSocket delivery, is authoritative.

Provider status/model probes have independent three-second deadlines. A hung
ACP executable is reported unhealthy with an empty model list without blocking
healthy providers or the rest of `/api/status`; direct model discovery returns
`504 provider_timeout`.

Request bodies are capped at 2 MiB. Project and thread names are capped at 120
Unicode characters, message text at 256,000 characters, attachment lists at 10
files, paths at 4,096 characters, and idempotency keys at 128 characters.
