import assert from "node:assert/strict";
import test from "node:test";
import { createSafeStorage, type StorageLike } from "./safe-storage.js";
import {
  loadStoredReviewState,
  MAX_STORED_REVIEW_CHARS,
  persistStoredReviewState,
  removeStoredProjectReviewStates,
  removeStoredReviewStates,
  reviewStorageKey,
  updateStoredReviewState,
} from "./review-storage.js";
import type { ReviewThreadState } from "./review-state.js";

class MemoryStorage implements StorageLike {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

const state: ReviewThreadState = {
  comments: [{
    scope: "unstaged",
    path: "src/a.ts",
    anchor: "addition:-:3:hunk:content",
    newLine: 3,
    source: "+const safe = true;",
    text: "Проверить ветку ошибки",
  }],
  commentTarget: {
    scope: "staged",
    path: "src/b.ts",
    anchor: "context:2:2:hunk:content",
    oldLine: 2,
    newLine: 2,
    source: " existing();",
  },
  commentDraft: "Незавершённое замечание",
};

test("review state survives a storage adapter remount with comments and editor intact", () => {
  const browserStorage = new MemoryStorage();
  const firstMount = createSafeStorage(() => browserStorage);
  assert.equal(persistStoredReviewState(firstMount, "thr_review", "proj_review", state), true);
  const secondMount = createSafeStorage(() => browserStorage);
  assert.deepEqual(loadStoredReviewState(secondMount, "thr_review"), {
    state,
    durable: true,
    corrupted: false,
  });
});

test("review storage rejects corrupt or oversized records before deep parsing", () => {
  const storage = new MemoryStorage();
  storage.setItem(reviewStorageKey("thr_bad"), "{".repeat(MAX_STORED_REVIEW_CHARS + 1));
  assert.deepEqual(loadStoredReviewState(storage, "thr_bad"), {
    state: { comments: [], commentDraft: "" },
    durable: true,
    corrupted: true,
  });
  assert.equal(loadStoredReviewState(storage, "thr_bad").corrupted, true,
    "repeated hydration cannot erase evidence of the invalid record");
});

test("review cleanup covers unloaded project threads and explicit thread deletion", () => {
  const storage = new MemoryStorage();
  assert.equal(persistStoredReviewState(storage, "thr_a", "proj_a", state), true);
  assert.equal(persistStoredReviewState(storage, "thr_unloaded", "proj_a", state), true);
  assert.equal(persistStoredReviewState(storage, "thr_keep", "proj_b", state), true);
  assert.equal(removeStoredProjectReviewStates(storage, "proj_a"), true);
  assert.equal(loadStoredReviewState(storage, "thr_a").state.comments.length, 0);
  assert.equal(loadStoredReviewState(storage, "thr_unloaded").state.comments.length, 0);
  assert.equal(loadStoredReviewState(storage, "thr_keep").state.comments.length, 1);
  assert.equal(removeStoredReviewStates(storage, ["thr_keep"]), true);
});

test("review persistence reports quota loss instead of claiming crash safety", () => {
  const storage = createSafeStorage(() => ({
    getItem: () => null,
    setItem: () => { throw new DOMException("full", "QuotaExceededError"); },
    removeItem: () => undefined,
  }));
  assert.equal(persistStoredReviewState(storage, "thr_review", "proj_review", state), false);
});

test("review hydration keeps corruption evidence with its thread until a durable save", () => {
  const storage = new MemoryStorage();
  storage.setItem(reviewStorageKey("thr_bad"), "{broken");
  const reviews = {
    thr_bad: loadStoredReviewState(storage, "thr_bad"),
    thr_good: loadStoredReviewState(storage, "thr_good"),
  };
  assert.equal(reviews.thr_bad.corrupted, true);
  assert.equal(reviews.thr_good.corrupted, false);
  reviews.thr_good = updateStoredReviewState(storage, "thr_good", "proj", reviews.thr_good, () => state);
  assert.equal(reviews.thr_bad.corrupted, true, "saving another thread cannot clear this warning");
  reviews.thr_bad = updateStoredReviewState(storage, "thr_bad", "proj", reviews.thr_bad, () => state);
  assert.equal(reviews.thr_bad.corrupted, false);
  assert.equal(reviews.thr_bad.durable, true);
});

test("failed review updates retain typed text and reject destructive state transitions", () => {
  const storage = new MemoryStorage();
  persistStoredReviewState(storage, "thr", "proj", state);
  const previous = loadStoredReviewState(storage, "thr");
  const failingStorage: StorageLike = {
    getItem: (key) => storage.getItem(key),
    setItem: () => { throw new Error("quota"); },
    removeItem: () => { throw new Error("quota"); },
  };
  const edited = updateStoredReviewState(failingStorage, "thr", "proj", previous,
    (current) => ({ ...current, commentDraft: "Newly typed text" }));
  assert.equal(edited.durable, false);
  assert.equal(edited.state.commentDraft, "Newly typed text");
  const cleared = updateStoredReviewState(failingStorage, "thr", "proj", edited,
    () => ({ comments: [], commentDraft: "" }));
  assert.equal(cleared.durable, false);
  assert.equal(cleared.state, edited.state);
  assert.deepEqual(loadStoredReviewState(storage, "thr").state, state, "durable version survives failed writes");
});
