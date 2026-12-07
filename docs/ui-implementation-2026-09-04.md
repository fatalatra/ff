# UI implementation — 2026-09-04

Initial delivery was source changes only, as explicitly requested. The user then
authorized a short verification without a browser; the results below supersede
the initial unverified status. Chrome was not touched; no services, ports,
tunnels, credentials, or database records were changed manually.

## Authorized short verification

- Web production build: PASS (Vite, 1714 modules).
- Web TypeScript check: PASS. A literal-inferred numeric test parameter was
  corrected with an explicit number annotation before the final successful check.
- Targeted UI/state regressions: 115 PASS, 0 FAIL, 0 SKIP across 13 test files.
  Includes 15 new regressions: suggestions 4, pins cleanup 6, peek freshness 5.
- `git diff --check`: PASS.
- Two independent agents reviewed new components outside their own previous
  implementation scope. They found three P2 issues; all three were corrected:
  1. Welcome suggestions now append without replacing existing draft text; an
     addition that exceeds the send limit is rejected whole. Suggestions cannot
     alter a draft frozen for an unresolved send intent.
  2. Confirmed deletion clears only matching pinned IDs, including lazy/off-page
     pins, and confirmed project deletion clears its exact key. Same-tab
     subscription synchronizes navigation; persistence failures remain visible.
  3. Peek header/actions/polling use the freshest applicable lifecycle record,
     guarding identity and prop changes during REST requests at tied timestamps.

The build has a non-fatal >500 kB JavaScript chunk warning (515.02 kB minified,
154.51 kB gzip). Code splitting remains future optimization; the warning threshold
was not increased or suppressed. No GUI, browser interaction, live provider calls,
core/full-repository suite or end-to-end release gate was run. This is a scoped
source/build/regression result, not visual or production-readiness approval.

## Implemented

- Compact workspace navigation with locally persisted, project-scoped pinned
  chats. Pins can open older chat IDs outside the loaded page; only loaded thread
  records provide current status. Saved pin metadata is not a live status source.
  Pin storage failures are surfaced; cross-tab storage updates are handled.
- Collapsed-by-default team tray and inline child conversation preview: real
  recent messages and active-answer snapshots via the existing read API. Loading,
  empty, failed, refresh and offline snapshot states are represented. Open/write
  navigate to the existing chat/composer; they do not implement live steering.
- New conversation welcome surface with role-specific suggestions. Suggestions
  fill the composer, never send. Chief copy distinguishes native GLM orchestration
  from Grok's manual delegation flow. Archived conversations offer no prompts.
- Expanded writing room for the main draft, using the existing draft and dispatch
  path. It supports multiline editing, attachments summary, code-point count and
  Command/Ctrl+Enter. Closing returns to the same draft.
- Expanded queue editing using the existing lease, CAS and recovery machinery.
  Expanding/collapsing does not create a new draft or release an editing lease.
  Saving still uses the existing queue update function.
- Softer shared controls, menus and dialogs; model labels use the selected UI
  font. Shared warm colors and both themes remain. Layout gives more space to the
  transcript, removes duplicate effort/access text beneath the composer, bounds
  dock growth, and adds a narrow-composer layout.
- Removed two now-unused old welcome-copy helpers after replacing that surface.

## Boundaries

This is the first UI-focused implementation wave, not completion of the whole
product gap analysis. Provider parity/steering, semantic task memory, vision,
precise turn snapshots, Git delivery controls, full-history search, split chats,
and plan events remain separate work. New UI implementation is not evidence of
runtime or visual correctness. No production readiness claim is made.

Any broader review or visual validation must follow the user's next direction.
Do not launch Chrome.
