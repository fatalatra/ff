import assert from "node:assert/strict";
import test from "node:test";
import type { Environment, Thread, ThreadMode, ThreadStatus } from "@ff/shared";
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  bucketThreadsByAttention,
  clampSidebarWidth,
  emptyCollapsedNavigationState,
  expandNavigationForSelectedThread,
  groupThreadForestByEnvironment,
  navigationExpansionPath,
  nextAttentionThreadId,
  parseCollapsedNavigationState,
  parsePersistedSidebarOpen,
  parsePersistedSidebarWidth,
  serializeCollapsedNavigationState,
  serializeSidebarOpen,
  serializeSidebarWidth,
  threadAttentionBucket,
} from "./navigation-state.js";
import { buildThreadForest } from "./thread-tree.js";

const timestamp = "2026-09-04T12:00:00.000Z";

function environment(id: string, projectId = "proj_a", kind: Environment["kind"] = "checkout"): Environment {
  return {
    id,
    projectId,
    kind,
    path: `/code/${projectId}/${id}`,
    createdAt: timestamp,
  };
}

function thread(
  id: string,
  options: {
    projectId?: string;
    environmentId?: string;
    parentId?: string;
    mode?: ThreadMode;
    status?: ThreadStatus;
    title?: string;
    updatedAt?: string;
  } = {},
): Thread {
  return {
    id,
    projectId: options.projectId ?? "proj_a",
    environmentId: options.environmentId ?? "env_main",
    parentId: options.parentId,
    mode: options.mode ?? (options.parentId ? "child" : "chat"),
    title: options.title ?? id,
    providerId: "glm",
    model: "glm-5.3",
    permissionMode: "read_only",
    status: options.status ?? "idle",
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: timestamp,
    updatedAt: options.updatedAt ?? timestamp,
  };
}

test("sidebar width parsing clamps finite decimal values and rejects coercion surprises", () => {
  assert.equal(clampSidebarWidth(100), SIDEBAR_MIN_WIDTH);
  assert.equal(clampSidebarWidth(999), SIDEBAR_MAX_WIDTH);
  assert.equal(clampSidebarWidth(319.6), 320);
  assert.equal(clampSidebarWidth(Number.NaN), SIDEBAR_DEFAULT_WIDTH);
  assert.equal(clampSidebarWidth(Number.POSITIVE_INFINITY, 333), 333);
  assert.equal(clampSidebarWidth("340"), SIDEBAR_DEFAULT_WIDTH);

  assert.equal(parsePersistedSidebarWidth(" 341.7 "), 342);
  assert.equal(parsePersistedSidebarWidth("10"), SIDEBAR_MIN_WIDTH);
  assert.equal(parsePersistedSidebarWidth("999"), SIDEBAR_MAX_WIDTH);
  assert.equal(parsePersistedSidebarWidth("1e3", 350), 350);
  assert.equal(parsePersistedSidebarWidth("0x140", 350), 350);
  assert.equal(parsePersistedSidebarWidth("NaN"), SIDEBAR_DEFAULT_WIDTH);
  assert.equal(parsePersistedSidebarWidth(null, 999), SIDEBAR_MAX_WIDTH);
  assert.equal(serializeSidebarWidth(411.8), "412");
});

test("sidebar open parsing supports canonical values, migrations, and safe fallbacks", () => {
  assert.equal(parsePersistedSidebarOpen("true"), true);
  assert.equal(parsePersistedSidebarOpen(" FALSE "), false);
  assert.equal(parsePersistedSidebarOpen("1"), true);
  assert.equal(parsePersistedSidebarOpen("closed"), false);
  assert.equal(parsePersistedSidebarOpen("broken", false), false);
  assert.equal(parsePersistedSidebarOpen(undefined, true), true);
  assert.equal(serializeSidebarOpen(true), "true");
  assert.equal(serializeSidebarOpen(false), "false");
});

test("collapsed navigation state round-trips deterministically and deduplicates ids", () => {
  const parsed = parseCollapsedNavigationState(JSON.stringify({
    version: 1,
    projectIds: ["proj_b", "proj_a", "proj_a"],
    environmentIds: ["env_z"],
    threadIds: ["thr_2", "thr_1"],
  }));
  assert.deepEqual([...parsed.projectIds], ["proj_b", "proj_a"]);
  assert.deepEqual([...parsed.environmentIds], ["env_z"]);
  assert.deepEqual([...parsed.threadIds], ["thr_2", "thr_1"]);
  assert.equal(serializeCollapsedNavigationState(parsed), JSON.stringify({
    version: 1,
    projectIds: ["proj_a", "proj_b"],
    environmentIds: ["env_z"],
    threadIds: ["thr_1", "thr_2"],
  }));
});

test("collapsed navigation parsing cannot hide rows from corrupt or future storage", () => {
  for (const raw of ["{", "null", "[]", "42", JSON.stringify({ version: 2, projectIds: ["proj_a"] })]) {
    const parsed = parseCollapsedNavigationState(raw);
    assert.equal(parsed.projectIds.size, 0);
    assert.equal(parsed.environmentIds.size, 0);
    assert.equal(parsed.threadIds.size, 0);
  }

  const partial = parseCollapsedNavigationState(JSON.stringify({
    projectIds: ["proj_ok", "", " padded ", "bad\nline", 7],
    environmentIds: "not-an-array",
    threadIds: ["thr_ok"],
  }));
  assert.deepEqual([...partial.projectIds], ["proj_ok"]);
  assert.deepEqual([...partial.environmentIds], []);
  assert.deepEqual([...partial.threadIds], ["thr_ok"]);
});

test("collapsed navigation serialization caps hostile in-memory sets", () => {
  const state = emptyCollapsedNavigationState();
  for (let index = 0; index < 5_010; index += 1) state.threadIds.add(`thr_${String(index).padStart(5, "0")}`);
  state.threadIds.add(" x ");
  const stored = JSON.parse(serializeCollapsedNavigationState(state)) as { threadIds: string[] };
  assert.equal(stored.threadIds.length, 5_000);
  assert.equal(stored.threadIds.includes(" x "), false);
});

test("environment grouping keeps a stable environment level for both singleton and shared roots", () => {
  const forest = buildThreadForest([
    thread("only", { environmentId: "env_single", updatedAt: "2026-09-04T14:00:00.000Z" }),
    thread("shared_a", { environmentId: "env_shared", updatedAt: "2026-09-04T13:00:00.000Z" }),
    thread("shared_b", { environmentId: "env_shared", updatedAt: "2026-09-04T12:00:00.000Z" }),
  ]);
  const items = groupThreadForestByEnvironment(forest, [
    environment("env_single"),
    environment("env_shared", "proj_a", "worktree"),
  ]);

  assert.equal(items.length, 2);
  assert.equal(items[0]?.kind, "environment");
  assert.deepEqual(items[0]?.nodes.map((node) => node.thread.id), ["only"]);
  assert.equal(items[1]?.kind, "environment");
  assert.deepEqual(items[1]?.kind === "environment" ? items[1].nodes.map((node) => node.thread.id) : [], [
    "shared_a",
    "shared_b",
  ]);
});

test("filtering to one chat does not change its environment wrapper", () => {
  const first = thread("first", { environmentId: "env_main" });
  const second = thread("second", { environmentId: "env_main" });
  for (const threads of [[first, second], [first]]) {
    const items = groupThreadForestByEnvironment(buildThreadForest(threads), [environment("env_main")]);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.kind, "environment");
    assert.equal(items[0]?.environmentId, "env_main");
  }
});

test("a foreign environment record cannot label this project's chat", () => {
  const items = groupThreadForestByEnvironment(buildThreadForest([thread("one", { environmentId: "env_main" })]), [environment("env_main", "another-project")]);
  assert.equal(items[0]?.environment, undefined);
  assert.equal(items[0]?.nodes[0]?.thread.id, "one");
});

test("environment grouping keeps missing environments navigable", () => {
  const items = groupThreadForestByEnvironment(buildThreadForest([
    thread("one", { environmentId: "env_missing" }),
    thread("two", { environmentId: "env_missing" }),
  ]), []);
  assert.equal(items.length, 1);
  if (items[0]?.kind !== "environment") assert.fail("expected environment wrapper");
  assert.equal(items[0].environment, undefined);
  assert.equal(items[0].environmentId, "env_missing");
  assert.equal(items[0].nodes.length, 2);
});

test("navigation expansion returns outer-to-inner ancestors and opens only that path", () => {
  const threads = [
    thread("chief", { projectId: "proj_a", environmentId: "env_root", mode: "chief" }),
    thread("child", { projectId: "proj_a", environmentId: "env_root", parentId: "chief" }),
    thread("nested", { projectId: "proj_a", environmentId: "env_nested", parentId: "child" }),
  ];
  assert.deepEqual(navigationExpansionPath(threads, "nested"), {
    projectIds: ["proj_a"],
    environmentIds: ["env_root", "env_nested"],
    threadIds: ["chief", "child"],
  });

  const initial = {
    projectIds: new Set(["proj_a", "proj_keep"]),
    environmentIds: new Set(["env_root", "env_nested", "env_keep"]),
    threadIds: new Set(["chief", "child", "nested", "thr_keep"]),
  };
  const expanded = expandNavigationForSelectedThread(initial, threads, "nested");
  assert.deepEqual([...expanded.projectIds], ["proj_keep"]);
  assert.deepEqual([...expanded.environmentIds], ["env_keep"]);
  assert.deepEqual([...expanded.threadIds], ["nested", "thr_keep"]);
  assert.equal(initial.projectIds.has("proj_a"), true, "input state must not be mutated");
});

test("navigation expansion stops at missing parents and cycles", () => {
  assert.deepEqual(navigationExpansionPath([thread("orphan", { parentId: "missing" })], "orphan"), {
    projectIds: ["proj_a"],
    environmentIds: ["env_main"],
    threadIds: [],
  });
  assert.deepEqual(navigationExpansionPath([
    thread("cycle_a", { parentId: "cycle_b" }),
    thread("cycle_b", { parentId: "cycle_a" }),
  ], "cycle_a"), {
    projectIds: ["proj_a"],
    environmentIds: ["env_main"],
    threadIds: ["cycle_b"],
  });
  assert.deepEqual(navigationExpansionPath([], "missing"), {
    projectIds: [],
    environmentIds: [],
    threadIds: [],
  });
});

test("attention buckets distinguish actionable, working, and recent rows", () => {
  const rows = [
    thread("permission", { status: "waiting_permission" }),
    thread("failed", { status: "error" }),
    thread("ready", { status: "idle" }),
    thread("running_unread", { status: "running" }),
    thread("recent", { status: "idle" }),
    thread("archived_unread", { status: "archived" }),
  ];
  const unread = new Set(["ready", "running_unread", "archived_unread"]);
  const buckets = bucketThreadsByAttention(rows, { unreadThreadIds: unread });

  assert.equal(threadAttentionBucket(rows[0]!), "needs_input");
  assert.equal(threadAttentionBucket(rows[1]!), "error");
  assert.equal(threadAttentionBucket(rows[2]!, true), "ready_for_review");
  assert.equal(threadAttentionBucket(rows[3]!, true), "working");
  assert.deepEqual(buckets.needsInput.map(({ id }) => id), ["permission"]);
  assert.deepEqual(buckets.errors.map(({ id }) => id), ["failed"]);
  assert.deepEqual(buckets.readyForReview.map(({ id }) => id), ["ready"]);
  assert.deepEqual(buckets.working.map(({ id }) => id), ["running_unread"]);
  assert.deepEqual(buckets.recent.map(({ id }) => id), ["recent"]);
});

test("attention rows are sorted deterministically by activity, title, then id", () => {
  const buckets = bucketThreadsByAttention([
    thread("z", { status: "error", title: "Beta", updatedAt: "2026-09-04T12:00:00.000Z" }),
    thread("b", { status: "error", title: "Alpha", updatedAt: "2026-09-04T12:00:00.000Z" }),
    thread("a", { status: "error", title: "Alpha", updatedAt: "2026-09-04T12:00:00.000Z" }),
    thread("new", { status: "error", updatedAt: "2026-09-04T13:00:00.000Z" }),
  ]);
  assert.deepEqual(buckets.errors.map(({ id }) => id), ["new", "a", "b", "z"]);
});

test("next attention traversal follows priority, wraps, and skips non-actionable rows", () => {
  const rows = [
    thread("running", { status: "running" }),
    thread("ready_old", { updatedAt: "2026-09-04T10:00:00.000Z" }),
    thread("error", { status: "error" }),
    thread("permission", { status: "waiting_permission" }),
    thread("ready_new", { updatedAt: "2026-09-04T13:00:00.000Z" }),
  ];
  const options = { unreadThreadIds: new Set(["ready_old", "ready_new"]) };

  assert.equal(nextAttentionThreadId(rows, undefined, options), "permission");
  assert.equal(nextAttentionThreadId(rows, "permission", options), "error");
  assert.equal(nextAttentionThreadId(rows, "error", options), "ready_new");
  assert.equal(nextAttentionThreadId(rows, "ready_old", options), "permission");
  assert.equal(nextAttentionThreadId(rows, "ready_old", { ...options, wrap: false }), undefined);
  assert.equal(nextAttentionThreadId(rows, "permission", { ...options, direction: "previous" }), "ready_old");
  assert.equal(nextAttentionThreadId(rows, "running", { ...options, direction: "previous" }), "ready_old");
  assert.equal(nextAttentionThreadId([thread("plain")], "plain"), undefined);
});
