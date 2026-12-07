/**
 * Opt-in, real GLM coding acceptance in a new Git repository and new FF Store.
 * Run after building packages: node scripts/live-coding-smoke.mjs --run
 * Maximum two prompts / twelve completion requests, with no automatic retries.
 * The only writable provider target is the generated demo.mjs fixture. Existing
 * projects, Store, browser profiles and other running services are never opened.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const before = "export function add(a, b) {\n  return a - b;\n}\n";
const after = "export function add(a, b) {\n  return a + b;\n}\n";
const clock = () => new Date().toISOString();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const report = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const digest = (value) => createHash("sha256").update(value).digest("hex");

function category(error) {
  const message = String(error?.message ?? error ?? "");
  if (/SMOKE_SCOPE/iu.test(message)) return "fixture_scope_guard";
  if (/SMOKE_REQUEST_LIMIT/iu.test(message)) return "request_limit_guard";
  if (/ownership|process_cleanup|inventory/iu.test(message)) return "process_ownership_unverified";
  if (/429|rate.?limit|quota|insufficient|credit/iu.test(message)) return "quota_or_rate_limit";
  if (/401|403|unauthori|authenticat|credential|api.key/iu.test(message)) return "authentication_or_credentials";
  if (/timeout|timed out|deadline|AbortError/iu.test(message)) return "timeout_or_cancelled";
  if (/fetch failed|ECONN|ENOTFOUND|network|TLS|certificate/iu.test(message)) return "network_failure";
  if (error?.code === "ERR_ASSERTION") return "acceptance_assertion_failed";
  return "provider_or_local_error";
}

async function readConfiguration() {
  const source = resolve(process.env.FF_CONFIG || join(process.env.FF_HOME || join(homedir(), ".ff"), "config.json"));
  try {
    const raw = await readFile(source, "utf8");
    if (raw.length > 1024 * 1024) throw new Error("Oversized configuration");
    const config = JSON.parse(raw);
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Invalid configuration");
    return config;
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw new Error("Configuration could not be read safely");
  }
}

// Include Git metadata and file modes, never follow symlinks. This demonstrates
// that provider operations changed no file other than the one fixture.
async function manifest(root, prefix = "") {
  const entries = {};
  for (const name of (await readdir(join(root, prefix))).sort()) {
    const relative = prefix ? `${prefix}/${name}` : name;
    const path = join(root, relative);
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      entries[`${relative}/`] = `directory:${stat.mode}`;
      Object.assign(entries, await manifest(root, relative));
    } else if (stat.isFile()) entries[relative] = `${stat.mode}:${digest(await readFile(path))}`;
    else entries[relative] = `unsupported:${stat.mode}`;
  }
  return entries;
}

function changedPaths(first, second) {
  return [...new Set([...Object.keys(first), ...Object.keys(second)])]
    .filter((path) => first[path] !== second[path]).sort();
}

async function run() {
  if (process.argv.length !== 3 || process.argv[2] !== "--run") {
    report({ outcome: "not_started", usage: "node scripts/live-coding-smoke.mjs --run", promptLimit: 2, completionLimit: 12 });
    process.exitCode = 2;
    return;
  }
  const inventory = spawnSync("/bin/ps", ["-axo", "pid=,pgid="], { timeout: 5000, stdio: "ignore" });
  if (inventory.error || inventory.status !== 0) {
    report({ outcome: "not_started", category: "process_inventory_blocked", liveRequests: 0 });
    process.exitCode = 3;
    return;
  }
  const [{ FfServer, Store }, { DEFAULT_CONFIG }, { createGlmProvider }] = await Promise.all([
    import(join(repository, "packages/core/dist/index.js")),
    import(join(repository, "packages/shared/dist/index.js")),
    import(join(repository, "packages/provider-glm/dist/index.js")),
  ]);
  const sourceGlm = (await readConfiguration()).providers?.glm ?? {};
  if (sourceGlm.enabled === false) {
    report({ outcome: "not_started", category: "provider_disabled_in_configuration", liveRequests: 0 });
    process.exitCode = 3;
    return;
  }
  const root = await realpath(await mkdtemp("/tmp/ff-live-coding-"));
  const workspace = join(root, "workspace");
  const state = join(root, "state");
  const hooks = join(root, "empty-hooks");
  for (const path of [workspace, state, hooks]) await mkdir(path, { mode: 0o700 });
  // Git plumbing inside FfServer also inherits this process environment. Do
  // not let an inherited GIT_DIR/index/config redirect even a temp-fixture
  // command into a user's checkout. These changes affect this script only.
  for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" });
  const demo = join(workspace, "demo.mjs");
  await writeFile(demo, before, { mode: 0o600 });
  const git = (...args) => {
    const result = spawnSync("git", ["-c", `core.hooksPath=${hooks}`, ...args], {
      cwd: workspace, encoding: "utf8", timeout: 15000,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error || result.status !== 0) throw new Error("Isolated Git operation failed");
    return result.stdout;
  };
  git("init", "-q");
  git("add", "--", "demo.mjs");
  git("-c", "user.name=FF Acceptance", "-c", "user.email=acceptance@example.invalid", "commit", "--no-gpg-sign", "-qm", "Acceptance fixture");
  process.chdir(workspace);
  const evidence = {
    startedAt: clock(), root, live: true, outcome: "pending", closure: "not_started",
    boundaries: { freshDatabase: true, temporaryGitRepository: true, userStoreOpened: false, browserOpened: false, autoRetries: false, promptLimit: 2, completionLimit: 12, promptDeadlineMs: 150000, childDelegation: "manual REST creation under an unprompted Chief; not autonomous delegation" },
    counters: { prompts: 0, completions: 0, scopeViolations: 0, permissions: 0 },
    stages: [],
  };
  const evidencePath = join(root, "evidence.json");
  const save = () => writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  const assertStage = (name, condition) => {
    evidence.stages.push({ name, outcome: condition ? "pass" : "fail" });
    assert.ok(condition, name);
  };
  await save();
  report({ stage: "isolated_directory", root });
  let activePromptRole;
  let activeDeadline;
  let currentPromptCompletions = 0;
  const provider = createGlmProvider({
    ...sourceGlm, maxTurns: 6, maxOutputTokens: 700, thinking: false,
    fetch: (input, init) => {
      if (!activePromptRole || evidence.counters.completions >= 12 || currentPromptCompletions >= 6) throw new Error("SMOKE_REQUEST_LIMIT");
      evidence.counters.completions++;
      currentPromptCompletions++;
      return fetch(input, { ...init, signal: AbortSignal.any([init.signal, activeDeadline].filter(Boolean)) });
    },
  });
  const createSession = provider.createSession.bind(provider);
  provider.createSession = async (options) => {
    const valid = options.cwd === workspace && (
      options.agentRole === "chat" && options.permissionMode === "accept_edits"
      || options.agentRole === "child" && options.permissionMode === "read_only"
    );
    if (!valid) throw new Error("SMOKE_SCOPE: session");
    const session = await createSession(options);
    const prompt = session.prompt.bind(session);
    session.prompt = async (input, sink, signal) => {
      if (evidence.counters.prompts >= 2 || activePromptRole) throw new Error("SMOKE_REQUEST_LIMIT");
      evidence.counters.prompts++;
      currentPromptCompletions = 0;
      activePromptRole = options.agentRole;
      activeDeadline = AbortSignal.timeout(150000);
      try {
        return await prompt(input, (event) => {
          if (event.type === "permission_request") evidence.counters.permissions++;
          if (event.type === "tool_call") {
            const path = typeof event.input?.path === "string" ? resolve(workspace, event.input.path) : undefined;
            const allowed = path === demo && (
              event.name === "read_file"
              || options.agentRole === "chat" && ["write_file", "apply_patch"].includes(event.name)
            );
            if (!allowed) {
              evidence.counters.scopeViolations++;
              throw new Error("SMOKE_SCOPE: only direct demo.mjs file tools are allowed");
            }
          }
          sink(event);
        }, AbortSignal.any([signal, activeDeadline]));
      } finally {
        activePromptRole = undefined;
        activeDeadline = undefined;
      }
    };
    return session;
  };
  const database = join(state, "ff.db");
  const makeServer = (store) => new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "glm", defaultPermissionMode: "read_only", providers: {} },
    dataDir: state, store, providers: new Map([["glm", provider]]),
    systemActions: Object.fromEntries(["pickDirectory", "pickFiles", "revealPath"].map((name) => [name, async () => { throw new Error("Native UI disabled during acceptance"); }])),
  });
  let store = new Store(database);
  assertStage("new_store_empty", store.listProjects().length === 0 && store.listThreads().length === 0 && store.listPendingTurns().length === 0);
  let server = makeServer(store);
  let base;
  let activeThread;
  const cancelled = new Set();
  const request = async (path, method = "GET", payload, timeoutMs = 20000) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { "Content-Type": "application/json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(`Local API ${response.status}: ${data?.error ?? "request rejected"}`);
    return data;
  };
  const listen = async () => {
    const address = await server.listen();
    base = `http://127.0.0.1:${address.port}`;
    (evidence.boundaries.ports ??= []).push(address.port);
  };
  const cancel = async () => {
    if (!activeThread || cancelled.has(activeThread)) return;
    cancelled.add(activeThread);
    try { await request(`/api/threads/${activeThread}/cancel`, "POST", {}); }
    catch (error) { evidence.cancelCategory = category(error); }
  };
  const sendOnce = async (threadId, text) => {
    activeThread = threadId;
    const deadline = Date.now() + 160000;
    report({ stage: "live_prompt", threadId, prompt: evidence.counters.prompts + 1 });
    // A failed/ambiguous POST is never resent. The known thread is cancelled by
    // the outer failure path and all persisted evidence remains available.
    await request(`/api/threads/${threadId}/messages`, "POST", { text, files: [], clientMessageId: randomUUID() });
    let detail;
    do {
      detail = await request(`/api/threads/${threadId}?limit=10`);
      if (!["running", "waiting_permission"].includes(detail.thread.status) && detail.messages.some((message) => message.role === "user")) break;
      if (detail.thread.status === "waiting_permission") throw new Error("SMOKE_SCOPE: unexpected permission request");
      await sleep(1000);
    } while (Date.now() < deadline);
    if (!detail || ["running", "waiting_permission"].includes(detail.thread.status)) throw new Error("Prompt deadline exceeded");
    const tools = detail.messages.flatMap((message) => message.blocks).filter((block) => block.type === "tool_call");
    const errors = detail.messages.flatMap((message) => message.blocks).filter((block) => block.type === "error");
    if (detail.thread.lastError || errors.length) evidence.providerFailureCategory = category(detail.thread.lastError ?? errors[0]?.message);
    assertStage(`${detail.thread.mode}_terminal`, detail.thread.status === "idle" && errors.length === 0 && detail.messages.filter((message) => message.role === "user").length === 1 && detail.messages.filter((message) => message.role === "assistant").length === 1 && !detail.liveBlocks?.length && !detail.pendingPermissions?.length && !detail.pendingPermission && detail.queueSnapshot?.total === 0);
    assertStage(`${detail.thread.mode}_tools_completed`, tools.length > 0 && tools.every((tool) => tool.status === "completed"));
    activeThread = undefined;
    return { detail, tools };
  };
  const durable = new Map();
  try {
    await listen();
    const { project, environment } = await request("/api/projects", "POST", { name: "FF live coding acceptance", path: workspace });
    const models = await request("/api/providers/glm/models");
    const model = models.find((candidate) => candidate.id === "glm-5.3-flash") ?? models.find((candidate) => candidate.isDefault) ?? models[0];
    if (!model) throw new Error("No GLM model available");
    evidence.model = /^[a-z0-9._:/-]{1,128}$/iu.test(model.id) ? model.id : "custom-model";
    const settings = { projectId: project.id, environmentId: environment.id, isolate: false, providerId: "glm", model: model.id, reasoningEffort: model.reasoningEfforts?.includes("none") ? "none" : "default" };
    const chat = await request("/api/threads", "POST", { ...settings, mode: "chat", title: "Fix addition", permissionMode: "accept_edits", clientRequestId: randomUUID() });
    const initialManifest = await manifest(workspace);
    const edit = await sendOnce(chat.thread.id, "В текущем workspace есть единственный учебный файл demo.mjs. Сначала прочитай ТОЛЬКО demo.mjs через read_file. В add(a, b) исправь ровно return a - b; на return a + b; через apply_patch, не меняй форматирование. Не читай и не меняй другие файлы, не используй list_files/search_text/run_shell и не делегируй. Не выполняй команды. После успешного инструмента коротко сообщи об исправлении.");
    assertStage("normal_chat_not_chief", edit.detail.thread.mode === "chat" && !edit.detail.thread.parentId && edit.detail.thread.permissionMode === "accept_edits");
    assertStage("real_file_edit", await readFile(demo, "utf8") === after && edit.tools.some((tool) => ["write_file", "apply_patch"].includes(tool.name)));
    const codingChanges = changedPaths(initialManifest, await manifest(workspace));
    evidence.editChangedPaths = codingChanges;
    assertStage("only_demo_modified", JSON.stringify(codingChanges) === JSON.stringify(["demo.mjs"]));
    const diff = await request(`/api/threads/${chat.thread.id}/diff?scope=unstaged`);
    assertStage("api_diff_matches_edit", diff.scope === "unstaged" && diff.availability === "available" && !diff.truncated && diff.diff.includes("-  return a - b;") && diff.diff.includes("+  return a + b;") && (diff.diff.match(/^diff --git /gmu) ?? []).length === 1);
    evidence.diffHash = digest(diff.diff);
    durable.set(chat.thread.id, edit.detail.messages);
    const chief = await request("/api/threads", "POST", { ...settings, mode: "chief", title: "Review team", permissionMode: "read_only", clientRequestId: randomUUID() });
    // Contract: normal chats cannot own children. An unprompted Chief exercises
    // the real manual delegation path without consuming a third live prompt.
    const child = await request("/api/threads", "POST", { ...settings, parentId: chief.thread.id, mode: "child", title: "Check addition", permissionMode: "read_only", clientRequestId: randomUUID() });
    const childBaseline = await manifest(workspace);
    const review = await sendOnce(child.thread.id, "Ты дочерний проверяющий агент. Через read_file прочитай ТОЛЬКО demo.mjs и проверь функцию add(a, b). Ничего не меняй, не запускай команды и другие инструменты. По реальному содержимому вычисли add(2, 3). Если это корректное сложение, итоговый ответ должен содержать PASS и add(2, 3) = 5; иначе FAIL с кратким объяснением. Не утверждай, что запускал тесты: это проверка кода чтением.");
    const result = review.detail.messages.filter((message) => message.role === "assistant").flatMap((message) => message.blocks).filter((block) => block.type === "text").map((block) => block.text).join("\n");
    assertStage("real_read_only_child", review.detail.thread.mode === "child" && review.detail.thread.parentId === chief.thread.id && review.detail.thread.permissionMode === "read_only" && review.tools.some((tool) => tool.name === "read_file"));
    assertStage("child_meaningful_review", /\bPASS\b/u.test(result) && /add\(2,\s*3\)\s*=\s*5/u.test(result));
    assertStage("child_changed_nothing", changedPaths(childBaseline, await manifest(workspace)).length === 0);
    const context = await request(`/api/threads/${child.thread.id}/team-context`);
    assertStage("child_api_lineage", context.complete && context.chiefId === chief.thread.id && context.selected.id === child.thread.id && context.ancestors.some((ancestor) => ancestor.id === chief.thread.id));
    durable.set(child.thread.id, review.detail.messages);
    evidence.threadIds = { chat: chat.thread.id, chief: chief.thread.id, child: child.thread.id };
    evidence.childOutputHash = digest(result);
    evidence.toolCalls = { chat: edit.tools.map(({ name, status }) => ({ name, status })), child: review.tools.map(({ name, status }) => ({ name, status })) };
    assertStage("no_pending_work_before_restart", store.listPendingTurns().length === 0 && store.listThreads().every((thread) => thread.status === "idle" && store.listQueuedTurns(thread.id).length === 0));
    await save();
    report({ stage: "restart_isolated_server", counters: evidence.counters });
    await server.close();
    evidence.closure = "closed_before_restart";
    // Only reopen our own database, and verify there is nothing to auto-drain.
    store = new Store(database);
    assertStage("no_pending_work_on_reopen", store.listPendingTurns().length === 0 && store.listThreads().every((thread) => thread.status === "idle" && store.listQueuedTurns(thread.id).length === 0));
    server = makeServer(store);
    await listen();
    evidence.closure = "restarted";
    for (const [threadId, messages] of durable) {
      const detail = await request(`/api/threads/${threadId}?limit=10`);
      assertStage(`durable_${detail.thread.mode}_history`, detail.thread.status === "idle" && JSON.stringify(detail.messages) === JSON.stringify(messages));
    }
    assertStage("request_and_permission_limits", evidence.counters.prompts === 2 && evidence.counters.completions <= 12 && evidence.counters.completions > 0 && evidence.counters.permissions === 0 && evidence.counters.scopeViolations === 0);
    evidence.outcome = "pass";
  } catch (error) {
    evidence.outcome = "fail";
    evidence.failureCategory = category(error);
    await cancel();
    report({ stage: "acceptance_failed", category: evidence.failureCategory, ...(evidence.providerFailureCategory ? { providerCategory: evidence.providerFailureCategory } : {}) });
  } finally {
    try { await server.close(); evidence.closure = "closed"; }
    catch (error) { evidence.closure = category(error); }
    evidence.finishedAt = clock();
    await save();
    report({ stage: "finished", outcome: evidence.outcome, closure: evidence.closure, evidencePath, counters: evidence.counters });
    if (evidence.outcome !== "pass" || evidence.closure !== "closed") process.exitCode = 1;
  }
}

run().catch((error) => {
  report({ outcome: "not_completed", category: category(error) });
  process.exitCode = 1;
});
