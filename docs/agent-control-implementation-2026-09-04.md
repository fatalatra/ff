# Agent control implementation — 2026-09-04

Status: implementation and regression verification after explicit user approval.
No GUI/browser automation, live-provider calls, deployment or service restarts.
Core integration tests use isolated temporary data and ephemeral loopback ports;
the user's running services and reserved ports are not touched.

## Delivered source changes

- Direct text reply inside a child-agent preview, with its own explicitly named
  quick-reply draft. It does not replace the main chat draft or its attachments.
- Idle delivery uses the existing send API; busy delivery uses the durable queue.
  Queue can also be explicitly selected when idle, including shared-workspace
  contention. A rejected send is not silently rerouted to another endpoint.
- The exact quick-reply ID, text and delivery method are persisted before POST.
  Uncertain outcomes retain that intent for replay. Only a confirmed first-attempt
  rejection unlocks editing. Queue replay already delivered is acknowledged only
  using Core's fingerprint-validated `queue_item_delivered` response.
- Main send/queue/settings are guarded while the same child's quick reply awaits
  confirmation. A recovery button reopens that child's preview. Unarchiving remains
  possible; changing models or access policy does not bypass the pending reply.
- Storage events synchronize pending state between views. Confirmed deletion
  clears exact known quick-reply keys. Unknown/corrupted records are not silently
  erased. Quick-reply persistence is separate from the main operation registry.
- Team progress reports loaded lifecycle counts, not a fabricated completion
  percentage. Idle is not labelled successful completion.
- Explicit result collection reads saved assistant text from up to 24 children,
  at most 3 concurrent GETs, and up to 36 recent messages per child. Collection
  stops scheduling at cancellation/unmount/deadline; late responses are ignored.
  Partial coverage, errors, missing text and truncation are visible.
- Collected text can be appended to the chief's durable existing draft, preserving
  attachments. This is not automatic sending, verification of child claims or a
  model-generated summary. Failure to persist or fit the draft leaves the report
  in the results panel.
- Explicit Stop no longer silently ignores a newer active preview because the
  sidebar's status is older. Post-mutation child refresh does not replace the
  selected parent's transcript.

## Same-turn steering boundary

Neither current FF adapter exposes a wired, durable same-turn steering contract.
The installed Grok ACP adapter rejects a second concurrent prompt; no separate
steer method was found in its installed protocol surface. Native GLM has an
implementation opportunity between complete tool batches and the next generation,
but adding it requires a durable, turn-associated hint ledger, terminal admission
closure, crash recovery and preserving the CLI's user/assistant pairing contract.

That protocol change was not implemented or disguised as Stop + Send. UI explains
that busy messages are delivered after the active run. True same-turn GLM steering
remains a separate implementation and validation task.

## Validation handoff

The initial web test run caught two source-contract assertions still referring
to the previous dispatch variable; these were updated while retaining assertions
for queue/retry behavior, file picking and the new external-reply blocker.

Confirmed problems fixed during independent review:

- Cross-tab quick replies now serialize storage admission with a short Web Lock.
  The lock is released before HTTP; a durable attempt generation prevents an
  earlier negative reply from clearing a newer admitted retry of the same ID.
- The final advocate found and reproduced an admission TOCTOU: storage events
  during lock waiting could substitute another tab's text or turn a retry into
  a fresh request. Submission now freezes the clicked body, identity, delivery
  and expected snapshot before waiting. Conflicts send nothing; queued editor
  writes are invalidated so a just-typed reply still persists atomically. Three
  added regressions cover these paths.
- Settlement compares exact ID, text and endpoint. A positive acknowledgement
  cannot be replaced by a late rejection; a late completion cannot erase a new
  reply or recreate deleted state.
- Retrying draft persistence uses the last durable snapshot, not the unsaved
  in-memory draft. Clipboard failures have a visible manual-copy fallback.
- A late child status GET cannot overwrite a fresher REST list, local mutation
  or live event, and cannot select/replace the parent's transcript.
- Quick-reply recovery works for an orphaned/partially loaded child even offline.
  Chief previews no longer advertise the child-only editor.
- Cancelling a result collection removes waiting admissions immediately; active
  HTTP calls retain their slots until completion/timeout. New batches cannot
  exceed the shared cap of three physical reads.
- Invalid history cursors stop locally. A history scan crossing a lifecycle or
  snapshot revision change is marked incomplete/potentially stale.
- Preparing a given collected report is one-shot after success. Failed preparation
  remains retryable; it never sends the draft itself.

Final regression results:

| Package | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Web | 262 | 0 | 0 |
| Core | 170 | 0 | 0 |
| Native GLM adapter | 59 | 0 | 8 |
| ACP adapter | 25 | 0 | 3 |
| CLI | 18 | 0 | 0 |
| Shared | 5 | 0 | 0 |
| Total | 539 | 0 | 11 |

The 11 skips explicitly report sandbox-denied local process inventory. These
tests are not PASS and were not bypassed with wider process access. Provider
tests use controlled fixtures; this is not proof of live Coding Plan/Grok access.

All six package typechecks and builds passed. Vite reports 1,723 transformed
modules, 556.69 kB main JS (166.36 kB gzip), and 154.43 kB CSS (25.67 kB gzip).
The main-JS-above-500-kB warning remains and has not been suppressed. Source
hygiene and `git diff --check` passed.

Commands used (no cleanup/restart scripts):

```sh
pnpm -r --filter './packages/*' --filter '!@ff/web' run build
pnpm -r --filter './packages/*' --filter '!@ff/web' run test
pnpm --filter @ff/web test
pnpm -r --filter './packages/*' run typecheck
pnpm --filter @ff/web build
pnpm check:hygiene
git diff --check
```

Local test/build logs: `/tmp/ff-agent-validation.LQJGxB/` (temporary artifacts).

Independent review: transport/root and TEAM received bounded GO after their
fixes; TEAM was also rerun independently (18 passing focused tests). The chief
footer inconsistency found in the root advocate pass was corrected and covered
by an SSR assertion. After the admission TOCTOU fix, the child reviewer returned
GO within source/state/SSR scope and independently reran 20 focused tests, all
passing. The final root rerun then passed all 262 web tests, all-package types
and the web build. No reviewer reported a remaining confirmed blocker in this
wave's examined paths; this is not a whole-product or real-browser safety claim.

Limitations: no visual/browser acceptance or release PASS; SSR does not exercise
real focus, scrolling or layout. Without browser Web Locks, quick-reply admission
is blocked explicitly and the full chat remains available. A corrupted pending
record is preserved for recovery, not silently cleared. Cleanup removes exact
known quick-reply keys; no index for off-page quick-reply-only drafts was added.
Same-turn steering remains unimplemented as described above.

The user rejected `ui-ux-pro-max` during this work; it is no longer applied.
The replacement product-specific direction and checked primary references are
recorded in [ui-direction-2026-09-04.md](./ui-direction-2026-09-04.md).
