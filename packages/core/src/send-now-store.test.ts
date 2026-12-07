import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { EMPTY_USAGE, newId, nowIso } from "@ff/shared";
import { Store } from "./store.js";

test("immediate admission receipt persists across Store reopening and is satisfied only by a durable message", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-send-now-store-"));
  const path = resolve(directory, "test.db");
  let store = new Store(path);
  try {
    const projectId = newId.project();
    const environmentId = newId.environment();
    const threadId = newId.thread();
    const createdAt = nowIso();
    store.createProject({ id: projectId, name: "test", path: directory, createdAt, updatedAt: createdAt });
    store.createEnvironment({ id: environmentId, projectId, kind: "checkout", path: directory, createdAt });
    store.createThread({ id: threadId, projectId, environmentId, mode: "chat", title: "test",
      providerId: "fake", model: "fake", permissionMode: "auto", reasoningEffort: "default",
      status: "idle", usage: { ...EMPTY_USAGE }, createdAt, updatedAt: createdAt });
    assert.equal(store.claimSendNowIntent(threadId, "now", "fingerprint"), true);
    assert.equal(store.claimSendNowIntent(threadId, "now", "different"), false);
    store.close();
    store = new Store(path);
    assert.equal(store.getSendNowIntent(threadId, "now"), "fingerprint");
    assert.deepEqual(store.listUnfinishedSendNowThreadIds(), [threadId]);
    store.createMessage({ id: newId.message(), threadId, role: "user", blocks: [{ type: "text", text: "hello" }],
      clientMessageId: "now", createdAt }, "fingerprint");
    assert.deepEqual(store.listUnfinishedSendNowThreadIds(), []);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
