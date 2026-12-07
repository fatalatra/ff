import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Environment, Project, ProviderInfo } from "@ff/shared";
import { safeSessionStorage } from "./safe-storage.js";
import { DRAFT_CHAT_STATE_KEY, saveDraftChatState, startDraftChat } from "./draft-chat-state.js";

const cssHook = registerHooks({ load(url, context, nextLoad) {
  return url.endsWith(".css") ? { format: "module", source: "export default {};", shortCircuit: true } : nextLoad(url, context);
} });
const { DraftChat } = await import("./draft-chat.js");
cssHook.deregister();

const project: Project = { id: "project-a", name: "Проект А", path: "/repo-a", createdAt: "2026-09-05", updatedAt: "2026-09-05" };
const secondProject: Project = { ...project, id: "project-b", name: "Проект Б", path: "/repo-b" };
const provider: ProviderInfo = {
  id: "glm", name: "GLM", kind: "native", health: { ok: true, detail: "Fixture" },
  capabilities: { permissions: true, resume: true, thinking: true, usage: true },
  models: [{ id: "glm-model", name: "GLM Model", reasoningEfforts: ["default", "high"] }],
};
const worktree: Environment = { id: "worktree-b", projectId: secondProject.id, kind: "worktree", branch: "ff/task-b", path: "/tree-b", createdAt: "2026-09-05" };
function newDraft(options?: Parameters<typeof startDraftChat>[1]) {
  const draft = startDraftChat(safeSessionStorage, options);
  assert.ok(draft);
  return draft;
}

function render(extra: Partial<Parameters<typeof DraftChat>[0]> = {}): string {
  const draftId = extra.draftId ?? newDraft().id;
  return renderToStaticMarkup(createElement(DraftChat, {
    projects: [project, secondProject], providers: [provider], environments: [worktree], offline: false,
    draftId, onCreate: async () => true, onAddProject: async () => project, onError: () => {}, ...extra,
  }));
}
function sendButton(html: string): string {
  return html.match(/<button[^>]*aria-label="Отправить и начать чат"[^>]*>/u)?.[0] ?? "";
}
test.afterEach(() => { safeSessionStorage.removeItem(DRAFT_CHAT_STATE_KEY); });

test("new chat is an inline editable draft with no implicit project", () => {
  const draft = newDraft();
  saveDraftChatState(safeSessionStorage, { ...draft, prompt: "Объясни проект" });
  const html = render({ draftId: draft.id });
  assert.doesNotMatch(html, /role="dialog"/u);
  assert.match(html, /Без проекта/u);
  assert.match(html, /Обычный чат без доступа к локальным файлам/u);
  assert.doesNotMatch(html.match(/<textarea[^>]*>/u)?.[0] ?? "", /disabled/u);
  assert.match(html, /Объясни проект/u);
  assert.doesNotMatch(sendButton(html), /disabled/u);
});

test("explicit worktree draft uses the target project and is ready to send", () => {
  const draft = newDraft({ projectId: secondProject.id, environmentValue: "__new_worktree__" });
  saveDraftChatState(safeSessionStorage, { ...draft, prompt: "Сделай задачу" });
  const html = render({ draftId: draft.id });
  assert.match(html, /Папка проекта\. Текущее значение: Проект Б/u);
  assert.match(html, /Рабочая среда нового чата\. Текущее значение: Новый worktree/u);
  assert.doesNotMatch(sendButton(html), /disabled/u);
});

test("deleted or foreign environment cannot silently become a checkout", () => {
  for (const environmentId of ["deleted-worktree", worktree.id]) {
    const draft = newDraft({ projectId: project.id, environmentValue: environmentId });
    saveDraftChatState(safeSessionStorage, { ...draft, prompt: "Сделай задачу" });
    const html = render({ draftId: draft.id });
    assert.match(html, /Эта рабочая папка больше недоступна/u);
    assert.match(sendButton(html), /disabled/u);
  }
});

test("a saved worktree belonging to the chosen project can start a chat", () => {
  const draft = newDraft({ projectId: secondProject.id, environmentValue: worktree.id });
  saveDraftChatState(safeSessionStorage, { ...draft, prompt: "Продолжи задачу" });
  const html = render({ draftId: draft.id });
  assert.match(html, /ff\/task-b/u);
  assert.doesNotMatch(sendButton(html), /disabled/u);
});

test("offline draft remains editable and preserves the stored prompt", () => {
  const draft = newDraft({ projectId: project.id });
  saveDraftChatState(safeSessionStorage, { ...draft, prompt: "Важный черновик" });
  const html = render({ draftId: draft.id, offline: true });
  assert.match(html, /Нет связи с ff/u);
  assert.match(html, /Важный черновик/u);
  assert.doesNotMatch(html.match(/<textarea[^>]*>/u)?.[0] ?? "", /disabled/u);
  assert.match(sendButton(html), /disabled/u);
  assert.match(html, /Важный черновик/u);
});

test("pending send restores its project and immutable controls despite different navigation target", () => {
  const draft = newDraft({ projectId: secondProject.id, environmentValue: "__new_worktree__" });
  saveDraftChatState(safeSessionStorage, {
    id: draft.id,
    prompt: "Точный запрос", projectId: secondProject.id, environmentValue: "__new_worktree__", permissionMode: "ask",
    pending: { projectId: secondProject.id, prompt: "Точный запрос", providerId: "glm", model: "glm-model", reasoningEffort: "high", permissionMode: "ask", isolate: true },
  });
  const html = render({ draftId: draft.id });
  assert.match(html, /Папка проекта\. Текущее значение: Проект Б/u);
  assert.match(html, /Повторить отправку/u);
  assert.match(html.match(/<textarea[^>]*>/u)?.[0] ?? "", /readOnly/u);
  const modelButton = html.match(/<button[^>]*aria-label="Модель нового чата[^>]*>/u)?.[0] ?? "";
  assert.match(modelButton, /disabled/u);
});
