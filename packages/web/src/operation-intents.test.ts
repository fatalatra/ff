import assert from "node:assert/strict";
import test from "node:test";
import { canonicalOperationIntent, OperationIntentRecoveryError, OperationIntentRegistry } from "./operation-intents.js";

class MemoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

class ToggleStorage extends MemoryStorage {
  rejectWrites = false;
  override setItem(key: string, value: string): void {
    if (this.rejectWrites) throw new DOMException("full", "QuotaExceededError");
    super.setItem(key, value);
  }
}

const input = (kind: "send" | "send_now" | "queue" | "fork", overrides: Record<string, unknown> = {}) => ({
  kind,
  projectId: "proj_a",
  threadId: "thr_a",
  text: kind === "fork" ? undefined : "проверь auth",
  files: kind === "fork" ? undefined : ["/repo/a.ts"],
  ...overrides,
}) as Parameters<OperationIntentRegistry["claim"]>[0];

test("send, immediate, queue and fork identities survive a registry recreation without storing editor content", async () => {
  const storage = new MemoryStorage();
  let sequence = 0;
  const first = new OperationIntentRegistry({ storage, createId: () => `request-${++sequence}`, now: () => 1_000 });
  const leases = await Promise.all([first.claim(input("send")), first.claim(input("send_now")), first.claim(input("queue")), first.claim(input("fork"))]);

  const raw = [...storage.values.values()][0] ?? "";
  assert.ok(raw);
  assert.doesNotMatch(raw, /проверь auth|\/repo\/a\.ts/u);

  const reopened = new OperationIntentRegistry({ storage, createId: () => "unexpected-new-id", now: () => 1_001 });
  assert.deepEqual(await Promise.all([
    reopened.claim(input("send")),
    reopened.claim(input("send_now")),
    reopened.claim(input("queue")),
    reopened.claim(input("fork")),
  ]), leases);
});

test("semantic changes and operation kinds never reuse an id", async () => {
  let sequence = 0;
  const registry = new OperationIntentRegistry({ createId: () => `id-${++sequence}`, digest: async (value) => {
    const bytes = new TextEncoder().encode(value);
    return [...bytes].reduce((hash, byte) => (hash * 33 + byte) >>> 0, 5381).toString(16).padStart(64, "0");
  } });
  const leases = await Promise.all([
    registry.claim(input("send")),
    registry.claim(input("send_now")),
    registry.claim(input("queue")),
    registry.claim(input("fork")),
    registry.claim(input("send", { threadId: "thr_b" })),
    registry.claim(input("send", { text: "другой текст" })),
    registry.claim(input("send", { files: ["/repo/b.ts"] })),
  ]);
  assert.equal(new Set(leases.map((lease) => lease.clientRequestId)).size, leases.length);
  assert.notEqual(canonicalOperationIntent(input("send")), canonicalOperationIntent(input("queue")));
  assert.notEqual(canonicalOperationIntent(input("send")), canonicalOperationIntent(input("send_now")));
});

test("submitted immediate delivery survives reload and rejects changed payloads", async () => {
  const storage = new MemoryStorage();
  const registry = new OperationIntentRegistry({ storage, createId: () => "immediate-id" });
  registry.markSubmitted(await registry.claim(input("send_now")));
  const reopened = new OperationIntentRegistry({ storage, createId: () => "must-not-replace" });
  assert.equal(reopened.hasSubmittedIntent("thr_a", "send_now"), true);
  assert.equal(reopened.hasSubmittedIntent("thr_a", "send"), false);
  assert.equal((await reopened.claim(input("send_now"))).clientRequestId, "immediate-id");
  await assert.rejects(reopened.claim(input("send_now", { text: "changed instruction" })), OperationIntentRecoveryError);
  await assert.rejects(reopened.claim(input("send_now", { files: ["/other-file"] })), OperationIntentRecoveryError);
});

test("an ambiguous submitted request permits only the identical body and attachment list", async () => {
  const storage = new MemoryStorage();
  const registry = new OperationIntentRegistry({ storage, createId: () => "stable-id" });
  const submitted = registry.markSubmitted(await registry.claim(input("send")));
  assert.equal(submitted.durable, true);
  assert.equal((await registry.claim(input("send"))).clientRequestId, submitted.clientRequestId);

  await assert.rejects(
    registry.claim(input("send", { files: ["/repo/replaced.ts"] })),
    OperationIntentRecoveryError,
  );
  await assert.rejects(
    registry.claim(input("send", { text: "изменённый текст" })),
    OperationIntentRecoveryError,
  );
});

test("submitted uncertainty is neither expired nor evicted to admit a new operation", async () => {
  const storage = new MemoryStorage();
  let now = 1_000;
  const registry = new OperationIntentRegistry({
    storage,
    maxEntries: 1,
    ttlMs: 10,
    now: () => now,
    createId: () => "stable-id",
  });
  const submitted = registry.markSubmitted(await registry.claim(input("send")));
  now = 50_000;
  assert.equal((await registry.claim(input("send"))).clientRequestId, submitted.clientRequestId);
  await assert.rejects(
    registry.claim(input("queue", { threadId: "thr_other" })),
    OperationIntentRecoveryError,
  );
});

test("a write failure during an ambiguous retry keeps the submitted body locked", async () => {
  const storage = new ToggleStorage();
  const registry = new OperationIntentRegistry({ storage, createId: () => "stable-id" });
  const original = registry.markSubmitted(await registry.claim(input("send")));
  assert.equal(original.durable, true);

  storage.rejectWrites = true;
  const retry = await registry.claim(input("send"));
  assert.equal(retry.durable, false);
  assert.equal(registry.markSubmitted(retry).durable, false);
  assert.equal(registry.hasSubmittedIntent("thr_a", "send"), true);
  await assert.rejects(
    registry.claim(input("send", { files: ["/repo/not-the-original.ts"] })),
    OperationIntentRecoveryError,
  );
});

test("a duplicate preflight cannot discard the same intent after transport was marked submitted", async () => {
  const registry = new OperationIntentRegistry({ storage: new MemoryStorage(), createId: () => "shared-id" });
  const first = await registry.claim(input("send"));
  const duplicate = await registry.claim(input("send"));
  registry.markSubmitted(first);

  assert.equal(registry.discardPrepared(duplicate), false);
  assert.equal(registry.hasSubmittedIntent("thr_a", "send"), true);
  assert.equal((await registry.claim(input("send"))).clientRequestId, "shared-id");
});

test("storage is entry/size bounded and project or thread deletion removes retry identities", async () => {
  const storage = new MemoryStorage();
  let sequence = 0;
  const registry = new OperationIntentRegistry({ storage, maxEntries: 3, maxStorageChars: 900, createId: () => `id-${++sequence}`, now: () => 2_000 });
  await registry.claim(input("send", { threadId: "one" }));
  const projectLease = await registry.claim(input("send", { threadId: "two" }));
  await registry.claim(input("queue", { projectId: "proj_b", threadId: "three" }));
  await registry.claim(input("fork", { projectId: "proj_b", threadId: "four" }));
  assert.ok(([...storage.values.values()][0]?.length ?? 0) <= 900);

  registry.forgetProject("proj_a");
  const reopened = new OperationIntentRegistry({ storage, createId: () => "after-project-delete", now: () => 2_001 });
  assert.notEqual((await reopened.claim(input("send", { threadId: "two" }))).clientRequestId, projectLease.clientRequestId);

  const threadLease = await reopened.claim(input("queue", { projectId: "proj_b", threadId: "three" }));
  reopened.forgetThread("three");
  assert.notEqual((await reopened.claim(input("queue", { projectId: "proj_b", threadId: "three" }))).clientRequestId, threadLease.clientRequestId);
});

test("oversized or corrupt storage is discarded before JSON parsing", async () => {
  const storage = new MemoryStorage();
  storage.setItem("ff.operation-intents.v1", "{".repeat(2_000));
  const registry = new OperationIntentRegistry({ storage, maxStorageChars: 512, createId: () => "fresh" });
  assert.equal((await registry.claim(input("fork"))).clientRequestId, "fresh");
});

test("restoring with a lower entry cap retains the newest retry identities", async () => {
  const storage = new MemoryStorage();
  let sequence = 0;
  let now = 1_000;
  const original = new OperationIntentRegistry({
    storage,
    maxEntries: 4,
    createId: () => `request-${++sequence}`,
    now: () => now++,
  });
  const oldest = await original.claim(input("send", { threadId: "oldest" }));
  await original.claim(input("send", { threadId: "second" }));
  const newest = await original.claim(input("send", { threadId: "newest" }));

  const restored = new OperationIntentRegistry({
    storage,
    maxEntries: 2,
    createId: () => `request-${++sequence}`,
    now: () => now++,
  });
  assert.equal((await restored.claim(input("send", { threadId: "newest" }))).clientRequestId, newest.clientRequestId);
  assert.notEqual((await restored.claim(input("send", { threadId: "oldest" }))).clientRequestId, oldest.clientRequestId);
});
