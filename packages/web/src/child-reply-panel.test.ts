import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Thread } from "@ff/shared";
import { safeLocalStorage } from "./safe-storage.js";
import { childReplyStorageKey } from "./child-reply-state.js";
import type { ChildReplyRecord } from "./child-reply-state.js";

const cssHook = registerHooks({
  load(url, context, nextLoad) {
    return url.endsWith(".css") ? { format: "module", source: "export default {};", shortCircuit: true } : nextLoad(url, context);
  },
});
const { ChildReply } = await import("./child-reply.js");
cssHook.deregister();

const thread: Thread = {
  id: "child", projectId: "project", environmentId: "env", parentId: "parent", mode: "child",
  title: "Child", providerId: "glm", model: "glm-5.3", permissionMode: "read_only", status: "idle",
  usage: { inputTokens: 0, outputTokens: 0 }, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};

function render(raw: string, offline = false, status: Thread["status"] = "idle"): string {
  safeLocalStorage.setItem(childReplyStorageKey(thread.projectId, thread.id), raw);
  return renderToStaticMarkup(createElement(ChildReply, {
    thread: { ...thread, status }, offline, stopping: false,
    onReply: async () => { throw new Error("Rendering cannot dispatch a reply"); },
    onOpen: () => undefined, onDelivered: () => undefined,
  }));
}

test("corrupt quick replies expose recovery copy and full chat while blocking dispatch", () => {
  const html = render("{damaged");
  assert.match(html, /Скопировать запись восстановления/u);
  assert.match(html, /Полный чат/u);
  assert.match(html, /type="submit" disabled=""/u);
  assert.match(html, /автоматически/u);
});

test("pending replies render immutable text and exact queued retry semantics", () => {
  const record: ChildReplyRecord = {
    version: 1, projectId: "project", threadId: "child", draft: "My original reply",
    intent: { clientMessageId: "id", text: "My original reply", delivery: "queue", attempted: true, attemptGeneration: 2 },
  };
  const html = render(JSON.stringify(record));
  assert.match(html, /readOnly=""/u);
  assert.match(html, /My original reply/u);
  assert.match(html, /Повторить постановку в очередь/u);
  assert.doesNotMatch(html, /type="checkbox"/u);
});

test("busy child defaults to send-now while queue remains an explicit unlocked choice", () => {
  const record: ChildReplyRecord = { version: 1, projectId: "project", threadId: "child", draft: "Уточнение" };
  for (const status of ["running", "waiting_permission"] as const) {
    const html = render(JSON.stringify(record), false, status);
    assert.match(html, /Отправить сейчас/u);
    assert.match(html, /В очередь — не прерывать текущий ответ/u);
    assert.doesNotMatch(html, /type="checkbox"[^>]*(?:disabled|checked)/u);
    assert.doesNotMatch(html, /type="submit" disabled=""/u);
  }
});

test("acknowledged local cleanup remains available offline even for an archived thread", () => {
  const record: ChildReplyRecord = {
    version: 1, projectId: "project", threadId: "child", draft: "My original reply",
    intent: { clientMessageId: "id", text: "My original reply", delivery: "send", attempted: true, acknowledged: "sent" },
  };
  const html = render(JSON.stringify(record), true, "archived");
  assert.match(html, /Завершить сохранение/u);
  assert.doesNotMatch(html, /type="submit" disabled=""/u);
  assert.match(html, /Агент уже принял ответ/u);
});
