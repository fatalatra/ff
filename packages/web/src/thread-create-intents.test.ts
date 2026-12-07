import assert from "node:assert/strict";
import test from "node:test";
import type { CreateThreadBody } from "@ff/shared";
import { ApiError } from "./api.js";
import {
  canonicalThreadCreateIntent,
  settleThreadCreateFailure,
  ThreadCreateIntentRegistry,
  withThreadCreateClientRequestId,
} from "./thread-create-intents.js";

class MemoryStorage {
  readonly values = new Map<string, string>();

  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

function input(overrides: Partial<CreateThreadBody> = {}): CreateThreadBody {
  return {
    projectId: "project-a",
    providerId: "glm",
    model: "glm-5.3",
    reasoningEffort: "high",
    permissionMode: "ask",
    mode: "chief",
    isolate: false,
    title: "Review auth",
    prompt: "Find the race",
    ...overrides,
  };
}

function registry(storage?: MemoryStorage): ThreadCreateIntentRegistry {
  let sequence = 0;
  return new ThreadCreateIntentRegistry({
    storage,
    createId: () => `request-${++sequence}`,
    now: () => 1_000,
    digest: async (canonical) => canonical,
  });
}

test("canonical create identity includes every semantic field and normalizes text", () => {
  const canonical = JSON.parse(canonicalThreadCreateIntent(input({
    parentId: "chief-a",
    mode: undefined,
    title: "  Re\u0301view auth  ",
    prompt: "  line one\r\nline two  ",
  }))) as Record<string, unknown>;

  assert.deepEqual(canonical, {
    version: 1,
    projectId: "project-a",
    environmentId: null,
    parentId: "chief-a",
    mode: "child",
    providerId: "glm",
    model: "glm-5.3",
    reasoningEffort: "high",
    permissionMode: "ask",
    isolate: false,
    title: "Réview auth",
    prompt: "line one\nline two",
  });
  assert.notEqual(
    canonicalThreadCreateIntent(input({ projectId: "a|b", parentId: "c", mode: undefined })),
    canonicalThreadCreateIntent(input({ projectId: "a", parentId: "b|c", mode: undefined })),
    "JSON fields must not have delimiter collisions",
  );
});

test("projectless create identity survives persisted-registry reload", async () => {
  const storage = new MemoryStorage();
  const first = registry(storage);
  const lease = await first.claim(input({ projectId: "", prompt: "Обычный разговор" }));
  const reopened = registry(storage);
  const replay = await reopened.claim(input({ projectId: "", prompt: "Обычный разговор" }));
  assert.equal(replay.clientRequestId, lease.clientRequestId);
});

test("ambiguous retries reuse one request id while semantic changes get new ids", async () => {
  const intents = registry();
  const first = await intents.claim(input());
  const transportRetry = await intents.claim(input());
  const normalizedRetry = await intents.claim(input({ title: "  Review auth  " }));
  assert.equal(transportRetry.clientRequestId, first.clientRequestId);
  assert.equal(normalizedRetry.clientRequestId, first.clientRequestId);

  const variants: CreateThreadBody[] = [
    input({ projectId: "project-b" }),
    input({ environmentId: "environment-b" }),
    input({ parentId: "chief-a", mode: undefined }),
    input({ mode: "chat" }),
    input({ providerId: "grok" }),
    input({ model: "grok-4.6" }),
    input({ reasoningEffort: "default" }),
    input({ permissionMode: "read_only" }),
    input({ isolate: true }),
    input({ title: "Review billing" }),
    input({ prompt: "Find every race" }),
  ];
  const changedIds = await Promise.all(variants.map(async (variant) => (await intents.claim(variant)).clientRequestId));
  assert.equal(new Set([first.clientRequestId, ...changedIds]).size, variants.length + 1);
});

test("checkout/worktree, project and parent intents cannot share an id", async () => {
  const intents = registry();
  const leases = await Promise.all([
    intents.claim(input({ isolate: false })),
    intents.claim(input({ isolate: true })),
    intents.claim(input({ environmentId: "saved-worktree", isolate: false })),
    intents.claim(input({ projectId: "project-b" })),
    intents.claim(input({ parentId: "chief-a", mode: undefined })),
    intents.claim(input({ parentId: "chief-b", mode: undefined })),
  ]);
  assert.equal(new Set(leases.map((lease) => lease.clientRequestId)).size, leases.length);
});

test("only confirmed success clears an intent; every failed response retains it", async () => {
  const intents = registry();
  const accepted = await intents.claim(input());
  intents.forget(accepted);
  assert.notEqual((await intents.claim(input())).clientRequestId, accepted.clientRequestId);

  const ambiguous = await intents.claim(input({ title: "Ambiguous" }));
  assert.equal(settleThreadCreateFailure(intents, ambiguous, new TypeError("Failed to fetch")), "retained");
  assert.equal((await intents.claim(input({ title: "Ambiguous" }))).clientRequestId, ambiguous.clientRequestId);
  assert.equal(settleThreadCreateFailure(intents, ambiguous, new DOMException("Timed out", "AbortError")), "retained");
  assert.equal((await intents.claim(input({ title: "Ambiguous" }))).clientRequestId, ambiguous.clientRequestId);
  assert.equal(settleThreadCreateFailure(intents, ambiguous, new ApiError("Unavailable", 503)), "retained");
  assert.equal((await intents.claim(input({ title: "Ambiguous" }))).clientRequestId, ambiguous.clientRequestId);

  assert.equal(settleThreadCreateFailure(intents, ambiguous, new ApiError("Already accepted", 409)), "retained");
  assert.equal((await intents.claim(input({ title: "Ambiguous" }))).clientRequestId, ambiguous.clientRequestId);

  const invalid = await intents.claim(input({ title: "Invalid" }));
  assert.equal(settleThreadCreateFailure(intents, invalid, new ApiError("Invalid", 422)), "retained");
  assert.equal((await intents.claim(input({ title: "Invalid" }))).clientRequestId, invalid.clientRequestId);
});

test("unavailable sessionStorage and WebCrypto degrade to an in-memory retry identity", async () => {
  const unavailableStorage = {
    getItem(): string | null { throw new Error("denied"); },
    setItem(): void { throw new Error("denied"); },
    removeItem(): void { throw new Error("denied"); },
  };
  let sequence = 0;
  const intents = new ThreadCreateIntentRegistry({
    storage: unavailableStorage,
    createId: () => `fallback-${++sequence}`,
    digest: async () => undefined,
  });
  const first = await intents.claim(input());
  const retry = await intents.claim(input());
  assert.equal(retry.clientRequestId, first.clientRequestId);
});

test("session recreation retains only bounded hashed identities", async () => {
  const storage = new MemoryStorage();
  let firstSequence = 0;
  const firstRegistry = new ThreadCreateIntentRegistry({
    storage,
    maxEntries: 2,
    createId: () => `persisted-${++firstSequence}`,
    now: () => 2_000,
  });
  await firstRegistry.claim(input({ title: "one" }));
  const retained = await firstRegistry.claim(input({ title: "two" }));
  await firstRegistry.claim(input({ title: "three" }));

  const persisted = JSON.parse([...storage.values.values()][0] ?? "{}") as { intents?: { fingerprint: string }[] };
  assert.equal(persisted.intents?.length, 2);
  assert.ok(persisted.intents?.every((entry) => entry.fingerprint.startsWith("sha256:")));
  assert.ok(![...storage.values.values()][0]?.includes("Find the race"), "raw prompts must not be persisted");

  const reopened = new ThreadCreateIntentRegistry({
    storage,
    createId: () => "new-after-reopen",
    now: () => 2_001,
  });
  assert.equal((await reopened.claim(input({ title: "two" }))).clientRequestId, retained.clientRequestId);
});

test("request body carries the claimed clientRequestId without changing its semantics", async () => {
  const original = input({ isolate: true, parentId: "chief-a", mode: undefined });
  const lease = await registry().claim(original);
  assert.deepEqual(withThreadCreateClientRequestId(original, lease), {
    ...original,
    clientRequestId: lease.clientRequestId,
  });
});

test("project deletion clears its persisted create retries and preserves another project", async () => {
  const storage = new MemoryStorage();
  let sequence = 0;
  const intents = new ThreadCreateIntentRegistry({
    storage,
    createId: () => `project-request-${++sequence}`,
    now: () => 3_000,
  });
  const deleted = await intents.claim(input({ projectId: "project-delete" }));
  const retained = await intents.claim(input({ projectId: "project-keep" }));
  intents.forgetProject("project-delete");

  const reopened = new ThreadCreateIntentRegistry({ storage, createId: () => "fresh-after-delete", now: () => 3_001 });
  assert.notEqual((await reopened.claim(input({ projectId: "project-delete" }))).clientRequestId, deleted.clientRequestId);
  assert.equal((await reopened.claim(input({ projectId: "project-keep" }))).clientRequestId, retained.clientRequestId);
});
