import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Environment, Project, Thread } from "@ff/shared";
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from "./navigation-state.js";
import { filterOrganizationForest, navigatorMenuPosition, sidebarWidthForKeyboard, WorkspaceNavigator } from "./workspace-navigator.js";
import { buildThreadForest } from "./thread-tree.js";
import type { WorkspaceNavigatorProps } from "./workspace-navigator.js";

test("running task keeps an explicit green rotating status indicator", () => {
  const source = readFileSync(new URL("./workspace-navigator.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./workspace-navigator.css", import.meta.url), "utf8");
  assert.match(source, /thread.status === "running" \? <LoaderCircle className="ff-nav-task-spinner"/u);
  assert.match(css, /\.ff-nav-thread-state-icon > \.ff-nav-task-spinner\s*\{[^}]*color: var\(--cc-green\);[^}]*animation: cc-spin 1\.2s linear infinite;/u);
  assert.match(css, /animation-iteration-count: infinite !important;/u);
});

test("sidebar keyboard resize follows the 8px layout grid", () => {
  assert.equal(sidebarWidthForKeyboard(320, "ArrowLeft"), 312);
  assert.equal(sidebarWidthForKeyboard(320, "ArrowRight"), 328);
});

test("sidebar keyboard resize supports accelerated and boundary keys", () => {
  assert.equal(sidebarWidthForKeyboard(320, "ArrowLeft", true), 288);
  assert.equal(sidebarWidthForKeyboard(320, "ArrowRight", true), 352);
  assert.equal(sidebarWidthForKeyboard(320, "Home"), SIDEBAR_MIN_WIDTH);
  assert.equal(sidebarWidthForKeyboard(320, "End"), SIDEBAR_MAX_WIDTH);
});

test("sidebar keyboard resize stays bounded and ignores unrelated keys", () => {
  assert.equal(sidebarWidthForKeyboard(SIDEBAR_MIN_WIDTH, "ArrowLeft"), SIDEBAR_MIN_WIDTH);
  assert.equal(sidebarWidthForKeyboard(SIDEBAR_MAX_WIDTH, "ArrowRight"), SIDEBAR_MAX_WIDTH);
  assert.equal(sidebarWidthForKeyboard(Number.NaN, "ArrowRight"), 268);
  assert.equal(sidebarWidthForKeyboard(320, "Enter"), undefined);
});

const timestamp = "2026-09-04T10:00:00.000Z";
const project: Project = { id: "project", name: "Рабочий проект", path: "/work/project", createdAt: timestamp, updatedAt: timestamp };
const environment: Environment = { id: "checkout", projectId: project.id, kind: "checkout", path: project.path, branch: "main", createdAt: timestamp };
const chat: Thread = { id: "chat", projectId: project.id, environmentId: environment.id, title: "Обычный разговор", mode: "chat", providerId: "glm", model: "glm-5.3", permissionMode: "read_only", status: "idle", usage: { inputTokens: 0, outputTokens: 0 }, createdAt: timestamp, updatedAt: timestamp };
const noop = (): void => undefined;

function renderNavigator(overrides: Partial<WorkspaceNavigatorProps> = {}): string {
  return renderToStaticMarkup(createElement(WorkspaceNavigator, {
    project, projects: [project], threads: [chat], environments: [environment], providers: [],
    unreadThreadIds: new Set<string>(), loading: false, open: true, collapsed: false, width: 320,
    offline: false, restConnection: "online", streamConnection: "online", creatingChat: false,
    loadingMoreProjects: false, loadingMoreThreads: false,
    onProject: noop, onSelect: noop, onClose: noop, onToggleCollapsed: noop, onResizeMouseDown: noop,
    onResizeKeyboard: noop, onCreateChat: noop, onCreateWorktreeChat: noop, onCreateChief: noop,
    onCreateProject: noop, onSettings: noop, onAppearance: noop, onPalette: noop, onRetry: noop,
    onLoadMoreProjects: noop, onLoadMoreThreads: noop, onThreadAction: noop,
    ...overrides,
  }));
}

test("chat is directly under its project with workspace context in its tooltip", () => {
  const html = renderNavigator();
  assert.doesNotMatch(html, /ff-nav-environment/);
  assert.match(html, /Рабочая копия · main/);
  assert.ok(html.indexOf("ff-nav-project-project") < html.indexOf("Обычный разговор"));
  assert.match(html, /class="ff-nav-new"[^>]*><svg/);
  assert.match(html, /aria-label="Новый чат в проекте «Рабочий проект»"/);
});

test("nested agents preserve team ownership and foreign project rows never leak into this project", () => {
  const chief: Thread = { ...chat, id: "chief", mode: "chief", title: "Команда проверки" };
  const child: Thread = { ...chat, id: "child", mode: "child", parentId: chief.id, environmentId: "isolated", title: "Дочерняя задача" };
  const html = renderNavigator({ threads: [chief, child, { ...chat, id: "foreign", projectId: "other", title: "Чужой секретный чат" }] });
  assert.match(html, /ff-nav-thread-children-chief/);
  assert.ok(html.indexOf("Команда проверки") < html.indexOf("Дочерняя задача"));
  assert.doesNotMatch(html, /Чужой секретный чат/);
  assert.doesNotMatch(html, /id="ff-nav-environment-isolated"/);
});

test("custom sections retain the chief path while applying active, attention, running and archive views", () => {
  const chief: Thread = { ...chat, id: "chief-filter", mode: "chief", title: "Chief", status: "idle" };
  const blockedChild: Thread = { ...chat, id: "blocked-child", parentId: chief.id, mode: "child", title: "Blocked child", status: "error" };
  const runningChild: Thread = { ...chat, id: "running-child", parentId: chief.id, mode: "child", title: "Running child", status: "running" };
  const archivedChild: Thread = { ...chat, id: "archived-child", parentId: chief.id, mode: "child", title: "Archived child", status: "archived" };
  const forest = buildThreadForest([chief, blockedChild, runningChild, archivedChild]);
  const titles = (nodes: ReturnType<typeof buildThreadForest>): string[] => nodes.flatMap((node) => [node.thread.title, ...titles(node.children)]);
  assert.deepEqual(titles(filterOrganizationForest(forest, "attention", false)), ["Chief", "Blocked child"]);
  assert.deepEqual(titles(filterOrganizationForest(forest, "running", false)), ["Chief", "Running child"]);
  assert.deepEqual(titles(filterOrganizationForest(forest, "all", true)), ["Chief", "Archived child"]);
});

test("quiet idle rows retain accessible status without a completion-looking icon", () => {
  const html = renderNavigator({ selectedId: chat.id });
  assert.match(html, /aria-current="page"/);
  assert.match(html, /Статус:/);
  assert.doesNotMatch(html, /ff-nav-thread-state-icon/);
  assert.match(html, /aria-label="Фильтр чатов"/);
  assert.match(html, /Действия с чатом «Обычный разговор»/);
});

test("missing environment does not add a blocking layer and connections unfold separately", () => {
  const html = renderNavigator({ environments: [] });
  assert.doesNotMatch(html, /ff-nav-environment/);
  assert.match(html, /Обычный разговор/);
  assert.match(html, /<details class="ff-nav-health"/);
  assert.match(html, /API: подключено · Live: подключено/);
  assert.match(html, /Список провайдеров пока не загружен/);
});

test("opening a draft chat remains available without a provider or connection", () => {
  const html = renderNavigator({ quickCreateDisabledReason: "Нет подключения" });
  assert.match(html, /class="ff-nav-project-create" title="Новый чат/);
  assert.match(html, /class="ff-nav-new" title="Новый чат/);
  assert.doesNotMatch(html, /class="ff-nav-new"[^>]*disabled/);
});

test("a bottom-row menu opens above the trigger instead of under the scrollport footer", () => {
  const position = navigatorMenuPosition({ top: 760, bottom: 788, right: 300 }, { width: 1024, height: 800 });
  assert.equal(position.top, undefined);
  assert.equal(position.bottom, 45);
  assert.equal(position.maxHeight, 320);
  assert.equal(position.left, 92);
});

test("a top-row menu opens below and stays inside a narrow viewport", () => {
  const position = navigatorMenuPosition({ top: 12, bottom: 40, right: 400 }, { width: 320, height: 640 });
  assert.equal(position.top, 45);
  assert.equal(position.bottom, undefined);
  assert.equal(position.width, 208);
  assert.equal(position.left, 102);
});

test("menu height becomes scrollable rather than overflowing a short viewport", () => {
  const position = navigatorMenuPosition({ top: 85, bottom: 113, right: 220 }, { width: 280, height: 180 });
  assert.equal(position.bottom, 100);
  assert.equal(position.maxHeight, 70);
  assert.equal(180 - position.bottom! - position.maxHeight, 10);
});

test("floating menu geometry is bounded even at viewport edges and stale offscreen anchors", () => {
  for (const width of [1, 8, 280, 360, 900]) {
    for (const height of [1, 8, 96, 240, 800]) {
      for (const top of [-200, 0, height / 2, height - 28, height + 200]) {
        const position = navigatorMenuPosition({ top, bottom: top + 28, right: width + 50 }, { width, height });
        const margin = Math.min(10, width / 4, height / 4);
        const actualTop = position.top ?? height - position.bottom! - position.maxHeight;
        assert.ok(position.width > 0 && position.maxHeight > 0);
        assert.ok(position.left >= margin);
        assert.ok(position.left + position.width <= width - margin);
        assert.ok(actualTop >= margin);
        assert.ok(actualTop + position.maxHeight <= height - margin);
        assert.notEqual(position.top === undefined, position.bottom === undefined);
      }
    }
  }
});

test("portal wiring owns keyboard focus and disappears with its effective navigator", () => {
  const source = readFileSync(new URL("./workspace-navigator.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./workspace-navigator.css", import.meta.url), "utf8");
  assert.match(source, /return createPortal\(<div[^\n]+ff-nav-thread-menu is-floating/u);
  assert.match(source, /\}>\{children\}<\/div>, document\.body\)/u);
  assert.match(source, /registerOverlay\(token\.current\)/u);
  assert.match(source, /event\.defaultPrevented \|\| !isTopmostOverlay\(token\.current\)/u);
  assert.match(source, /!trigger\(\)\?\.contains\(target\) && !menuRef\.current\?\.contains\(target\)/u);
  assert.match(source, /const navigatorVisible = mobile \? open : !collapsed/u);
  assert.match(source, /actionsThreadId=\{navigatorVisible \? actionsThreadId : undefined\}/u);
  assert.match(source, /\}, \[selectedId, navigatorVisible\]\)/u);
  assert.match(source, /window\.addEventListener\("scroll", closeForLayout, true\)/u);
  assert.match(source, /window\.removeEventListener\("scroll", closeForLayout, true\)/u);
  assert.match(source, /overlayGeneration\(\) !== generation/u);
  assert.match(css, /\.ff-nav-thread-menu\.is-floating\s*\{[^}]*position: fixed;[^}]*overflow-y: auto;/u);
});

test("menu actions focus their stable trigger before opening the existing action flow", () => {
  const source = readFileSync(new URL("./workspace-navigator.tsx", import.meta.url), "utf8");
  const action = source.slice(source.indexOf("function chooseAction("), source.indexOf("function chooseAction(") + 500);
  assert.ok(action.indexOf(".focus(") < action.indexOf("onOpenActions(undefined)"));
  assert.ok(action.indexOf("onOpenActions(undefined)") < action.indexOf("action();"));
  for (const name of ["rename", "fork", "archive", "delete"]) {
    assert.ok(source.includes(`chooseAction(() => onAction(thread.id, "${name}"))`));
  }
});

test("sidebar typography stays readable while comfortable and compact keep distinct spacing", () => {
  const css = readFileSync(new URL("./workspace-navigator.css", import.meta.url), "utf8");
  assert.match(css, /--ff-nav-label-size: max\(13px, 0\.875rem\);/u);
  assert.match(css, /--ff-nav-secondary-size: max\(11px, 0\.75rem\);/u);
  assert.match(css, /:root\s*\{[^}]*--ff-nav-row-height: 32px;[^}]*--ff-nav-control-size: 32px;/u);
  assert.match(css, /:root\[data-ff-density="compact"\]\s*\{[^}]*--ff-nav-row-height: 30px;[^}]*--ff-nav-control-size: 30px;/u);
  for (const selector of [".ff-nav-thread-copy strong", ".ff-nav-pinned-main strong", ".ff-nav-thread-menu button"]) {
    const rules = css.split(`${selector} {`).slice(1).map((rule) => rule.split("}", 1)[0]!);
    assert.ok(rules.some((rule) => rule.includes("font-size: var(--ff-nav-label-size)")), `${selector} must use the readable navigation label size`);
  }
  assert.match(css, /\.ff-nav-thread-row\s*\{[^}]*min-height: var\(--ff-nav-row-height\);/u);
  assert.match(css, /\.ff-nav-project-row strong\s*\{[^}]*font-size: max\(12px, 0\.8125rem\)/u);
  assert.match(css, /\.ff-nav-header\s*\{[^}]*min-height: var\(--cc-header-height\);[^}]*flex: 0 0 var\(--cc-header-height\);/su);
  assert.match(css, /@media \(pointer: coarse\)[\s\S]*min-height: 44px;/u);
  assert.match(css, /\.ff-nav-project-tools select\s*\{[^}]*max-width: 126px;/u);
});

test("multiple projects stay expanded and in input order while each exposes new chat", () => {
  const other: Project = { ...project, id: "other", name: "Другой проект", path: "/work/other" };
  const otherChat: Thread = { ...chat, id: "other-chat", projectId: other.id, title: "Другой разговор" };
  const html = renderNavigator({ projects: [other, project], projectSnapshots: { other: { threads: [otherChat] } } });
  assert.ok(html.indexOf('id="ff-nav-project-other"') < html.indexOf('id="ff-nav-project-project"'));
  assert.match(html, /Другой разговор/);
  assert.match(html, /Обычный разговор/);
  assert.match(html, /aria-label="Новый чат в проекте «Другой проект»"/);
  assert.match(html, /aria-label="Новый чат в проекте «Рабочий проект»"/);
});

test("selected project data wins over stale sidebar cache and draft owns selection", () => {
  const html = renderNavigator({ isDraft: true, selectedId: chat.id, projectSnapshots: { [project.id]: { threads: [{ ...chat, title: "Устаревшая версия" }] } } });
  assert.match(html, /Обычный разговор/);
  assert.doesNotMatch(html, /Устаревшая версия/);
  assert.match(html, /class="ff-nav-new is-active" aria-current="page"/);
  assert.doesNotMatch(html, /class="ff-nav-thread-main" aria-current/);
});

test("project disclosure never selects a project and cross-project rows preserve their target", () => {
  const source = readFileSync(new URL("./workspace-navigator.tsx", import.meta.url), "utf8");
  assert.match(source, /onClick=\{\(\) => toggleProject\(candidate\.id\)\}/u);
  assert.doesNotMatch(source, /chooseOrToggleProject|selectedProjectFirst|NavigatorEnvironmentGroup/u);
  assert.match(source, /onSelect\(id, candidate\.id\)/u);
  assert.match(source, /onThreadAction\(id, action, candidate\.id\)/u);
  assert.match(source, /onLoadProject\?\.\(candidate\.id, true\)/u);
  assert.match(source, /if \(!navigatorVisible \|\| offline \|\| !onLoadProject\) return/u);
  assert.doesNotMatch(source, /requestedProjectsRef/u);
});
