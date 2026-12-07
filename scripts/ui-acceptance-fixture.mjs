/**
 * Hydrated UI fixture: real isolated FF HTTP/SQLite/Git, deterministic provider.
 * Run against existing dist: node scripts/ui-acceptance-fixture.mjs --serve
 * Run current source with an isolated Vite output:
 *   node --import tsx scripts/ui-acceptance-fixture.mjs --serve-source
 * Open the printed loopback URL in an isolated browser. No browser is launched,
 * no user configuration is loaded, and no remote inference is performed.
 * SIGTERM/SIGINT closes the fixture and writes an invocation ledger, not a PASS.
 */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const serveMode = process.argv.length === 3 ? process.argv[2] : undefined;
if (serveMode !== "--serve" && serveMode !== "--serve-source") {
  throw new Error("Explicit opt-in required: node scripts/ui-acceptance-fixture.mjs --serve or node --import tsx scripts/ui-acceptance-fixture.mjs --serve-source");
}
// Disposable Git commands must not use inherited directories, templates, hooks,
// or user identities. These environment overrides apply only to this process.
for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceMode = serveMode === "--serve-source";
const { FfServer, Store } = await import(join(repo, sourceMode ? "packages/core/src/index.ts" : "packages/core/dist/index.js"));
const { DEFAULT_CONFIG, newId } = await import(join(repo, "packages/shared/dist/index.js"));
const root = await mkdtemp("/tmp/ff-ui-acceptance-");
const workspace = join(root, "workspace");
const dataDir = join(root, "state");
const webRoot = sourceMode ? join(root, "web") : undefined;
if (sourceMode) {
  // Keep source-mode acceptance self-contained. The normal web/dist is never
  // replaced, and this command does not start a Vite server.
  execFileSync("pnpm", ["--filter", "@ff/web", "exec", "vite", "build", "--outDir", webRoot, "--emptyOutDir"], {
    cwd: repo,
    stdio: "pipe",
    timeout: 60_000,
  });
}
await mkdir(workspace);
await mkdir(dataDir, { mode: 0o700 });
await writeFile(join(workspace, "demo.txt"), "before\n");
const git = (...args) => execFileSync("git", args, { cwd: workspace, stdio: "pipe", timeout: 10_000 });
git("init");
git("add", "demo.txt");
git("-c", "user.name=FF acceptance", "-c", "user.email=acceptance@example.invalid", "commit", "-m", "Isolated fixture");
// Deliberately leave one tiny local change so the read-only preview has a
// concrete, disposable file to render during UI acceptance.
await writeFile(join(workspace, "demo.txt"), "after: isolated preview\n");
const invocations = [];
const provider = {
  descriptor: { id: "glm", name: "GLM · isolated fixture", kind: "native", capabilities: { resume: false, thinking: true, permissions: true, usage: true } },
  async health() { return { ok: true, detail: "Deterministic UI fixture, no remote API" }; },
  async listModels() { return [
    { id: "fixture-fast", name: "GLM · Быстрая", isDefault: true, reasoningEfforts: ["default", "none", "high"] },
    { id: "fixture-deep", name: "GLM · Глубокая", reasoningEfforts: ["default", "none", "high"] },
  ]; },
  async createSession(options) {
    return {
      async prompt(input, sink, signal) {
        invocations.push({ text: input.text, model: options.model, effort: options.reasoningEffort });
        sink({ type: "thinking_delta", text: "Проверяю изолированный сценарий." });
        await delay(input.text === "Долгая задача" ? 60_000 : 250, undefined, { signal });
        const text = `Готово: ${input.text}`;
        sink({ type: "text_delta", text });
        return { stopReason: "end_turn", blocks: [{ type: "text", text }], usage: { inputTokens: 2, outputTokens: 3 } };
      },
      respondPermission() {}, async cancel() {}, async dispose() {},
    };
  },
};
const store = new Store(join(dataDir, "acceptance.db"));
const server = new FfServer({
  config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "glm" },
  dataDir, store, providers: new Map([["glm", provider]]),
  webRoot,
  // Provider onboarding must remain as isolated as chat generation. Never
  // touch the operator's Keychain or verify a real key from this fixture.
  credentialStore: {
    available: () => true,
    readGlmApiKey: () => undefined,
    saveGlmApiKey: () => { throw new Error("Credential writes disabled in UI fixture"); },
    deleteGlmApiKey: () => { throw new Error("Credential writes disabled in UI fixture"); },
  },
  providerConnectionProbe: async () => {
    throw new Error("Upstream requests disabled in UI fixture");
  },
  systemActions: {
    pickDirectory: async () => ({ status: "selected", path: workspace }),
    pickFiles: async () => ({ status: "selected", paths: [join(workspace, "demo.txt")] }),
    revealPath: async () => { throw new Error("Native applications disabled during acceptance"); },
  },
});
const evidence = { root, kind: "interactive fixture; no automatic acceptance claims", userDatabaseOpened: false, liveProviderCalls: 0, invocations };
try {
  const { port } = await server.listen();
  const base = `http://127.0.0.1:${port}`;
  evidence.port = port;
  const api = async (path, payload) => {
    const response = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000) });
    const value = await response.json();
    if (!response.ok) throw new Error(`Fixture setup failed: ${response.status} ${path}`);
    return value;
  };
  const { project, environment } = await api("/api/projects", { name: "Команда продукта", path: workspace });
  const seed = async (title, extra = {}) => (await api("/api/threads", { projectId: project.id, environmentId: environment.id, providerId: "glm", model: "fixture-fast", mode: "chat", permissionMode: "read_only", title, isolate: false, clientRequestId: randomUUID(), ...extra })).thread;
  const chief = await seed("Обновление рабочего пространства", { mode: "chief" });
  await seed("Ревью интерфейса", { mode: "child", parentId: chief.id });
  const chat = await seed("Проверка рабочего сценария");
  store.createMessage({
    id: newId.message(),
    threadId: chat.id,
    role: "user",
    blocks: [{ type: "text", text: "fixture-history-token: найти это сообщение" }],
    createdAt: new Date().toISOString(),
  });
  // Keep the search target outside the default transcript tail. This makes the
  // fixture exercise the bounded historical-window route rather than merely
  // focusing a message already loaded in the latest page.
  for (let index = 0; index < 110; index += 1) {
    store.createMessage({
      id: newId.message(),
      threadId: chat.id,
      role: "assistant",
      blocks: [{ type: "text", text: `fixture transcript filler ${index + 1}` }],
      createdAt: new Date(Date.now() + index + 1).toISOString(),
    });
  }
  await api("/api/navigation/sections", { expectedRevision: 1, name: "Проверка UI" });
  const stopped = new Promise((done) => { process.once("SIGTERM", done); process.once("SIGINT", done); });
  process.stdout.write(`${JSON.stringify({ stage: "serving", base, root, chatId: chat.id })}\n`);
  await stopped;
} finally {
  await server.close();
  evidence.closed = true;
  await writeFile(join(root, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(`${JSON.stringify({ stage: "closed", root, invocationCount: invocations.length })}\n`);
}
