import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { access, mkdtemp, open, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { API_LIMITS, EMPTY_USAGE, newId, nowIso, type Environment, type Project, type Thread } from "@ff/shared";
import {
  leaseOwnerBlocksTakeover,
  Store,
  WorktreeCreationIntentConflictError,
  type WorktreeCreationIntent,
} from "./store.js";

type LockChildMessage = {
  type: "ready" | "starting" | "acquired" | "rejected" | "released";
  pid?: number;
  error?: string;
};

const lockChildSource = `
  const { Store } = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
  const database = process.argv[1];
  let store;
  const send = (message, callback) => {
    if (!process.send) throw new Error("lock fixture requires IPC");
    process.send(message, callback);
  };
  process.on("message", (command) => {
    if (command === "ready") {
      send({ type: "ready", pid: process.pid });
      return;
    }
    if (command === "acquire") {
      send({ type: "starting", pid: process.pid }, () => {
        try {
          store = new Store(database);
          send({ type: "acquired", pid: process.pid });
        } catch (error) {
          send({ type: "rejected", pid: process.pid, error: error instanceof Error ? error.message : String(error) });
        }
      });
      return;
    }
    if (command === "release") {
      try {
        store?.close();
        send({ type: "released", pid: process.pid }, () => process.exit(0));
      } catch (error) {
        send({ type: "rejected", pid: process.pid, error: error instanceof Error ? error.message : String(error) });
      }
    }
  });
`;

function spawnLockChild(database: string, children: Set<ChildProcess>): ChildProcess {
  const child = spawn(process.execPath, [
    "--import", "tsx",
    "--input-type=module",
    "--eval", lockChildSource,
    database,
  ], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

function waitForLockChild(
  child: ChildProcess,
  expected: readonly LockChildMessage["type"][],
  timeoutMs = 10_000,
): Promise<LockChildMessage> {
  return new Promise((resolveMessage, rejectMessage) => {
    let stderr = "";
    const onStderr = (chunk: Buffer | string) => { stderr += String(chunk); };
    const onMessage = (message: unknown) => {
      if (!message || typeof message !== "object" || !("type" in message)) return;
      const candidate = message as LockChildMessage;
      if (!expected.includes(candidate.type)) return;
      cleanup();
      resolveMessage(candidate);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      rejectMessage(new Error(
        `lock fixture exited before ${expected.join("/")} (code=${String(code)}, signal=${String(signal)}): ${stderr.trim()}`,
      ));
    };
    const onError = (error: Error) => {
      cleanup();
      rejectMessage(error);
    };
    const timer = setTimeout(() => {
      cleanup();
      rejectMessage(new Error(`lock fixture timed out waiting for ${expected.join("/")}: ${stderr.trim()}`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
      child.stderr?.off("data", onStderr);
    };
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
    child.stderr?.on("data", onStderr);
  });
}

async function sendLockChild(child: ChildProcess, command: "ready" | "acquire" | "release"): Promise<void> {
  await new Promise<void>((resolveSend, rejectSend) => {
    child.send(command, (error) => error ? rejectSend(error) : resolveSend());
  });
}

async function readyLockChild(child: ChildProcess): Promise<LockChildMessage> {
  const ready = waitForLockChild(child, ["ready"]);
  await sendLockChild(child, "ready");
  return ready;
}

test("Store persists the project → environment → thread → message graph", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = { id: newId.project(), name: "Fixture", path: directory, createdAt: timestamp, updatedAt: timestamp };
  const environment: Environment = { id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp };
  const thread: Thread = {
    id: newId.thread(),
    projectId: project.id,
    environmentId: environment.id,
    mode: "chat",
    title: "Build it",
    providerId: "fake",
    model: "fake-1",
    permissionMode: "ask",
    status: "idle",
    usage: EMPTY_USAGE,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(thread);
  const firstMessageId = "msg_same_time_z";
  const secondMessageId = "msg_same_time_a";
  const firstStoredMessage = store.createMessage({
    id: firstMessageId,
    threadId: thread.id,
    role: "user",
    blocks: [{ type: "text", text: "hello" }],
    clientMessageId: "client-first",
    createdAt: timestamp,
  });
  const secondStoredMessage = store.createMessage({
    id: secondMessageId,
    threadId: thread.id,
    role: "assistant",
    blocks: [{ type: "text", text: "same millisecond" }],
    createdAt: timestamp,
  });

  assert.deepEqual(store.getProject(project.id), { ...project, defaultProviderId: undefined, defaultModel: undefined });
  assert.deepEqual(store.getEnvironment(environment.id), { ...environment, branch: undefined });
  assert.deepEqual(store.getThread(thread.id), {
    ...thread,
    parentId: undefined,
    reasoningEffort: "default",
    providerSessionId: undefined,
    lastError: undefined,
  });
  const messages = store.listMessages(thread.id);
  assert.equal(messages[0]?.blocks[0]?.type, "text");
  assert.ok(firstStoredMessage.sequence !== undefined);
  assert.ok(secondStoredMessage.sequence !== undefined);
  assert.ok(firstStoredMessage.sequence < secondStoredMessage.sequence);
  assert.deepEqual(messages.map((message) => message.id), [firstMessageId, secondMessageId]);
  assert.deepEqual(messages.map((message) => message.sequence), [
    firstStoredMessage.sequence,
    secondStoredMessage.sequence,
  ]);
  assert.deepEqual(store.listRecentMessages(thread.id, 1).map((message) => message.id), [secondMessageId]);
  assert.equal(store.latestAssistantMessage(thread.id)?.id, secondMessageId);
  assert.deepEqual(store.listRecentMessages(thread.id, 0), []);
  assert.equal(store.getMessageByClientMessageId(thread.id, "client-first")?.id, firstMessageId);
  assert.equal(store.getMessageByClientMessageId(thread.id, "client-first")?.sequence, firstStoredMessage.sequence);
  assert.throws(() => store.createMessage({
    id: "msg_duplicate_client_key",
    threadId: thread.id,
    role: "user",
    blocks: [{ type: "text", text: "must not persist" }],
    clientMessageId: "client-first",
    createdAt: timestamp,
  }), /UNIQUE/u);
  assert.deepEqual(store.counts(), { projects: 1, threads: 1, running: 0 });

  const checkpointed: Thread = {
    ...thread,
    providerSessionId: "native-session",
    providerSessionUsage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 3 },
    updatedAt: nowIso(),
  };
  store.updateThread(checkpointed);
  assert.deepEqual(store.getThread(thread.id)?.providerSessionUsage, checkpointed.providerSessionUsage);

  store.updateThread({ ...checkpointed, title: "Archived build", status: "archived", lastError: "fixture", updatedAt: nowIso() });
  assert.equal(store.listMessages(thread.id).length, 2, "updating a thread must not cascade-delete its messages");
  assert.equal(store.getThread(thread.id)?.title, "Archived build");
  assert.equal(store.getThread(thread.id)?.status, "archived");
  assert.equal(store.getThread(thread.id)?.lastError, "fixture");
});

test("Store thread pages use a bounded stable keyset when timestamps are equal", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-thread-page-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = "2026-09-04T12:00:00.000Z";
  const project: Project = {
    id: "proj_thread_page",
    name: "Thread page",
    path: directory,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const environment: Environment = {
    id: "env_thread_page",
    projectId: project.id,
    kind: "checkout",
    path: directory,
    createdAt: timestamp,
  };
  store.createProject(project);
  store.createEnvironment(environment);
  for (const suffix of ["a", "b", "c", "d", "e"]) {
    store.createThread({
      id: `thr_page_${suffix}`,
      projectId: project.id,
      environmentId: environment.id,
      mode: "chat",
      title: `Thread ${suffix}`,
      providerId: "fake",
      model: "fake-1",
      permissionMode: "ask",
      status: "idle",
      usage: EMPTY_USAGE,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }

  const first = store.listThreadsPage({ projectId: project.id, limit: 2 });
  assert.deepEqual(first.threads.map((thread) => thread.id), ["thr_page_e", "thr_page_d"]);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.nextCursor, { updatedAt: timestamp, id: "thr_page_d" });

  const second = store.listThreadsPage({ projectId: project.id, limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.threads.map((thread) => thread.id), ["thr_page_c", "thr_page_b"]);
  assert.equal(second.hasMore, true);
  assert.deepEqual(second.nextCursor, { updatedAt: timestamp, id: "thr_page_b" });

  const third = store.listThreadsPage({ projectId: project.id, limit: 2, cursor: second.nextCursor });
  assert.deepEqual(third.threads.map((thread) => thread.id), ["thr_page_a"]);
  assert.equal(third.hasMore, false);
  assert.equal(third.nextCursor, undefined);
  assert.deepEqual(
    [...first.threads, ...second.threads, ...third.threads].map((thread) => thread.id),
    ["thr_page_e", "thr_page_d", "thr_page_c", "thr_page_b", "thr_page_a"],
  );

  // A corrupt row outside SQL's `limit + 1` window must not be parsed merely
  // to serve the newest page. This guards against `.all().map(...).slice(...)`.
  const database = (store as unknown as { db: DatabaseSync }).db;
  database.prepare("UPDATE threads SET usage_json = 'not-json' WHERE id = 'thr_page_a'").run();
  assert.deepEqual(
    store.listThreadsPage({ projectId: project.id, limit: 2 }).threads.map((thread) => thread.id),
    ["thr_page_e", "thr_page_d"],
  );
  assert.throws(
    () => store.listThreadsPage({ projectId: project.id, limit: 5 }),
    /Invalid persisted thread\.usage_json: malformed JSON/u,
  );
});

test("Store title search reaches older Unicode titles with literal wildcard matching and bounded parsing", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-search-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = "2026-09-04T12:00:00.000Z";
  for (const id of ["search_project", "other_project"]) {
    store.createProject({ id, name: id, path: resolve(directory, id), createdAt: timestamp, updatedAt: timestamp });
    store.createEnvironment({ id: `${id}_env`, projectId: id, kind: "checkout", path: resolve(directory, id), createdAt: timestamp });
  }
  const create = (id: string, title: string, projectId = "search_project") => store.createThread({
    id, title, projectId, environmentId: `${projectId}_env`, mode: "chat", providerId: "fake", model: "fake-1",
    permissionMode: "ask", status: "idle", usage: EMPTY_USAGE, createdAt: timestamp, updatedAt: timestamp,
  });
  for (let index = 0; index < 125; index++) create(`thr_new_${String(index).padStart(3, "0")}`, `Recent ${index}`);
  create("thr_a_old", "Проверка ЁЖИКА 100%_done\\file café");
  create("thr_a_other", "ПРОВЕРКА ЁЖИКА 100%_done\\file", "other_project");
  assert.equal(store.listThreadsPage({ projectId: "search_project", limit: 100 }).threads.some((thread) => thread.id === "thr_a_old"), false);
  for (const query of ["проверка ёжика", "%_done\\", "cafe\u0301"]) {
    const result = store.searchThreads("search_project", query, 2);
    assert.deepEqual(result.threads.map((thread) => thread.id), ["thr_a_old"], query);
    assert.equal(result.hasMore, false);
  }
  assert.equal(store.searchThreads("search_project", "_", 2).threads.length, 1, "underscore is literal");
  const bounded = store.searchThreads("search_project", "RECENT", 2);
  assert.deepEqual(bounded.threads.map((thread) => thread.id), ["thr_new_124", "thr_new_123"]);
  assert.equal(bounded.hasMore, true);
  store.db.prepare("UPDATE threads SET usage_json = 'broken' WHERE id = ?").run("thr_new_122");
  assert.equal(store.searchThreads("search_project", "recent", 2).threads.length, 2, "the hasMore probe is never parsed");
  assert.deepEqual(store.searchThreads("search_project", "absent", 2), { threads: [], hasMore: false });
  assert.throws(() => store.searchThreads("", "title", 2), /projectId/u);
  assert.throws(() => store.searchThreads("search_project", " ", 2), /query/u);
  assert.throws(() => store.searchThreads("search_project", "x".repeat(API_LIMITS.threadSearchQueryChars + 1), 2), /query/u);
  for (const limit of [0, 1.5, API_LIMITS.threadSearchMax + 1]) {
    assert.throws(() => store.searchThreads("search_project", "title", limit), /limit/u);
  }
});

test("Store history search indexes only durable user and assistant text with bounded keyset pages", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-history-search-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = "2026-09-06T12:00:00.000Z";
  for (const projectId of ["history_project", "other_history_project"]) {
    store.createProject({ id: projectId, name: projectId, path: resolve(directory, projectId), createdAt: timestamp, updatedAt: timestamp });
    store.createEnvironment({ id: `${projectId}_env`, projectId, kind: "checkout", path: resolve(directory, projectId), createdAt: timestamp });
  }
  const create = (id: string, title: string, projectId = "history_project") => store.createThread({
    id, title, projectId, environmentId: `${projectId}_env`, mode: "chat", providerId: "fake", model: "fake-1",
    permissionMode: "ask", status: "idle", usage: EMPTY_USAGE, createdAt: timestamp, updatedAt: timestamp,
  });
  create("thr_history_text", "Ремонт входа");
  create("thr_history_title", "Вход по заголовку");
  create("thr_history_other", "Другой проект", "other_history_project");
  const textMessage = store.createMessage({
    id: "msg_history_text", threadId: "thr_history_text", role: "user",
    blocks: [{ type: "text", text: "Проверь кириллический ПАРОЛЬ и исправь вход" }], createdAt: timestamp,
  });
  store.createMessage({
    id: "msg_history_assistant", threadId: "thr_history_text", role: "assistant",
    blocks: [
      { type: "thinking", text: "скрытый_ход_мысли" },
      { type: "tool_call", id: "tool_history", name: "shell", input: { command: "contains hidden_tool_secret" }, output: "hidden_tool_secret", status: "completed" },
      { type: "error", message: "hidden_error_secret" },
      { type: "text", text: "Пароль проверен: логика входа исправлена." },
    ], createdAt: timestamp,
  });
  store.createMessage({
    id: "msg_history_other", threadId: "thr_history_other", role: "user",
    blocks: [{ type: "text", text: "пароль другого проекта" }], createdAt: timestamp,
  });
  // Legacy rows can be valid JSON while still containing scalar entries. Search
  // migration/insert triggers must skip them rather than making the database
  // unusable with a malformed JSON-path extraction.
  assert.doesNotThrow(() => store.db.prepare(`
    INSERT INTO messages (id, thread_id, sequence, role, blocks_json, created_at)
    VALUES (?, ?, ?, 'assistant', ?, ?)
  `).run("msg_history_legacy_scalar", "thr_history_text", 99, JSON.stringify(["legacy scalar", 7, null]), timestamp));
  assert.deepEqual(store.searchThreadHistory({ projectId: "history_project", query: "legacy", limit: 10 }).matches, []);

  const textResult = store.searchThreadHistory({ projectId: "history_project", query: "пароль", limit: 10 });
  assert.equal(textResult.matches.length, 1);
  assert.deepEqual(textResult.matches[0], {
    thread: store.getThread("thr_history_text"),
    source: "message",
    messageId: "msg_history_assistant",
    messageSequence: textMessage.sequence! + 1,
    role: "assistant",
    snippet: "Пароль проверен: логика входа исправлена.",
  });
  assert.deepEqual(store.searchThreadHistory({ projectId: "history_project", query: "hidden_tool_secret", limit: 10 }).matches, []);
  assert.deepEqual(store.searchThreadHistory({ projectId: "history_project", query: "скрытый_ход_мысли", limit: 10 }).matches, []);
  assert.deepEqual(store.searchThreadHistory({ projectId: "history_project", query: "hidden_error_secret", limit: 10 }).matches, []);
  const titleResult = store.searchThreadHistory({ projectId: "history_project", query: "заголовку", limit: 10 });
  assert.deepEqual(titleResult.matches.map((match) => [match.thread.id, match.source, match.snippet]), [["thr_history_title", "title", "Вход по заголовку"]]);

  const firstPage = store.searchThreadHistory({ projectId: "history_project", query: "вход", limit: 1 });
  assert.equal(firstPage.matches.length, 1);
  assert.equal(firstPage.hasMore, true);
  assert.ok(firstPage.nextCursor);
  const secondPage = store.searchThreadHistory({ projectId: "history_project", query: "вход", limit: 1, cursor: firstPage.nextCursor });
  assert.equal(secondPage.matches.length, 1);
  assert.equal(secondPage.hasMore, false);
  assert.notEqual(secondPage.matches[0]?.thread.id, firstPage.matches[0]?.thread.id);
  assert.throws(() => store.searchThreadHistory({ projectId: "history_project", query: " ", limit: 1 }), /query/u);
  assert.throws(() => store.searchThreadHistory({ projectId: "history_project", query: "вход", limit: API_LIMITS.threadHistorySearchMax + 1 }), /limit/u);
});

test("Store team context preserves mandatory lineage and declares every partial hierarchy", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-team-context-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = "2026-09-04T12:00:00.000Z";
  const project: Project = {
    id: "proj_team_context",
    name: "Team context",
    path: directory,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const environment: Environment = {
    id: "env_team_context",
    projectId: project.id,
    kind: "checkout",
    path: directory,
    createdAt: timestamp,
  };
  const makeThread = (id: string, mode: Thread["mode"], parentId?: string): Thread => ({
    id,
    projectId: project.id,
    environmentId: environment.id,
    parentId,
    mode,
    title: id,
    providerId: "fake",
    model: "fake-1",
    permissionMode: "ask",
    reasoningEffort: "default",
    status: "idle",
    usage: EMPTY_USAGE,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  store.createProject(project);
  store.createEnvironment(environment);

  const chief = makeThread("thr_team_chief", "chief");
  store.createThread(chief);
  const children = Array.from({ length: 6 }, (_, index) => makeThread(
    `thr_team_child_${index}`,
    "child",
    chief.id,
  ));
  for (const child of children) store.createThread(child);

  const bounded = store.getThreadTeamContext(children[0]!.id, 3)!;
  assert.equal(bounded.selected.id, children[0]!.id);
  assert.deepEqual(bounded.ancestors.map((thread) => thread.id), [chief.id]);
  assert.equal(bounded.chiefId, chief.id);
  assert.equal(bounded.limit, 3);
  assert.equal(bounded.threads.length, 3);
  assert.ok(bounded.threads.some((thread) => thread.id === chief.id));
  assert.ok(bounded.threads.some((thread) => thread.id === children[0]!.id));
  assert.equal(bounded.complete, false);
  assert.equal(bounded.hasMore, true);
  assert.equal(bounded.lineageIssue, undefined);

  const complete = store.getThreadTeamContext(children[0]!.id, 20)!;
  assert.equal(complete.threads.length, 7);
  assert.equal(complete.complete, true);
  assert.equal(complete.hasMore, false);

  const missing = makeThread("thr_team_missing", "child", chief.id);
  store.createThread(missing);
  store.db.exec("PRAGMA foreign_keys=OFF");
  store.db.prepare("UPDATE threads SET parent_id = ? WHERE id = ?").run("thr_absent_parent", missing.id);
  store.db.exec("PRAGMA foreign_keys=ON");
  const missingContext = store.getThreadTeamContext(missing.id, 10)!;
  assert.equal(missingContext.lineageIssue, "missing_parent");
  assert.equal(missingContext.complete, false);
  assert.equal(missingContext.hasMore, false);
  assert.deepEqual(missingContext.threads.map((thread) => thread.id), [missing.id]);

  const cycleA = makeThread("thr_team_cycle_a", "child", chief.id);
  const cycleB = makeThread("thr_team_cycle_b", "child", cycleA.id);
  store.createThread(cycleA);
  store.createThread(cycleB);
  store.db.prepare("UPDATE threads SET parent_id = ? WHERE id = ?").run(cycleB.id, cycleA.id);
  const cycleContext = store.getThreadTeamContext(cycleA.id, 10)!;
  assert.equal(cycleContext.lineageIssue, "cycle");
  assert.equal(cycleContext.complete, false);
  assert.equal(cycleContext.hasMore, false);
  assert.deepEqual(new Set(cycleContext.threads.map((thread) => thread.id)), new Set([cycleA.id, cycleB.id]));

  const deepChief = makeThread("thr_team_deep_chief", "chief");
  store.createThread(deepChief);
  let deepParent = deepChief;
  for (let index = 0; index <= API_LIMITS.teamContextAncestorMax; index++) {
    const next = makeThread(`thr_team_deep_${String(index).padStart(3, "0")}`, "child", deepParent.id);
    store.createThread(next);
    deepParent = next;
  }
  const deepContext = store.getThreadTeamContext(deepParent.id, 1)!;
  assert.equal(deepContext.lineageIssue, "ancestor_limit");
  assert.equal(deepContext.ancestors.length, API_LIMITS.teamContextAncestorMax);
  assert.equal(deepContext.limit, API_LIMITS.teamContextAncestorMax + 1);
  assert.equal(deepContext.threads.length, API_LIMITS.teamContextAncestorMax + 1);
  assert.ok(deepContext.threads.some((thread) => thread.id === deepParent.id));
  assert.equal(deepContext.complete, false);
  assert.equal(deepContext.hasMore, true);

  const parentIndex = store.db.prepare(
    "PRAGMA index_info(threads_project_parent_updated_id_idx)",
  ).all() as Array<{ name: string }>;
  assert.deepEqual(
    parentIndex.map((column) => column.name),
    ["project_id", "parent_id", "updated_at", "id"],
  );
  assert.equal(store.getThreadTeamContext("thr_team_absent", 10), undefined);
  assert.throws(() => store.getThreadTeamContext(chief.id, 0), /Team context limit/u);
  assert.throws(
    () => store.getThreadTeamContext(chief.id, API_LIMITS.teamContextThreadsMax + 1),
    /Team context limit/u,
  );
});

test("Store project pages use id as a stable keyset tie-breaker", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-project-page-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = "2026-09-04T12:00:00.000Z";
  for (const suffix of ["a", "b", "c", "d", "e"]) {
    store.createProject({
      id: `proj_page_${suffix}`,
      name: `Project ${suffix}`,
      path: resolve(directory, `project-${suffix}`),
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }

  const first = store.listProjectsPage({ limit: 2 });
  assert.deepEqual(first.projects.map((project) => project.id), ["proj_page_e", "proj_page_d"]);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.nextCursor, { updatedAt: timestamp, id: "proj_page_d" });

  const second = store.listProjectsPage({ limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.projects.map((project) => project.id), ["proj_page_c", "proj_page_b"]);
  assert.equal(second.hasMore, true);

  const third = store.listProjectsPage({ limit: 2, cursor: second.nextCursor });
  assert.deepEqual(third.projects.map((project) => project.id), ["proj_page_a"]);
  assert.deepEqual(third, { projects: third.projects, hasMore: false });
  assert.deepEqual(
    [...first.projects, ...second.projects, ...third.projects].map((project) => project.id),
    ["proj_page_e", "proj_page_d", "proj_page_c", "proj_page_b", "proj_page_a"],
  );
});

test("Store migrates legacy thread modes and client message ids without losing messages", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-idempotency-migration-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = resolve(directory, "legacy.db");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const project: Project = {
    id: "proj_legacy",
    name: "Legacy",
    path: directory,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const environment: Environment = {
    id: "env_legacy",
    projectId: project.id,
    kind: "checkout",
    path: directory,
    createdAt: timestamp,
  };
  const thread: Thread = {
    id: "thr_legacy",
    projectId: project.id,
    environmentId: environment.id,
    mode: "chief",
    title: "Legacy thread",
    providerId: "fake",
    model: "fake-1",
    permissionMode: "ask",
    status: "idle",
    usage: EMPTY_USAGE,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const seed = new Store(database);
  seed.createProject(project);
  seed.createEnvironment(environment);
  seed.createThread(thread);
  const legacyChild: Thread = {
    ...thread,
    id: "thr_legacy_child",
    parentId: thread.id,
    mode: "child",
    title: "Legacy child",
  };
  seed.createThread(legacyChild);
  seed.createMessage({
    id: "msg_legacy",
    threadId: thread.id,
    role: "user",
    blocks: [{ type: "text", text: "kept" }],
    createdAt: timestamp,
  });
  const legacyQueued = seed.createQueuedTurn({
    id: "qturn_legacy",
    threadId: thread.id,
    text: "legacy follow-up",
    status: "pending",
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  seed.close();

  const legacy = new DatabaseSync(database);
  legacy.exec(`
    DROP INDEX messages_thread_client_id_idx;
    DROP INDEX messages_thread_role_sequence_idx;
    DROP INDEX messages_thread_sequence_idx;
    DROP TRIGGER messages_sequence_insert_guard;
    DROP TRIGGER messages_sequence_update_guard;
    DROP TRIGGER messages_history_search_ai;
    DROP TRIGGER messages_history_search_ad;
    ALTER TABLE messages DROP COLUMN sequence;
    ALTER TABLE messages DROP COLUMN client_message_id;
    ALTER TABLE threads DROP COLUMN mode;
    ALTER TABLE threads DROP COLUMN reasoning_effort;
    ALTER TABLE thread_creations DROP COLUMN initial_prompt;
    DROP INDEX queued_turns_thread_idx;
    CREATE INDEX queued_turns_thread_idx ON queued_turns(thread_id, created_at);
    UPDATE queued_turns SET client_message_id = NULL;
    ALTER TABLE queued_turns DROP COLUMN revision;
    ALTER TABLE queued_turns DROP COLUMN edit_lease_id;
    ALTER TABLE queued_turns DROP COLUMN edit_lease_expires_at;
    ALTER TABLE queued_turns DROP COLUMN error_code;
    ALTER TABLE queued_turns DROP COLUMN last_error;
    ALTER TABLE queued_turns DROP COLUMN delivered_message_id;
    ALTER TABLE queued_turns DROP COLUMN status;
  `);
  const preMigrationQueueColumns = legacy.prepare(
    "PRAGMA table_info(queued_turns)",
  ).all() as Array<{ name: string }>;
  for (const name of ["revision", "edit_lease_id", "edit_lease_expires_at"]) {
    assert.equal(
      preMigrationQueueColumns.some((column) => column.name === name),
      false,
      `${name} must genuinely be absent in the legacy fixture`,
    );
  }
  const legacyQueueIndex = legacy.prepare(
    "PRAGMA index_info(queued_turns_thread_idx)",
  ).all() as Array<{ name: string }>;
  assert.deepEqual(legacyQueueIndex.map((column) => column.name), ["thread_id", "created_at"]);
  legacy.close();

  const store = new Store(database);
  t.after(() => store.close());
  const columns = store.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
  assert.ok(columns.some((column) => column.name === "client_message_id"));
  assert.ok(columns.some((column) => column.name === "sequence"));
  const threadColumns = store.db.prepare("PRAGMA table_info(threads)").all() as Array<{ name: string }>;
  assert.ok(threadColumns.some((column) => column.name === "mode"));
  assert.ok(threadColumns.some((column) => column.name === "reasoning_effort"));
  const queuedTurnColumns = store.db.prepare("PRAGMA table_info(queued_turns)").all() as Array<{ name: string }>;
  assert.ok(queuedTurnColumns.some((column) => column.name === "status"));
  assert.ok(queuedTurnColumns.some((column) => column.name === "error_code"));
  assert.ok(queuedTurnColumns.some((column) => column.name === "last_error"));
  assert.ok(queuedTurnColumns.some((column) => column.name === "delivered_message_id"));
  assert.ok(queuedTurnColumns.some((column) => column.name === "revision"));
  assert.ok(queuedTurnColumns.some((column) => column.name === "edit_lease_id"));
  assert.ok(queuedTurnColumns.some((column) => column.name === "edit_lease_expires_at"));
  const queuedTurnThreadIndex = store.db.prepare(
    "PRAGMA index_info(queued_turns_thread_idx)",
  ).all() as Array<{ name: string }>;
  assert.deepEqual(queuedTurnThreadIndex.map((column) => column.name), ["thread_id"]);
  const fifoPlan = store.db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT rowid FROM queued_turns
    WHERE thread_id = ? AND status = 'pending'
    ORDER BY rowid LIMIT 1
  `).all(thread.id) as Array<{ detail: string }>;
  assert.match(fifoPlan.map((step) => step.detail).join("\n"), /USING INDEX queued_turns_thread_idx/u);
  assert.doesNotMatch(fifoPlan.map((step) => step.detail).join("\n"), /USE TEMP B-TREE FOR ORDER BY/u);
  const threadCreationColumns = store.db.prepare("PRAGMA table_info(thread_creations)").all() as Array<{ name: string }>;
  assert.ok(threadCreationColumns.some((column) => column.name === "initial_prompt"));
  const threadCreationIndexes = store.db.prepare("PRAGMA index_list(thread_creations)").all() as Array<{ name: string }>;
  assert.ok(threadCreationIndexes.some((index) => index.name === "thread_creations_target_idx"));
  assert.equal(store.getThread(thread.id)?.mode, "chief", "legacy roots retain Chief behavior");
  assert.equal(store.getThread(legacyChild.id)?.mode, "child", "legacy parented threads remain children");
  assert.equal(store.getThread(thread.id)?.reasoningEffort, "default");
  const [message] = store.listMessages(thread.id);
  assert.equal(message?.id, "msg_legacy");
  assert.equal(message?.clientMessageId, undefined);
  assert.ok(message?.sequence !== undefined);
  const migratedSequence = store.db.prepare(
    "SELECT rowid, sequence FROM messages WHERE id = ?",
  ).get("msg_legacy") as { rowid: number; sequence: number };
  assert.equal(migratedSequence.sequence, migratedSequence.rowid, "legacy sequence is backfilled from rowid");
  const migratedQueuedTurn = store.getQueuedTurn(thread.id, legacyQueued.id);
  assert.equal(migratedQueuedTurn?.status, "pending");
  assert.equal(migratedQueuedTurn?.clientMessageId, `queue:${legacyQueued.id}`);
  assert.equal(migratedQueuedTurn?.version, 1, "legacy queue rows start at the first CAS revision");
  assert.equal(migratedQueuedTurn?.editLeaseExpiresAt, undefined);

  const stableSequence = message?.sequence;
  store.close();
  const reopened = new Store(database);
  t.after(() => reopened.close());
  assert.equal(
    reopened.listMessages(thread.id)[0]?.sequence,
    stableSequence,
    "an idempotent migration must not renumber an installed durable cursor",
  );
});

test("Store takes an exclusive data lock and recovers interrupted turns", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-lock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = resolve(directory, "test.db");
  const store = new Store(database);
  assert.throws(() => new Store(database), /already in use/);

  const timestamp = nowIso();
  const project: Project = { id: newId.project(), name: "Fixture", path: directory, createdAt: timestamp, updatedAt: timestamp };
  const environment: Environment = { id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp };
  const thread: Thread = {
    id: newId.thread(),
    projectId: project.id,
    environmentId: environment.id,
    mode: "chat",
    title: "Interrupted",
    providerId: "fake",
    model: "fake-1",
    permissionMode: "ask",
    status: "idle",
    usage: EMPTY_USAGE,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(thread);
  const accepted = store.startTurn({
    id: newId.message(),
    threadId: thread.id,
    role: "user",
    blocks: [{ type: "text", text: "accepted before crash" }],
    clientMessageId: "crash-boundary",
    createdAt: timestamp,
  }, { ...thread, status: "running" }, { text: "accepted before crash" });
  assert.equal(accepted.thread.status, "running");
  store.close();

  const reopened = new Store(database);
  try {
    assert.equal(reopened.getThread(thread.id)?.status, "error");
    assert.equal(reopened.getThread(thread.id)?.lastError, "Запуск прерван перезапуском ff");
    assert.equal(reopened.getMessageByClientMessageId(thread.id, "crash-boundary")?.blocks[0]?.type, "text");
    assert.equal(reopened.getPendingTurn(thread.id)?.input.text, "accepted before crash");
  } finally {
    reopened.close();
  }
});

test("Store publishes an atomic legacy marker and safely migrates old sidecars", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-legacy-lock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = resolve(directory, "test.db");
  const legacyLock = `${database}.lock`;

  const current = new Store(database);
  const published = await readFile(legacyLock, "utf8");
  assert.match(published, new RegExp(`^${process.pid}:[0-9a-f-]+(?::[A-Za-z0-9_-]+)?$`, "u"));
  const currentLease = current.db.prepare(`
    SELECT token, pid FROM __ff_daemon_lock WHERE singleton = 1
  `).get() as { token: string; pid: number };
  assert.equal(currentLease.pid, process.pid);
  assert.equal(published.split(":")[1], currentLease.token);
  if (process.platform !== "win32") assert.equal((await stat(legacyLock)).mode & 0o777, 0o600);
  await assert.rejects(
    open(legacyLock, "wx", 0o600),
    (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "EEXIST"),
  );
  current.close();
  await assert.rejects(
    access(legacyLock),
    (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT"),
  );

  // A fresh empty file can be an older ff release paused between exclusive
  // create and writing its PID/token. It must remain linked and block startup.
  const initializing = await open(legacyLock, "wx", 0o600);
  const initializingInfo = await initializing.stat();
  assert.throws(() => new Store(database), /lock is being initialized/);
  const stillLinked = await stat(legacyLock);
  assert.equal(stillLinked.dev, initializingInfo.dev);
  assert.equal(stillLinked.ino, initializingInfo.ino);
  await initializing.writeFile(`${process.pid}:legacy-initialized`);
  await initializing.close();
  assert.throws(() => new Store(database), new RegExp(`already in use by process ${process.pid}`));
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.startsWith("test.db.lock.") && name.endsWith(".tmp")),
    [],
  );
  await rm(legacyLock);

  // An incomplete marker left untouched well beyond the initialization grace
  // is stale migration debris and can be atomically replaced.
  await writeFile(legacyLock, "", { mode: 0o600 });
  const staleTime = new Date(Date.now() - 60_000);
  await utimes(legacyLock, staleTime, staleTime);
  const migrated = new Store(database);
  assert.match(
    await readFile(legacyLock, "utf8"),
    new RegExp(`^${process.pid}:[0-9a-f-]+(?::[A-Za-z0-9_-]+)?$`, "u"),
  );
  migrated.close();
  await assert.rejects(
    access(legacyLock),
    (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT"),
  );

  // Still refuse a rolling-upgrade collision with a complete live marker.
  await writeFile(legacyLock, `${process.pid}:legacy-token`, { mode: 0o600 });
  assert.throws(() => new Store(database), new RegExp(`already in use by process ${process.pid}`));
  await rm(legacyLock);
  const reopened = new Store(database);
  reopened.close();

  // A path replaced behind the Store's back belongs to somebody else. Closing
  // may release the SQLite row but must not unlink a non-matching token.
  const ownershipCheck = new Store(database);
  await rm(legacyLock);
  const replacement = `${process.pid}:replacement-token`;
  await writeFile(legacyLock, replacement, { mode: 0o600 });
  ownershipCheck.close();
  assert.equal(await readFile(legacyLock, "utf8"), replacement);
  await rm(legacyLock);
});

test("Store migrates lease identity and distinguishes a reused live PID", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-process-identity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = resolve(directory, "test.db");

  // Schema emitted by the first SQLite-lock release had no incarnation field.
  let raw = new DatabaseSync(database);
  raw.exec(`
    CREATE TABLE __ff_daemon_lock (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      token TEXT NOT NULL,
      pid INTEGER NOT NULL CHECK(pid > 0),
      acquired_at TEXT NOT NULL
    ) WITHOUT ROWID
  `);
  raw.close();

  const migrated = new Store(database);
  raw = new DatabaseSync(database, { readOnly: true });
  const columns = raw.prepare("PRAGMA table_info(__ff_daemon_lock)").all() as Array<{ name: string }>;
  const activeLease = raw.prepare(`
    SELECT process_identity FROM __ff_daemon_lock WHERE singleton = 1
  `).get() as { process_identity: string | null } | undefined;
  raw.close();
  assert.ok(columns.some(({ name }) => name === "process_identity"));
  migrated.close();

  assert.equal(
    leaseOwnerBlocksTakeover(
      42,
      "linux:00000000-0000-0000-0000-000000000000:100",
      () => ({ alive: true, identity: "linux:00000000-0000-0000-0000-000000000000:200" }),
    ),
    false,
    "a proven process-incarnation mismatch must allow stale takeover",
  );
  assert.equal(
    leaseOwnerBlocksTakeover(
      42,
      "linux:00000000-0000-0000-0000-000000000000:100",
      () => ({ alive: true }),
    ),
    true,
    "an unknown live-process identity must remain fail-closed",
  );
  assert.equal(
    leaseOwnerBlocksTakeover(
      42,
      "linux:00000000-0000-0000-0000-000000000000:100",
      () => ({ alive: true, identity: "linux:00000000-0000-0000-0000-000000000000:100" }),
    ),
    true,
    "the same process incarnation must keep its lease",
  );
  assert.equal(
    leaseOwnerBlocksTakeover(42, undefined, () => ({ alive: false })),
    false,
    "a kernel-confirmed dead owner must be reclaimable",
  );
  assert.equal(
    leaseOwnerBlocksTakeover(
      42,
      "corrupt-incarnation",
      () => ({ alive: true, identity: "linux:00000000-0000-0000-0000-000000000000:200" }),
    ),
    true,
    "corrupt persisted identity must remain fail-closed",
  );

  // A legacy/unknown identity remains fail-closed while its PID is live.
  raw = new DatabaseSync(database);
  raw.prepare(`
    INSERT INTO __ff_daemon_lock (
      singleton, token, pid, acquired_at, process_identity
    ) VALUES (1, 'unknown-incarnation', ?, ?, NULL)
  `).run(process.pid, "2000-01-01T00:00:00.000Z");
  raw.close();
  assert.throws(() => new Store(database), new RegExp(`already in use by process ${process.pid}`));
  raw = new DatabaseSync(database);
  raw.exec("DELETE FROM __ff_daemon_lock");
  raw.close();

  if (!activeLease?.process_identity) {
    t.diagnostic("process incarnation identity is unavailable on this platform; takeover remains fail-closed");
    return;
  }

  // Same live PID with a provably different process identity models PID reuse
  // after the original ff owner died. It must not create a permanent false lock.
  const staleProcessIdentity = activeLease.process_identity.startsWith("linux:")
    ? activeLease.process_identity.replace(/:\d+$/u, (ticks) => `:${Number(ticks.slice(1)) + 1}`)
    : `${activeLease.process_identity} previous`;
  raw = new DatabaseSync(database);
  raw.prepare(`
    INSERT INTO __ff_daemon_lock (
      singleton, token, pid, acquired_at, process_identity
    ) VALUES (1, 'stale-incarnation', ?, ?, ?)
  `).run(
    process.pid,
    "2000-01-01T00:00:00.000Z",
    staleProcessIdentity,
  );
  raw.close();
  const reclaimed = new Store(database);
  const lease = reclaimed.db.prepare(`
    SELECT token, pid, process_identity FROM __ff_daemon_lock WHERE singleton = 1
  `).get() as { token: string; pid: number; process_identity: string | null };
  assert.notEqual(lease.token, "stale-incarnation");
  assert.equal(lease.pid, process.pid);
  assert.equal(lease.process_identity, activeLease.process_identity);
  reclaimed.close();
});

test("Store releases its lease when migration or recovery fails", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-init-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = resolve(directory, "test.db");

  // Force migrate() to fail after the lease has committed.
  let raw = new DatabaseSync(database);
  raw.exec("CREATE VIEW threads AS SELECT 1 AS id");
  raw.close();
  assert.throws(() => new Store(database), /views may not be indexed|threads already exists/);
  raw = new DatabaseSync(database);
  assert.equal(Number((raw.prepare("SELECT COUNT(*) AS value FROM __ff_daemon_lock").get() as { value: number }).value), 0);
  raw.exec("DROP VIEW threads");
  raw.close();
  assert.deepEqual((await readdir(directory)).filter((name) => name.startsWith("test.db.lock")), []);

  // Force recoverInterruptedThreads() to fail after a complete migration.
  const seeded = new Store(database);
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(), name: "Recovery failure", path: directory, createdAt: timestamp, updatedAt: timestamp,
  };
  const environment: Environment = {
    id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp,
  };
  const thread: Thread = {
    id: newId.thread(),
    projectId: project.id,
    environmentId: environment.id,
    mode: "chat",
    title: "Recovery failure",
    providerId: "fake",
    model: "fake-1",
    permissionMode: "ask",
    status: "running",
    usage: EMPTY_USAGE,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  seeded.createProject(project);
  seeded.createEnvironment(environment);
  seeded.createThread(thread);
  seeded.close();

  raw = new DatabaseSync(database);
  raw.exec(`
    CREATE TRIGGER reject_interrupted_recovery
    BEFORE UPDATE OF status ON threads
    WHEN NEW.last_error = 'Запуск прерван перезапуском ff'
    BEGIN
      SELECT RAISE(ABORT, 'forced recovery failure');
    END
  `);
  raw.close();
  assert.throws(() => new Store(database), /forced recovery failure/);
  raw = new DatabaseSync(database);
  assert.equal(Number((raw.prepare("SELECT COUNT(*) AS value FROM __ff_daemon_lock").get() as { value: number }).value), 0);
  raw.exec("DROP TRIGGER reject_interrupted_recovery");
  raw.close();
  assert.deepEqual((await readdir(directory)).filter((name) => name.startsWith("test.db.lock")), []);

  const recovered = new Store(database);
  assert.equal(recovered.getThread(thread.id)?.status, "error");
  recovered.close();
});

test("Store serializes concurrent stale-lock takeover across processes", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-stale-race-"));
  const database = resolve(directory, "test.db");
  const children = new Set<ChildProcess>();
  let gate: DatabaseSync | undefined;
  t.after(async () => {
    if (gate) {
      try { gate.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
      try { gate.close(); } catch { /* already closed */ }
    }
    await Promise.all([...children].map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }));
    await rm(directory, { recursive: true, force: true });
  });

  // Leave behind a real committed lease whose owner is definitely dead.
  const staleOwner = spawnLockChild(database, children);
  await readyLockChild(staleOwner);
  const staleOutcome = waitForLockChild(staleOwner, ["acquired", "rejected"]);
  await sendLockChild(staleOwner, "acquire");
  assert.equal((await staleOutcome).type, "acquired");
  const staleExit = once(staleOwner, "exit");
  assert.equal(staleOwner.kill("SIGKILL"), true);
  await staleExit;

  // Hold SQLite's writer gate while both contenders enter acquireLock. Once
  // released, BEGIN IMMEDIATE must serialize stale inspection + replacement.
  gate = new DatabaseSync(database);
  gate.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");

  const first = spawnLockChild(database, children);
  const second = spawnLockChild(database, children);
  await Promise.all([
    readyLockChild(first),
    readyLockChild(second),
  ]);
  const firstStarting = waitForLockChild(first, ["starting"]);
  const secondStarting = waitForLockChild(second, ["starting"]);
  const firstOutcome = waitForLockChild(first, ["acquired", "rejected"]);
  const secondOutcome = waitForLockChild(second, ["acquired", "rejected"]);
  await Promise.all([
    sendLockChild(first, "acquire"),
    sendLockChild(second, "acquire"),
    firstStarting,
    secondStarting,
  ]);

  gate.exec("COMMIT");
  gate.close();
  gate = undefined;

  const contenders = [
    { child: first, message: await firstOutcome },
    { child: second, message: await secondOutcome },
  ];
  const winners = contenders.filter(({ message }) => message.type === "acquired");
  const losers = contenders.filter(({ message }) => message.type === "rejected");
  assert.equal(winners.length, 1, "exactly one stale-lock contender must acquire the lease");
  assert.equal(losers.length, 1, "the other live contender must be rejected");
  assert.match(losers[0]?.message.error ?? "", /already in use by process \d+/);

  const winner = winners[0];
  assert.ok(winner);
  const observer = new DatabaseSync(database, { readOnly: true });
  const row = observer.prepare(`
    SELECT token, pid FROM __ff_daemon_lock WHERE singleton = 1
  `).get() as { token: string; pid: number } | undefined;
  observer.close();
  assert.equal(row?.pid, winner.message.pid);
  assert.ok(typeof row?.token === "string" && row.token.length > 0);

  const releaseMessages = contenders.map(({ child }) => waitForLockChild(child, ["released", "rejected"]));
  const contenderExits = contenders.map(({ child }) => once(child, "exit"));
  await Promise.all(contenders.map(({ child }) => sendLockChild(child, "release")));
  assert.deepEqual((await Promise.all(releaseMessages)).map(({ type }) => type), ["released", "released"]);
  await Promise.all(contenderExits);

  const reopened = new Store(database);
  reopened.close();
});

test("Store persists ordered queued turns and cascades them with their thread", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-queue-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = resolve(directory, "test.db");
  const timestamp = "2026-02-03T04:05:06.000Z";
  const project: Project = {
    id: newId.project(), name: "Queue", path: directory, createdAt: timestamp, updatedAt: timestamp,
  };
  const environment: Environment = {
    id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp,
  };
  const thread: Thread = {
    id: newId.thread(),
    projectId: project.id,
    environmentId: environment.id,
    mode: "chat",
    title: "Queue persistence",
    providerId: "fake",
    model: "fake-1",
    permissionMode: "ask",
    status: "idle",
    usage: EMPTY_USAGE,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  let store = new Store(database);
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(thread);
  const first = store.createQueuedTurn({
    id: "qturn_same_time_z",
    threadId: thread.id,
    text: "first",
    files: [resolve(directory, "first.txt")],
    clientMessageId: "queue-client-1",
    status: "pending",
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const second = store.createQueuedTurn({
    id: "qturn_same_time_a",
    threadId: thread.id,
    text: "second",
    status: "pending",
    createdAt: "2020-01-01T00:00:00.000Z",
    updatedAt: "2020-01-01T00:00:00.000Z",
  });
  assert.deepEqual(store.listQueuedTurns(thread.id).map((item) => item.id), [first.id, second.id]);
  assert.equal(store.getOldestPendingQueuedTurn(thread.id)?.id, first.id, "FIFO must ignore wall-clock rollback");
  assert.equal(first.version, 1);
  assert.ok((first.sequence ?? 0) < (second.sequence ?? 0));
  assert.equal(store.acquireQueuedTurnEditLease(
    thread.id,
    second.id,
    second.version,
    "expired-editor",
    "2020-01-01T00:00:00.000Z",
    "2020-01-01T00:00:01.000Z",
  ).outcome, "ok");
  assert.equal(store.updateQueuedTurnCas(
    { ...second, text: "must not win" },
    second.version,
    "expired-editor",
    "2020-01-01T00:00:02.000Z",
  ).outcome, "lease_expired");
  assert.equal(store.acquireQueuedTurnEditLease(
    thread.id,
    second.id,
    second.version,
    "successor-editor",
    "2020-01-01T00:00:02.000Z",
    "2099-01-01T00:00:00.000Z",
  ).outcome, "ok");
  assert.equal(store.releaseQueuedTurnEditLease(thread.id, second.id, "expired-editor").outcome, "lease_conflict");
  assert.equal(store.releaseQueuedTurnEditLease(thread.id, second.id, "successor-editor").outcome, "ok");
  assert.equal(store.getQueuedTurn(thread.id, first.id)?.text, "first");
  assert.equal(store.getQueuedTurnByClientMessageId(thread.id, "queue-client-1")?.id, first.id);
  assert.throws(() => store.createQueuedTurn({
    ...second,
    id: "qturn_duplicate_client",
    clientMessageId: "queue-client-1",
  }), /UNIQUE/u);
  store.close();

  store = new Store(database);
  try {
    assert.deepEqual(store.listQueuedTurns(thread.id).map((item) => item.text), ["first", "second"]);
    const editNow = nowIso();
    const editExpiry = new Date(Date.parse(editNow) + 30_000).toISOString();
    const leased = store.acquireQueuedTurnEditLease(thread.id, first.id, first.version, "editor-a", editNow, editExpiry);
    assert.equal(leased.outcome, "ok");
    assert.equal(store.acquireQueuedTurnEditLease(
      thread.id,
      first.id,
      first.version,
      "editor-b",
      editNow,
      editExpiry,
    ).outcome, "lease_conflict");
    const updated = { ...first, text: "edited", files: undefined, updatedAt: nowIso() };
    const saved = store.updateQueuedTurnCas(updated, first.version, "editor-a", editNow);
    assert.equal(saved.outcome, "ok");
    if (saved.outcome !== "ok") assert.fail("queue edit CAS did not succeed");
    assert.equal(saved.queuedTurn.version, first.version + 1);
    assert.equal(saved.queuedTurn.sequence, first.sequence);
    assert.equal(saved.queuedTurn.createdAt, first.createdAt);
    assert.equal(saved.queuedTurn.editLeaseExpiresAt, undefined);
    assert.equal(store.updateQueuedTurnCas(updated, first.version, undefined, editNow).outcome, "version_conflict");
    const failed = {
      ...saved.queuedTurn,
      status: "failed" as const,
      errorCode: "queued_attachment_unavailable",
      error: "attachment moved",
      updatedAt: nowIso(),
    };
    const storedFailed = store.updateQueuedTurn(failed);
    assert.deepEqual(store.getQueuedTurn(thread.id, first.id), storedFailed);
    const delivered = {
      ...storedFailed,
      status: "delivered" as const,
      errorCode: undefined,
      error: undefined,
      deliveredMessageId: "msg_delivered",
      updatedAt: nowIso(),
    };
    const storedDelivered = store.updateQueuedTurn(delivered);
    assert.deepEqual(store.listQueuedTurns(thread.id).map((item) => item.id), [second.id]);
    assert.equal(store.getQueuedTurnByClientMessageId(thread.id, "queue-client-1")?.deliveredMessageId, "msg_delivered");
    assert.equal(store.deleteQueuedTurn(
      thread.id,
      first.id,
      storedDelivered.version,
      undefined,
      editNow,
    ).outcome, "delivered");
    assert.equal(store.acquireQueuedTurnEditLease(
      thread.id,
      second.id,
      second.version,
      "delete-owner",
      editNow,
      editExpiry,
    ).outcome, "ok");
    assert.equal(store.deleteQueuedTurn(
      thread.id,
      second.id,
      second.version,
      undefined,
      editNow,
    ).outcome, "lease_conflict", "a lease-less tab cannot delete through an active editor");
    assert.equal(store.deleteQueuedTurn(
      thread.id,
      second.id,
      second.version,
      "other-editor",
      editNow,
    ).outcome, "lease_conflict", "a foreign lease token cannot authorize deletion");
    assert.equal(store.deleteQueuedTurn(
      thread.id,
      second.id,
      second.version + 1,
      "delete-owner",
      editNow,
    ).outcome, "version_conflict", "a lease never bypasses revision CAS");
    assert.equal(store.deleteQueuedTurn(
      thread.id,
      second.id,
      second.version,
      "delete-owner",
      editNow,
    ).outcome, "ok");
    assert.equal(store.deleteQueuedTurn(
      thread.id,
      second.id,
      second.version,
      "delete-owner",
      editNow,
    ).outcome, "not_found");
    assert.equal(store.deleteThread(thread.id), true);
    assert.deepEqual(store.listQueuedTurns(thread.id), [], "thread deletion must cascade queued turns");
    assert.equal(store.getQueuedTurn(thread.id, first.id), undefined, "thread deletion must cascade delivered tombstones");
  } finally {
    store.close();
  }
});

test("Store quarantines malformed legacy queue rows and keeps reads/admission bounded", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-queue-quarantine-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = resolve(directory, "test.db");
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(), name: "Queue quarantine", path: directory,
    createdAt: timestamp, updatedAt: timestamp,
  };
  const environment: Environment = {
    id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp,
  };
  const thread: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id,
    mode: "chat", title: "Queue quarantine", providerId: "fake", model: "fake-1",
    permissionMode: "ask", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
  let store = new Store(database);
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(thread);
  store.db.prepare(`
    INSERT INTO queued_turns (
      id, thread_id, text, files_json, client_message_id, status, error_code, last_error,
      delivered_message_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, ?)
  `).run(
    "qturn_corrupt_legacy", thread.id, "unsafe legacy task", '["ok",42]',
    "legacy-corrupt", timestamp, timestamp,
  );
  store.close();

  store = new Store(database);
  const snapshot = store.queueSnapshot(thread.id);
  assert.deepEqual({ total: snapshot.total, complete: snapshot.complete }, { total: 1, complete: true });
  assert.equal(snapshot.queue[0]?.status, "failed");
  assert.equal(snapshot.queue[0]?.errorCode, "queue_row_quarantined");
  assert.equal(snapshot.queue[0]?.wireTruncated, true);
  assert.equal(snapshot.queue[0]?.files, undefined);
  assert.equal(store.getOldestPendingQueuedTurn(thread.id), undefined, "quarantined input cannot reach a provider");
  assert.ok(store.queueAdmissionStats(thread.id).wireBytes <= 4 * 1024);
  const raw = store.db.prepare(
    "SELECT files_json, revision FROM queued_turns WHERE id = ?",
  ).get("qturn_corrupt_legacy") as { files_json: string; revision: number };
  assert.equal(raw.files_json, '["ok",42]', "raw evidence remains available for manual recovery");
  assert.equal(snapshot.queue[0]?.version, raw.revision, "the safe projection exposes the real CAS revision");
  const quarantinedVersion = snapshot.queue[0]!.version;
  store.close();

  store = new Store(database);
  try {
    const reopened = store.getQueuedTurn(thread.id, "qturn_corrupt_legacy");
    assert.equal(reopened?.version, quarantinedVersion, "restart never bumps an already quarantined revision");
    assert.equal(store.deleteQueuedTurn(
      thread.id,
      "qturn_corrupt_legacy",
      reopened!.version,
      undefined,
      nowIso(),
    ).outcome, "ok", "a quarantined wire row remains deletable with its projected CAS token");
  } finally {
    store.close();
  }
});

test("Store atomically claims child identity with its initial task and migrates legacy claims fail-closed", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-child-claim-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = resolve(directory, "test.db");
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(), name: "Child claims", path: directory,
    createdAt: timestamp, updatedAt: timestamp,
  };
  const environment: Environment = {
    id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp,
  };
  const parent: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id,
    mode: "chief", title: "Chief", providerId: "glm", model: "glm-5.3",
    permissionMode: "read_only", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
  const child: Thread = {
    ...parent, id: newId.thread(), parentId: parent.id, mode: "child", title: "Audit child",
  };
  const task = "Audit the transaction";
  const deliveryClientMessageId = "child-spawn:atomic-test";
  const queued = {
    id: newId.queuedTurn(), threadId: child.id, text: task,
    clientMessageId: deliveryClientMessageId, status: "pending" as const,
    createdAt: timestamp, updatedAt: timestamp,
  };
  const fingerprint = "a".repeat(64);
  let store = new Store(database);
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(parent);
  const created = store.createChildForRequest(
    parent.id, "provider-tool-call-1", fingerprint, task, child, queued,
  );
  assert.equal(created.created, true);
  assert.equal(store.getThread(child.id)?.parentId, parent.id);
  assert.equal(store.getOldestPendingQueuedTurn(child.id)?.text, task);
  const loserChild = { ...child, id: newId.thread() };
  const replay = store.createChildForRequest(
    parent.id,
    "provider-tool-call-1",
    fingerprint,
    task,
    loserChild,
    { ...queued, id: newId.queuedTurn(), threadId: loserChild.id },
  );
  assert.equal(replay.created, false);
  assert.equal(replay.child.id, child.id);
  assert.equal(store.listThreads().filter((thread) => thread.parentId === parent.id).length, 1);
  store.close();

  const legacy = new DatabaseSync(database);
  legacy.exec(`
    ALTER TABLE child_spawns DROP COLUMN request_fingerprint;
    ALTER TABLE child_spawns DROP COLUMN initial_task;
    ALTER TABLE child_spawns DROP COLUMN queue_turn_id;
    ALTER TABLE child_spawns DROP COLUMN delivery_client_message_id;
  `);
  legacy.close();

  store = new Store(database);
  try {
    const columns = store.db.prepare("PRAGMA table_info(child_spawns)").all() as Array<{ name: string }>;
    for (const name of ["request_fingerprint", "initial_task", "queue_turn_id", "delivery_client_message_id"]) {
      assert.ok(columns.some((column) => column.name === name), `${name} migration was not installed`);
    }
    const legacyClaim = store.getChildSpawnRequest(parent.id, "provider-tool-call-1");
    assert.equal(legacyClaim?.child.id, child.id);
    assert.equal(legacyClaim?.requestFingerprint, undefined, "legacy identity cannot be asserted as an exact replay");
    assert.equal(legacyClaim?.initialTask, undefined, "legacy task cannot be reconstructed speculatively");
  } finally {
    store.close();
  }
});

test("Store atomically forks durable transcript with fresh message identity and idempotent replay", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-fork-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = "2026-05-01T10:00:00.000Z";
  const project: Project = { id: newId.project(), name: "Fork", path: directory, createdAt: timestamp, updatedAt: timestamp };
  const environment: Environment = { id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp };
  const source: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id, mode: "chat", title: "Source",
    providerId: "fake", model: "fake-1", permissionMode: "ask", reasoningEffort: "high", status: "error",
    providerSessionId: "native-source", usage: { inputTokens: 17, outputTokens: 9 }, lastError: "old failure",
    createdAt: timestamp, updatedAt: timestamp,
  };
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(source);
  const first = store.createMessage({
    id: newId.message(), threadId: source.id, role: "user", blocks: [{ type: "text", text: "before fork" }],
    clientMessageId: "source-client-id", createdAt: timestamp,
  });
  const second = store.createMessage({
    id: newId.message(), threadId: source.id, role: "assistant", blocks: [{ type: "text", text: "source answer" }],
    usage: { inputTokens: 17, outputTokens: 9 }, createdAt: timestamp,
  });
  store.createQueuedTurn({
    id: newId.queuedTurn(), threadId: source.id, text: "do not copy", status: "pending",
    createdAt: timestamp, updatedAt: timestamp,
  });

  const forkTimestamp = "2026-05-01T10:01:00.000Z";
  const branch: Thread = {
    ...source,
    id: newId.thread(),
    title: "Source — ветка",
    status: "idle",
    providerSessionId: undefined,
    lastError: undefined,
    createdAt: forkTimestamp,
    updatedAt: forkTimestamp,
  };
  const failedCandidate = { ...branch, id: newId.thread(), title: "Rollback branch" };
  const database = (store as unknown as { db: DatabaseSync }).db;
  database.exec(`
    CREATE TRIGGER fail_forced_transcript_copy
    BEFORE INSERT ON messages
    WHEN NEW.thread_id = '${failedCandidate.id}'
    BEGIN
      SELECT RAISE(ABORT, 'forced transcript copy failure');
    END
  `);
  assert.throws(() => store.forkThread(source.id, failedCandidate, "fork-request-failed"), /forced transcript copy failure/u);
  database.exec("DROP TRIGGER fail_forced_transcript_copy");
  assert.equal(store.getThread(failedCandidate.id), undefined, "failed transcript copy rolls back the target thread");
  assert.equal(store.getForkedThread(source.id, "fork-request-failed"), undefined, "failed fork leaves no idempotency record");

  const createMessage = store.createMessage.bind(store);
  store.createMessage = () => {
    throw new Error("fork must copy raw rows inside SQLite");
  };
  const result = (() => {
    try {
      return store.forkThread(source.id, branch, "fork-request-1");
    } finally {
      store.createMessage = createMessage;
    }
  })();
  assert.deepEqual(result, { thread: branch, created: true });
  const copied = store.listMessages(branch.id);
  assert.deepEqual(copied.map((message) => message.role), ["user", "assistant"]);
  assert.deepEqual(copied.map((message) => message.blocks), [first.blocks, second.blocks]);
  assert.deepEqual(copied.map((message) => message.usage), [undefined, second.usage]);
  assert.ok(copied.every((message) => message.threadId === branch.id));
  assert.ok(copied.every((message) => message.clientMessageId === undefined));
  assert.notDeepEqual(copied.map((message) => message.id), [first.id, second.id]);
  assert.deepEqual(
    copied.map((message) => message.sequence),
    [first.sequence, second.sequence],
    "fork preserves durable transcript ordering without consulting rowid",
  );
  assert.deepEqual(store.listQueuedTurns(branch.id), []);

  const duplicateCandidate = { ...branch, id: newId.thread(), title: "Must not exist" };
  assert.deepEqual(store.forkThread(source.id, duplicateCandidate, "fork-request-1"), {
    thread: { ...branch, parentId: undefined },
    created: false,
  });
  assert.equal(store.getThread(duplicateCandidate.id), undefined);
  assert.equal(store.listThreads(project.id).length, 2);
});

test("Store forks oversized corrupt legacy message JSON without materializing it in JavaScript", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-fork-raw-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = { id: newId.project(), name: "Raw fork", path: directory, createdAt: timestamp, updatedAt: timestamp };
  const environment: Environment = { id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp };
  const source: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id, mode: "chat", title: "Legacy source",
    providerId: "fake", model: "fake-1", permissionMode: "ask", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
  const branch: Thread = { ...source, id: newId.thread(), title: "Raw branch" };
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(source);
  const database = (store as unknown as { db: DatabaseSync }).db;
  const hostileJson = `not-json:${"x".repeat(4 * 1024 * 1024)}`;
  database.prepare(`
    INSERT INTO messages (id, thread_id, sequence, role, blocks_json, client_message_id, usage_json, created_at)
    VALUES (?, ?, 1, 'assistant', ?, 'legacy-key', NULL, ?)
  `).run(newId.message(), source.id, hostileJson, timestamp);

  assert.deepEqual(store.forkThread(source.id, branch), { thread: branch, created: true });
  const copied = database.prepare(`
    SELECT blocks_json, client_message_id FROM messages WHERE thread_id = ?
  `).get(branch.id) as { blocks_json: string; client_message_id: string | null };
  assert.equal(copied.blocks_json, hostileJson);
  assert.equal(copied.client_message_id, null);
});

test("Store atomically deduplicates project-scoped thread creation requests", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-create-request-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = { id: newId.project(), name: "Create", path: directory, createdAt: timestamp, updatedAt: timestamp };
  const environment: Environment = { id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp };
  const first: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id, mode: "chat", title: "First",
    providerId: "fake", model: "fake-1", permissionMode: "ask", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
  store.createProject(project);
  store.createEnvironment(environment);

  assert.deepEqual(
    store.createThreadForRequest(first, "create-1", "fingerprint-a", "  preserve this prompt  "),
    {
      thread: first,
      requestFingerprint: "fingerprint-a",
      initialPrompt: "  preserve this prompt  ",
      created: true,
    },
  );
  const retry = store.createThreadForRequest(
    { ...first, id: newId.thread(), title: "Duplicate" },
    "create-1",
    "fingerprint-b",
    "different candidate prompt",
  );
  assert.equal(retry.created, false);
  assert.equal(retry.thread.id, first.id);
  assert.equal(retry.requestFingerprint, "fingerprint-a");
  assert.equal(retry.initialPrompt, "  preserve this prompt  ");
  assert.equal(store.getCreatedThreadRequest(project.id, "create-1")?.requestFingerprint, "fingerprint-a");
  assert.equal(store.getCreatedThreadRequest(project.id, "create-1")?.initialPrompt, "  preserve this prompt  ");
  assert.equal(store.listThreads(project.id).length, 1);
  assert.equal(store.hasPendingInitialThreadPrompt(first.id), true);
  assert.equal(store.isThreadPristineForCreationRecovery(first.id), true);

  assert.throws(
    () => store.createThreadForRequest(
      { ...first, id: newId.thread(), title: "Oversized" },
      "create-oversized",
      "fingerprint-oversized",
      "x".repeat(API_LIMITS.messageChars + 1),
    ),
    /durable character limit/u,
  );
  assert.equal(store.listThreads(project.id).length, 1, "rejected durable prompts cannot leave a thread");

  store.createMessage({
    id: newId.message(),
    threadId: first.id,
    role: "user",
    blocks: [{ type: "text", text: "  preserve this prompt  " }],
    clientMessageId: "thread-create:create-1",
    createdAt: timestamp,
  });
  assert.equal(store.hasPendingInitialThreadPrompt(first.id), false, "stable acceptance settles the creation gap");
  assert.equal(store.isThreadPristineForCreationRecovery(first.id), false);

  assert.equal(store.deleteThread(first.id), true);
  assert.equal(store.getCreatedThread(project.id, "create-1"), undefined, "idempotency record cascades with its target");
});

test("Store atomically claims project-scoped environment creation requests", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-environment-request-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(), name: "Environments", path: directory, createdAt: timestamp, updatedAt: timestamp,
  };
  const first: Environment = {
    id: newId.environment(), projectId: project.id, kind: "worktree",
    path: resolve(directory, "worktree-first"), branch: "ff/first", createdAt: timestamp,
  };
  const loser: Environment = {
    id: newId.environment(), projectId: project.id, kind: "worktree",
    path: resolve(directory, "worktree-loser"), branch: "ff/loser", createdAt: timestamp,
  };
  store.createProject(project);
  store.createEnvironment(first);
  store.createEnvironment(loser);

  assert.throws(
    () => store.claimEnvironmentRequest(project.id, "environment-create-1", "env_missing", timestamp),
    /does not belong to project/u,
  );
  assert.equal(store.getCreatedEnvironment(project.id, "environment-create-1"), undefined);
  assert.deepEqual(store.claimEnvironmentRequest(project.id, "environment-create-1", first.id, timestamp), {
    environment: first,
    claimed: true,
  });
  const replay = store.claimEnvironmentRequest(project.id, "environment-create-1", loser.id, timestamp);
  assert.equal(replay.claimed, false);
  assert.equal(replay.environment.id, first.id);
  assert.equal(store.getCreatedEnvironment(project.id, "environment-create-1")?.id, first.id);

  assert.equal(store.deleteEnvironment(first.id), true);
  assert.equal(
    store.getCreatedEnvironment(project.id, "environment-create-1"),
    undefined,
    "environment idempotency record cascades with its target",
  );
  assert.deepEqual(store.claimEnvironmentRequest(project.id, "environment-create-1", loser.id, timestamp), {
    environment: loser,
    claimed: true,
  });

  const secondProject: Project = {
    ...project,
    id: newId.project(),
    name: "Other project",
    path: resolve(directory, "other-project"),
  };
  const secondProjectEnvironment: Environment = {
    ...first,
    id: newId.environment(),
    projectId: secondProject.id,
    path: resolve(directory, "other-worktree"),
    branch: "ff/other",
  };
  store.createProject(secondProject);
  store.createEnvironment(secondProjectEnvironment);
  assert.deepEqual(
    store.claimEnvironmentRequest(secondProject.id, "environment-create-1", secondProjectEnvironment.id, timestamp),
    { environment: secondProjectEnvironment, claimed: true },
    "the same request id is independent in another project",
  );
});

test("Store rejects corrupt persisted enums and JSON instead of trusting casts", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-validation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = { id: newId.project(), name: "Validation", path: directory, createdAt: timestamp, updatedAt: timestamp };
  const environment: Environment = { id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp };
  const thread: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id, mode: "chat", title: "Validation",
    providerId: "fake", model: "fake-1", permissionMode: "ask", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(thread);
  const message = store.createMessage({
    id: newId.message(), threadId: thread.id, role: "assistant", blocks: [{ type: "text", text: "ok" }], createdAt: timestamp,
  });

  store.db.prepare("UPDATE threads SET permission_mode = ? WHERE id = ?").run("unsafe", thread.id);
  assert.throws(() => store.getThread(thread.id), /Invalid persisted thread\.permission_mode/);
  store.db.prepare("UPDATE threads SET permission_mode = ? WHERE id = ?").run("ask", thread.id);
  store.db.prepare("UPDATE messages SET blocks_json = ? WHERE id = ?").run(
    JSON.stringify([{ type: "tool_call", id: "tool", name: "read", status: "unknown" }]),
    message.id,
  );
  assert.throws(() => store.listMessages(thread.id), /message\.blocks_json\[0\]\.status/);
});

test("Store transcript cursor returns stable chronological pages by durable sequence", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-message-page-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = { id: newId.project(), name: "Page", path: directory, createdAt: timestamp, updatedAt: timestamp };
  const environment: Environment = { id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp };
  const thread: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id, mode: "chat", title: "Page",
    providerId: "fake", model: "fake-1", permissionMode: "ask", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(thread);
  for (let index = 1; index <= 5; index++) {
    store.createMessage({
      id: `msg_page_${index}`,
      threadId: thread.id,
      role: "user",
      blocks: [{ type: "text", text: String(index) }],
      createdAt: timestamp,
    });
  }

  const newest = store.listMessagesPage(thread.id, { limit: 2 });
  assert.deepEqual(newest.messages.map((message) => message.id), ["msg_page_4", "msg_page_5"]);
  assert.equal(newest.hasMore, true);
  const middle = store.listMessagesPage(thread.id, { limit: 2, beforeSequence: newest.nextBeforeSequence });
  assert.deepEqual(middle.messages.map((message) => message.id), ["msg_page_2", "msg_page_3"]);
  assert.equal(middle.hasMore, true);
  const oldest = store.listMessagesPage(thread.id, { limit: 2, beforeSequence: middle.nextBeforeSequence });
  assert.deepEqual(oldest.messages.map((message) => message.id), ["msg_page_1"]);
  assert.equal(oldest.hasMore, false);
});

test("bounded transcript queries use durable sequence indexes without sorting full history", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-message-plan-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = { id: newId.project(), name: "Plan", path: directory, createdAt: timestamp, updatedAt: timestamp };
  const environment: Environment = { id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp };
  const thread: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id, mode: "chat", title: "Plan",
    providerId: "fake", model: "fake-1", permissionMode: "ask", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(thread);
  for (let index = 1; index <= 8; index++) {
    store.createMessage({
      id: `msg_plan_${index}`,
      threadId: thread.id,
      role: index % 2 === 0 ? "assistant" : "user",
      blocks: [{ type: "text", text: String(index) }],
      createdAt: timestamp,
    });
  }

  const explain = (sql: string, ...parameters: Array<string | number>): string =>
    (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters) as Array<{ detail: string }>)
      .map((row) => row.detail)
      .join("\n");
  const recent = explain(
    "SELECT id FROM messages WHERE thread_id = ? ORDER BY sequence DESC LIMIT ?",
    thread.id,
    4,
  );
  const page = explain(
    "SELECT id FROM messages WHERE thread_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?",
    thread.id,
    7,
    4,
  );
  const latestAssistant = explain(
    "SELECT id FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY sequence DESC LIMIT 1",
    thread.id,
  );

  for (const plan of [recent, page, latestAssistant]) {
    assert.doesNotMatch(plan, /USE TEMP B-TREE|SCAN messages/iu);
  }
  assert.match(recent, /messages_thread_sequence_idx/iu);
  assert.match(page, /messages_thread_sequence_idx/iu);
  assert.match(latestAssistant, /messages_thread_role_sequence_idx/iu);
});

test("bounded transcript reads do not parse oversized legacy message JSON", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-message-read-budget-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = { id: newId.project(), name: "Read budget", path: directory, createdAt: timestamp, updatedAt: timestamp };
  const environment: Environment = { id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp };
  const thread: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id, mode: "chat", title: "Read budget",
    providerId: "fake", model: "fake-1", permissionMode: "ask", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(thread);
  const message = store.createMessage({
    id: newId.message(),
    threadId: thread.id,
    role: "assistant",
    blocks: [{ type: "text", text: "x".repeat(3 * 1024 * 1024) }],
    createdAt: timestamp,
  });

  const persistedBytes = store.db.prepare(
    "SELECT length(CAST(blocks_json AS BLOB)) AS bytes FROM messages WHERE id = ?",
  ).get(message.id) as { bytes: number };
  assert.ok(persistedBytes.bytes > 3 * 1024 * 1024, "the durable legacy payload remains intact");

  const expectedDiagnostic = [{
    type: "error",
    message: "Сообщение сохранено, но слишком велико для безопасной загрузки в интерфейс.",
  }];
  assert.deepEqual(store.listMessagesPage(thread.id, { limit: 10 }).messages[0]?.blocks, expectedDiagnostic);
  assert.deepEqual(store.listRecentMessages(thread.id, 10)[0]?.blocks, expectedDiagnostic);
  assert.deepEqual(store.latestAssistantMessage(thread.id)?.blocks, expectedDiagnostic);
});

test("transcript readers stop at an aggregate byte budget with a stable cursor", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-message-page-budget-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = { id: newId.project(), name: "Page budget", path: directory, createdAt: timestamp, updatedAt: timestamp };
  const environment: Environment = { id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp };
  const thread: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id, mode: "chat", title: "Page budget",
    providerId: "fake", model: "fake-1", permissionMode: "ask", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(thread);
  for (let index = 1; index <= 3; index++) {
    store.createMessage({
      id: `msg_budget_${index}`,
      threadId: thread.id,
      role: "assistant",
      blocks: [{ type: "text", text: String(index).repeat(2_500_000) }],
      createdAt: timestamp,
    });
  }

  const newest = store.listMessagesPage(thread.id, { limit: 10 });
  assert.deepEqual(newest.messages.map((message) => message.id), ["msg_budget_2", "msg_budget_3"]);
  assert.equal(newest.hasMore, true);
  assert.deepEqual(
    store.listMessagesPage(thread.id, { limit: 10, beforeSequence: newest.nextBeforeSequence }).messages.map((message) => message.id),
    ["msg_budget_1"],
  );
  assert.deepEqual(store.listRecentMessages(thread.id, 10).map((message) => message.id), ["msg_budget_2", "msg_budget_3"]);
});

test("worktree creation intents persist an exact plan and enforce CAS state transitions", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-worktree-intent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(), name: "Intent", path: directory, createdAt: timestamp, updatedAt: timestamp,
  };
  const environment: Environment = {
    id: newId.environment(), projectId: project.id, kind: "worktree",
    path: resolve(directory, "worktree"), branch: "ff/intent", createdAt: timestamp,
  };
  const fingerprint = "a".repeat(64);
  const intent: WorktreeCreationIntent = {
    scope: "thread",
    scopeId: "thread-scope",
    requestKey: "request-key",
    clientRequestId: "client-request",
    requestFingerprint: fingerprint,
    environment,
    expectedHead: "b".repeat(40),
    state: "planned",
  };
  const key = {
    scope: intent.scope,
    scopeId: intent.scopeId,
    requestKey: intent.requestKey,
    requestFingerprint: fingerprint,
  } as const;
  store.createProject(project);

  assert.deepEqual(store.createOrGetWorktreeCreationIntent(intent), { intent, created: true });
  assert.deepEqual(store.createOrGetWorktreeCreationIntent(intent), { intent, created: false });
  assert.deepEqual(store.getWorktreeCreationIntentByEnvironment(environment.id), intent);
  assert.throws(
    () => store.createOrGetWorktreeCreationIntent({ ...intent, expectedHead: "c".repeat(40) }),
    (error) => error instanceof WorktreeCreationIntentConflictError
      && error.code === "worktree_intent_payload_mismatch",
  );
  assert.throws(
    () => store.markWorktreeCreationIntentEnvironmentReady(key),
    (error) => error instanceof WorktreeCreationIntentConflictError
      && error.code === "worktree_intent_state_conflict",
  );

  store.createEnvironment(environment);
  assert.equal(store.markWorktreeCreationIntentEnvironmentReady(key).state, "environment_ready");
  assert.equal(store.listRecoverableWorktreeCreationIntents(1)[0]?.environment.id, environment.id);
  assert.throws(() => store.listRecoverableWorktreeCreationIntents(257), /between 1 and 256/u);

  const compensated = store.compensateWorktreeCreationIntent(key, "not claimed");
  assert.equal(compensated.state, "compensated");
  assert.equal(compensated.error, "not claimed");
  assert.deepEqual(store.listRecoverableWorktreeCreationIntents(), []);
  assert.equal(store.resumeCompensatedWorktreeCreationIntent(key).state, "planned");
  const blocked = store.blockWorktreeCreationIntent(key, "x".repeat(20_000));
  assert.equal(blocked.state, "blocked");
  assert.ok(Buffer.byteLength(blocked.error!, "utf8") <= 8 * 1024);
  assert.throws(
    () => store.resumeCompensatedWorktreeCreationIntent(key),
    (error) => error instanceof WorktreeCreationIntentConflictError
      && error.code === "worktree_intent_state_conflict",
  );
});

test("worktree compensation durably closes thread admission before Git cleanup", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-worktree-compensation-barrier-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(), name: "Compensation barrier", path: directory,
    createdAt: timestamp, updatedAt: timestamp,
  };
  const environment: Environment = {
    id: newId.environment(), projectId: project.id, kind: "worktree",
    path: resolve(directory, "worktree"), branch: "ff/compensation-barrier", createdAt: timestamp,
  };
  const intent: WorktreeCreationIntent = {
    scope: "thread",
    scopeId: project.id,
    requestKey: "isolated-thread",
    requestFingerprint: "9".repeat(64),
    environment,
    expectedHead: "8".repeat(40),
    state: "planned",
  };
  const key = {
    scope: intent.scope,
    scopeId: intent.scopeId,
    requestKey: intent.requestKey,
    requestFingerprint: intent.requestFingerprint,
  } as const;
  const candidate: Thread = {
    id: `thr_${environment.id.slice(4)}`,
    projectId: project.id,
    environmentId: environment.id,
    mode: "chat",
    title: "Exact owner",
    providerId: "fake",
    model: "fake-1",
    permissionMode: "read_only",
    reasoningEffort: "default",
    status: "idle",
    usage: EMPTY_USAGE,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  store.createProject(project);
  store.createOrGetWorktreeCreationIntent(intent);
  store.createEnvironment(environment);
  store.markWorktreeCreationIntentEnvironmentReady(key);
  assert.equal(store.hasUnretiredWorktreeCreationIntent(project.id), true);
  assert.throws(
    () => store.createThread({ ...candidate, id: newId.thread() }),
    (error) => error instanceof WorktreeCreationIntentConflictError
      && error.code === "worktree_intent_state_conflict",
    "an arbitrary thread cannot steal an unclaimed worktree",
  );

  const leased = store.beginWorktreeCompensation(key, timestamp);
  assert.equal(leased.compensationStartedAt, timestamp);
  assert.throws(
    () => store.finalizeThreadWorktreeIntent(key, candidate),
    (error) => error instanceof WorktreeCreationIntentConflictError
      && error.code === "worktree_intent_state_conflict",
    "the intended owner cannot race a compensation lease",
  );
  assert.equal(store.getThread(candidate.id), undefined);

  const compensated = store.compensateWorktreeCreationIntent(key, "cleanup complete");
  assert.equal(compensated.state, "compensated");
  assert.equal(compensated.compensationStartedAt, undefined);
  assert.equal(store.hasUnretiredWorktreeCreationIntent(project.id), false);
});

test("explicit claimed-worktree deletion retires its project recovery marker atomically", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-worktree-retire-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(), name: "Retire", path: directory,
    createdAt: timestamp, updatedAt: timestamp,
  };
  const environment: Environment = {
    id: newId.environment(), projectId: project.id, kind: "worktree",
    path: resolve(directory, "worktree"), branch: "ff/retire", createdAt: timestamp,
  };
  const intent: WorktreeCreationIntent = {
    scope: "environment",
    scopeId: project.id,
    requestKey: "environment-request",
    requestFingerprint: "7".repeat(64),
    environment,
    expectedHead: "6".repeat(40),
    state: "planned",
  };
  const key = {
    scope: intent.scope,
    scopeId: intent.scopeId,
    requestKey: intent.requestKey,
    requestFingerprint: intent.requestFingerprint,
  } as const;
  store.createProject(project);
  store.createOrGetWorktreeCreationIntent(intent);
  store.createEnvironment(environment);
  store.markWorktreeCreationIntentEnvironmentReady(key);
  store.finalizeEnvironmentWorktreeIntent(key);

  assert.equal(store.deleteEnvironmentAndRetireWorktreeIntent(environment.id), true);
  assert.equal(store.getEnvironment(environment.id), undefined);
  const retired = store.getWorktreeCreationIntent(intent.scope, intent.scopeId, intent.requestKey);
  assert.equal(retired?.state, "compensated");
  assert.equal(retired?.ownerId, undefined);
  assert.equal(store.hasUnretiredWorktreeCreationIntent(project.id), false);
});

test("environment worktree finalization atomically binds the request and intent", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-worktree-environment-finalize-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(), name: "Environment intent", path: directory, createdAt: timestamp, updatedAt: timestamp,
  };
  const environment: Environment = {
    id: newId.environment(), projectId: project.id, kind: "worktree",
    path: resolve(directory, "worktree"), branch: "ff/environment", createdAt: timestamp,
  };
  const fingerprint = "d".repeat(64);
  const intent: WorktreeCreationIntent = {
    scope: "environment",
    scopeId: project.id,
    requestKey: "environment-request",
    clientRequestId: "environment-client-request",
    requestFingerprint: fingerprint,
    environment,
    expectedHead: "e".repeat(40),
    state: "planned",
  };
  const key = {
    scope: intent.scope,
    scopeId: intent.scopeId,
    requestKey: intent.requestKey,
    requestFingerprint: fingerprint,
  } as const;
  store.createProject(project);
  store.createOrGetWorktreeCreationIntent(intent);
  store.createEnvironment(environment);
  store.markWorktreeCreationIntentEnvironmentReady(key);

  const finalized = store.finalizeEnvironmentWorktreeIntent(key, intent.clientRequestId);
  assert.equal(finalized.created, true);
  assert.equal(finalized.environment.id, environment.id);
  assert.equal(finalized.intent.state, "claimed");
  assert.equal(finalized.intent.ownerId, environment.id);
  assert.deepEqual(store.getCreatedEnvironmentRequest(project.id, intent.clientRequestId!), {
    environment,
    requestFingerprint: fingerprint,
  });
  assert.equal(store.listRecoverableWorktreeCreationIntents().length, 0);
  assert.equal(store.finalizeEnvironmentWorktreeIntent(key, intent.clientRequestId).created, false);

  store.db.prepare(`
    UPDATE environment_creations SET request_fingerprint = NULL
    WHERE project_id = ? AND client_request_id = ?
  `).run(project.id, intent.clientRequestId!);
  assert.throws(
    () => store.finalizeEnvironmentWorktreeIntent(key, intent.clientRequestId),
    (error) => error instanceof WorktreeCreationIntentConflictError
      && error.code === "worktree_intent_legacy_unverifiable",
  );
});

test("thread worktree finalization rolls back thread and claim together on failure", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-worktree-thread-finalize-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(), name: "Thread intent", path: directory, createdAt: timestamp, updatedAt: timestamp,
  };
  const environment: Environment = {
    id: newId.environment(), projectId: project.id, kind: "worktree",
    path: resolve(directory, "worktree"), branch: "ff/thread", createdAt: timestamp,
  };
  const fingerprint = "f".repeat(64);
  const intent: WorktreeCreationIntent = {
    scope: "thread",
    scopeId: "thread-request-scope",
    requestKey: "thread-request",
    clientRequestId: "thread-client-request",
    requestFingerprint: fingerprint,
    environment,
    expectedHead: "1".repeat(40),
    state: "planned",
  };
  const key = {
    scope: intent.scope,
    scopeId: intent.scopeId,
    requestKey: intent.requestKey,
    requestFingerprint: fingerprint,
  } as const;
  const thread: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id, mode: "chat", title: "Atomic",
    providerId: "fake", model: "fake-1", permissionMode: "ask", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
  store.createProject(project);
  store.createOrGetWorktreeCreationIntent(intent);
  store.createEnvironment(environment);
  store.markWorktreeCreationIntentEnvironmentReady(key);
  store.db.exec(`
    CREATE TRIGGER fail_thread_creation_claim
    BEFORE INSERT ON thread_creations
    BEGIN SELECT RAISE(ABORT, 'forced thread claim failure'); END;
  `);
  assert.throws(
    () => store.finalizeThreadWorktreeIntent(
      key,
      thread,
      { clientRequestId: intent.clientRequestId, initialPrompt: "build safely" },
    ),
    /forced thread claim failure/u,
  );
  assert.equal(store.getThread(thread.id), undefined, "thread insert shares the failed transaction");
  assert.equal(store.getWorktreeCreationIntent(intent.scope, intent.scopeId, intent.requestKey)?.state, "environment_ready");
  store.db.exec("DROP TRIGGER fail_thread_creation_claim");

  const finalized = store.finalizeThreadWorktreeIntent(
    key,
    thread,
    { clientRequestId: intent.clientRequestId, initialPrompt: "build safely" },
  );
  assert.equal(finalized.created, true);
  assert.equal(finalized.thread.id, thread.id);
  assert.equal(finalized.initialPrompt, "build safely");
  assert.equal(finalized.intent.state, "claimed");
  assert.equal(finalized.intent.ownerId, thread.id);
  assert.equal(store.findThreadByEnvironmentId(environment.id)?.id, thread.id);
  assert.deepEqual(store.getCreatedThreadRequest(project.id, intent.clientRequestId!), {
    thread: { ...thread, parentId: undefined, reasoningEffort: "default", providerSessionId: undefined, lastError: undefined },
    requestFingerprint: fingerprint,
    initialPrompt: "build safely",
  });
  assert.equal(store.finalizeThreadWorktreeIntent(
    key,
    { ...thread, id: newId.thread() },
    { clientRequestId: intent.clientRequestId, initialPrompt: "build safely" },
  ).created, false);
});

test("child worktree finalization atomically persists delivery and exact tool-call replay", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-worktree-child-finalize-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(), name: "Child intent", path: directory, createdAt: timestamp, updatedAt: timestamp,
  };
  const checkout: Environment = {
    id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp,
  };
  const environment: Environment = {
    id: newId.environment(), projectId: project.id, kind: "worktree",
    path: resolve(directory, "child-worktree"), branch: "ff/child", createdAt: timestamp,
  };
  const parent: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: checkout.id, mode: "chief", title: "Chief",
    providerId: "fake", model: "fake-1", permissionMode: "ask", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
  const child: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id, parentId: parent.id,
    mode: "child", title: "Child", providerId: "fake", model: "fake-1", permissionMode: "read_only",
    status: "idle", usage: EMPTY_USAGE, createdAt: timestamp, updatedAt: timestamp,
  };
  const requestId = "provider-tool-call-1";
  const fingerprint = "3".repeat(64);
  const initialTask = "review the isolated change";
  const queuedTurn = {
    id: newId.queuedTurn(), threadId: child.id, text: initialTask,
    clientMessageId: "child-delivery-1", status: "pending" as const,
    createdAt: timestamp, updatedAt: timestamp,
  };
  const intent: WorktreeCreationIntent = {
    scope: "child",
    scopeId: parent.id,
    requestKey: requestId,
    requestFingerprint: fingerprint,
    environment,
    expectedHead: "4".repeat(40),
    state: "planned",
  };
  const key = {
    scope: intent.scope,
    scopeId: intent.scopeId,
    requestKey: intent.requestKey,
    requestFingerprint: fingerprint,
  } as const;
  store.createProject(project);
  store.createEnvironment(checkout);
  store.createThread(parent);
  store.createOrGetWorktreeCreationIntent(intent);
  store.createEnvironment(environment);
  store.markWorktreeCreationIntentEnvironmentReady(key);
  store.db.exec(`
    CREATE TRIGGER fail_child_spawn_claim
    BEFORE INSERT ON child_spawns
    BEGIN SELECT RAISE(ABORT, 'forced child spawn claim failure'); END;
  `);
  assert.throws(
    () => store.finalizeChildWorktreeIntent(
      key, parent.id, requestId, initialTask, child, queuedTurn,
    ),
    /forced child spawn claim failure/u,
  );
  assert.equal(store.getThread(child.id), undefined);
  assert.equal(store.getQueuedTurn(child.id, queuedTurn.id), undefined);
  assert.equal(store.getWorktreeCreationIntent("child", parent.id, requestId)?.state, "environment_ready");
  store.db.exec("DROP TRIGGER fail_child_spawn_claim");

  const finalized = store.finalizeChildWorktreeIntent(
    key, parent.id, requestId, initialTask, child, queuedTurn,
  );
  assert.equal(finalized.created, true);
  assert.equal(finalized.child.id, child.id);
  assert.equal(finalized.queueTurnId, queuedTurn.id);
  assert.equal(finalized.intent.state, "claimed");
  assert.equal(finalized.intent.ownerId, child.id);
  const replay = store.finalizeChildWorktreeIntent(
    key,
    parent.id,
    requestId,
    initialTask,
    child,
    queuedTurn,
  );
  assert.equal(replay.created, false);
  assert.equal(replay.child.id, child.id);
  assert.equal(replay.queueTurnId, queuedTurn.id);

  const persistedQueuedTurn = store.getQueuedTurn(child.id, queuedTurn.id);
  assert.ok(persistedQueuedTurn);
  assert.equal(store.deleteQueuedTurn(
    child.id,
    queuedTurn.id,
    persistedQueuedTurn.version,
    undefined,
    nowIso(),
  ).outcome, "ok");
  const replayAfterQueueCleanup = store.finalizeChildWorktreeIntent(
    key, parent.id, requestId, initialTask, child, queuedTurn,
  );
  assert.equal(replayAfterQueueCleanup.created, false);
  assert.equal(replayAfterQueueCleanup.child.id, child.id);
  assert.equal(replayAfterQueueCleanup.queueTurnId, undefined);

  store.db.prepare(`
    UPDATE child_spawns SET request_fingerprint = NULL
    WHERE parent_thread_id = ? AND request_id = ?
  `).run(parent.id, requestId);
  assert.throws(
    () => store.finalizeChildWorktreeIntent(
      key, parent.id, requestId, initialTask, child, queuedTurn,
    ),
    (error) => error instanceof WorktreeCreationIntentConflictError
      && error.code === "worktree_intent_legacy_unverifiable",
  );
});

test("fingerprint record getters preserve proof and expose unverifiable legacy claims", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-store-request-fingerprints-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  t.after(() => store.close());
  const timestamp = nowIso();
  const fingerprint = "2".repeat(64);
  const project: Project = {
    id: newId.project(), name: "Proof", path: directory, createdAt: timestamp, updatedAt: timestamp,
  };
  const environment: Environment = {
    id: newId.environment(), projectId: project.id, kind: "checkout", path: directory, createdAt: timestamp,
  };
  const source: Thread = {
    id: newId.thread(), projectId: project.id, environmentId: environment.id, mode: "chat", title: "Source",
    providerId: "fake", model: "fake-1", permissionMode: "ask", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(source);
  const message = store.createMessage({
    id: newId.message(), threadId: source.id, role: "user", blocks: [{ type: "text", text: "message" }],
    clientMessageId: "message-request", createdAt: timestamp,
  }, fingerprint);
  const queuedTurn = store.createQueuedTurn({
    id: newId.queuedTurn(), threadId: source.id, text: "queued", clientMessageId: "queue-request",
    status: "pending", createdAt: timestamp, updatedAt: timestamp,
  }, fingerprint);
  const fork: Thread = { ...source, id: newId.thread(), title: "Fork" };
  store.forkThread(source.id, fork, "fork-request", fingerprint);

  assert.deepEqual(store.getMessageRequestByClientMessageId(source.id, "message-request"), {
    message: { ...message, usage: undefined },
    requestFingerprint: fingerprint,
  });
  assert.deepEqual(store.getQueuedTurnRequestByClientMessageId(source.id, "queue-request"), {
    queuedTurn: { ...queuedTurn, files: undefined },
    requestFingerprint: fingerprint,
  });
  assert.equal(store.getForkedThreadRequest(source.id, "fork-request")?.requestFingerprint, fingerprint);

  store.db.prepare("UPDATE messages SET request_fingerprint = NULL WHERE id = ?").run(message.id);
  store.db.prepare("UPDATE queued_turns SET request_fingerprint = NULL WHERE id = ?").run(queuedTurn.id);
  store.db.prepare(`
    UPDATE thread_forks SET request_fingerprint = NULL
    WHERE source_thread_id = ? AND client_request_id = ?
  `).run(source.id, "fork-request");
  assert.equal(store.getMessageRequestByClientMessageId(source.id, "message-request")?.requestFingerprint, undefined);
  assert.equal(store.getQueuedTurnRequestByClientMessageId(source.id, "queue-request")?.requestFingerprint, undefined);
  assert.equal(store.getForkedThreadRequest(source.id, "fork-request")?.requestFingerprint, undefined);
});
