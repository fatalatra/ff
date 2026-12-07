# FF Codex parity checkpoint — 2026-09-06

This is a bounded acceptance record for the current Codex-inspired FF workflow,
not a claim of pixel-identical or complete private desktop parity.

## Delivered and accepted on an isolated fixture

- A diff file opens only through the local bounded preview route. The reader
  rejects traversal, outside symlinks, special/binary/oversized files and
  replacement races; the UI discards a stale preview after changing file,
  environment, closing, or unmounting the panel.
- Full-history search uses text-only durable records, returns a safe bounded
  snippet, and opens a separate contiguous historical window. It does not mix
  a current live answer into an old fragment; returning to latest retains the
  current thread detail.
- Sidebar organization is durable and optimistic-CAS protected. Sections,
  moved projects/threads, pagination recovery, filters, collapse, and the
  project New Chat control were exercised without duplicating the default tree.
- The final fixture used a deterministic local provider, an isolated SQLite
  database and a disposable Git repository. No native app, Chrome, BB tunnel,
  user database, or remote inference was used for UI acceptance.

Root acceptance on the fixture verified: a sequence-1 search hit outside the
latest transcript tail, isolated old-window focus and return to latest; a
changed `demo.txt` preview; moving/filtering/reloading a sidebar placement;
and the restored placed-project collapse and New Chat control.

## Evidence and limits

- Focused worker evidence: core 192/192 and web 372/372 tests, plus package
  typechecks. This acceptance pass independently repeated core and web
  typechecks, source hygiene, and `git diff --check` successfully.
- The source UI was bundled only into an isolated fixture root under `/tmp`.
  That is not a normal web deployment. Normal provider/core build and live
  daemon restart are owned by the main agent and are not asserted here.
- Terminal support is explicitly excluded by the user. No `node-pty` or
  terminal-engine dependency remains from this work.
- The test fixture was stopped after acceptance; its temporary data was kept
  for the main agent's inspection.

## Upgrade-safety proof

Before any live restart, a read-only SQLite backup of the live FF database was
made into a mode-0700 temporary directory. Only the copied
`__ff_daemon_lock` row was removed, then `Store` opened and closed that copy
without `RunManager`, provider, or workspace operations. Counts were unchanged
before/during/after: 3 projects, 7 environments, 16 threads, 42 messages,
2 queued turns, 0 pending turns, and 3 worktree intents. `PRAGMA quick_check`
returned `ok`.

The main agent created the live-upgrade recovery backup at
`~/.ff/upgrade-backup-H0dz7g`. It contains user data and must not be
shared or deleted without explicit direction.

## Live update verified by the main agent

The provider packages, core and web were built without running the root clean
command. The exact old FF listener (PID 46905, repository cwd, port 45991) was
checked again immediately before a single SIGTERM: zero running/waiting agents,
pending turns, pending queue rows, or active queue-edit leases. It exited cleanly.
The updated standalone core started on the same loopback address with the same
`~/.ff` configuration and database; the observed listener is PID 91564.

After restart, the UI, navigation API and history-search API returned HTTP 200.
Counts remained 3 projects, 7 environments, 16 threads, 42 messages, 2 queue rows,
0 pending turns and 3 worktree intents; SQLite quick_check returned ok. The same
15 idle / 1 error thread states were retained. Provider discovery reported GLM
healthy with 7 models and Grok healthy with 2 models. No paid/live generation was
submitted as part of this update. BB and Chrome were not controlled or restarted.

The current product URL is `http://127.0.0.1:45991`. These are checked workflow
and deployment results, not proof of pixel-identical private Codex desktop UI.
