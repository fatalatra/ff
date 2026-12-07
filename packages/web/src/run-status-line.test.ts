import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Thread } from "@ff/shared";
import { getRunStatusSnapshot, RunStatusLine } from "./run-status-line.js";

const timestamp = "2026-09-06T12:00:00.000Z";
const root: Thread = {
  id: "root", projectId: "project", environmentId: "environment", title: "Руководитель", mode: "chief",
  providerId: "glm", model: "glm-5.3", permissionMode: "read_only", status: "idle",
  usage: { inputTokens: 0, outputTokens: 0 }, createdAt: timestamp, updatedAt: timestamp,
};
const child = (id: string, status: Thread["status"], title = id): Thread => ({ ...root, id, parentId: root.id, mode: "child", status, title });

test("idle conversation without active children has no status line", () => {
  assert.equal(getRunStatusSnapshot(root, [root, child("idle", "idle")], true, false), undefined);
  assert.equal(renderToStaticMarkup(createElement(RunStatusLine, { thread: root, threads: [root], complete: true, offline: false, onOpen() {} })), "");
});

test("line uses durable agent statuses and actual active child count", () => {
  const threads = [root, child("work", "running", "Проверка интерфейса"), child("ask", "waiting_permission", "Нужно разрешение"), child("done", "idle")];
  const snapshot = getRunStatusSnapshot(root, threads, true, false);
  assert.equal(snapshot?.kind, "running");
  assert.equal(snapshot?.label, "Агенты работают");
  assert.equal(snapshot?.activeChildren.length, 2);
  const html = renderToStaticMarkup(createElement(RunStatusLine, { thread: root, threads, complete: true, offline: false, onOpen() {} }));
  assert.match(html, /Агенты работают/);
  assert.match(html, /2 агента/);
  assert.match(html, /Проверка интерфейса/);
  assert.match(html, /Нужно разрешение/);
  assert.doesNotMatch(html, /%|Осталось|готово из/u);
});

test("selected permission and errors remain visible without children", () => {
  assert.equal(getRunStatusSnapshot({ ...root, status: "waiting_permission" }, [root], true, false)?.label, "Ожидает разрешения");
  assert.equal(getRunStatusSnapshot({ ...root, status: "error" }, [root], true, false)?.label, "Последний запуск завершился с ошибкой");
});

test("offline state does not pretend the run stopped", () => {
  const snapshot = getRunStatusSnapshot({ ...root, status: "running" }, [root], false, true);
  assert.equal(snapshot?.kind, "offline");
  assert.equal(snapshot?.label, "Нет связи с агентом");
  assert.equal(snapshot?.complete, false);
});
