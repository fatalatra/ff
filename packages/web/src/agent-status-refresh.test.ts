import assert from "node:assert/strict";
import test from "node:test";
import type { Thread } from "@ff/shared";
import { refreshBackgroundAgentStatus, type AgentStatusContext } from "./agent-status-refresh.js";

const child = { id: "child", projectId: "project", status: "running" } as Thread;
const snapshot = { ...child, status: "idle" as const };

test("background child refresh applies a matching snapshot without selecting its transcript", async () => {
  const context = { projectId: "project", thread: child, liveRevision: 1, mutationEpoch: 2 };
  const applied: Thread[] = [];
  assert.equal(await refreshBackgroundAgentStatus("child", "project", () => context,
    async () => snapshot, (thread) => applied.push(thread)), true);
  assert.deepEqual(applied, [snapshot]);
});

test("late child GET never rolls back a newer REST, live, mutation, deletion or project selection", async () => {
  const changes: Partial<AgentStatusContext>[] = [
    { thread: { ...snapshot, status: "error" } },
    { liveRevision: 2 }, { mutationEpoch: 3 }, { thread: undefined }, { projectId: "other" },
  ];
  for (const change of changes) {
    let context: AgentStatusContext = { projectId: "project", thread: child, liveRevision: 1, mutationEpoch: 2 };
    let resolveRead!: (value: Thread) => void;
    const pending = refreshBackgroundAgentStatus("child", "project", () => context,
      () => new Promise((resolve) => { resolveRead = resolve; }), () => assert.fail("stale snapshot applied"));
    context = { ...context, ...change };
    resolveRead(snapshot);
    assert.equal(await pending, false);
  }
});

test("foreign response and absent initial target are rejected", async () => {
  const context = { projectId: "project", thread: child, liveRevision: 0, mutationEpoch: 0 };
  for (const response of [{ ...snapshot, id: "other" }, { ...snapshot, projectId: "other" }]) {
    assert.equal(await refreshBackgroundAgentStatus("child", "project", () => context,
      async () => response, () => assert.fail("foreign snapshot applied")), false);
  }
  assert.equal(await refreshBackgroundAgentStatus("missing", "project", () => context,
    async () => { assert.fail("unloaded target queried"); }, () => assert.fail()), false);
});

test("failed child refresh stays a read failure and never applies fabricated state", async () => {
  const context = { projectId: "project", thread: child, liveRevision: 0, mutationEpoch: 0 };
  await assert.rejects(refreshBackgroundAgentStatus("child", "project", () => context,
    async () => { throw new Error("offline"); }, () => assert.fail()), /offline/);
});
