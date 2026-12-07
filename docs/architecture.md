# Architecture

`ff` keeps the important bb boundary—clients do not know provider dialects—while
collapsing the server and execution host into one process for v0.1.

```text
Web app / CLI
      │ REST commands + WebSocket events
      ▼
Core daemon ───── SQLite (source of truth)
      │
      ├── workspace service ── checkout / managed git worktree
      ├── child-agent host ─── durable child threads + lifecycle
      │
      └── provider SPI
             ├── native GLM loop ── Coding Plan HTTP + local/orchestration tools
             └── ACP adapter ────── Grok Build subprocess
```

## Domain

- A **project** points at a primary local directory.
- An **environment** is either that checkout or a managed worktree.
- A **thread** binds one provider session to one environment and persists a
  product role: `chat`, `chief`, or `child`.
- New roots default to a normal **chat**. An explicit **Chief of Staff** root can
  own bounded, independently persisted direct child runs; chats cannot be
  parents and children cannot recursively delegate. Legacy roots migrate to
  `chief` for compatibility.
- A **message** is persisted after acceptance (user) or turn completion
  (assistant). During a turn, normalized provider events stream to clients and a
  current block snapshot is available from the thread detail endpoint.

Provider-native session IDs never become ff IDs. The provider SPI normalizes
text/reasoning deltas, tool lifecycle, permission requests, usage and errors.
Every thread-scoped event also receives a monotonic server revision. A thread
detail snapshot carries the current watermark, so clients can discard buffered
events already represented by that snapshot and apply only newer revisions.
Connection-local event sequences detect transport loss; a reconnect or changed
stream ID always falls back to authoritative REST/SQLite reconciliation.

## Lifecycle

```text
idle → running → waiting_permission → running → idle
          │                              │
          └──────── error/cancel ────────┘
```

The run manager owns one `AbortController` and at most one active turn per
thread. Potentially mutating turns also take an exclusive environment lock;
multiple `read_only` turns may share an environment. It updates SQLite before
broadcasting lifecycle changes. Provider sessions remain warm in memory; their
native session ID is persisted before the first prompt when available. ACP's
last cumulative usage is stored as a checkpoint for that exact native session,
separately from aggregate thread usage, so daemon restart and provider changes
cannot double-count tokens. A failed resume that creates a new native session
discards the stale checkpoint. After restart, non-resumable providers receive a
bounded persisted transcript with the shared agent instructions.

An idle thread may atomically rename, archive/restore, or change provider,
model, reasoning effort, and permission mode under the same lifecycle lock. A provider-only change derives the target provider's
default because model IDs are provider-scoped; an explicit provider/model pair
is validated against the target, while model-only and effort-only changes are
validated against the current provider. Permission-only
changes leave both untouched. Rename/archive-only updates retain the cached
provider session. A provider-setting reconfiguration disposes it and clears its
native session ID. Both preserve the durable transcript, usage, environment,
thread role, and complete Chief/child tree. Archived threads reject new turns
until restored; restoration returns to `error` when `lastError` is still set,
otherwise to `idle`.
Invalid selections fail with `400` before any partial update, and an unhealthy
target fails with `503`; active or concurrently reconfiguring threads fail with
`409`.

Conversation forking is a separate SQLite transaction: it creates a fresh idle
thread and copies only the ordered durable transcript. The fork keeps the
source environment, provider settings, role/parent relationship and historical
usage, but starts without a provider-native session, live blocks, pending
approval, queue or last error. Message IDs and send-idempotency keys are always
new/empty. This makes the next turn use the normal bounded transcript fallback
without coupling the two branches' future provider sessions. Child forks stay
siblings; Chief children are never copied.

Project-scoped thread-creation keys persist a SHA-256 request fingerprint. A
same-payload retry returns the original thread and first user message; another
payload with the same key fails with `409` and cannot create a delayed turn.

The core-owned child host is injected only into `chief`-mode root GLM sessions. GLM exposes
that host as `spawn_child_agent`, `list_child_agents`, and
`wait_for_child_agents`; spawning requires a user approval. Children default to
read-only work in the parent's environment, while mutating parallel work uses a
managed worktree. Provider and model may be overridden per child, including the
Grok Build ACP adapter. Cancelling a waiting parent aborts the wait, not the
already-started child runs.

An ACP/Grok Chief keeps the lead role, but does not claim autonomous delegation:
the current ACP adapter has no MCP bridge for the in-process child host. Its
direct children can still be created by the user through the UI or CLI.

`auto` is a real per-thread mode: GLM pre-approves edits and shell commands, and
ACP/Grok receives its maximum CLI approval setting. It is intentionally
high-trust. A git worktree isolates branch state, not secrets, processes, the
network, or the rest of the filesystem.

## Persistence

The built-in SQLite driver runs with foreign keys, WAL and a busy timeout. The
schema uses cascade deletion from project to environments/threads/messages, but
the API refuses project deletion while managed worktrees exist.

### Durable worktree creation saga

Every managed worktree begins as a complete `worktree_creation_intents` row,
committed before the first mutating Git command. The immutable plan contains its
project, request scope/key and request fingerprint, optional public client key,
environment ID, canonical managed path, branch, creation time, and full expected
HEAD object ID. An exact retry reuses that record; it never derives a new path or
branch. Reusing the same key with a different payload or plan fails closed
without a Git or SQLite side effect. Older idempotency records which lack the
fingerprint needed to prove equality are likewise treated as unverifiable, not
as successful replays.

Intent state advances with compare-and-swap transitions:

```text
planned → environment_ready → claimed
    │              │
    ├──────────────┴────→ compensated
    └───────────────────→ blocked
```

Materialization accepts only the plan's canonical managed path, exact branch,
full expected HEAD, and pristine worktree. It can resume the exact Git-only or
Git-plus-environment state left by a crash. A path, branch, commit, ownership,
or content mismatch is never adopted or deleted. Once the exact environment is
durable, one SQLite transaction performs the final ownership boundary:

- environment creation binds `environment_creations` and marks the intent
  claimed;
- isolated thread creation writes the thread, optional `thread_creations`
  idempotency record, and claimed owner together;
- isolated Chief delegation writes the child thread, its first queued turn,
  the stable provider tool-call claim in `child_spawns`, and the claimed owner
  together.

Startup reconciliation reads only a bounded batch of `planned` and
`environment_ready` intents. It completes public environment intents and
compensates an unowned candidate; it never adopts an arbitrary thread merely
because it references the planned environment. Compensation first revalidates
exact identity, pristine contents, and lack of an owner, then atomically records
`compensation_started_at`. That durable lease closes Store-level thread
admission before the first asynchronous Git removal. It removes the exact Git
worktree, verifies and removes only the branch still at the expected HEAD,
revalidates ownership, deletes the environment row, and finally CAS-transitions
the durable intent to `compensated`. Each intermediate state is restartable.
Dirty, claimed, or identity-conflicting artifacts are preserved; recoverable
conflicts move the intent to `blocked` for operator review. Project deletion is
also rejected while any non-retired intent remains, including one whose
environment row was never persisted. A malformed persisted intent stops
reconciliation before any mutation.

Messages have an explicit per-thread sequence with indexed newest-page and
latest-assistant lookups. Cursor pagination therefore stays proportional to the
requested page instead of rescanning a long transcript or sorting it in a
temporary SQLite B-tree.

History search uses a SQLite FTS index populated only from durable `text` blocks
in user and assistant messages. Tool inputs/outputs, reasoning and diagnostic
blocks are deliberately excluded. The initial index backfill runs entirely in
SQLite and records an atomic ready marker; a failed first migration retries on
the next open. Results are project-scoped, bounded and keyset-paginated by the
owning thread's durable update order. A history hit identifies an older message,
but the web transcript still loads its recent window first and explicitly offers
the existing “load previous messages” control rather than claiming to jump to an
unloaded item.

The database is `~/.ff/ff.db`. Configuration and optional global `AGENTS.md` live
beside it; workspace-wide cross-provider instructions can be placed at
`.ff/AGENTS.md` inside a project.

## Deliberate v0.1 limits

- The live token event stream is in memory; completed messages are durable.
- One machine only; no remote host enrollment or tunnel.
- No plugin SDK, desktop shell, terminal pane or scheduled tasks yet.
- History search is local and text-only: it does not index tool logs, reasoning,
  attachments, or malformed legacy JSON, and it does not provide semantic/vector
  retrieval or cross-machine synchronization.
- Claimed worktree cleanup remains explicit. Automatic cleanup is limited to
  unclaimed durable-saga candidates whose exact identity and pristine state can
  be proven; every ambiguous candidate is preserved.
- GLM `search_text` runs the fixed read-only `rg` executable under direct-child
  supervision, so it remains available when process inventory is sandboxed;
  arbitrary shell commands retain strict tree ownership and fail closed.
- On Windows, portable Node process APIs cannot prove that a trusted CLI which
  exited normally left no detached descendants. Cancellation/timeout requires a
  verified `taskkill /T` cleanup and fails closed when that proof is unavailable;
  complete normal-exit containment requires a future Windows Job Object host.
- Node does not expose descriptor-relative `openat/openat2` traversal. The core
  `AGENTS.md` reader pins both the canonical parent and file descriptors and
  revalidates their path, device, inode and version before reading and before
  returning content. GLM file tools likewise use `O_NOFOLLOW`, descriptor
  reads, private atomic temp files, fsync and inode/ancestor revalidation. Both
  fail closed when a swap is observed, but eliminating the remaining
  sub-operation ancestor-swap window needs a small native helper or an OS
  filesystem sandbox.

The contracts leave room to split out a remote host daemon and append-only event
table without changing provider packages or clients.
