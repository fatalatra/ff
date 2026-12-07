import assert from "node:assert/strict";
import test from "node:test";
import { API_LIMITS } from "@ff/shared";
import { createSafeStorage, type StorageLike } from "./safe-storage.js";
import {
  MAX_STORED_COMPOSER_CHARS,
  draftStorageKey,
  loadStoredComposerDraft,
  normalizeStoredDraft,
  persistStoredComposerDraft,
  removeStoredDrafts,
  removeStoredProjectDrafts,
} from "./draft-storage.js";

class MemoryStorage implements StorageLike {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

test("draft storage restores, overwrites, and removes thread-scoped drafts", () => {
  const backing = new MemoryStorage();
  const storage = createSafeStorage(() => backing);

  assert.equal(persistStoredComposerDraft(storage, "thr_one", { text: "незаконченный запрос", files: [] }), true);
  assert.deepEqual(JSON.parse(backing.getItem(draftStorageKey("thr_one")) ?? ""), {
    version: 2,
    text: "незаконченный запрос",
    files: [],
  });
  assert.equal(loadStoredComposerDraft(storage, "thr_one").text, "незаконченный запрос");
  assert.equal(loadStoredComposerDraft(storage, "thr_other").text, "");
  assert.equal(removeStoredDrafts(storage, ["thr_one"]), true);
  assert.equal(loadStoredComposerDraft(storage, "thr_one").text, "");
});

test("a combined text and attachment draft survives a full adapter remount", () => {
  const browserStorage = new MemoryStorage();
  const firstMount = createSafeStorage(() => browserStorage);
  const snapshot = {
    text: "проверь изменения 🚀",
    files: ["/repo/src/один.ts", "/repo/src/two.ts"],
  };

  assert.equal(persistStoredComposerDraft(firstMount, "thr_reload", snapshot, "proj_reload"), true);

  const secondMount = createSafeStorage(() => browserStorage);
  assert.deepEqual(loadStoredComposerDraft(secondMount, "thr_reload"), {
    ...snapshot,
    durable: true,
    corrupted: false,
  });
});

test("stored drafts retain one invalid Unicode code point for visible validation", () => {
  const oversized = "🚀".repeat(API_LIMITS.messageChars + 20);
  const normalized = normalizeStoredDraft(oversized);
  assert.equal(Array.from(normalized).length, API_LIMITS.messageChars + 1);
  assert.equal(normalized.endsWith("🚀"), true);
});

test("composer records reject unbounded attachment payloads and discard corrupt records before parsing deeply", () => {
  const storage = new MemoryStorage();
  assert.equal(persistStoredComposerDraft(storage, "thr_many", {
    text: "x",
    files: Array.from({ length: API_LIMITS.attachmentCount + 1 }, (_, index) => `/repo/${index}.ts`),
  }, "proj_a"), false);
  assert.equal(storage.getItem(draftStorageKey("thr_many")), null);

  storage.setItem(draftStorageKey("thr_corrupt"), "{".repeat(MAX_STORED_COMPOSER_CHARS + 1));
  assert.deepEqual(loadStoredComposerDraft(storage, "thr_corrupt"), {
    text: "",
    files: [],
    durable: true,
    corrupted: true,
  });
  assert.equal(storage.getItem(draftStorageKey("thr_corrupt")), null);
});

test("project cleanup includes indexed drafts for threads not materialized in the UI", () => {
  const storage = new MemoryStorage();
  assert.equal(persistStoredComposerDraft(storage, "thread-a", { text: "one", files: ["/a.ts"] }, "project-a"), true);
  assert.equal(persistStoredComposerDraft(storage, "thread-b-unloaded", { text: "two", files: ["/b.ts"] }, "project-a"), true);
  assert.equal(persistStoredComposerDraft(storage, "thread-other", { text: "keep", files: ["/keep.ts"] }, "project-b"), true);

  const removed = removeStoredProjectDrafts(storage, "project-a");
  assert.deepEqual(new Set(removed.threadIds), new Set(["thread-a", "thread-b-unloaded"]));
  assert.equal(removed.durable, true);
  assert.equal(loadStoredComposerDraft(storage, "thread-a").text, "");
  assert.equal(loadStoredComposerDraft(storage, "thread-b-unloaded").text, "");
  assert.deepEqual(loadStoredComposerDraft(storage, "thread-other").files, ["/keep.ts"]);

  assert.equal(removeStoredDrafts(storage, ["thread-other"]), true);
});

test("storage quota failures are reported instead of claiming reload durability", () => {
  const safe = createSafeStorage(() => ({
    getItem: () => null,
    setItem: () => { throw new DOMException("full", "QuotaExceededError"); },
    removeItem: () => undefined,
  }));
  assert.equal(persistStoredComposerDraft(safe, "thr_blocked", {
    text: "do not send without recovery",
    files: ["/repo/private.ts"],
  }, "proj_a"), false);
});

test("an index write failure rolls the composer record back to its last durable snapshot", () => {
  const backing = new MemoryStorage();
  assert.equal(persistStoredComposerDraft(backing, "thr_a", {
    text: "old body",
    files: ["/repo/old.ts"],
  }, "proj_a"), true);
  const failingIndex: StorageLike = {
    getItem: (key) => backing.getItem(key),
    setItem: (key, value) => {
      if (key === "ff.draft-index.v2") throw new DOMException("full", "QuotaExceededError");
      backing.setItem(key, value);
    },
    removeItem: (key) => backing.removeItem(key),
  };

  assert.equal(persistStoredComposerDraft(failingIndex, "thr_a", {
    text: "new body",
    files: ["/repo/new.ts"],
  }, "proj_a"), false);
  assert.deepEqual(loadStoredComposerDraft(backing, "thr_a"), {
    text: "old body",
    files: ["/repo/old.ts"],
    durable: true,
    corrupted: false,
  });
});
