import assert from "node:assert/strict";
import test from "node:test";
import type { Thread, ThreadDetail } from "@ff/shared";
import { AgentPeekReadGate, resolvePeekThread } from "./agent-peek-state.js";

const running = {
  id: "thr_worker", projectId: "proj_example", status: "running",
  updatedAt: "2026-09-04T15:00:00.000Z",
} as Thread;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((fulfill, fail) => { resolve = fulfill; reject = fail; });
  return { promise, resolve, reject };
}

test("rapid peek hide/show and remount admissions reuse one physical GET until settlement", async () => {
  const gate = new AgentPeekReadGate();
  const response = deferred<ThreadDetail>();
  let reads = 0;
  const first = gate.read("project", "thread", () => { reads++; return response.promise; });
  const reopened = Array.from({ length: 30 }, () => gate.read("project", "thread", () => { reads++; return response.promise; }));
  assert.equal(first.joined, false);
  for (const admission of reopened) {
    assert.equal(admission.joined, true);
    assert.equal(admission.promise, first.promise);
  }
  await Promise.resolve();
  assert.equal(reads, 1);
  const snapshot = { thread: running, messages: [] } as unknown as ThreadDetail;
  response.resolve(snapshot);
  assert.equal(await first.promise, snapshot);
  const refreshed = gate.read("project", "thread", async () => { reads++; return snapshot; });
  assert.equal(refreshed.joined, false);
  assert.notEqual(refreshed.promise, first.promise);
  await refreshed.promise;
  assert.equal(reads, 2);
});

test("failed and timed-out physical reads release admission for a later refresh", async () => {
  for (const failure of [new Error("failed"), new DOMException("timed out", "TimeoutError")]) {
    const gate = new AgentPeekReadGate();
    const response = deferred<ThreadDetail>();
    let reads = 0;
    const first = gate.read("project", "thread", () => { reads++; return response.promise; });
    const joined = gate.read("project", "thread", () => { throw new Error("must not start"); });
    const rejected = assert.rejects(joined.promise, (error: unknown) => error === failure);
    response.reject(failure);
    await rejected;
    assert.equal(first.promise, joined.promise);
    const next = gate.read("project", "thread", async () => { reads++; return { thread: running, messages: [] } as unknown as ThreadDetail; });
    assert.equal(next.joined, false);
    await next.promise;
    assert.equal(reads, 2);
  }
});

test("peek read identity separates both projects and threads", async () => {
  const gate = new AgentPeekReadGate();
  let reads = 0;
  const operation = async () => { reads++; return { thread: running, messages: [] } as unknown as ThreadDetail; };
  const first = gate.read("project-a", "thread-a", operation);
  const otherThread = gate.read("project-a", "thread-b", operation);
  const otherProject = gate.read("project-b", "thread-a", operation);
  assert.notEqual(first.promise, otherThread.promise);
  assert.notEqual(first.promise, otherProject.promise);
  await Promise.all([first.promise, otherThread.promise, otherProject.promise]);
  assert.equal(reads, 3);
});

test("a synchronous read failure cannot leave shared admission stuck", async () => {
  const gate = new AgentPeekReadGate();
  await assert.rejects(gate.read("project", "thread", () => { throw new Error("sync failure"); }).promise, /sync failure/u);
  const next = gate.read("project", "thread", async () => ({ thread: running, messages: [] }) as unknown as ThreadDetail);
  assert.equal(next.joined, false);
  await next.promise;
});

test("joining an earlier request cannot make tied-clock lifecycle data authoritative", async () => {
  const gate = new AgentPeekReadGate();
  const response = deferred<ThreadDetail>();
  const first = gate.read("project", "thread", () => response.promise);
  const joined = gate.read("project", "thread", () => { throw new Error("must not start"); });
  const snapshot = { ...running, status: "idle" as const };
  const requestedPropRevision = joined.joined ? undefined : 0;
  assert.equal(resolvePeekThread(running, snapshot, 0, requestedPropRevision), running);
  assert.equal(resolvePeekThread(running, { ...snapshot, updatedAt: "2026-09-04T15:00:01.000Z" }, 0, requestedPropRevision).status, "idle");
  response.resolve({ thread: snapshot, messages: [] } as unknown as ThreadDetail);
  await first.promise;
});

test("peek uses a later REST lifecycle instead of stale live props", () => {
  for (const status of ["idle", "error", "archived"] as const) {
    const snapshot = { ...running, status, updatedAt: "2026-09-04T15:00:01.000Z" };
    assert.equal(resolvePeekThread(running, snapshot, 4, 3), snapshot);
  }
});

test("peek keeps newer live state when an older REST request settles", () => {
  const current = { ...running, updatedAt: "2026-09-04T15:00:02.000Z" };
  const snapshot = { ...running, status: "idle" as const };
  assert.equal(resolvePeekThread(current, snapshot, 4, 3), current);
});

test("tied timestamps use REST only while the request's prop revision is current", () => {
  const snapshot = { ...running, status: "archived" as const };
  assert.equal(resolvePeekThread(running, snapshot, 3, 3), snapshot);
  assert.equal(resolvePeekThread(running, snapshot, 4, 3), running);
});

test("peek rejects snapshots from another thread or project", () => {
  assert.equal(resolvePeekThread(running, { ...running, id: "thr_other" }, 3, 3), running);
  assert.equal(resolvePeekThread(running, { ...running, projectId: "proj_other" }, 3, 3), running);
  assert.equal(resolvePeekThread(running, undefined, 3, undefined), running);
});

test("invalid clocks still preserve a prop received after the REST request began", () => {
  const current = { ...running, updatedAt: "invalid" };
  const snapshot = { ...current, status: "error" as const };
  assert.equal(resolvePeekThread(current, snapshot, 3, 3), snapshot);
  assert.equal(resolvePeekThread(current, snapshot, 4, 3), current);
});
