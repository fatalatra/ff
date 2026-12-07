import assert from "node:assert/strict";
import test from "node:test";
import { createSafeStorage, type StorageLike } from "./safe-storage.js";

class MemoryStorage implements StorageLike {
  readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

test("available storage remains persistent across adapter instances", () => {
  const persistent = new MemoryStorage();
  const first = createSafeStorage(() => persistent);
  assert.equal(first.isPersistent(), true);
  first.setItem("selection", "project-1");
  assert.equal(persistent.getItem("selection"), "project-1");

  const second = createSafeStorage(() => persistent);
  assert.equal(second.getItem("selection"), "project-1");
  second.removeItem("selection");
  assert.equal(persistent.getItem("selection"), null);
});

test("a getItem failure degrades to a coherent in-memory store", () => {
  const storage: StorageLike = {
    getItem: () => { throw new DOMException("blocked", "SecurityError"); },
    setItem: () => { throw new Error("persistent storage must stay disabled"); },
    removeItem: () => { throw new Error("persistent storage must stay disabled"); },
  };
  const safe = createSafeStorage(() => storage);

  assert.equal(safe.getItem("selection"), null);
  assert.equal(safe.isPersistent(), false);
  assert.doesNotThrow(() => safe.setItem("selection", "thread-1"));
  assert.equal(safe.getItem("selection"), "thread-1");
});

test("a setItem quota failure retains the newer in-memory value", () => {
  let reads = 0;
  const storage: StorageLike = {
    getItem: () => { reads += 1; return "stale"; },
    setItem: () => { throw new DOMException("full", "QuotaExceededError"); },
    removeItem: () => undefined,
  };
  const safe = createSafeStorage(() => storage);

  assert.doesNotThrow(() => safe.setItem("selection", "new"));
  assert.equal(safe.isPersistent(), false);
  assert.equal(safe.getItem("selection"), "new");
  assert.equal(reads, 0, "failed persistence must not re-read a stale backing value");
});

test("a removeItem failure keeps the key removed in memory", () => {
  let stored = "thread-1";
  const storage: StorageLike = {
    getItem: () => stored,
    setItem: (_key, value) => { stored = value; },
    removeItem: () => { throw new DOMException("blocked", "SecurityError"); },
  };
  const safe = createSafeStorage(() => storage);

  assert.equal(safe.getItem("selection"), "thread-1");
  assert.doesNotThrow(() => safe.removeItem("selection"));
  assert.equal(safe.isPersistent(), false);
  assert.equal(safe.getItem("selection"), null);
  assert.equal(stored, "thread-1", "the backing value demonstrates why the memory tombstone matters");
});

test("a throwing localStorage accessor is contained before first render", () => {
  const safe = createSafeStorage(() => { throw new DOMException("denied", "SecurityError"); });
  assert.equal(safe.getItem("selection"), null);
  safe.setItem("selection", "project-2");
  assert.equal(safe.getItem("selection"), "project-2");
  safe.removeItem("selection");
  assert.equal(safe.getItem("selection"), null);
});
