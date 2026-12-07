# QA report — 2026-09-04

This report records an earlier release checkpoint. The current UI/queue wave
and its separate verification boundaries are documented in
[the stabilization report](ui-stabilization-2026-09-04.md). The browser results
below predate that wave and must not be treated as fresh visual coverage. It
separates automated evidence, live-provider evidence, browser evidence, and
known platform boundaries so a green unit suite is not mistaken for a complete
product review.

## Automated gate

Command: `pnpm verify`

- source-hygiene check: passed;
- production builds: passed for shared, GLM, ACP, web, core, and CLI;
- TypeScript checks: passed for every package;
- tests discovered: 405;
- passed in the ordinary sandboxed gate: 394;
- conditionally skipped because local process inventory/subprocess control was
  unavailable to that sandbox: 11;
- failed: 0.

Package totals from the gate:

| Package | Passed | Skipped | Failed |
| --- | ---: | ---: | ---: |
| shared | 3 | 0 | 0 |
| web | 129 | 0 | 0 |
| provider-glm | 59 | 8 | 0 |
| provider-acp | 25 | 3 | 0 |
| core | 160 | 0 | 0 |
| CLI | 18 | 0 | 0 |

The provider suites were also run with the host capabilities available:

- ACP: 28/28 passed;
- GLM: 66 passed, 1 platform-conditional inventory test skipped, 0 failed.

`git diff --check` and `pnpm check:hygiene` pass. The production page responds
with `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`,
and `X-Content-Type-Options: nosniff`.

## Live provider and orchestration smoke tests

These are persisted real threads, not mocked provider results:

| Scenario | Thread | Result |
| --- | --- | --- |
| GLM Coding Plan using the discovered OpenCode Z.AI credential | `thr_m1pfv4x0fsq317yz3m0w88c9` | `FF_FINAL_GLM_OK` |
| In-place GLM → Grok 4.5/high switch with history retained | `thr_m1p4qn8pxy7wt77qfw7410s8` | `FF_SWITCH_OK` |
| Grok Build ACP | `thr_m1pgkckmw15rrj91qkaq7yt0` | `FF_FINAL_GROK_OK` |
| GLM Chief spawning and waiting for a durable child | `thr_m1pgkb6cgx58z7kha4hmyenb` | `FF_FINAL_CHIEF_OK: FF_FINAL_CHILD_OK` |
| Spawned child | `thr_m1pgkq0a3ctwx88mggqm5bk9` | `FF_FINAL_CHILD_OK` |

At final verification both providers report healthy/configured and all four
threads are durable and idle. GLM readiness itself deliberately reports
credential discovery rather than performing a billable upstream probe; the live
turn above is the separate end-to-end proof.

## Browser matrix

The built UI was exercised through headless Chromium against the running local
application. There were no browser runtime/log errors and no horizontal
overflow. Header and composer remained visible at:

- 320×300 and 320×568;
- 375×667;
- 430×667;
- 768×900;
- 899×667 and the 900×667 navigation breakpoint;
- 1024×600;
- 1440×900.

Verified interactions include persisted Unicode draft reload; direct New Chat
without a Chief intermediary; GLM/Grok model selection; effort and permission
menus; light/dark theme and UI-font changes; New Team and durable Chief/child
navigation; project settings; command palette; mobile navigation; thread
actions; and the single destructive action contract. Evidence captures:

- `/tmp/ff-final-light-1440x900.png`;
- `/tmp/ff-final-dark-1440x900.png`;
- `/tmp/ff-final-model-menu-1440x900.png`;
- `/tmp/ff-final-effort-menu-1440x900.png`;
- `/tmp/ff-final-permission-menu-1440x900.png`;
- `/tmp/ff-final-new-chat-1440x900.png`;
- `/tmp/ff-final-new-team-1440x900.png`;
- `/tmp/ff-final-project-settings-1440x900.png`;
- `/tmp/ff-final-command-palette-1440x900.png`;
- `/tmp/ff-final-appearance-dark-mono-1440x900.png`;
- `/tmp/ff-final-chief-1440x900.png`;
- `/tmp/ff-final-child-1440x900.png`;
- `/tmp/ff-final-actions-1440x900.png`;
- `/tmp/ff-final-light-390x844.png`;
- `/tmp/ff-final-mobile-nav-390x844.png`.

## Adversarial review

The advocate first found five release blockers around child-spawn durability,
worktree crash recovery, attachment reloads, CLI replay semantics, and bounded
queue reads. They were fixed and covered by regressions. The independent judge
then found two worktree lifecycle races and two related admission/input issues:
orphaned blocked intents during project deletion, a compensation/owner TOCTOU,
mutation during project deletion, and blank creation idempotency keys. The
follow-up implementation added a durable compensation lease, Store-level owner
admission, project mutation reservations, unretired-intent deletion guards, and
strict key validation. The judge's second pass found no remaining reproducible
P0/P1/P2 issue in those paths and returned `RELEASE` after the 405-test gate.

## Known boundaries

- On Windows, cancellation and timeout use successful tree-wide `taskkill /T`
  and fail closed. Normal trusted CLI exit cannot prove absence of detached
  descendants without a native Job Object implementation.
- Node does not expose `openat`/`openat2`/`renameat2`. File tools revalidate
  canonical paths, descriptors, parents, roots, types, sizes, and identities;
  observable swaps fail closed, but the final ancestor-name lookup cannot be
  made one indivisible kernel operation from JavaScript.
- Recovery of a legacy pre-migration thread-creation row without its original
  fingerprint and prompt is intentionally rejected as unverifiable. Current
  creations persist thread, fingerprint, and bounded prompt atomically.
- Dependency vulnerability scanning was not used as release evidence because
  the registry-backed audit did not complete reliably in the available run.

## Port isolation

Only the clone's assigned loopback ports were used. Original BB and other
reserved services were neither terminated nor published.
