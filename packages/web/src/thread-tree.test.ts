import assert from "node:assert/strict";
import test from "node:test";
import type { Thread, ThreadMode, ThreadStatus } from "@ff/shared";
import {
  buildThreadForest,
  countThreadTree,
  filterThreadForest,
  groupThreadForest,
} from "./thread-tree.js";

function thread(id: string, options: { parentId?: string; mode?: ThreadMode; status?: ThreadStatus; title?: string; updatedAt?: string } = {}): Thread {
  return {
    id,
    projectId: "proj_test",
    environmentId: "env_test",
    parentId: options.parentId,
    mode: options.mode ?? (options.parentId ? "child" : "chief"),
    title: options.title ?? id,
    providerId: "glm",
    model: "glm-5.3",
    permissionMode: "read_only",
    status: options.status ?? "idle",
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: options.updatedAt ?? "2026-01-01T00:00:00.000Z",
  };
}

test("buildThreadForest creates nested parentId trees and keeps orphans as roots", () => {
  const forest = buildThreadForest([
    thread("grandchild", { parentId: "child" }),
    thread("orphan", { parentId: "missing" }),
    thread("chief"),
    thread("child", { parentId: "chief" }),
  ]);

  assert.deepEqual(forest.map((node) => node.thread.id), ["chief", "orphan"]);
  assert.equal(forest[0]?.children[0]?.thread.id, "child");
  assert.equal(forest[0]?.children[0]?.children[0]?.thread.id, "grandchild");
});

test("the real sidebar forest renders each id once and never joins different projects", () => {
  const first = thread("child", { parentId: "chief" });
  const otherProject = { ...thread("other", { parentId: "chief" }), projectId: "proj_other" };
  const forest = buildThreadForest([
    thread("chief"), first, { ...first, title: "duplicate ignored" }, otherProject,
  ]);
  assert.equal(countThreadTree(forest), 3);
  assert.deepEqual(forest.map((node) => node.thread.id), ["chief", "other"]);
  assert.equal(forest[0]?.children.length, 1);
  assert.equal(forest[0]?.children[0]?.thread.title, "child");
});

test("cycles and repeated ids become distinct navigable roots", () => {
  const a = thread("a", { parentId: "b" });
  const forest = buildThreadForest([a, thread("b", { parentId: "a" }), a]);
  assert.deepEqual(forest.map((node) => node.thread.id), ["a", "b"]);
  assert.equal(countThreadTree(forest), 2);
});

test("aggregate attention and running status bubble up to root groups", () => {
  const forest = buildThreadForest([
    thread("recent-chief", { updatedAt: "2026-01-03T00:00:00.000Z" }),
    thread("running-chief"),
    thread("runner", { parentId: "running-chief", status: "running" }),
    thread("attention-chief"),
    thread("approval", { parentId: "attention-chief", status: "waiting_permission" }),
  ]);
  const groups = groupThreadForest(forest);

  assert.deepEqual(groups.attention.map((node) => node.thread.id), ["attention-chief"]);
  assert.deepEqual(groups.running.map((node) => node.thread.id), ["running-chief"]);
  assert.deepEqual(groups.recent.map((node) => node.thread.id), ["recent-chief"]);
  assert.deepEqual(forest.map((node) => node.aggregate), ["attention", "running", "recent"]);
});

test("search retains every ancestor of a matching nested child", () => {
  const forest = buildThreadForest([
    thread("chief", { title: "Release lead" }),
    thread("child", { parentId: "chief", title: "Audit tests" }),
    thread("nested", { parentId: "child", title: "Find flaky checkout spec" }),
    thread("sibling", { parentId: "chief", title: "Write docs" }),
    thread("other", { title: "Unrelated lead" }),
  ]);
  const filtered = filterThreadForest(forest, { query: "flaky" });

  assert.equal(countThreadTree(filtered), 3);
  assert.equal(filtered[0]?.thread.id, "chief");
  assert.equal(filtered[0]?.children[0]?.thread.id, "child");
  assert.equal(filtered[0]?.children[0]?.children[0]?.thread.id, "nested");
});

test("search does not hide a root team's aggregate state", () => {
  const forest = buildThreadForest([
    thread("chief", { title: "Matching release lead" }),
    thread("hidden-runner", { parentId: "chief", title: "Different words", status: "running" }),
  ]);
  const filtered = filterThreadForest(forest, { query: "release" });

  assert.equal(filtered[0]?.children.length, 0);
  assert.equal(filtered[0]?.aggregate, "running");
  assert.deepEqual(groupThreadForest(filtered).running.map((node) => node.thread.id), ["chief"]);
});

test("active filter hides archived leaves but keeps an archived ancestor of active work", () => {
  const forest = buildThreadForest([
    thread("archived-leaf", { status: "archived" }),
    thread("archived-chief", { status: "archived" }),
    thread("active-child", { parentId: "archived-chief", status: "running" }),
  ]);
  const filtered = filterThreadForest(forest);

  assert.equal(countThreadTree(filtered), 2);
  assert.equal(filtered[0]?.thread.id, "archived-chief");
  assert.equal(filtered[0]?.children[0]?.thread.id, "active-child");
  assert.equal(filtered[0]?.aggregate, "running");
});
