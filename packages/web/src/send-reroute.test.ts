import assert from "node:assert/strict";
import test from "node:test";
import { isQueueableSendConflict, sameComposerSnapshot } from "./send-reroute.js";

test("only definitive pre-acceptance busy conflicts may reroute a direct send", () => {
  for (const code of ["workspace_busy", "thread_active", "queue_pending"]) {
    assert.equal(isQueueableSendConflict({ status: 409, code }), true, code);
  }
  for (const candidate of [
    { status: 500, code: "workspace_busy" },
    { status: 409, code: "conflict" },
    { status: 409, code: "turn_recovery_pending" },
    { status: 409, code: "client_message_id_conflict" },
    { status: 409, code: "thread_reconfiguring" },
    { status: 409, code: "workspace_cleanup_failed" },
    { status: 409, code: "queue_item_starting" },
    { status: 409 },
    null,
  ]) {
    assert.equal(isQueueableSendConflict(candidate), false);
  }
});

test("automatic reroute requires the exact selected composer snapshot", () => {
  const submitted = {
    threadId: "thr_a",
    text: "run tests",
    files: ["src/a.ts", "src/b.ts"],
    draftRevision: 7,
    attachmentRevision: 3,
  };
  const current = {
    selectedThreadId: "thr_a",
    text: "  run tests  ",
    files: ["src/a.ts", "src/b.ts"],
    draftRevision: 7,
    attachmentRevision: 3,
  };
  assert.equal(sameComposerSnapshot(submitted, current), true);
  assert.equal(sameComposerSnapshot(submitted, { ...current, selectedThreadId: undefined }), false);
  assert.equal(sameComposerSnapshot(submitted, { ...current, selectedThreadId: "thr_b" }), false);
  assert.equal(sameComposerSnapshot(submitted, { ...current, text: "changed" }), false);
  assert.equal(sameComposerSnapshot(submitted, { ...current, files: [...current.files].reverse() }), false);
  assert.equal(sameComposerSnapshot(submitted, { ...current, files: [current.files[0]!] }), false);
  assert.equal(sameComposerSnapshot(submitted, { ...current, files: [...current.files, "src/c.ts"] }), false);
  assert.equal(sameComposerSnapshot(submitted, { ...current, files: ["src/replaced.ts", "src/b.ts"] }), false);
  assert.equal(sameComposerSnapshot(submitted, { ...current, draftRevision: 8 }), false);
  assert.equal(sameComposerSnapshot(submitted, { ...current, attachmentRevision: 4 }), false);
});
