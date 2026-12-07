import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Thread } from "@ff/shared";

const cssHook = registerHooks({ load(url, context, nextLoad) {
  return url.endsWith(".css") ? { format: "module", source: "export default {};", shortCircuit: true } : nextLoad(url, context);
} });
const { AgentPeek } = await import("./agent-peek.js");
const { AgentActivityTray } = await import("./agent-activity-tray.js");
cssHook.deregister();

const chief: Thread = {
  id: "chief", projectId: "project", environmentId: "environment", title: "Chief",
  mode: "chief", providerId: "glm", model: "glm-test", status: "idle", permissionMode: "ask",
  usage: { inputTokens: 0, outputTokens: 0 },
  createdAt: "2026-09-04T00:00:00Z", updatedAt: "2026-09-04T00:00:00Z",
};
const child: Thread = { ...chief, id: "child", parentId: chief.id, title: "Worker", mode: "child" };
const noop = (): void => undefined;
const onReply = async (): Promise<{ delivery: "sent" }> => ({ delivery: "sent" });

test("chief preview never advertises a child-only reply handler", () => {
  const props = { id: "peek", title: "Preview", visible: true, offline: true, stopping: false,
    onClose: noop, onOpen: noop, onCompose: noop, onStop: noop, onReply };
  const rootHtml = renderToStaticMarkup(createElement(AgentPeek, { ...props, thread: chief }));
  const childHtml = renderToStaticMarkup(createElement(AgentPeek, { ...props, thread: child }));
  assert.doesNotMatch(rootHtml, /ff-child-reply/);
  assert.doesNotMatch(rootHtml, /Быстрый ответ — без перехода/);
  assert.match(rootHtml, /Откройте чат руководителя/);
  assert.match(childHtml, /ff-child-reply/);
  assert.match(rootHtml, /Открыть чат/);
});

test("quick-reply recovery stays reachable offline without the child's parent loaded", () => {
  const props = { selected: child, allThreads: [child], providers: [], offline: true,
    stoppingIds: new Set<string>(), contextComplete: false, onOpen: noop, onCompose: noop, onReply,
    onStop: noop, onPrepareSummary: () => true };
  const html = renderToStaticMarkup(createElement(AgentActivityTray, {
    ...props, replyFocusRequest: { threadId: child.id, sequence: 1 },
  }));
  assert.match(html, /ff-agent-peek/);
  assert.match(html, /ff-child-reply/);
  assert.match(html, /Нет связи/);
  const unrelated = renderToStaticMarkup(createElement(AgentActivityTray, {
    ...props, replyFocusRequest: { threadId: "other-child", sequence: 1 },
  }));
  assert.doesNotMatch(unrelated, /ff-agent-peek/);
});

test("idle team uses one compact strip with independently controlled mounted panels", () => {
  const html = renderToStaticMarkup(createElement(AgentActivityTray, {
    selected: chief, allThreads: [chief, child], providers: [], offline: false,
    stoppingIds: new Set<string>(), contextComplete: true, onOpen: noop, onCompose: noop, onReply,
    onStop: noop, onPrepareSummary: () => true,
  }));
  const strip = html.match(/<div class="ff-agent-tray-strip">([\s\S]*?)<\/div>/)?.[1];
  assert.ok(strip);
  assert.match(strip, />Команда<\/strong>/u);
  assert.match(strip, />Итоги<\/span>/u);
  assert.equal([...strip.matchAll(/aria-expanded="false"/g)].length, 2);
  const controls = [...strip.matchAll(/aria-controls="([^"]+)"/g)].map((match) => match[1]!);
  assert.equal(new Set(controls).size, 2);
  for (const control of controls) assert.ok(html.includes(`id="${control}"`));
  assert.match(html, /class="ff-agent-tray-body" hidden=""/u);
  assert.match(html, /class="ff-team-progress" hidden=""/u);
  // Hidden presentation retains the collector and its controls in the tree.
  assert.match(html, /Собрать итоги/u);
  assert.doesNotMatch(strip, /Нет активных запусков|Нет запусков|Состояние команды|не означает/u);
  assert.doesNotMatch(html, /is-ready/u);
});

test("collapsed strip keeps attention and context incompleteness visible without stacking notes", () => {
  const html = renderToStaticMarkup(createElement(AgentActivityTray, {
    selected: chief, allThreads: [chief, { ...child, status: "waiting_permission" }], providers: [], offline: true,
    stoppingIds: new Set<string>(), contextComplete: false, contextNotice: "Загружена только часть истории команды",
    onOpen: noop, onCompose: noop, onReply, onStop: noop, onPrepareSummary: () => true,
  }));
  const strip = html.match(/<div class="ff-agent-tray-strip">([\s\S]*?)<\/div>/)?.[1];
  assert.ok(strip);
  assert.match(strip, /1 требует внимания/u);
  assert.match(strip, /Неполные данные/u);
  assert.match(strip, /Нет связи/u);
  assert.doesNotMatch(strip, /Загружена только часть истории команды/u);
  assert.match(html, /class="ff-agent-tray-body" hidden=""><div class="ff-agent-context-note"/u);
});

test("orphan recovery remains outside collapsed context details", () => {
  const html = renderToStaticMarkup(createElement(AgentActivityTray, {
    selected: child, allThreads: [child], providers: [], offline: true,
    stoppingIds: new Set<string>(), contextComplete: false, contextNotice: "Родитель не загружен",
    onOpen: noop, onCompose: noop, onReply, onStop: noop, onPrepareSummary: () => true,
    replyFocusRequest: { threadId: child.id, sequence: 2 },
  }));
  assert.match(html, /<details class="ff-agent-context-details"><summary>/u);
  assert.match(html, /<\/details><section[^>]+class="ff-agent-peek" aria-labelledby=/u);
  assert.match(html, /ff-child-reply/u);
});

test("collapsed child peek retains the quick reply without redundant footer instructions", () => {
  const html = renderToStaticMarkup(createElement(AgentPeek, {
    id: "peek", title: "Worker", thread: child, visible: false, offline: true, stopping: false,
    onClose: noop, onOpen: noop, onCompose: noop, onStop: noop, onReply,
  }));
  assert.match(html, /class="ff-agent-peek" hidden=""/u);
  assert.match(html, /ff-child-reply/u);
  assert.match(html, /Открыть чат/u);
  assert.match(html, /Написать/u);
  assert.doesNotMatch(html, /Быстрый ответ — без перехода|<small>Быстрый просмотр<\/small>/u);
});
