import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import type { Message, Thread, ThreadDetail } from "@ff/shared";
import {
  assistantExcerpt, buildTeamReport, collectTeamChild, countTeamStates, loadedTeamThreads,
  TEAM_MESSAGE_PAGE_COUNT, TEAM_MESSAGE_PAGE_LIMIT, TEAM_REPORT_CHAR_LIMIT,
  TEAM_RESULT_LIMIT, TEAM_RESULT_TEXT_LIMIT, TEAM_COLLECTION_TIMEOUT_MS, TeamReadPool, TeamSummaryPreparationGate,
} from "./team-progress-state.js";
import type { TeamResult } from "./team-progress-state.js";

const root: Thread = {
  id: "chief", projectId: "project", environmentId: "env", title: "Team", mode: "chief",
  providerId: "glm", model: "glm-5.3", permissionMode: "read_only", status: "idle",
  usage: { inputTokens: 0, outputTokens: 0 }, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};
const child: Thread = { ...root, id: "child", parentId: root.id, mode: "child" };

function message(id: string, text: string, role: Message["role"] = "assistant"): Message {
  return { id, threadId: child.id, role, blocks: [{ type: "text", text }], createdAt: root.createdAt };
}

function page(messages: Message[] = [], extra: Partial<ThreadDetail> = {}): ThreadDetail {
  return { thread: child, messages, queue: [], snapshotRevision: 1, ...extra };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

test("team hierarchy excludes other projects/orphans and visits cycles/duplicate ids only once", () => {
  const nested = { ...child, id: "nested", parentId: child.id, status: "running" as const };
  const rows = loadedTeamThreads(root, [
    { ...child, projectId: "other" }, child, child, nested,
    { ...root, parentId: nested.id }, { ...child, id: "orphan", parentId: "missing" },
    { ...child, id: "another-root-child", parentId: "other-root" },
  ]);
  assert.deepEqual(rows.map((thread) => thread.id), [root.id, child.id, nested.id]);
  assert.deepEqual(countTeamStates(rows), { running: 1, waiting_permission: 0, error: 0, idle: 2, archived: 0 });
});

test("team admission caps actual concurrent reads across independent collection batches", async () => {
  const pool = new TeamReadPool(3);
  const signal = new AbortController().signal;
  const gates = Array.from({ length: 8 }, () => deferred<number>());
  let active = 0;
  let maximum = 0;
  let started = 0;
  const jobs = gates.map((gate) => pool.read(signal, async () => {
    active += 1; started += 1; maximum = Math.max(maximum, active);
    try { return await gate.promise; } finally { active -= 1; }
  }));
  await setImmediate();
  assert.equal(started, 3);
  for (let index = 0; index < gates.length; index += 1) {
    gates[index]!.resolve(index);
    await setImmediate();
  }
  assert.deepEqual(await Promise.all(jobs), gates.map((_, index) => index));
  assert.equal(maximum, 3);
  assert.equal(active, 0);
});

test("a cancelled queued collector settles before unrelated active reads drain", async () => {
  const pool = new TeamReadPool(1);
  const held = deferred<number>();
  const blocker = pool.read(new AbortController().signal, () => held.promise);
  const controller = new AbortController();
  let called = false;
  const queued = collectTeamChild(child, {
    pool, signal: controller.signal, readPage: async () => { called = true; return page(); },
  });
  await setImmediate();
  controller.abort();
  assert.equal((await queued).outcome, "cancelled");
  assert.equal(called, false);
  held.resolve(1);
  assert.equal(await blocker, 1);
});

test("in-flight cancellation ignores late data but retains its concurrency slot until completion", async () => {
  const pool = new TeamReadPool(1);
  const held = deferred<ThreadDetail>();
  const controller = new AbortController();
  const old = collectTeamChild(child, { pool, signal: controller.signal, readPage: () => held.promise });
  await setImmediate();
  controller.abort();
  let freshStarted = false;
  const fresh = collectTeamChild(child, { pool, signal: new AbortController().signal, readPage: async () => { freshStarted = true; return page([message("fresh", "new")]); } });
  await setImmediate();
  assert.equal(freshStarted, false, "cancel cannot release a still-running HTTP slot");
  held.resolve(page([message("late", "must not leak")]));
  assert.equal((await old).outcome, "cancelled");
  assert.equal((await fresh).sourceId, "fresh");
});

test("an API failure releases its slot for a later collection", async () => {
  const pool = new TeamReadPool(1);
  await assert.rejects(collectTeamChild(child, { pool, signal: new AbortController().signal, readPage: async () => { throw new Error("API failure"); } }), /API failure/);
  const result = await collectTeamChild(child, { pool, signal: new AbortController().signal, readPage: async () => page([message("next", "recovered")]) });
  assert.equal(result.sourceId, "next");
});

test("collection takes the newest saved assistant only when the latest turn has settled", async () => {
  const result = await collectTeamChild(child, {
    signal: new AbortController().signal,
    readPage: async (_id, query) => {
      assert.deepEqual(query, { limit: TEAM_MESSAGE_PAGE_LIMIT });
      return page([message("old", "previous"), message("question", "next task", "user"), message("latest", "saved answer")]);
    },
  });
  assert.equal(result.sourceId, "latest");
  assert.equal(result.excerpt, "saved answer");
});

test("queued, failed, partial and active child snapshots cannot contribute a stale result", async () => {
  const queued = { id: "q", threadId: child.id, text: "new task", status: "pending" as const, version: 1, createdAt: child.createdAt, updatedAt: child.updatedAt };
  const snapshots: Partial<ThreadDetail>[] = [
    { queue: [queued] }, { queue: [{ ...queued, status: "failed" }] },
    { queue: [], queueSnapshot: { total: 1, complete: false } },
    { queue: [], queueSnapshot: { total: 0, complete: false } },
    { thread: { ...child, status: "running" } }, { thread: { ...child, status: "waiting_permission" } },
    { liveBlocks: [{ type: "text", text: "unfinished partial" }] },
    { messages: [message("old", "OLD RESULT"), message("new", "new task", "user")] },
  ];
  for (const extra of snapshots) {
    const result = await collectTeamChild(child, { signal: new AbortController().signal, readPage: async () => page([message("old", "OLD RESULT")], extra) });
    assert.equal(result.outcome, "unfinished");
    assert.equal(result.incomplete, true);
    assert.equal(result.sourceId, undefined);
    assert.equal(result.excerpt, undefined);
    const report = buildTeamReport({ root, results: [result], loadedCount: 1, complete: true, startedAt: root.createdAt, stopped: false });
    assert.match(report, /Охват частичный/);
    assert.doesNotMatch(report, /OLD RESULT|новый снимок не получен/);
  }
});

test("a newest tool-only assistant is explicitly empty, not replaced by an older answer", async () => {
  const newest = message("latest", "");
  newest.blocks = [{ type: "thinking", text: "not a result" }, { type: "tool_call", id: "tool", name: "read", input: {}, status: "completed", output: "not answer text" }];
  const result = await collectTeamChild(child, { signal: new AbortController().signal, readPage: async () => page([message("older", "stale answer"), newest]) });
  assert.equal(result.outcome, "empty");
  assert.equal(result.sourceId, "latest");
  assert.equal(result.excerpt, "");
});

test("history search has a hard page budget and preserves incomplete coverage", async () => {
  const queries: Array<{ limit: number; before?: number }> = [];
  const result = await collectTeamChild(child, { signal: new AbortController().signal, readPage: async (_id, query) => {
    queries.push(query);
    return page([message(`s-${queries.length}`, "system notice", "system")], { messagePage: { limit: TEAM_MESSAGE_PAGE_LIMIT, hasMore: true, nextBeforeSequence: 100 - queries.length } });
  } });
  assert.equal(queries.length, TEAM_MESSAGE_PAGE_COUNT);
  assert.deepEqual(queries.map((query) => query.before), [undefined, 99, 98]);
  assert.equal(result.incomplete, true);
  assert.equal(result.outcome, "empty");
});

test("invalid, missing and nondecreasing history cursors stop without another unsafe request", async () => {
  for (const cursor of [undefined, -1, 0, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    let reads = 0;
    const result = await collectTeamChild(child, { signal: new AbortController().signal, readPage: async () => {
      reads += 1;
      return page([], { messagePage: { limit: 12, hasMore: true, nextBeforeSequence: cursor } });
    } });
    assert.equal(reads, 1);
    assert.equal(result.incomplete, true);
  }
  let reads = 0;
  const result = await collectTeamChild(child, { signal: new AbortController().signal, readPage: async () => {
    reads += 1;
    return page([], { messagePage: { limit: 12, hasMore: true, nextBeforeSequence: 10 } });
  } });
  assert.equal(reads, 2);
  assert.equal(result.incomplete, true);
});

test("identity and team-parent mismatches cannot contribute a result", async () => {
  for (const other of [{ ...child, id: "wrong" }, { ...child, projectId: "other" }, { ...child, parentId: "other" }]) {
    await assert.rejects(collectTeamChild(child, { signal: new AbortController().signal, readPage: async () => page([], { thread: other }) }), /другого чата|место в команде/);
  }
  await assert.rejects(collectTeamChild(child, { signal: new AbortController().signal, readPage: async () => page([{ ...message("bad", "text"), threadId: "other" }]) }), /другому чату/);
});

test("a lifecycle change during pagination marks the older excerpt as incomplete", async () => {
  let reads = 0;
  const result = await collectTeamChild(child, { signal: new AbortController().signal, readPage: async () => {
    reads += 1;
    return reads === 1
      ? page([], { snapshotRevision: 1, messagePage: { limit: 12, hasMore: true, nextBeforeSequence: 10 } })
      : page([message("older-saved", "old saved text")], { snapshotRevision: 2 });
  } });
  assert.equal(result.sourceId, "older-saved");
  assert.equal(result.incomplete, true);
  assert.match(result.detail ?? "", /может быть не последним/);
});

test("excerpt budgets include text and error blocks but exclude reasoning and tool payloads", () => {
  const value = message("large", "a".repeat(TEAM_RESULT_TEXT_LIMIT - 2));
  value.blocks.push({ type: "thinking", text: "private notes" }, { type: "error", message: "error after the cap" });
  const excerpt = assistantExcerpt(value);
  assert.ok(excerpt.text.length <= TEAM_RESULT_TEXT_LIMIT);
  assert.equal(excerpt.shortened, true);
  assert.doesNotMatch(excerpt.text, /private notes/);
  const unicode = assistantExcerpt(message("unicode", "😀".repeat(TEAM_RESULT_TEXT_LIMIT)));
  assert.ok(unicode.text.length <= TEAM_RESULT_TEXT_LIMIT);
  assert.doesNotMatch(unicode.text, /[\uD800-\uDBFF]…$/u);
});

test("reports remain bounded, deterministic and explicit about partial or stopped collections", () => {
  const results: TeamResult[] = Array.from({ length: TEAM_RESULT_LIMIT }, (_, index) => ({
    thread: { ...child, id: `child-${index}`, title: "Long title ".repeat(100), model: "model".repeat(100) },
    outcome: "message", sourceId: `message-${index}`, sourceAt: root.createdAt,
    excerpt: "😀".repeat(TEAM_RESULT_TEXT_LIMIT), shortened: true,
  }));
  const input = { root, results, loadedCount: 100, complete: false, startedAt: root.createdAt, stopped: false };
  const report = buildTeamReport(input);
  assert.ok(report.length <= TEAM_REPORT_CHAR_LIMIT);
  assert.equal(buildTeamReport(input), report, "preparing the same collection cannot invent a new snapshot timestamp");
  assert.match(report, /Охват частичный/);
  assert.match(report, /не означает успешное выполнение/);
  const stopped = buildTeamReport({ ...input, results: [{ thread: child, outcome: "cancelled" }], loadedCount: 1, complete: true, stopped: true });
  assert.match(stopped, /Охват частичный/);
  assert.match(stopped, /Источник ответа не получен/);
});

test("summary preparation is one-shot after success but retryable after false or thrown failure", () => {
  const gate = new TeamSummaryPreparationGate();
  const collection = {};
  let calls = 0;
  assert.equal(gate.prepare(collection, () => { calls += 1; return false; }), false);
  assert.equal(gate.isPrepared(collection), false);
  assert.throws(() => gate.prepare(collection, () => { calls += 1; throw new Error("quota"); }), /quota/);
  assert.equal(gate.isPrepared(collection), false);
  assert.equal(gate.prepare(collection, () => { calls += 1; return true; }), true);
  assert.equal(gate.prepare(collection, () => { calls += 1; return true; }), true);
  assert.equal(calls, 3);
  assert.equal(gate.isPrepared(collection), true);
  assert.equal(gate.prepare({}, () => { calls += 1; return true; }), true, "a new collection may be transferred");
  assert.equal(calls, 4);
});

test("a reentrant prepare cannot append the same report before the first callback settles", () => {
  const gate = new TeamSummaryPreparationGate();
  const collection = {};
  let duplicates = 0;
  assert.equal(gate.prepare(collection, () => {
    assert.equal(gate.prepare(collection, () => { duplicates += 1; return true; }), false);
    return true;
  }), true);
  assert.equal(duplicates, 0);
});

test("the collection deadline cancels queued work without waiting for occupied reads", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const pool = new TeamReadPool(1);
  const held = deferred<number>();
  const first = pool.read(new AbortController().signal, () => held.promise);
  const controller = new AbortController();
  let started = 0;
  const queued = collectTeamChild(child, { pool, signal: controller.signal, readPage: async () => { started += 1; return page(); } });
  setTimeout(() => controller.abort(), TEAM_COLLECTION_TIMEOUT_MS);
  context.mock.timers.tick(TEAM_COLLECTION_TIMEOUT_MS);
  assert.equal((await queued).outcome, "cancelled");
  assert.equal(started, 0);
  held.resolve(1);
  await first;
});
