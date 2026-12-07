import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { loadStoredComposerDraft, persistStoredComposerDraft } from "./draft-storage.js";
import { OperationIntentRecoveryError, OperationIntentRegistry } from "./operation-intents.js";
import { createSafeStorage, type StorageLike } from "./safe-storage.js";

class BrowserStorage implements StorageLike {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

const digest = async (value: string): Promise<string> => createHash("sha256").update(value).digest("hex");

function mount(localBacking: BrowserStorage, sessionBacking: BrowserStorage, createId: () => string) {
  const local = createSafeStorage(() => localBacking);
  const session = createSafeStorage(() => sessionBacking);
  return {
    local,
    intents: new OperationIntentRegistry({ storage: session, createId, digest, now: () => 10_000 }),
  };
}

test("send and queue reconstruct the identical body, files and id after a full remount", async () => {
  const localBacking = new BrowserStorage();
  const sessionBacking = new BrowserStorage();
  let sequence = 0;
  const first = mount(localBacking, sessionBacking, () => `request-${++sequence}`);
  const drafts = [
    { kind: "send" as const, projectId: "proj_a", threadId: "thr_send", text: "проверь auth", files: ["/repo/auth.ts", "/repo/auth.test.ts"] },
    { kind: "queue" as const, projectId: "proj_a", threadId: "thr_queue", text: "затем запусти тесты", files: ["/repo/package.json"] },
  ];
  const firstRequests = [];
  for (const draft of drafts) {
    assert.equal(persistStoredComposerDraft(first.local, draft.threadId, draft, draft.projectId), true);
    const lease = first.intents.markSubmitted(await first.intents.claim(draft));
    assert.equal(lease.durable, true);
    firstRequests.push({
      text: draft.text,
      files: draft.files,
      clientMessageId: lease.clientRequestId,
    });
  }

  const sessionPayload = [...sessionBacking.values.values()].join("\n");
  assert.doesNotMatch(sessionPayload, /проверь auth|auth\.ts|затем запусти/u);

  // A new safe-storage adapter and registry model a real page reload: no
  // in-memory React state or registry entry is reused.
  const reopened = mount(localBacking, sessionBacking, () => "unexpected-new-id");
  for (const [index, draft] of drafts.entries()) {
    const restored = loadStoredComposerDraft(reopened.local, draft.threadId);
    assert.deepEqual({ text: restored.text, files: restored.files }, {
      text: draft.text,
      files: draft.files,
    });
    const lease = await reopened.intents.claim({
      kind: draft.kind,
      projectId: draft.projectId,
      threadId: draft.threadId,
      text: restored.text.trim(),
      files: restored.files,
    });
    assert.deepEqual({
      text: restored.text.trim(),
      files: restored.files,
      clientMessageId: lease.clientRequestId,
    }, firstRequests[index]);
  }

  const submittedSend = drafts[0]!;
  await assert.rejects(
    reopened.intents.claim({ ...submittedSend, files: ["/repo/different.ts"] }),
    OperationIntentRecoveryError,
    "a submitted operation may not silently acquire a new id for another file list",
  );
});

test("an unavailable backing store cannot authorize a reload-sensitive submission", async () => {
  const failingLocal = createSafeStorage(() => ({
    getItem: () => null,
    setItem: () => { throw new DOMException("quota", "QuotaExceededError"); },
    removeItem: () => undefined,
  }));
  assert.equal(persistStoredComposerDraft(failingLocal, "thr_a", {
    text: "exact body",
    files: ["/repo/a.ts"],
  }, "proj_a"), false);

  const failingSession = createSafeStorage(() => ({
    getItem: () => null,
    setItem: () => { throw new DOMException("denied", "SecurityError"); },
    removeItem: () => undefined,
  }));
  const intents = new OperationIntentRegistry({ storage: failingSession, createId: () => "request-a", digest });
  const prepared = await intents.claim({
    kind: "send",
    projectId: "proj_a",
    threadId: "thr_a",
    text: "exact body",
    files: ["/repo/a.ts"],
  });
  assert.equal(prepared.durable, false);
  assert.equal(intents.markSubmitted(prepared).durable, false);
});
