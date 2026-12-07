import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, ApiTransportError } from "./api.js";
import { createSafeStorage } from "./safe-storage.js";
import { activateDraftChat, canEditAfterDraftFailure, DRAFT_CHAT_STATE_KEY, draftChatStorageRecovery, listDraftChatStates, loadDraftChatState, resetDraftChatStorage, saveDraftChatState, settleDraftChatRequest, startDraftChat, type DraftChatCreateOptions, type DraftChatState } from "./draft-chat-state.js";

const request: DraftChatCreateOptions = { clientRequestId: "immutable-request-id", projectId: "project-b", prompt: "Измени только этот проект", providerId: "glm", model: "glm-model", reasoningEffort: "high", permissionMode: "ask", isolate: true };
const context: DraftChatState = { id: "draft-b", prompt: request.prompt, projectId: request.projectId, environmentValue: "__new_worktree__", modelChoice: JSON.stringify([request.providerId, request.model]), effort: request.reasoningEffort, permissionMode: request.permissionMode };
function newDraft(storage: ReturnType<typeof createSafeStorage>, options?: Parameters<typeof startDraftChat>[1]): DraftChatState {
  const draft = startDraftChat(storage, options);
  assert.ok(draft);
  return draft;
}

test("session reload restores full draft and exact pending request", () => {
  const backing = new Map<string, string>();
  const resolve = () => ({ getItem: (key: string) => backing.get(key) ?? null, setItem: (key: string, value: string) => { backing.set(key, value); }, removeItem: (key: string) => { backing.delete(key); } });
  saveDraftChatState(createSafeStorage(resolve), { ...context, pending: request });
  assert.deepEqual(loadDraftChatState(createSafeStorage(resolve), context.id), { ...context, pending: request });
});

test("a projectless pending request remains dispatchable after reload", () => {
  const backing = new Map<string, string>();
  const resolve = () => ({ getItem: (key: string) => backing.get(key) ?? null, setItem: (key: string, value: string) => { backing.set(key, value); }, removeItem: (key: string) => { backing.delete(key); } });
  const { isolate: _isolate, ...projectless } = { ...request, projectId: "" };
  saveDraftChatState(createSafeStorage(resolve), { ...context, projectId: "", environmentValue: "__project_checkout__", pending: projectless });
  assert.deepEqual(loadDraftChatState(createSafeStorage(resolve), context.id)?.pending, projectless);
});

test("only first-attempt known pre-admission rejection unlocks draft", () => {
  for (const code of ["workspace_busy", "invalid_workspace", "invalid_environment", "invalid_reasoning_effort", "model_unavailable"]) {
    assert.equal(canEditAfterDraftFailure(new ApiError("Rejected", 409, code), false), true, code);
    assert.equal(canEditAfterDraftFailure(new ApiError("Rejected", 409, code), true), false, `pending ${code}`);
  }
});

test("deleted project rejection permits choosing a folder only on the first create attempt", () => {
  const missing = new ApiError("Project not found", 404, "not_found", undefined, "/api/threads");
  assert.equal(canEditAfterDraftFailure(missing, false), true);
  assert.equal(canEditAfterDraftFailure(missing, true), false);
  assert.equal(canEditAfterDraftFailure(new ApiError("Missing", 404, "not_found"), false), false);
});

test("transport, unknown 4xx and server failures preserve immutable request", () => {
  for (const error of [new Error("Network lost"), new ApiTransportError(404, "/api/threads"), new ApiError("Unknown rejection", 409, "conflict"), new ApiError("Unknown invalid state", 409, "invalid_new_server_state"), new ApiError("Server failed", 503, "invalid_request")]) {
    assert.equal(canEditAfterDraftFailure(error, false), false);
    assert.equal(canEditAfterDraftFailure(error, true), false);
  }
});

test("definitive rejection clears pending but retains all editable context", () => {
  const storage = createSafeStorage(() => undefined);
  saveDraftChatState(storage, { ...context, pending: request });
  settleDraftChatRequest(storage, context.id, request, false);
  assert.deepEqual(loadDraftChatState(storage, context.id), context);
});

test("confirmed success clears only the same pending request", () => {
  const storage = createSafeStorage(() => undefined);
  const newerRequest = { ...request, prompt: "Другой запрос" };
  const newer = { ...context, id: "draft-newer", pending: newerRequest };
  saveDraftChatState(storage, newer);
  settleDraftChatRequest(storage, context.id, request, true);
  assert.deepEqual(loadDraftChatState(storage, newer.id)?.pending, newerRequest);
  settleDraftChatRequest(storage, newer.id, newerRequest, true);
  assert.equal(loadDraftChatState(storage, newer.id), undefined);
});

test("each explicit global new chat has a fresh unbound identity and preserves the previous draft", () => {
  const storage = createSafeStorage(() => undefined);
  const first = newDraft(storage);
  saveDraftChatState(storage, { ...first, prompt: "Не потерять меня" });
  const second = newDraft(storage);
  assert.notEqual(second.id, first.id);
  assert.equal(second.projectId, "");
  assert.equal(second.environmentValue, "__project_checkout__");
  assert.equal(loadDraftChatState(storage)?.id, second.id);
  assert.equal(loadDraftChatState(storage, first.id)?.prompt, "Не потерять меня");
});

test("an explicit target cannot inherit a stale global project or worktree", () => {
  const storage = createSafeStorage(() => undefined);
  const old = newDraft(storage, { projectId: "project-a", environmentValue: "worktree-a" });
  saveDraftChatState(storage, { ...old, prompt: "Старый проект" });
  const target = newDraft(storage, { projectId: "project-b", environmentValue: "worktree-b" });
  assert.deepEqual({ projectId: target.projectId, environmentValue: target.environmentValue }, { projectId: "project-b", environmentValue: "worktree-b" });
  assert.equal(loadDraftChatState(storage, old.id)?.projectId, "project-a");
});

test("a pending recovery opens only its own immutable request id and does not hijack the active draft", () => {
  const storage = createSafeStorage(() => undefined);
  const recovery = newDraft(storage, { projectId: "project-b", environmentValue: "__new_worktree__" });
  saveDraftChatState(storage, { ...recovery, prompt: request.prompt, pending: request });
  const active = newDraft(storage, { projectId: "project-a" });
  assert.equal(loadDraftChatState(storage)?.id, active.id);
  const reopened = activateDraftChat(storage, recovery.id)!;
  assert.deepEqual(reopened.pending, request);
  assert.equal(reopened.pending?.clientRequestId, "immutable-request-id");
  assert.equal(listDraftChatStates(storage, recovery.id).find((draft) => draft.id === active.id)?.projectId, "project-a");
});

test("storage write failure keeps the input in the safe in-memory draft", () => {
  let writes = 0;
  const storage = createSafeStorage(() => ({ getItem: () => null, setItem: () => { writes++; throw new Error("quota"); }, removeItem: () => {} }));
  const draft = newDraft(storage);
  saveDraftChatState(storage, { ...draft, prompt: "Текст остаётся в окне" });
  assert.equal(writes > 0, true);
  assert.equal(loadDraftChatState(storage, draft.id)?.prompt, "Текст остаётся в окне");
});

test("corrupt or oversized v2 data is never overwritten before explicit reset", () => {
  const storage = createSafeStorage(() => undefined);
  const raw = "{not-json";
  storage.setItem(DRAFT_CHAT_STATE_KEY, raw);
  assert.equal(draftChatStorageRecovery(storage), raw);
  assert.equal(startDraftChat(storage), undefined);
  assert.equal(storage.getItem(DRAFT_CHAT_STATE_KEY), raw);
  resetDraftChatStorage(storage);
  assert.ok(newDraft(storage));

  const oversized = "x".repeat(1_000_001);
  storage.setItem(DRAFT_CHAT_STATE_KEY, oversized);
  assert.equal(draftChatStorageRecovery(storage), oversized);
  assert.equal(startDraftChat(storage), undefined);
  assert.equal(storage.getItem(DRAFT_CHAT_STATE_KEY), oversized);
});

test("malformed persisted payload is not restored as a dispatchable request", () => {
  const storage = createSafeStorage(() => undefined);
  for (const value of ["{broken", JSON.stringify({ ...context, pending: { ...request, permissionMode: "invalid" } }), JSON.stringify({ ...context, pending: { ...request, environmentId: "foreign" } })]) {
    storage.setItem(DRAFT_CHAT_STATE_KEY, value);
    assert.equal(loadDraftChatState(storage), undefined);
  }
});
