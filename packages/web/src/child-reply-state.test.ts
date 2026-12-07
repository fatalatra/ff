import assert from "node:assert/strict";
import test from "node:test";
import { captureChildReplySubmission, childReplyRecoveryText, childReplyStorageKey, hasPendingChildReply, loadChildReply, persistChildReply, prepareChildReply, removeChildReply, settleChildReply, subscribeChildReplyChanges, withChildReplyLock } from "./child-reply-state.js";
import type { ChildReplyLock, ChildReplyRecord } from "./child-reply-state.js";
import type { StorageLike } from "./safe-storage.js";

class Storage implements StorageLike {
  values = new Map<string, string>();
  failWrite = false;
  failRemove = false;
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { if (this.failWrite) throw new Error("quota"); this.values.set(key, value); }
  removeItem(key: string): void { if (this.failRemove) throw new Error("denied"); this.values.delete(key); }
}

function serialLocks(): ChildReplyLock {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(name: string, action: () => T | Promise<T>): Promise<T> => {
    const result = (tails.get(name) ?? Promise.resolve()).catch(() => undefined).then(action);
    tails.set(name, result);
    return result;
  };
}

function draft(storage: Storage, text = "Original reply", projectId = "project", threadId = "child"): ChildReplyRecord {
  const empty = loadChildReply(storage, projectId, threadId).record;
  const record = { ...empty, draft: text };
  assert.equal(persistChildReply(storage, record, empty), true);
  return record;
}

test("concurrent locked first submissions cannot create two request identities", async () => {
  const storage = new Storage();
  const expected = draft(storage);
  const locks = serialLocks();
  let ids = 0;
  const submit = () => withChildReplyLock("project", "child", () =>
    prepareChildReply(storage, expected, expected.draft, "queue", () => `request-${++ids}`), locks);
  const results = await Promise.allSettled([submit(), submit()]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.equal(ids, 1);
  assert.equal(loadChildReply(storage, "project", "child").record.intent?.clientMessageId, "request-1");
});

test("restored pending intent preserves the exact ID, text and endpoint on retry", () => {
  const storage = new Storage();
  const expected = draft(storage, "  Original reply  ");
  const first = prepareChildReply(storage, expected, expected.draft, "queue", () => "original-id");
  assert.equal(first.retry, false);
  const restored = loadChildReply(storage, "project", "child");
  const replay = prepareChildReply(storage, restored.record, "must not replace", "send", () => { throw new Error("must reuse"); });
  assert.equal(replay.retry, true);
  assert.deepEqual(replay.snapshot.record.intent, { ...first.snapshot.record.intent, attemptGeneration: 2 });
});

test("immediate reply survives reload without changing into normal send or queue", () => {
  const storage = new Storage();
  const expected = draft(storage);
  const first = prepareChildReply(storage, expected, expected.draft, "send_now", () => "now-id");
  const restored = loadChildReply(storage, "project", "child");
  assert.equal(restored.corrupted, false);
  const replay = prepareChildReply(storage, restored.record, "changed", "queue", () => { throw new Error("must reuse id"); });
  assert.equal(replay.retry, true);
  assert.equal(replay.snapshot.record.intent?.delivery, "send_now");
  assert.equal(replay.snapshot.record.intent?.clientMessageId, "now-id");
  assert.throws(() => settleChildReply(storage, "project", "child", first.snapshot.record.intent!, { delivery: "queued" }), /не соответствует/u);
  const settled = settleChildReply(storage, "project", "child", replay.snapshot.record.intent!, { delivery: "sent" });
  assert.equal(settled.record.intent, undefined);
  assert.equal(settled.record.draft, "");
});

test("waiting admission never submits a different tab's replacement draft", async () => {
  const storage = new Storage();
  let visible = draft(storage, "Confirmed in tab A");
  const submitted = captureChildReplySubmission(visible, visible, "send");
  const locks = serialLocks();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const otherTab = withChildReplyLock("project", "child", async () => {
    await gate;
    visible = draft(storage, "New text from tab B");
  }, locks);
  let ids = 0;
  let dispatched = 0;
  const waiting = withChildReplyLock("project", "child", () =>
    prepareChildReply(storage, submitted.expected, submitted.draft, submitted.delivery, () => `id-${++ids}`), locks)
    .then(() => { dispatched++; });
  release();
  await otherTab;
  await assert.rejects(waiting, /другом окне/u);
  assert.equal(submitted.draft, "Confirmed in tab A");
  assert.equal(visible.draft, "New text from tab B");
  assert.equal(ids, 0);
  assert.equal(dispatched, 0);
  assert.deepEqual(loadChildReply(storage, "project", "child").record, visible);
});

test("an immediately submitted unsaved edit is persisted with its identity in one admission", async () => {
  const storage = new Storage();
  const durable = draft(storage, "Previously saved");
  const visible = { ...durable, draft: "Just typed before clicking send" };
  const submitted = captureChildReplySubmission(visible, durable, "send");
  const prepared = await withChildReplyLock("project", "child", () =>
    prepareChildReply(storage, submitted.expected, submitted.draft, submitted.delivery, () => "fresh-id"), serialLocks());
  assert.equal(prepared.retry, false);
  assert.equal(prepared.snapshot.record.intent?.text, visible.draft);
  assert.equal(prepared.snapshot.record.draft, visible.draft);
  assert.equal(loadChildReply(storage, "project", "child").record.intent?.clientMessageId, "fresh-id");
});

test("waiting retry cannot become a fresh request after another tab settles and edits", async () => {
  const storage = new Storage();
  let visible = draft(storage);
  visible = prepareChildReply(storage, visible, visible.draft, "queue", () => "original-id").snapshot.record;
  const submitted = captureChildReplySubmission(visible, visible, "queue");
  const locks = serialLocks();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const otherTab = withChildReplyLock("project", "child", async () => {
    await gate;
    settleChildReply(storage, "project", "child", visible.intent!, { delivery: "queued" });
    visible.intent!.text = "Must not mutate captured identity";
    visible = draft(storage, "A different task");
  }, locks);
  let ids = 0;
  let dispatched = 0;
  const waiting = withChildReplyLock("project", "child", () =>
    prepareChildReply(storage, submitted.expected, submitted.draft, submitted.delivery, () => `new-${++ids}`), locks)
    .then(() => { dispatched++; });
  release();
  await otherTab;
  await assert.rejects(waiting, /другом окне/u);
  assert.equal(submitted.expected.intent?.text, "Original reply");
  assert.equal(submitted.expected.intent?.clientMessageId, "original-id");
  assert.equal(ids, 0);
  assert.equal(dispatched, 0);
  assert.deepEqual(loadChildReply(storage, "project", "child").record, visible);
});

test("missing cross-window arbitration never creates an intent and preserves the draft", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  try {
    const storage = new Storage();
    const expected = draft(storage);
    await assert.rejects(withChildReplyLock("project", "child", () =>
      prepareChildReply(storage, expected, expected.draft, "send", () => "id")), /полный чат/u);
    assert.deepEqual(loadChildReply(storage, "project", "child").record, expected);
    assert.equal(hasPendingChildReply(storage, "project", "child"), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
});

test("storage lock is released before transport begins and unrelated keys are independent", async () => {
  const storage = new Storage();
  const expected = draft(storage);
  const locks = serialLocks();
  const prepared = await withChildReplyLock("project", "child", () => prepareChildReply(storage, expected, expected.draft, "send", () => "id"), locks);
  assert.ok(prepared.snapshot.record.intent);
  const observed = await withChildReplyLock("project", "child", () => loadChildReply(storage, "project", "child"), locks);
  assert.equal(observed.record.intent?.clientMessageId, "id");
  await withChildReplyLock("project", "other", () => draft(storage, "Other", "project", "other"), locks);
  assert.equal(loadChildReply(storage, "project", "child").record.intent?.clientMessageId, "id");
});

test("positive ack survives failed cleanup and a later rejection cannot resurrect its draft", () => {
  const storage = new Storage();
  const expected = draft(storage);
  const pending = prepareChildReply(storage, expected, expected.draft, "send", () => "id").snapshot.record.intent!;
  storage.failRemove = true;
  const acknowledged = settleChildReply(storage, "project", "child", pending, { delivery: "sent" });
  assert.equal(acknowledged.record.intent?.acknowledged, "sent");
  assert.equal(acknowledged.durable, false);
  assert.equal(loadChildReply(storage, "project", "child").record.intent?.acknowledged, "sent");
  storage.failRemove = false;
  const lateRejection = settleChildReply(storage, "project", "child", pending, "rejected");
  assert.equal(lateRejection.record.draft, "");
  assert.equal(lateRejection.record.intent, undefined);
  assert.equal(lateRejection.durable, true);
});

test("first-attempt rejection cannot clear an overlapping admitted retry", async () => {
  const storage = new Storage();
  const expected = draft(storage);
  const locks = serialLocks();
  const first = await withChildReplyLock("project", "child", () => prepareChildReply(storage, expected, expected.draft, "send", () => "shared-id"), locks);
  const replay = await withChildReplyLock("project", "child", () => prepareChildReply(storage, first.snapshot.record, expected.draft, "send", () => { throw new Error("must reuse"); }), locks);
  const rejected = await withChildReplyLock("project", "child", () => settleChildReply(storage, "project", "child", first.snapshot.record.intent!, "rejected"), locks);
  assert.deepEqual(rejected.record.intent, replay.snapshot.record.intent);
  assert.equal(rejected.record.intent?.rejected, undefined);
  assert.equal(hasPendingChildReply(storage, "project", "child"), true);
  const joinedNegative = settleChildReply(storage, "project", "child", replay.snapshot.record.intent!, "rejected");
  assert.equal(joinedNegative.record.intent?.rejected, undefined, "joining the first request promise must not reinterpret its 4xx as a definitive retry rejection");
  assert.throws(() => prepareChildReply(storage, expected, "new body", "send", () => "duplicate-id"), /другом окне/u);
  const accepted = settleChildReply(storage, "project", "child", replay.snapshot.record.intent!, { delivery: "sent" });
  assert.equal(accepted.record.intent, undefined);
  assert.equal(accepted.record.draft, "");
});

test("legacy pending records gain a durable generation before retrying", () => {
  const storage = new Storage();
  const expected = draft(storage);
  const original = prepareChildReply(storage, expected, expected.draft, "send", () => "id").snapshot.record;
  delete original.intent!.attemptGeneration;
  storage.setItem(childReplyStorageKey("project", "child"), JSON.stringify(original));
  const replay = prepareChildReply(storage, original, original.draft, "send", () => "unused");
  assert.equal(replay.snapshot.record.intent?.attemptGeneration, 2);
  const negative = settleChildReply(storage, "project", "child", original.intent!, "rejected");
  assert.equal(negative.record.intent?.attemptGeneration, 2);
  assert.equal(negative.record.intent?.rejected, undefined);
});

test("definitive rejection preserves the user's editable draft", () => {
  const storage = new Storage();
  const expected = draft(storage);
  const pending = prepareChildReply(storage, expected, expected.draft, "send", () => "id").snapshot.record.intent!;
  const rejected = settleChildReply(storage, "project", "child", pending, "rejected");
  assert.equal(rejected.record.draft, expected.draft);
  assert.equal(rejected.record.intent, undefined);
  assert.equal(hasPendingChildReply(storage, "project", "child"), false);
});

test("failed rejection persistence retains the original pending identity after reload", () => {
  const storage = new Storage();
  const expected = draft(storage);
  const pending = prepareChildReply(storage, expected, expected.draft, "send", () => "id").snapshot.record.intent!;
  storage.failWrite = true;
  const rejected = settleChildReply(storage, "project", "child", pending, "rejected");
  assert.equal(rejected.record.intent?.rejected, true);
  assert.equal(rejected.durable, false);
  assert.equal(loadChildReply(storage, "project", "child").record.intent?.clientMessageId, "id");
});

test("late completion never deletes a newer reply, including a forged same-ID different body", () => {
  for (const newId of ["new-id", "id"]) {
    const storage = new Storage();
    const expected = draft(storage);
    const pending = prepareChildReply(storage, expected, expected.draft, "send", () => "id").snapshot.record.intent!;
    const newer: ChildReplyRecord = { ...expected, draft: "New text", intent: { ...pending, clientMessageId: newId, text: "New text" } };
    storage.setItem(childReplyStorageKey("project", "child"), JSON.stringify(newer));
    const settled = settleChildReply(storage, "project", "child", pending, { delivery: "sent" });
    assert.deepEqual(settled.record, newer);
    assert.deepEqual(loadChildReply(storage, "project", "child").record, newer);
  }
});

test("wrong delivery acknowledgement cannot clear a queue intent", () => {
  const storage = new Storage();
  const expected = draft(storage);
  const pending = prepareChildReply(storage, expected, expected.draft, "queue", () => "id").snapshot.record.intent!;
  assert.throws(() => settleChildReply(storage, "project", "child", pending, { delivery: "sent" }), /не соответствует/u);
  assert.equal(loadChildReply(storage, "project", "child").record.intent?.clientMessageId, "id");
});

test("corrupt records remain blocked, copyable for recovery and never silently discarded", () => {
  const storage = new Storage();
  const raw = "{damaged possible accepted request";
  storage.setItem(childReplyStorageKey("project", "child"), raw);
  assert.equal(loadChildReply(storage, "project", "child").corrupted, true);
  assert.equal(hasPendingChildReply(storage, "project", "child"), true);
  assert.equal(childReplyRecoveryText(storage, "project", "child"), raw);
  assert.equal(storage.getItem(childReplyStorageKey("project", "child")), raw);
});

test("confirmed deletion notifies local subscribers and late settlement cannot recreate data", () => {
  const storage = new Storage();
  const expected = draft(storage);
  draft(storage, "Other", "another", "child");
  const pending = prepareChildReply(storage, expected, expected.draft, "send", () => "id").snapshot.record.intent!;
  const keys: Array<string | undefined> = [];
  const unsubscribe = subscribeChildReplyChanges((key) => keys.push(key));
  try { assert.equal(removeChildReply(storage, "project", "child"), true); }
  finally { unsubscribe(); }
  assert.deepEqual(keys, [childReplyStorageKey("project", "child")]);
  settleChildReply(storage, "project", "child", pending, { delivery: "sent" });
  assert.equal(storage.getItem(childReplyStorageKey("project", "child")), null);
  assert.equal(loadChildReply(storage, "another", "child").record.draft, "Other");
});

test("a failed draft write can be retried against the last durable snapshot", () => {
  const storage = new Storage();
  const expected = draft(storage);
  storage.failWrite = true;
  assert.equal(persistChildReply(storage, { ...expected, draft: "First edit" }, expected), false);
  storage.failWrite = false;
  assert.equal(persistChildReply(storage, { ...expected, draft: "Second edit" }, expected), true);
  assert.equal(loadChildReply(storage, "project", "child").record.draft, "Second edit");
});
