import assert from "node:assert/strict";
import test from "node:test";
import type { Project, Thread, ThreadListResponse } from "@ff/shared";
import { createSidebarProjectsStore, type SidebarProjectSnapshot } from "./sidebar-projects.js";

const page = { limit: 50, hasMore: false };
function row(id: string, projectId: string, updatedAt = "2026-09-05T12:00:00Z"): Thread {
  return { id, projectId, environmentId: `env_${projectId}`, mode: "chat", title: id, providerId: "glm", model: "glm", permissionMode: "ask", status: "idle", usage: { inputTokens: 0, outputTokens: 0 }, createdAt: updatedAt, updatedAt };
}
function project(id: string): Project {
  return { id, name: id, path: `/tmp/${id}`, createdAt: "2026-09-05", updatedAt: "2026-09-05" };
}
function fixture() {
  let snapshots: Record<string, SidebarProjectSnapshot> = {};
  const requests: { projectId: string; cursor?: string; resolve: (response: ThreadListResponse) => void; reject: (error: Error) => void }[] = [];
  const store = createSidebarProjectsStore((projectId, query) => new Promise((resolve, reject) => {
    requests.push({ projectId, cursor: query?.cursor, resolve, reject });
  }), (next) => { snapshots = next; });
  const configure = (ids: string[], selectedProjectId?: string, selectedThreads: Thread[] = []) => store.configure({ projects: ids.map(project), selectedProjectId, selectedThreads, selectedPage: page, offline: false });
  return { store, requests, configure, get snapshots() { return snapshots; } };
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const debounce = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

test("offline disclosures can load after reconnect and cannot publish pre-disconnect responses", async () => {
  const f = fixture();
  const input = { projects: [project("a"), project("b")], selectedThreads: [], selectedPage: page };
  f.store.configure({ ...input, offline: true });
  f.store.loadProject("a");
  await settle();
  assert.equal(f.requests.length, 0);
  f.store.configure({ ...input, offline: false });
  f.store.loadProject("a");
  await settle();
  assert.equal(f.requests.length, 1);
  f.store.configure({ ...input, offline: true });
  f.requests[0]!.resolve({ threads: [row("stale", "a")], page });
  await settle();
  assert.equal(f.snapshots.a?.threads.length, 0);
  f.store.configure({ ...input, offline: false });
  f.store.loadProject("a");
  f.store.loadProject("b");
  await settle();
  f.requests[1]!.resolve({ threads: [row("fresh", "a")], page });
  f.requests[2]!.resolve({ threads: [], page });
  await settle();
  assert.equal(f.snapshots.a?.threads[0]?.id, "fresh");
  f.store.dispose();
});

test("folder disclosures load independently, bound concurrent reads and keep pagination cursors scoped", async () => {
  const f = fixture();
  f.configure(["a", "b", "c"]);
  for (const id of ["a", "b", "c"]) f.store.loadProject(id);
  await settle();
  assert.deepEqual(f.requests.map((request) => request.projectId), ["a", "b"]);
  f.requests[0]!.resolve({ threads: [row("a1", "a")], page: { ...page, hasMore: true, nextCursor: "cursor-a" } });
  f.requests[1]!.resolve({ threads: [row("b1", "b")], page: { ...page, hasMore: true, nextCursor: "cursor-b" } });
  await settle();
  assert.equal(f.requests[2]?.projectId, "c");
  f.requests[2]!.resolve({ threads: [], page });
  await settle();
  f.store.loadProject("a", true);
  f.store.loadProject("a", true);
  f.store.loadProject("b", true);
  await settle();
  assert.deepEqual(f.requests.slice(3).map(({ projectId, cursor }) => [projectId, cursor]), [["a", "cursor-a"], ["b", "cursor-b"]]);
  f.requests[3]!.resolve({ threads: [row("a1", "a", "2026-09-04"), row("a2", "a"), row("foreign", "b")], page });
  f.requests[4]!.resolve({ threads: [row("b2", "b")], page });
  await settle();
  assert.deepEqual(f.snapshots.a?.threads.map((thread) => thread.id), ["a1", "a2"]);
  assert.equal(f.snapshots.a?.threads[0]?.updatedAt, "2026-09-05T12:00:00Z");
  assert.deepEqual(f.snapshots.b?.threads.map((thread) => thread.id), ["b1", "b2"]);
  f.store.dispose();
});

test("refresh invalidates pending pages and errors immediately and coalesces already loaded folders", async () => {
  const f = fixture();
  f.configure(["a", "b", "never-opened"]);
  f.store.loadProject("a");
  f.store.loadProject("b");
  await settle();
  f.store.refresh(0);
  f.store.refresh(0);
  f.requests[0]!.resolve({ threads: [row("stale", "a")], page });
  f.requests[1]!.reject(new Error("stale failure"));
  await settle();
  assert.equal(f.snapshots.a?.threads.length, 0);
  assert.equal(f.snapshots.b?.error, undefined);
  await debounce();
  assert.deepEqual(f.requests.map((request) => request.projectId), ["a", "b", "a", "b"]);
  f.requests[2]!.resolve({ threads: [row("fresh", "a")], page });
  f.requests[3]!.resolve({ threads: [], page });
  await settle();
  assert.equal(f.snapshots.a?.threads[0]?.id, "fresh");
  assert.equal(f.snapshots["never-opened"], undefined);
  f.store.dispose();
});

test("deletion and authoritative selection prevent old folder responses resurrecting chats", async () => {
  const f = fixture();
  f.configure(["a", "b"]);
  f.store.loadProject("a");
  f.store.loadProject("b");
  await settle();
  f.configure(["b"], "b", [row("selected", "b")]);
  f.requests[0]!.resolve({ threads: [row("deleted", "a")], page });
  f.requests[1]!.resolve({ threads: [row("old", "b")], page });
  await settle();
  assert.equal(f.snapshots.a, undefined);
  assert.deepEqual(f.snapshots.b?.threads.map((thread) => thread.id), ["selected"]);
  f.store.loadProject("a");
  f.store.loadProject("b", true);
  await settle();
  assert.equal(f.requests.length, 2);
  f.store.dispose();
});

test("effect cleanup and replay preserve usable loading without accepting pre-cleanup responses", async () => {
  const f = fixture();
  f.configure(["a"]);
  f.store.loadProject("a");
  await settle();
  f.store.dispose();
  f.configure(["a"]);
  f.store.refresh(0);
  f.requests[0]!.resolve({ threads: [row("stale", "a")], page });
  await debounce();
  f.requests[1]!.resolve({ threads: [row("new", "a")], page });
  await settle();
  assert.equal(f.snapshots.a?.threads[0]?.id, "new");
  f.store.dispose();
});
