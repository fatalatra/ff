import assert from "node:assert/strict";
import test from "node:test";
import {
  navigationPinsKey,
  readNavigationPins,
  removeNavigationPins,
  removeProjectNavigationPins,
  subscribeNavigationPins,
  writeNavigationPins,
} from "./navigation-pins.js";
import { createSafeStorage, type StorageLike } from "./safe-storage.js";

class MemoryStorage implements StorageLike {
  values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

test("confirmed deletion removes exact pins while preserving old unloaded chats and other projects", () => {
  const storage = new MemoryStorage();
  writeNavigationPins(storage, "project-a", [
    { id: "deleted", title: "Deleted" },
    { id: "old-unloaded", title: "Old" },
  ]);
  writeNavigationPins(storage, "project-b", [{ id: "other", title: "Other" }]);
  const other = storage.getItem(navigationPinsKey("project-b"));
  assert.equal(removeNavigationPins(storage, "project-a", ["deleted"]), true);
  assert.deepEqual(readNavigationPins(storage, "project-a"), [{ id: "old-unloaded", title: "Old" }]);
  assert.equal(storage.getItem(navigationPinsKey("project-b")), other);
  assert.equal(removeNavigationPins(storage, "project-a", ["deleted"]), true);
});

test("confirmed cleanup notifies same-tab subscribers and respects unsubscribe", () => {
  const storage = new MemoryStorage();
  writeNavigationPins(storage, "project-a", [{ id: "deleted", title: "Deleted" }]);
  const changes: Array<[string, boolean, number]> = [];
  const unsubscribe = subscribeNavigationPins((project, durable) => {
    changes.push([project, durable, readNavigationPins(storage, project).length]);
  });
  try {
    assert.equal(removeNavigationPins(storage, "project-a", ["deleted"]), true);
    assert.deepEqual(changes, [["project-a", true, 0]]);
  } finally { unsubscribe(); }
  removeProjectNavigationPins(storage, "project-a");
  assert.equal(changes.length, 1);
});

test("project cleanup removes its exact key including pins outside loaded pages", () => {
  const storage = new MemoryStorage();
  writeNavigationPins(storage, "project-a", [{ id: "old", title: "Old" }]);
  writeNavigationPins(storage, "project-b", [{ id: "other", title: "Other" }]);
  assert.equal(removeProjectNavigationPins(storage, "project-a"), true);
  assert.equal(storage.getItem(navigationPinsKey("project-a")), null);
  assert.deepEqual(readNavigationPins(storage, "project-b"), [{ id: "other", title: "Other" }]);
});

test("failed pin cleanup is visible but safe storage removes the dead shortcut for this session", () => {
  const backing = new MemoryStorage();
  writeNavigationPins(backing, "project-a", [{ id: "deleted", title: "Deleted" }]);
  const safe = createSafeStorage(() => ({
    getItem: (key) => backing.getItem(key),
    setItem: () => { throw new Error("quota"); },
    removeItem: (key) => backing.removeItem(key),
  }));
  const changes: boolean[] = [];
  const unsubscribe = subscribeNavigationPins((_project, durable) => { changes.push(durable); });
  try {
    assert.equal(removeNavigationPins(safe, "project-a", ["deleted"]), false);
    assert.deepEqual(readNavigationPins(safe, "project-a"), []);
    assert.equal(readNavigationPins(backing, "project-a").length, 1);
    assert.deepEqual(changes, [false]);
  } finally { unsubscribe(); }
});

test("failed project removal reports non-durability without touching adjacent keys", () => {
  const backing = new MemoryStorage();
  writeNavigationPins(backing, "project-a", [{ id: "a", title: "A" }]);
  writeNavigationPins(backing, "project-b", [{ id: "b", title: "B" }]);
  const safe = createSafeStorage(() => ({
    getItem: (key) => backing.getItem(key),
    setItem: (key, value) => backing.setItem(key, value),
    removeItem: () => { throw new Error("denied"); },
  }));
  assert.equal(removeProjectNavigationPins(safe, "project-a"), false);
  assert.equal(safe.getItem(navigationPinsKey("project-a")), null);
  assert.equal(readNavigationPins(backing, "project-b").length, 1);
});

test("thread cleanup preserves corrupt storage and reports failure", () => {
  const storage = new MemoryStorage();
  storage.setItem(navigationPinsKey("project-a"), "{corrupt");
  assert.equal(removeNavigationPins(storage, "project-a", ["deleted"]), false);
  assert.equal(storage.getItem(navigationPinsKey("project-a")), "{corrupt");
  assert.equal(removeProjectNavigationPins(storage, ""), false);
});
