import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Thread } from "@ff/shared";

const cssHook = registerHooks({
  load(url, context, nextLoad) {
    return url.endsWith(".css")
      ? { format: "module", source: "export default {};", shortCircuit: true }
      : nextLoad(url, context);
  },
});
const { TeamProgress } = await import("./team-progress.js");
cssHook.deregister();

const root: Thread = {
  id: "chief", projectId: "project", environmentId: "env", title: "Team", mode: "chief",
  providerId: "glm", model: "glm-5.3", permissionMode: "read_only", status: "idle",
  usage: { inputTokens: 0, outputTokens: 0 }, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};

test("team panel renders truthful partial counts without equating idle with completion", () => {
  const child: Thread = { ...root, id: "child", parentId: root.id, mode: "child", status: "running" };
  const html = renderToStaticMarkup(createElement(TeamProgress, {
    root, threads: [root, child, child, { ...child, id: "unrelated", projectId: "other" }],
    complete: false, offline: false, onOpen: () => undefined, onPrepareSummary: () => true,
  }));
  assert.match(html, /Загружено чатов: 2/);
  assert.match(html, /Без активного запуска/);
  assert.match(html, /не означает, что задача выполнена/);
  assert.match(html, /Показана только загруженная часть команды/);
  assert.doesNotMatch(html, /Все готовы|Все задачи выполнены/);
});

test("offline and childless panels keep collection disabled with an explicit reason", () => {
  for (const offline of [false, true]) {
    const html = renderToStaticMarkup(createElement(TeamProgress, {
      root, threads: [root], complete: true, offline,
      onOpen: () => undefined, onPrepareSummary: () => true,
    }));
    assert.match(html, /button type="button" disabled=""/);
    assert.match(html, /В загруженном контексте нет дочерних агентов/);
    if (offline) assert.match(html, /Нет связи: состояния могли устареть/);
  }
});

test("hiding results keeps the same collector markup mounted, only its presentation changes", () => {
  const props = {
    root, threads: [root, { ...root, id: "child", parentId: root.id, mode: "child" as const }],
    complete: true, offline: false, onOpen: () => undefined, onPrepareSummary: () => true, id: "team-results",
  };
  const visible = renderToStaticMarkup(createElement(TeamProgress, { ...props, visible: true }));
  const hidden = renderToStaticMarkup(createElement(TeamProgress, { ...props, visible: false }));
  assert.match(hidden, /id="team-results" class="ff-team-progress" hidden=""/u);
  assert.equal(hidden.replace(' hidden=""', ""), visible);
  assert.match(hidden, /Собрать итоги/u);
});

test("state counts and idle explanation start inside an explicit native disclosure", () => {
  const html = renderToStaticMarkup(createElement(TeamProgress, {
    root, threads: [root], complete: true, offline: false,
    onOpen: () => undefined, onPrepareSummary: () => true,
  }));
  assert.match(html, /<details class="ff-team-state-details"><summary>/u);
  assert.doesNotMatch(html, /<details[^>]+open=/u);
  assert.match(html, /Состояния · Чатов: 1/u);
  assert.match(html, /не означает, что задача выполнена/u);
});
