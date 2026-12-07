import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Environment, Project, ProviderInfo, Thread } from "@ff/shared";

const cssHook = registerHooks({ load(url, context, nextLoad) {
  return url.endsWith(".css") ? { format: "module", source: "export default {};", shortCircuit: true } : nextLoad(url, context);
} });
const { WorkspaceHeader, ComposerDock } = await import("./App.js");
cssHook.deregister();

const noop = (): void => undefined;
const project: Project = { id: "project", name: "Тестовый проект", path: "/fixture", createdAt: "2026-09-04T00:00:00Z", updatedAt: "2026-09-04T00:00:00Z" };
const environment: Environment = { id: "environment", projectId: project.id, kind: "checkout", path: project.path, branch: "main", createdAt: project.createdAt };
const thread: Thread = {
  id: "chat", projectId: project.id, environmentId: environment.id, title: "Обычный чат", mode: "chat",
  status: "idle", permissionMode: "ask", providerId: "glm", model: "glm-fixture", reasoningEffort: "default",
  usage: { inputTokens: 0, outputTokens: 0 }, createdAt: project.createdAt, updatedAt: project.updatedAt,
};
const provider: ProviderInfo = {
  id: "glm", name: "GLM Coding Plan", kind: "native",
  capabilities: { resume: true, thinking: true, permissions: true, usage: true },
  health: { ok: true, readiness: "configured", detail: "Test fixture, no live request" },
  models: [{ id: thread.model, name: "GLM Fixture", reasoningEfforts: ["default", "none", "high"] }],
};

function header(overrides: Partial<ComponentProps<typeof WorkspaceHeader>> = {}): string {
  return renderToStaticMarkup(createElement(WorkspaceHeader, {
    project, environment, thread, inspectorOpen: false, revealing: false, updating: false, forking: false,
    deleting: false, offline: false, onOpenNavigator: noop, onToggleInspector: noop, onReveal: noop,
    onDelegate: noop, onRename: noop, onFork: noop, onArchive: noop, onDelete: noop, onPalette: noop, ...overrides,
  }));
}

function composer(overrides: Partial<ComponentProps<typeof ComposerDock>> = {}): string {
  return renderToStaticMarkup(createElement(ComposerDock, {
    draft: "Проверь проект", attachments: [], queue: [], detailReady: true, project, environment, thread,
    provider, providers: [provider], sending: false, queueing: false, stopping: false, changingModel: false,
    forking: false, pickingFiles: false, deleting: false, mutatingQueuedTurns: {}, offline: false,
    onOpenPendingReply: noop, onDraft: noop, onSend: noop, onQueue: noop, onStop: noop, onPickFiles: noop,
    onRemoveFile: noop, onModelChange: noop, onReasoningEffortChange: noop, onPermissionModeChange: noop,
    onAcquireQueuedTurnEditLease: async () => { throw new Error("SSR must not acquire a queue edit lease"); },
    onReleaseQueuedTurnEditLease: async () => undefined,
    onUpdateQueuedTurn: async () => { throw new Error("SSR must not update the queue"); },
    onDeleteQueuedTurn: async () => false, onOpenBusyThread: noop, onCreateWorktree: noop, onRestore: noop,
    ...overrides,
  }));
}

function buttonWithLabel(html: string, startsWith: string): string {
  const buttons = html.match(/<button\b[^>]*>/gu) ?? [];
  const found = buttons.find((button) => button.includes(`aria-label="${startsWith}`));
  assert.ok(found, `Expected a button whose aria-label starts with ${startsWith}`);
  return found;
}

test("quiet chat header removes only idle status, not running/error/permission/archive state", () => {
  assert.doesNotMatch(header(), /cc-status-pill/);
  for (const status of ["running", "waiting_permission", "error", "archived"] as const) {
    assert.ok(header({ thread: { ...thread, status } }).includes(`cc-status-pill is-${status}`));
  }
  assert.match(header(), /Открыть список чатов/);
  assert.match(header(), /Действия с чатом/);
});

test("ordinary chat stays first class, delegation only belongs to a chief", () => {
  assert.doesNotMatch(header(), /Делегировать|cc-role-pill/);
  assert.match(header({ thread: { ...thread, mode: "chief" } }), /Делегировать/);
  const childHeader = header({ thread: { ...thread, mode: "child", parentId: "chief" } });
  assert.match(childHeader, /Дочерний агент/);
  assert.doesNotMatch(childHeader, /Делегировать/);
});

test("compact composer retains enabled model, effort, permissions, expand and send controls", () => {
  const html = composer();
  for (const label of ["Выбранная модель:", "Глубина рассуждений:", "Режим доступа:", "Развернуть редактор", "Отправить сообщение"]) {
    assert.doesNotMatch(buttonWithLabel(html, label), /disabled=/);
  }
  assert.doesNotMatch(html, /ff-select-prefix/);
  assert.match(html, /Текущее значение: GLM Fixture/);
  assert.match(html, /Enter — отправить/);
});

test("full access keeps an explicit amber semantic control, not an unlabelled icon", () => {
  const html = composer({ thread: { ...thread, permissionMode: "auto" } });
  assert.match(html, /is-permission is-auto/);
  assert.match(buttonWithLabel(html, "Режим доступа:"), /Полный доступ/);
});

test("a chat without a folder never advertises local file or worktree controls", () => {
  const projectless = composer({ projectless: true, thread: { ...thread, projectId: "proj_projectless", permissionMode: "read_only" } });
  assert.match(projectless, /Чат без папки/u);
  assert.match(projectless, /Без доступа к файлам/u);
  assert.doesNotMatch(projectless, /Прикрепить файлы из рабочей папки/u);
  const projectlessHeader = header({ projectless: true, thread: { ...thread, projectId: "proj_projectless" } });
  assert.doesNotMatch(projectlessHeader, />Открыть</u);
  assert.doesNotMatch(projectlessHeader, /Показать рабочую папку|Создать ветку/u);
});

test("busy agents default to immediate delivery and offer explicit queue selection and Stop", () => {
  const html = composer({ thread: { ...thread, status: "running" } });
  assert.doesNotMatch(html.match(/<textarea\b[^>]*>/u)?.[0] ?? "", /readOnly|disabled/);
  assert.doesNotMatch(buttonWithLabel(html, "Отправить сейчас — прервать текущий ответ"), /disabled=/);
  assert.doesNotMatch(buttonWithLabel(html, "Способ отправки сообщения"), /disabled=/);
  assert.doesNotMatch(buttonWithLabel(html, "Остановить агента"), /disabled=/);
  assert.match(buttonWithLabel(html, "Выбранная модель:"), /disabled=/);
  assert.match(html, /Enter — отправить/);
  assert.match(html, /class="cc-sr-only"[^>]*>[\s\S]*?Текущий ответ будет остановлен\. Очередь сохранится\./u);
  assert.doesNotMatch(html, /class="cc-composer-dispatch-note(?: [^"]*)?"[^>]*>[\s\S]*?Текущий ответ будет остановлен/u);
  assert.doesNotMatch(html, /class="ff-delivery-explanation"/u);
  assert.doesNotMatch(html, /class="cc-composer-action-label"/u);
});

test("immediate retries keep their identity and disable stop and delivery changes", () => {
  const html = composer({ submittedIntent: "send_now", thread: { ...thread, status: "running" } });
  assert.match(html.match(/<textarea\b[^>]*>/u)?.[0] ?? "", /readOnly=/);
  assert.doesNotMatch(buttonWithLabel(html, "Повторить отправку с тем же безопасным идентификатором"), /disabled=/);
  assert.match(buttonWithLabel(html, "Способ отправки сообщения"), /disabled=/);
  assert.match(buttonWithLabel(html, "Остановить агента"), /disabled=/);
  assert.match(html, /class="cc-composer-dispatch-note is-retry"/u);
  assert.doesNotMatch(html, /class="cc-sr-only"[^>]*>Текущий ответ будет остановлен/u);
});

test("another workspace owner exposes recovery and worktree actions without disabling writing", () => {
  const html = composer({ environmentBusyThread: { ...thread, id: "owner", title: "Другая задача", status: "running" } });
  assert.match(html, /Открыть агента/);
  assert.match(html, /Новый чат в worktree/);
  assert.doesNotMatch(html.match(/<textarea\b[^>]*>/u)?.[0] ?? "", /readOnly|disabled/);
  assert.doesNotMatch(buttonWithLabel(html, "Поставить сообщение в очередь"), /disabled=/);
});

test("uncertain send cannot silently become queue after the agent becomes busy", () => {
  const html = composer({ submittedIntent: "send", thread: { ...thread, status: "running" } });
  assert.match(html.match(/<textarea\b[^>]*>/u)?.[0] ?? "", /readOnly=/);
  assert.doesNotMatch(buttonWithLabel(html, "Повторить отправку с тем же безопасным идентификатором"), /disabled=/);
  assert.doesNotMatch(html, /aria-label="Поставить сообщение в очередь/);
});

test("offline and pending-child recovery preserve drafts but explain blocked dispatch", () => {
  const offlineHtml = composer({ offline: true });
  assert.doesNotMatch(offlineHtml.match(/<textarea\b[^>]*>/u)?.[0] ?? "", /disabled/);
  assert.match(buttonWithLabel(offlineHtml, "Отправить сообщение"), /disabled=/);
  const recovery = composer({ externalDispatchBlockedReason: "Подтвердите ответ дочернему агенту" });
  assert.match(recovery, /Открыть быстрый ответ/);
  assert.match(buttonWithLabel(recovery, "Отправить сообщение"), /disabled=/);
  assert.match(buttonWithLabel(recovery, "Выбранная модель:"), /disabled=/);
});

test("mobile context hides keyboard hints, never activity by its position", () => {
  const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  assert.doesNotMatch(styles, /\.cc-composer-context\s*>\s*span:nth-child\(/u);
  assert.match(styles, /\.cc-composer-context > \.ff-composer-key-hint\s*\{\s*display: none;/u);
  assert.match(composer({ offline: true }), /class="cc-composer-activity is-offline"/u);
});

test("chat reading and writing use the native macOS text face at the chosen size", () => {
  const css = readFileSync(new URL("./conversation-workspace.css", import.meta.url), "utf8");
  const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  assert.match(css, /--cc-chat-font:\s*-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "Helvetica Neue", sans-serif;/u);
  assert.match(css, /\.cc-message \.cc-prose\s*\{[^}]*font-family:\s*var\(--cc-chat-font\);[^}]*font-size:\s*1rem;/su);
  assert.match(css, /\.cc-composer > textarea\s*\{[^}]*font-family:\s*var\(--cc-chat-font\);[^}]*font-size:\s*1rem;/su);
  assert.match(styles, /\.cc-markdown-table-scroll table\s*\{[^}]*font-family:\s*inherit;[^}]*font-size:\s*inherit;/su);
  assert.match(css, /\.cc-composer-tools \.ff-select-trigger\s*\{[^}]*min-height: 34px/u);
  assert.match(css, /@media \(pointer: coarse\)[\s\S]*min-height: 44px/u);
  assert.doesNotMatch(css, /\bzoom\s*:|transform:\s*scale\(/u);
});

test("chat paragraph rhythm is compact and execution progress stays thin", () => {
  const css = readFileSync(new URL("./conversation-workspace.css", import.meta.url), "utf8");
  const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  assert.match(styles, /\.cc-prose p\s*\{\s*margin: 0 0 6px;/u);
  assert.match(css, /\.cc-message\.is-assistant\s*\{\s*padding-block: 8px 10px;/u);
  assert.match(css, /\.ff-activity-progress\s*\{[^}]*height: 4px;/u);
});

test("compact headers share one height token and coarse pointers keep every header action tappable", () => {
  const css = readFileSync(new URL("./conversation-workspace.css", import.meta.url), "utf8");
  const navigatorCss = readFileSync(new URL("./workspace-navigator.css", import.meta.url), "utf8");
  const baseStyles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  assert.match(baseStyles, /--cc-header-height:\s*52px;/u);
  assert.match(css, /\.cc-workspace-header\s*\{[^}]*height:\s*var\(--cc-header-height\);[^}]*flex:\s*0 0 var\(--cc-header-height\);/su);
  assert.match(navigatorCss, /\.ff-nav-header\s*\{[^}]*min-height:\s*var\(--cc-header-height\);[^}]*flex:\s*0 0 var\(--cc-header-height\);/su);
  assert.match(css, /@media \(pointer: coarse\)[\s\S]*?\.cc-workspace-header \.cc-icon-button,[\s\S]*?min-width:\s*44px;[\s\S]*?min-height:\s*44px;/u);
});
