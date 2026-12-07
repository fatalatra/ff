/**
 * From packages/web: node --import tsx scripts/render-ui-fixtures.tsx [/tmp/output]
 * Real React components rendered without hydration. Synthetic data, no effects,
 * network, provider calls or interaction claims. CSS is copied from current dist.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Environment, Project, ProviderInfo, Thread } from "@ff/shared";

const cssHook = registerHooks({ load(url, context, nextLoad) {
  return url.endsWith(".css") ? { format: "module", source: "export default {};", shortCircuit: true } : nextLoad(url, context);
} });
const [{ WorkspaceNavigator }, { WorkspaceHeader, ComposerDock }, { ConversationWelcome }, { AgentActivityTray }, { appearanceRootState }] = await Promise.all([
  import("../src/workspace-navigator.js"), import("../src/App.js"), import("../src/conversation-welcome.js"),
  import("../src/agent-activity-tray.js"), import("../src/appearance.js"),
]);
cssHook.deregister();

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distRoot = join(packageRoot, "dist");
const index = await readFile(join(distRoot, "index.html"), "utf8");
const cssPaths = [...index.matchAll(/<link\b[^>]*href="(\/assets\/[^"?]+\.css)"[^>]*>/gu)].map((match) => match[1]!);
if (!cssPaths.length) throw new Error("No built CSS found. Ask the orchestrator to build; this fixture generator does not build or start anything.");
const css = (await Promise.all(cssPaths.map((path) => {
  const absolute = resolve(distRoot, `.${path}`);
  if (!absolute.startsWith(`${distRoot}/assets/`)) throw new Error("Invalid built CSS path");
  return readFile(absolute, "utf8");
}))).join("\n");
const output = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), "ff-ui-fixtures-"));
await mkdir(output, { recursive: true });

const noop = (): void => undefined;
const disabledAsync = async (): Promise<never> => { throw new Error("Static synthetic fixture: no actions are connected."); };
const timestamp = "2026-09-04T12:00:00.000Z";
const project: Project = { id: "fixture_project", name: "Демо · Команда продукта", path: "/synthetic/product", createdAt: timestamp, updatedAt: timestamp };
const environment: Environment = { id: "fixture_checkout", projectId: project.id, kind: "checkout", path: project.path, branch: "main", createdAt: timestamp };
const worktree: Environment = { ...environment, id: "fixture_worktree", kind: "worktree", path: "/synthetic/sidebar", branch: "ui/sidebar" };
const chief: Thread = { id: "fixture_chief", projectId: project.id, environmentId: environment.id, title: "Обновление рабочего пространства", mode: "chief", providerId: "glm", model: "glm-5.3", reasoningEffort: "default", permissionMode: "read_only", status: "idle", usage: { inputTokens: 0, outputTokens: 0 }, createdAt: timestamp, updatedAt: timestamp };
const threads: Thread[] = [
  chief,
  { ...chief, id: "fixture_chat", mode: "chat", title: "Разобраться в структуре проекта" },
  { ...chief, id: "fixture_child_1", mode: "child", parentId: chief.id, title: "Навигация и доступность", status: "running" },
  { ...chief, id: "fixture_child_2", mode: "child", parentId: chief.id, title: "Проверка безопасной отправки", status: "waiting_permission" },
  { ...chief, id: "fixture_child_3", mode: "child", parentId: chief.id, title: "Ревью интерфейса", status: "idle" },
  { ...chief, id: "fixture_worktree_chat", environmentId: worktree.id, mode: "chat", title: "Полировка боковой панели" },
];
const providers: ProviderInfo[] = [
  { id: "glm", name: "GLM Coding Plan", kind: "native", capabilities: { resume: true, thinking: true, permissions: true, usage: true }, health: { ok: true, readiness: "configured", detail: "Синтетическое состояние; API не проверялся" }, models: [{ id: "glm-5.3", name: "GLM-5.3", isDefault: true, reasoningEfforts: ["default", "none", "high"] }] },
  { id: "acp-grok", name: "Grok Build", kind: "acp", capabilities: { resume: true, thinking: true, permissions: true, usage: true }, health: { ok: true, readiness: "configured", detail: "Синтетическое состояние; CLI не запускался" }, models: [{ id: "grok-4.6", name: "Grok 4.6", reasoningEfforts: ["default"] }] },
];

function Fixture({ navOpen }: { navOpen: boolean }): React.ReactNode {
  return <div className={`cc-shell ${navOpen ? "has-nav-open" : ""}`} style={{ "--ff-nav-width": "300px" } as React.CSSProperties}>
    <WorkspaceNavigator project={project} projects={[project]} threads={threads} environments={[environment, worktree]} providers={providers} selectedId={chief.id} unreadThreadIds={new Set(["fixture_child_3"])} loading={false} open={navOpen} collapsed={false} width={300} offline={false} restConnection="online" streamConnection="online" creatingChat={false} loadingMoreProjects={false} loadingMoreThreads={false} onProject={noop} onSelect={noop} onClose={noop} onToggleCollapsed={noop} onResizeMouseDown={noop} onResizeKeyboard={noop} onCreateChat={noop} onCreateWorktreeChat={noop} onCreateChief={noop} onCreateProject={noop} onSettings={noop} onAppearance={noop} onPalette={noop} onRetry={noop} onLoadMoreProjects={noop} onLoadMoreThreads={noop} onThreadAction={noop} />
    <main className="cc-workspace">
      <WorkspaceHeader project={project} thread={chief} environment={environment} inspectorOpen={false} revealing={false} updating={false} forking={false} deleting={false} offline={false} onOpenNavigator={noop} onToggleInspector={noop} onReveal={noop} onDelegate={noop} onRename={noop} onFork={noop} onArchive={noop} onDelete={noop} onPalette={noop} />
      <div className="cc-transcript"><div className="cc-transcript-inner is-empty"><ConversationWelcome projectName={project.name} mode="chief" archived={false} providerId="glm" onPrompt={noop} /></div></div>
      <div className="cc-action-dock">
        <AgentActivityTray selected={chief} allThreads={threads} providers={providers} onOpen={noop} onCompose={noop} onReply={disabledAsync} onPrepareSummary={() => false} onStop={noop} stoppingIds={new Set()} offline={false} contextComplete={true} />
        <ComposerDock draft="" attachments={[]} queue={[]} queueSnapshot={{ total: 0, complete: true }} detailReady={true} thread={chief} provider={providers[0]} providers={providers} project={project} environment={environment} sending={false} queueing={false} stopping={false} changingModel={false} forking={false} pickingFiles={false} deleting={false} onOpenPendingReply={noop} mutatingQueuedTurns={{}} offline={false} onDraft={noop} onSend={noop} onQueue={noop} onStop={noop} onPickFiles={noop} onRemoveFile={noop} onModelChange={noop} onReasoningEffortChange={noop} onPermissionModeChange={noop} onAcquireQueuedTurnEditLease={disabledAsync} onReleaseQueuedTurnEditLease={disabledAsync} onUpdateQueuedTurn={disabledAsync} onDeleteQueuedTurn={disabledAsync} onOpenBusyThread={noop} onCreateWorktree={noop} onRestore={noop} />
      </div>
    </main>
  </div>;
}

const fixtures = [
  { name: "desktop-dark", theme: "dark", width: 1280, height: 900, navOpen: true },
  { name: "desktop-light", theme: "light", width: 1280, height: 900, navOpen: true },
  { name: "mobile-dark", theme: "dark", width: 390, height: 844, navOpen: false },
  { name: "mobile-light", theme: "light", width: 390, height: 844, navOpen: false },
  { name: "mobile-nav-dark", theme: "dark", width: 390, height: 844, navOpen: true },
  { name: "mobile-nav-light", theme: "light", width: 390, height: 844, navOpen: true },
] as const;
const escapeAttribute = (value: string): string => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
for (const fixture of fixtures) {
  const appearance = appearanceRootState({ theme: fixture.theme, motion: "reduce" });
  const attributes = Object.entries(appearance.attributes).map(([key, value]) => `${key}="${escapeAttribute(value)}"`).join(" ");
  const variables = Object.entries(appearance.variables).map(([key, value]) => `${key}:${value}`).join(";");
  const markup = renderToStaticMarkup(<Fixture navOpen={fixture.navOpen} />);
  const html = `<!doctype html><html lang="ru" ${attributes} style="${escapeAttribute(variables)};font-size:var(--cc-ui-font-size);color-scheme:${fixture.theme}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FF · synthetic SSR fixture · ${fixture.name}</title><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; script-src 'none'; connect-src 'none'"><style>${css.replaceAll("</style", "<\\/style")}</style><style>.fixture-label{position:fixed;right:6px;bottom:3px;z-index:1000;font:9px system-ui;color:var(--cc-text-faint);pointer-events:none}*,*::before,*::after{animation:none!important;transition:none!important}</style></head><body><div id="root">${markup}</div><div class="fixture-label">Синтетический SSR · без интерактивности</div></body></html>`;
  await writeFile(join(output, `${fixture.name}.html`), html, { flag: "wx" });
}
await writeFile(join(output, "manifest.json"), JSON.stringify({ evidence: "Synthetic, unhydrated server-rendered components. No interaction, live data or provider verification.", cssPaths, cssSha256: createHash("sha256").update(css).digest("hex"), fixtures }, null, 2), { flag: "wx" });
console.log(output);
