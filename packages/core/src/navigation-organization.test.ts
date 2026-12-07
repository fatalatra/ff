import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { DEFAULT_CONFIG, EMPTY_USAGE, newId, nowIso, type Environment, type Project, type Provider, type Thread } from "@ff/shared";
import { FfServer } from "./server.js";
import { NavigationConflictError, Store } from "./store.js";

const provider: Provider = {
  descriptor: {
    id: "fake", name: "Fake", kind: "native",
    capabilities: { resume: false, thinking: false, permissions: false, usage: false },
  },
  async health() { return { ok: true }; },
  async listModels() { return [{ id: "fake", name: "Fake", isDefault: true }]; },
  async createSession() {
    return {
      async prompt() { return { stopReason: "end_turn" as const, blocks: [], usage: EMPTY_USAGE }; },
      respondPermission() {}, async cancel() {}, async dispose() {},
    };
  },
};

function project(path: string, name: string): Project {
  const timestamp = nowIso();
  return { id: newId.project(), name, path, createdAt: timestamp, updatedAt: timestamp };
}

function environment(projectId: string, path: string): Environment {
  return { id: newId.environment(), projectId, kind: "checkout", path, createdAt: nowIso() };
}

function thread(projectId: string, environmentId: string, title: string, parentId?: string): Thread {
  const timestamp = nowIso();
  return {
    id: newId.thread(), projectId, environmentId, parentId, mode: parentId ? "child" : "chat", title,
    providerId: "fake", model: "fake-1", permissionMode: "ask", status: "idle", usage: EMPTY_USAGE,
    createdAt: timestamp, updatedAt: timestamp,
  };
}

test("navigation organization persists placements without changing canonical ownership or children", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-navigation-store-"));
  const store = new Store(resolve(directory, "test.db"));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const firstProject = project(resolve(directory, "first"), "Первый");
  const secondProject = project(resolve(directory, "second"), "Второй");
  const firstEnvironment = environment(firstProject.id, firstProject.path);
  const secondEnvironment = environment(secondProject.id, secondProject.path);
  const firstRoot = thread(firstProject.id, firstEnvironment.id, "Корневой первый");
  const firstChild = thread(firstProject.id, firstEnvironment.id, "Дочерний первый", firstRoot.id);
  const secondRoot = thread(secondProject.id, secondEnvironment.id, "Корневой второй");
  store.createProject(firstProject);
  store.createProject(secondProject);
  store.createEnvironment(firstEnvironment);
  store.createEnvironment(secondEnvironment);
  store.createThread(firstRoot);
  store.createThread(firstChild);
  store.createThread(secondRoot);

  assert.deepEqual(store.getNavigationState(), { revision: 1, sections: [], assignments: [] });
  const firstSectionState = store.createNavigationSection(1, "Работа");
  const firstSection = firstSectionState.sections[0]!;
  const secondSectionState = store.createNavigationSection(firstSectionState.revision, "Исследования");
  const secondSection = secondSectionState.sections.find((section) => section.id !== firstSection.id)!;

  const placed = store.updateNavigationLayout({
    expectedRevision: secondSectionState.revision,
    sectionIds: [secondSection.id, firstSection.id],
    assignments: [
      { itemKind: "project", itemId: firstProject.id, sectionId: firstSection.id, position: 0 },
      { itemKind: "thread", itemId: secondRoot.id, sectionId: secondSection.id, position: 0 },
    ],
  });
  assert.equal(placed.sections[0]?.id, secondSection.id);
  assert.deepEqual(placed.assignments.map((assignment) => assignment.itemId).sort(), [firstProject.id, secondRoot.id].sort());
  assert.equal(store.getThread(firstChild.id)?.parentId, firstRoot.id, "sidebar placement must not reparent children");
  assert.equal(store.getThread(firstRoot.id)?.projectId, firstProject.id, "sidebar placement must not move projects");

  assert.throws(
    () => store.updateNavigationLayout({
      expectedRevision: placed.revision,
      sectionIds: [secondSection.id, firstSection.id],
      assignments: [{ itemKind: "thread", itemId: firstChild.id, sectionId: firstSection.id, position: 0 }],
    }),
    (error) => error instanceof NavigationConflictError && error.code === "navigation_invalid_layout",
  );
  assert.equal(store.getNavigationState().revision, placed.revision, "failed validation must not partially replace layout");

  assert.throws(
    () => store.updateNavigationLayout({
      expectedRevision: placed.revision,
      sectionIds: [secondSection.id, firstSection.id],
      assignments: [
        { itemKind: "project", itemId: firstProject.id, sectionId: firstSection.id, position: 0 },
        { itemKind: "thread", itemId: firstRoot.id, sectionId: secondSection.id, position: 0 },
      ],
    }),
    (error) => error instanceof NavigationConflictError && error.code === "navigation_invalid_layout",
  );

  assert.throws(
    () => store.renameNavigationSection(secondSectionState.revision, firstSection.id, "Устаревшее окно"),
    (error) => error instanceof NavigationConflictError && error.code === "navigation_revision_conflict",
  );

  const deleted = store.deleteNavigationSection(placed.revision, firstSection.id);
  assert.equal(deleted.assignments.some((assignment) => assignment.itemId === firstProject.id), false,
    "deleting a section must move its contents to implicit default, not delete the project");
  assert.ok(store.getProject(firstProject.id));
  assert.equal(deleted.sections.length, 1);

  const beforeEntityDelete = deleted.revision;
  assert.equal(store.deleteProject(secondProject.id), true);
  const afterEntityDelete = store.getNavigationState();
  assert.ok(afterEntityDelete.revision > beforeEntityDelete, "entity deletion invalidates stale layout revisions");
  assert.equal(afterEntityDelete.assignments.some((assignment) => assignment.itemId === secondRoot.id), false,
    "entity deletion cannot leave orphaned sidebar assignments");
  assert.equal(afterEntityDelete.sections.length, 1, "unrelated sections survive entity cleanup");
});

test("navigation HTTP routes use revision CAS and section deletion only clears placement", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-navigation-server-"));
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", provider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const request = async (method: string, path: string, input?: unknown): Promise<Response> => fetch(`${base}${path}`, {
    method,
    headers: input === undefined ? undefined : { "content-type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input),
  });

  const initial = await request("GET", "/api/navigation");
  assert.equal(initial.status, 200);
  assert.equal((await initial.json() as { revision: number }).revision, 1);
  const created = await request("POST", "/api/navigation/sections", { expectedRevision: 1, name: "Избранное" });
  assert.equal(created.status, 201);
  const createdState = await created.json() as { revision: number; sections: Array<{ id: string }> };
  const sectionId = createdState.sections[0]?.id;
  assert.ok(sectionId);

  const stale = await request("PATCH", `/api/navigation/sections/${sectionId}`, { expectedRevision: 1, name: "Поздно" });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { code: string }).code, "navigation_revision_conflict");
  const deleted = await request("DELETE", `/api/navigation/sections/${sectionId}`, { expectedRevision: createdState.revision });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { revision: createdState.revision + 1, sections: [], assignments: [] });
});
