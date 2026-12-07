# Release gate

`ff` is releasable only when the automated suite and the cross-layer checks in
this document are green. A passing unit suite alone is not a release signal.

## Automated gate

Run from a clean checkout with Node 24 and pnpm 10.17.1:

```bash
pnpm install --frozen-lockfile
pnpm verify
```

The same command runs in `.github/workflows/ci.yml`. It rejects duplicate backup
sources, rebuilds packages, type-checks every workspace and runs all tests.

## Safety invariants

- Workspace instructions are read only from a bounded regular file whose
  canonical path remains inside the canonical checkout.
- Filesystem aliases of one checkout share one writer lock and cannot be
  registered as independent writable environments.
- Cancellation and timeout keep the writer lock until every provider child
  process has closed. Every emitted tool call reaches a terminal status.
- On POSIX, numeric process groups are signalled only while the launcher is
  observed alive on both sides of inventory; after it exits, only token-marked
  descendants may be signalled. On Windows, cancellation/timeout accepts only a
  successful tree-wide `taskkill`; normal-exit Job Object containment remains a
  documented platform boundary.
- Child agents default to read-only. `auto` is always an explicit choice, never
  an omitted-value fallback.
- Provider streams, tool payloads, attachments, transcript pages, process
  sessions and model history have hard budgets.
- ACP stderr and surfaced errors redact both provider-declared environment
  values and inherited credential variables.
- Reusing a thread-creation idempotency key with a different payload returns
  `409` without starting a provider turn.
- A managed-worktree plan and semantic fingerprint commit before
  `git worktree add`. Exact retry reuses the same environment ID, canonical
  path, branch, and full expected HEAD; the same key with a different plan, or
  a legacy claim without enough fingerprint evidence, fails closed without
  mutation.
- Environment, isolated-thread, and isolated-child finalization are atomic
  SQLite ownership boundaries. The child boundary includes its first queued
  turn and stable provider tool-call claim, so a crash cannot leave an orphaned
  child task or duplicate it on replay.
- Startup worktree reconciliation is bounded. It may complete an exact public
  environment or compensate an unowned pristine candidate; it never assigns an
  unclaimed intent to an incidental thread on the same environment. Dirty,
  claimed, or identity-conflicting paths and branches are preserved and marked
  blocked.
- Compensation removes artifacts in proof-preserving order: exact worktree,
  exact branch at the planned HEAD, revalidated environment row, then the
  durable intent state. A durable pre-Git compensation lease blocks concurrent
  owners, and a crash at any boundary remains safely retryable.
- A provider crash or hard cancellation cannot poison the next turn's cached
  session.
- Project deletion cannot race thread/worktree creation or any accepted thread
  mutation, and cannot discard a blocked intent whose environment row was
  never persisted.
- Local links and tool locations resolve through the loopback system endpoint;
  canonical descendants are accepted and symlink/outside-workspace targets are
  rejected before Finder is invoked.

## Browser matrix

Verify both themes at widths `320`, `375`, `430`, `768`, `1024`, and `1440`, plus
heights `300`, `400`, `667`, and `900` where applicable.

- Composer, model, effort, permission and send controls remain reachable.
- Menus and dialogs sit above the transcript and composer and retain keyboard
  focus correctly.
- Long tool input/output is readable through wrapping or an explicit scroll
  region; copy remains available.
- A pending permission is visible regardless of the selected permission mode.
- Busy checkout UI names the owning agent and provides a route to it; queued
  work remains editable/cancellable.
- No control is presented as active unless its backing action succeeds.
- Full-access and destructive confirmations use the themed `alertdialog`; no
  native browser alert/confirm/prompt may reappear.

## Port isolation

The application defaults are `127.0.0.1:45991` for core and
`127.0.0.1:45992` for Vite. Release and test scripts must not bind, terminate or
publish unrelated BB services or user-reserved ports.
