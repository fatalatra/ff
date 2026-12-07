import assert from "node:assert/strict";
import test from "node:test";
import type { Thread, ThreadHistorySearchResponse } from "@ff/shared";
import { scheduleGlobalThreadSearch, type GlobalThreadSearchResult } from "./palette-search.js";

const empty: ThreadHistorySearchResponse = { matches: [], page: { limit: 30, hasMore: false } };
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

test("global search merges folders, rejects foreign rows and preserves partial failures", async () => {
  const row = (id: string, projectId: string, updatedAt: string) => ({ id, projectId, updatedAt } as Thread);
  const result = await new Promise<GlobalThreadSearchResult>((resolve) => {
    scheduleGlobalThreadSearch(["a", "b", "c", "a"], "ЁЖ", async (id, query) => {
      assert.equal(query, "ЁЖ");
      if (id === "c") throw new Error("offline");
      return {
        matches: [
          { thread: row(id, id, id === "a" ? "2026-09-01" : "2026-09-02"), source: "message", messageId: `msg_${id}`, messageSequence: 1, role: "assistant", snippet: id },
          { thread: row("foreign", "wrong", "2026-09-03"), source: "message", messageId: "msg_foreign", messageSequence: 1, role: "assistant", snippet: "foreign" },
        ],
        page: { limit: 30, hasMore: id === "b" },
      };
    }, resolve, 0);
  });
  assert.deepEqual(result.matches.map((match) => match.thread.id), ["b", "a"]);
  assert.deepEqual(result.failedProjectIds, ["c"]);
  assert.equal(result.hasMore, true);
});

test("global search limits concurrency and cancellation stops queued work and stale results", async () => {
  const started: string[] = [];
  const pending: ((value: ThreadHistorySearchResponse) => void)[] = [];
  const cancel = scheduleGlobalThreadSearch(["a", "b", "c", "d", "e"], "query", (id) => {
    started.push(id);
    return new Promise((resolve) => pending.push(resolve));
  }, () => assert.fail("cancelled global search published"), 0);
  await tick();
  assert.deepEqual(started, ["a", "b", "c"]);
  pending.shift()!(empty);
  await tick();
  assert.deepEqual(started, ["a", "b", "c", "d"]);
  cancel();
  for (const resolve of pending) resolve(empty);
  await tick();
  assert.deepEqual(started, ["a", "b", "c", "d"]);
});

test("palette debounce skips superseded input before issuing a request", async () => {
  const requests: string[] = [];
  const cancel = scheduleGlobalThreadSearch(["project-a"], "old", async (_project, query) => {
    requests.push(query);
    return empty;
  }, () => assert.fail("cancelled search published"), 0);
  cancel();
  await tick();
  assert.deepEqual(requests, []);
});

test("a late search response cannot replace results after query/project change or unmount", async () => {
  let resolveOld!: (value: ThreadHistorySearchResponse) => void;
  const results: string[] = [];
  const cancel = scheduleGlobalThreadSearch(["project-a"], "old", () => new Promise((resolve) => { resolveOld = resolve; }), () => results.push("old"), 0);
  await tick();
  cancel();
  scheduleGlobalThreadSearch(["project-b"], "new", async () => empty, () => results.push("new"), 0);
  await tick();
  resolveOld(empty);
  await tick();
  assert.deepEqual(results, ["new"]);
});

test("search forwards Unicode verbatim and retains partial server metadata", async () => {
  const response: ThreadHistorySearchResponse = { matches: [], page: { limit: 30, hasMore: true } };
  let seen: unknown;
  scheduleGlobalThreadSearch(["project-ß"], "ЁЖ İ 🦉", async (project, query) => {
    assert.equal(project, "project-ß");
    assert.equal(query, "ЁЖ İ 🦉");
    return response;
  }, (result) => { seen = result; }, 0);
  await tick();
  assert.deepEqual(seen, { matches: [], hasMore: true, failedProjectIds: [] });
});

test("failed requests report error and cancelled failures stay silent", async () => {
  const error = new Error("unavailable");
  let seen: unknown;
  scheduleGlobalThreadSearch(["project-a"], "query", async () => { throw error; }, (result) => { seen = result; }, 0);
  await tick();
  assert.deepEqual(seen, { matches: [], hasMore: false, failedProjectIds: ["project-a"] });
  let rejectOld!: (reason: unknown) => void;
  const cancel = scheduleGlobalThreadSearch(["project-a"], "old", () => new Promise((_resolve, reject) => { rejectOld = reject; }), () => assert.fail("cancelled failure published"), 0);
  await tick();
  cancel();
  rejectOld(error);
  await tick();
});
