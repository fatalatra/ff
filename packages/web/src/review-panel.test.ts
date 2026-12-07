import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Environment, Thread } from "@ff/shared";
import type { ReviewThreadState } from "./review-state.js";

// Exercise rendered product states in Node without starting a browser.
const cssHook = registerHooks({
  load(url, context, nextLoad) {
    return url.endsWith(".css")
      ? { format: "module", source: "export default {};", shortCircuit: true }
      : nextLoad(url, context);
  },
});
const { ChangesTab, changedFileRevealDisabledReason } = await import("./App.js");
cssHook.deregister();

const thread: Thread = {
  id: "thr_review", projectId: "proj_review", environmentId: "env_review",
  mode: "chat", title: "Review", providerId: "glm", model: "glm-5.3",
  permissionMode: "read_only", status: "idle", usage: { inputTokens: 0, outputTokens: 0 },
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};
const reviewState: ReviewThreadState = {
  comments: [{ scope: "unstaged", path: "a.ts", anchor: "a", source: "+old", text: "Saved comment" }],
  commentTarget: { scope: "unstaged", path: "b.ts", anchor: "b", source: "+new" },
  commentDraft: "Unsaved review survives",
};

test("review editor and saved comments remain reachable after empty, failed or unavailable diff", () => {
  for (const state of [
    { availability: "available" as const },
    { error: "Git failure" },
    { availability: "unavailable" as const },
    { loading: true },
  ]) {
    const html = renderToStaticMarkup(createElement(ChangesTab, {
      thread, scope: "unstaged", rawDiff: "", root: "/repo", serverTruncated: false,
      loading: false, reviewState, storageFailed: false,
      onScope: () => undefined, onRefresh: () => undefined,
      onReviewState: () => true, onReviewPrompt: () => true,
      ...state,
    }));
    assert.match(html, /Unsaved review survives/);
    assert.match(html, /Замечание к строке/);
    assert.match(html, /Отмена/);
    assert.match(html, /Перенести в сообщение агенту/);
  }
});

test("review exposes a persistent storage failure while leaving typed content available", () => {
  const html = renderToStaticMarkup(createElement(ChangesTab, {
    thread, scope: "staged", rawDiff: "", root: "/repo", serverTruncated: false,
    loading: false, reviewState, storageFailed: true,
    onScope: () => undefined, onRefresh: () => undefined,
    onReviewState: () => false, onReviewPrompt: () => false,
  }));
  assert.match(html, /role="alert"/);
  assert.match(html, /Не удалось сохранить ревью/);
  assert.match(html, /Unsaved review survives/);
});

test("diff navigation has one tab stop even with many commentable lines", () => {
  const rawDiff = ["diff --git a/a.ts b/a.ts", "@@ -1,100 +1,100 @@", ...Array.from({ length: 100 }, (_, index) => ` line${index}`)].join("\n");
  const html = renderToStaticMarkup(createElement(ChangesTab, {
    thread, scope: "unstaged", availability: "available", rawDiff, root: "/repo", serverTruncated: false,
    loading: false, reviewState: { comments: [], commentDraft: "" }, storageFailed: false,
    onScope: () => undefined, onRefresh: () => undefined,
    onReviewState: () => true, onReviewPrompt: () => true,
  }));
  assert.equal([...html.matchAll(/class="cc-review-diff-line" tabindex="0"/g)].length, 1);
  assert.equal([...html.matchAll(/class="cc-review-diff-line" tabindex="-1"/g)].length, 101);
});

test("bounded diff previews do not label an omitted saved anchor as changed", () => {
  const rawDiff = ["diff --git a/b.ts b/b.ts", "@@ -1 +1 @@", "-old", "+new"].join("\n");
  const render = (serverTruncated: boolean): string => renderToStaticMarkup(createElement(ChangesTab, {
    thread, scope: "unstaged", availability: "available", rawDiff, root: "/repo", serverTruncated,
    loading: false, reviewState, storageFailed: false,
    onScope: () => undefined, onRefresh: () => undefined,
    onReviewState: () => true, onReviewPrompt: () => true,
  }));
  assert.match(render(false), /1 требуют перепроверки/);
  assert.doesNotMatch(render(true), /1 требуют перепроверки/);
});

test("last-turn review is explicitly current-path approximation and can reveal a selected safe file", () => {
  const html = renderToStaticMarkup(createElement(ChangesTab, {
    thread, scope: "last_turn", availability: "best_effort",
    rawDiff: ["diff --git a/src/a.ts b/src/a.ts", "@@ -1 +1 @@", "-old", "+new"].join("\n"),
    root: "/repo", serverTruncated: false, loading: false,
    reviewState: { comments: [], commentDraft: "" }, storageFailed: false,
    onScope: () => undefined, onRefresh: () => undefined,
    onReviewState: () => true, onReviewPrompt: () => true,
    onPreviewFile: async () => ({ path: "src/a.ts", content: "export {};\n", byteLength: 11 }),
    onRevealFile: () => undefined,
  }));
  assert.match(html, /Текущие изменения в путях последнего ответа/);
  assert.match(html, /это не снимок на момент ответа/);
  assert.match(html, /aria-label="Показать выбранный файл в Finder"/);
  assert.match(html, /Открыть содержимое выбранного файла/);
  assert.doesNotMatch(html, /Путь файла не выбран/);
});

test("finder action accepts only a scoped relative changed-file path", () => {
  const environment: Environment = {
    id: "env_review", projectId: "proj_review", kind: "checkout", path: "/repo", createdAt: "2026-01-01T00:00:00Z",
  };
  assert.equal(changedFileRevealDisabledReason("src/a.ts", environment), undefined);
  for (const path of ["", "/tmp/a.ts", "../outside.ts", "src/../outside.ts", "src\\a.ts", "src/\0a.ts"]) {
    assert.match(changedFileRevealDisabledReason(path, environment) ?? "", /Некорректный путь/);
  }
  assert.equal(changedFileRevealDisabledReason("src/a.ts", environment, "Локальный API недоступен."), "Локальный API недоступен.");
});
