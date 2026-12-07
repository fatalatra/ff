/**
 * Explicit opt-in, isolated live smoke. Run: node scripts/live-provider-smoke.mjs --run
 * Select one provider without repeating a successful paid call: --run --provider acp-grok
 * No user Store is opened, no queue is used, no automatic send retry is allowed.
 * Secrets/configuration are only consumed by provider factories in memory.
 * Evidence contains categories/counts, never raw stderr, prompts or credentials.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROMPT = "Ответь ровно OK. Не используй инструменты, не читай и не меняй файлы, не запускай команды.";
const clock = () => new Date().toISOString();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const progress = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const safeNumber = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function category(error) {
  const message = String(error?.message ?? error ?? "");
  if (/OWNERSHIP|ownership|process_cleanup|cleanup_failed|owned.*process|inventory/iu.test(message)) return "process_ownership_unverified";
  if (/sandbox|operation not permitted|EACCES|EPERM/iu.test(message)) return "local_permission_denied";
  if (/429|rate.?limit|quota|insufficient|credit|budget/iu.test(message)) return "quota_or_rate_limit";
  if (/401|403|unauthori|authenticat|credential|api.key.*(?:missing|configured)|signed.?out/iu.test(message)) return "authentication_or_credentials";
  if (/timeout|timed out|deadline|AbortError/iu.test(message)) return "timeout_or_cancelled";
  if (/not found|ENOENT|spawn.*grok/iu.test(message)) return "cli_or_file_unavailable";
  if (/model.*(?:invalid|unsupported|not.*available)|invalid_model/iu.test(message)) return "model_unavailable";
  if (/fetch failed|ECONN|ENOTFOUND|network|TLS|certificate/iu.test(message)) return "network_failure";
  if (/SMOKE_REQUEST_LIMIT/u.test(message)) return "request_limit_guard";
  return "provider_or_local_error";
}

async function readConfiguration() {
  const source = resolve(process.env.FF_CONFIG || join(process.env.FF_HOME || join(homedir(), ".ff"), "config.json"));
  try {
    const raw = await readFile(source, "utf8");
    if (raw.length > 1024 * 1024) throw new Error("Configuration is too large");
    const config = JSON.parse(raw);
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Invalid configuration");
    return config;
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw new Error("Configuration could not be read safely");
  }
}

async function run() {
  const selectedProvider = process.argv.length === 5 && process.argv[3] === "--provider"
    && ["glm", "acp-grok"].includes(process.argv[4]) ? process.argv[4] : undefined;
  if (process.argv[2] !== "--run" || (process.argv.length !== 3 && !selectedProvider)) {
    progress({ outcome: "not_started", usage: "node scripts/live-provider-smoke.mjs --run [--provider glm|acp-grok]", warning: "At most one live GLM completion and one Grok ACP prompt for selected providers; Grok internal inference count is opaque." });
    process.exitCode = 2;
    return;
  }
  // Fail before opening a Store or starting a provider if the sandbox prevents
  // basic process ownership inspection. Never weaken the provider's guard.
  const inventory = spawnSync("/bin/ps", ["-axo", "pid=,pgid="], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
  if (inventory.error || inventory.status !== 0) {
    progress({ outcome: "not_started", category: "process_inventory_blocked", action: "Ask the orchestrator to approve the same command outside the sandbox. No live request was made." });
    process.exitCode = 3;
    return;
  }

  const [{ FfServer, Store }, { DEFAULT_CONFIG }, { createGlmProvider }, { createGrokBuildProvider }] = await Promise.all([
    import(join(repository, "packages/core/dist/index.js")),
    import(join(repository, "packages/shared/dist/index.js")),
    import(join(repository, "packages/provider-glm/dist/index.js")),
    import(join(repository, "packages/provider-acp/dist/index.js")),
  ]);
  const sourceConfig = await readConfiguration();
  const root = await realpath(await mkdtemp("/tmp/ff-live-smoke-"));
  const state = join(root, "state");
  const workspace = join(root, "workspace");
  await mkdir(state, { mode: 0o700 });
  await mkdir(workspace, { mode: 0o700 });
  process.chdir(workspace);
  const evidence = {
    startedAt: clock(), root, live: true,
    boundaries: { freshDatabase: true, emptyWorkspace: true, userStoreOpened: false, autoRetries: false, nativeGui: false, queueUsed: false, glmCompletionLimit: 1, grokPromptLimit: 1, grokInternalInferenceCount: "not observable via ACP" },
    providers: [], closure: "not_started",
  };
  const evidencePath = join(root, "evidence.json");
  const save = () => writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  await save();
  progress({ stage: "isolated_directory", root });
  const counters = { glm: { prompts: 0, completions: 0 }, "acp-grok": { prompts: 0 } };
  const providerEvents = { glm: { toolCalls: 0, permissions: 0 }, "acp-grok": { toolCalls: 0, permissions: 0 } };
  const sourceGlm = sourceConfig.providers?.glm ?? {};
  const sourceGrok = sourceConfig.providers?.acp?.grok ?? {};
  const glm = createGlmProvider({
    ...sourceGlm,
    maxTurns: 1, maxOutputTokens: 64, thinking: false,
    fetch: (input, init) => {
      if (counters.glm.completions >= 1) throw new Error("SMOKE_REQUEST_LIMIT");
      counters.glm.completions++;
      return fetch(input, init);
    },
  });
  const grok = createGrokBuildProvider({
    ...DEFAULT_CONFIG.providers.acp.grok, ...sourceGrok,
    cwd: workspace, discoveryCwd: workspace,
    promptTimeoutMs: 120000, requestTimeoutMs: 30000, modelListTimeoutMs: 30000,
  });
  const providers = new Map([["glm", glm], ["acp-grok", grok]]
    .filter(([id]) => !selectedProvider || id === selectedProvider));
  for (const [id, provider] of providers) {
    const createSession = provider.createSession.bind(provider);
    provider.createSession = async (options) => {
      if (options.permissionMode !== "read_only" || options.cwd !== workspace || options.agentRole !== "chat") throw new Error("Smoke scope mismatch");
      const session = await createSession(options);
      const prompt = session.prompt.bind(session);
      session.prompt = async (input, sink, signal) => {
        if (counters[id].prompts >= 1) throw new Error("SMOKE_REQUEST_LIMIT");
        counters[id].prompts++;
        return prompt(input, (event) => {
          if (event.type === "tool_call") providerEvents[id].toolCalls++;
          if (event.type === "permission_request") providerEvents[id].permissions++;
          sink(event);
        }, signal);
      };
      return session;
    };
  }
  // Deliberately not loadConfig/createFfServer: those default to the user's Store.
  const store = new Store(join(state, "ff.db"));
  if (store.listThreads().length || store.listProjects().length || store.listPendingTurns().length) throw new Error("New smoke Store was not empty");
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultPermissionMode: "read_only", providers: {} },
    dataDir: state, store, providers,
    systemActions: {
      pickDirectory: async () => { throw new Error("Native UI disabled during smoke"); },
      pickFiles: async () => { throw new Error("Native UI disabled during smoke"); },
      revealPath: async () => { throw new Error("Native UI disabled during smoke"); },
    },
  });
  let activeThread;
  const cancelled = new Set();
  let base;
  const request = async (path, method = "GET", payload, timeoutMs = 35000) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json" }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), signal: AbortSignal.timeout(timeoutMs) });
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(data?.error ?? "Local API rejected request");
      error.httpStatus = response.status;
      throw error;
    }
    return data;
  };
  const cancelOnce = async (threadId) => {
    if (!threadId || cancelled.has(threadId)) return;
    cancelled.add(threadId);
    try { await request(`/api/threads/${threadId}/cancel`, "POST", {}, 35000); }
    catch (error) { progress({ stage: "cancel", category: category(error) }); }
  };
  try {
    const address = await server.listen();
    base = `http://127.0.0.1:${address.port}`;
    evidence.boundaries.port = address.port;
    const { project, environment } = await request("/api/projects", "POST", { name: "FF isolated live smoke", path: workspace });
    evidence.projectId = project.id;
    evidence.environmentId = environment.id;
    for (const [providerId] of providers) {
      const entry = { providerId, startedAt: clock(), outcome: "pending", postCount: 0, permissionMode: "read_only" };
      evidence.providers.push(entry);
      await save();
      if ((providerId === "glm" ? sourceGlm : sourceGrok).enabled === false) {
        entry.outcome = "not_started"; entry.category = "provider_disabled_in_configuration";
        continue;
      }
      progress({ stage: "provider_discovery", providerId });
      try {
        // The normal API model path; discovery may launch CLI but sends no prompt.
        const models = await request(`/api/providers/${providerId}/models`);
        const preferred = providerId === "glm" ? "glm-5.3-flash" : "grok-4.6";
        const model = models.find((candidate) => candidate.id === preferred) ?? models.find((candidate) => candidate.isDefault) ?? models[0];
        if (!model) throw new Error("model unavailable");
        entry.model = /^[a-z0-9._:/-]{1,128}$/iu.test(model.id) ? model.id : "custom-model";
        const effort = providerId === "glm" && model.reasoningEfforts?.includes("none") ? "none" : "default";
        const created = await request("/api/threads", "POST", {
          projectId: project.id, environmentId: environment.id, mode: "chat", providerId,
          model: model.id, permissionMode: "read_only", reasoningEffort: effort, isolate: false,
          title: `Isolated smoke ${providerId}`, clientRequestId: randomUUID(),
        });
        activeThread = created.thread.id;
        entry.threadId = activeThread;
        if (created.thread.permissionMode !== "read_only" || created.thread.mode !== "chat" || created.environment.path !== workspace) throw new Error("Smoke scope mismatch");
        const clientMessageId = randomUUID();
        entry.clientMessageId = clientMessageId;
        entry.postCount = 1;
        await save();
        progress({ stage: "one_prompt", providerId, threadId: activeThread });
        const deadline = Date.now() + 130000;
        try {
          const accepted = await request(`/api/threads/${activeThread}/messages`, "POST", { text: PROMPT, files: [], clientMessageId });
          entry.started = accepted.started;
        } catch (error) {
          // May already be accepted: retain identity, GET only, never resend.
          entry.postCategory = category(error);
          entry.postHttpStatus = safeNumber(error?.httpStatus);
        }
        let detail;
        while (Date.now() < deadline) {
          detail = await request(`/api/threads/${activeThread}?limit=10`, "GET", undefined, 10000);
          const users = detail.messages.filter((message) => message.role === "user");
          if (!["running", "waiting_permission"].includes(detail.thread.status) && (users.length > 0 || entry.postCategory)) break;
          await sleep(1000);
        }
        if (!detail || ["running", "waiting_permission"].includes(detail.thread.status)) {
          entry.deadlineReached = true;
          await cancelOnce(activeThread);
          detail = await request(`/api/threads/${activeThread}?limit=10`);
        }
        const users = detail.messages.filter((message) => message.role === "user");
        const assistants = detail.messages.filter((message) => message.role === "assistant");
        const blocks = assistants.flatMap((message) => message.blocks);
        const text = blocks.filter((block) => block.type === "text").map((block) => block.text).join("").trim();
        const errors = blocks.filter((block) => block.type === "error");
        const tools = blocks.filter((block) => block.type === "tool_call");
        entry.status = detail.thread.status;
        entry.userMessages = users.length;
        entry.assistantMessages = assistants.length;
        entry.outputOK = text === "OK";
        entry.outputCharacters = text.length;
        entry.toolCalls = Math.max(tools.length, providerEvents[providerId].toolCalls);
        entry.permissionRequests = providerEvents[providerId].permissions;
        entry.errorBlocks = errors.length;
        entry.queueCount = detail.queueSnapshot?.total ?? detail.queue?.length;
        entry.pendingPermissions = detail.pendingPermissions?.length ?? (detail.pendingPermission ? 1 : 0);
        entry.liveBlocks = detail.liveBlocks?.length ?? 0;
        entry.usage = Object.fromEntries(Object.entries(detail.thread.usage ?? {}).filter(([, value]) => safeNumber(value) !== undefined));
        entry.counters = { ...counters[providerId] };
        if (detail.thread.lastError || errors.length) entry.category = category(detail.thread.lastError ?? errors[0]?.message);
        entry.outcome = entry.status === "idle" && users.length === 1 && assistants.length === 1 && entry.outputOK && !entry.toolCalls && !entry.errorBlocks && !entry.queueCount && !entry.pendingPermissions && !entry.liveBlocks && !entry.deadlineReached ? "pass" : "fail";
        entry.endedAt = clock();
        progress({ stage: "provider_result", providerId, outcome: entry.outcome, status: entry.status, outputOK: entry.outputOK, counters: entry.counters, ...(entry.category ? { category: entry.category } : {}) });
      } catch (error) {
        entry.outcome = "fail";
        entry.category = category(error);
        entry.counters = { ...counters[providerId] };
        progress({ stage: "provider_result", providerId, outcome: "fail", category: entry.category, counters: entry.counters });
        await cancelOnce(activeThread);
        if (entry.category === "process_ownership_unverified") break;
      } finally {
        activeThread = undefined;
        await save();
      }
    }
    evidence.workspaceEntries = (await readdir(workspace)).length;
    evidence.boundaries.emptyWorkspaceAfter = evidence.workspaceEntries === 0;
  } catch (error) {
    evidence.failureCategory = category(error);
    progress({ stage: "smoke_failed", category: evidence.failureCategory });
    await cancelOnce(activeThread);
  } finally {
    progress({ stage: "graceful_close" });
    try {
      await server.close();
      evidence.closure = "closed";
    } catch (error) {
      // Deliberately leave the server/Store lease alive when its ownership guard
      // refuses shutdown. The orchestrator must decide; no kill/exit bypass.
      evidence.closure = category(error);
      progress({ stage: "close_blocked", category: evidence.closure, root });
    }
    evidence.finishedAt = clock();
    await save();
    progress({ stage: "finished", evidencePath, closure: evidence.closure, outcomes: evidence.providers.map(({ providerId, outcome }) => ({ providerId, outcome })) });
    if (evidence.closure !== "closed" || evidence.providers.length !== providers.size || evidence.providers.some((entry) => entry.outcome !== "pass") || !evidence.boundaries.emptyWorkspaceAfter) process.exitCode = 1;
  }
}

run().catch((error) => {
  progress({ outcome: "not_completed", category: category(error) });
  process.exitCode = 1;
});
