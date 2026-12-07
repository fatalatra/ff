import assert from "node:assert/strict";
import test from "node:test";
import type { StatusResponse } from "@ff/shared";
import { createProviderStatusRefresh } from "./provider-status-refresh.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function status(ok = true, uptimeSec = 1): StatusResponse {
  return {
    version: "test", dataDir: "/fixture", uptimeSec,
    providers: [{
      id: "glm", name: "GLM", kind: "native",
      capabilities: { thinking: true, permissions: true, resume: true, usage: true },
      health: { ok, detail: ok ? "Ready" : "Unavailable" }, models: [],
    }],
    counts: { projects: 1, threads: 1, running: 0 },
  };
}

test("startup, reconnect and probe share one read and cannot commit snapshots out of order", async () => {
  const first = deferred<StatusResponse>();
  const second = deferred<StatusResponse>();
  const applied: StatusResponse[] = [];
  let reads = 0;
  const refresh = createProviderStatusRefresh(() => (++reads === 1 ? first : second).promise, (next) => applied.push(next));
  const shell = refresh();
  const probe = refresh();
  const reconnect = refresh();
  assert.equal(shell, probe);
  assert.equal(shell, reconnect);
  await Promise.resolve();
  assert.equal(reads, 1);
  first.resolve(status(false));
  await Promise.all([shell, probe, reconnect]);
  assert.equal(applied.length, 1, "shared callers do not each publish the same response");
  const recovered = refresh();
  second.resolve(status(true, 2));
  await recovered;
  assert.deepEqual(applied.map((next) => next.providers[0]!.health.ok), [false, true]);
  // The shell may still be waiting for projects. Consuming its old result
  // later does not publish that old provider catalogue again.
  await shell;
  assert.equal(applied.at(-1)!.providers[0]!.health.ok, true);
});

test("failed refresh releases the single flight and preserves the last usable snapshot", async () => {
  const applied: StatusResponse[] = [];
  let reads = 0;
  const refresh = createProviderStatusRefresh(async () => {
    reads++;
    if (reads === 2) throw new Error("temporary transport failure");
    return status(true, reads);
  }, (next) => applied.push(next));
  await refresh();
  await assert.rejects(refresh(), /temporary transport failure/);
  assert.equal(applied.length, 1);
  await refresh();
  assert.equal(reads, 3);
  assert.equal(applied.length, 2);
});

test("unchanged catalogue retains identity without hiding provider health recovery", async () => {
  const applied: StatusResponse[] = [];
  let reads = 0;
  const refresh = createProviderStatusRefresh(async () => status(++reads > 2, reads), (next) => applied.push(next));
  await refresh();
  await refresh();
  await refresh();
  assert.equal(applied[0]!.providers, applied[1]!.providers);
  assert.notEqual(applied[1]!.providers, applied[2]!.providers);
  assert.equal(applied[2]!.providers[0]!.health.ok, true);
  assert.equal(applied[1]!.uptimeSec, 2);
});
