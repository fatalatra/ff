import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { API_LIMITS, DEFAULT_CONFIG, newId, nowIso, type Environment, type Message, type Project, type ProjectDetailResponse, type ProjectListResponse, type Provider, type QueuedTurn, type Thread, type ThreadDiffResponse, type ThreadListResponse, type ThreadTeamContextResponse } from "@ff/shared";
import { FfServer, wireSafeMessage } from "./server.js";
import { Store, type WorktreeCreationIntent } from "./store.js";
import { SystemActionError } from "./system-actions.js";
import { CredentialStoreUnavailableError, type ProviderCredentialStore } from "./credential-store.js";

const execFileAsync = promisify(execFile);

async function initRepository(path: string): Promise<void> {
  await execFileAsync("git", ["init"], { cwd: path });
  await execFileAsync(
    "git",
    ["-c", "user.name=ff tests", "-c", "user.email=ff@example.invalid", "commit", "--allow-empty", "-m", "initial"],
    { cwd: path },
  );
}

const fakeProvider: Provider = {
  descriptor: {
    id: "fake",
    name: "Fake Agent",
    kind: "native",
    capabilities: { resume: false, thinking: true, permissions: false, usage: true },
  },
  async health() { return { ok: true, detail: "ready" }; },
  async listModels() {
    return [
      {
        id: "fake-1",
        name: "Fake 1",
        isDefault: true,
        reasoningEfforts: ["default", "low", "high"],
        defaultReasoningEffort: "low",
      },
      { id: "fake-2", name: "Fake 2" },
    ];
  },
  async createSession() {
    return {
      sessionId: undefined,
      async prompt(input, sink) {
        sink({ type: "thinking_delta", text: "checking" });
        sink({ type: "text_delta", text: `done: ${input.text}` });
        return {
          stopReason: "end_turn",
          blocks: [{ type: "text", text: `done: ${input.text}` }],
          usage: { inputTokens: 2, outputTokens: 3 },
        };
      },
      respondPermission() {},
      async cancel() {},
      async dispose() {},
    };
  },
};

const alternateProvider: Provider = {
  ...fakeProvider,
  descriptor: {
    ...fakeProvider.descriptor,
    id: "fake-b",
    name: "Fake Agent B",
  },
  async listModels() {
    return [
      { id: "b-default", name: "B default", isDefault: true },
      { id: "b-2", name: "B 2" },
    ];
  },
};

const unavailableProvider: Provider = {
  ...alternateProvider,
  descriptor: {
    ...alternateProvider.descriptor,
    id: "fake-down",
    name: "Unavailable Agent",
  },
  async health() { return { ok: false, detail: "not authenticated" }; },
};

test("an explicit trusted webRoot serves an isolated bundle without changing the default root", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-web-root-"));
  const dataDir = resolve(directory, "data");
  const webRoot = resolve(directory, "web");
  await Promise.all([mkdir(dataDir), mkdir(webRoot)]);
  await Promise.all([
    writeFile(resolve(webRoot, "index.html"), "<main>isolated web</main>"),
    writeFile(resolve(webRoot, "fixture.js"), "export const fixture = true;"),
  ]);
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir,
    store: new Store(resolve(dataDir, "test.db")),
    providers: new Map([["fake", fakeProvider]]),
    webRoot,
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const [index, asset, spaFallback] = await Promise.all([
    fetch(`${base}/`),
    fetch(`${base}/fixture.js`),
    fetch(`${base}/nested/route`),
  ]);
  assert.equal(await index.text(), "<main>isolated web</main>");
  assert.equal(await asset.text(), "export const fixture = true;");
  assert.equal(asset.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(await spaFallback.text(), "<main>isolated web</main>");
});

test("legacy message wire compaction preserves the final answer and tool identity", () => {
  const message: Message = {
    id: newId.message(),
    threadId: newId.thread(),
    role: "assistant",
    blocks: [
      { type: "thinking", text: "\0".repeat(700_000) },
      { type: "text", text: "old output".repeat(300_000) },
      { type: "tool_call", id: "tool_final", name: "write", input: { payload: "🚀".repeat(400_000) }, status: "completed", output: "done" },
      { type: "text", text: "FINAL_ANSWER_MUST_SURVIVE" },
    ],
    createdAt: nowIso(),
  };

  const compacted = wireSafeMessage(message);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted), "utf8") <= 3 * 1024 * 1024);
  assert.ok(compacted.blocks.some((block) => block.type === "text" && block.text.includes("FINAL_ANSWER_MUST_SURVIVE")));
  assert.ok(compacted.blocks.some((block) => block.type === "tool_call" && block.id === "tool_final" && block.status === "completed"));
  assert.ok(compacted.blocks.some((block) => block.type === "error" && /сокращ/u.test(block.message)));
});

test("thread diff route exposes typed read-only review scopes and preserves the legacy view", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "ff-server-review-scopes-"));
  const repository = resolve(root, "repository");
  const dataDir = resolve(root, "data");
  await Promise.all([mkdir(repository), mkdir(dataDir)]);
  await execFileAsync("git", ["init"], { cwd: repository });
  await Promise.all([
    writeFile(resolve(repository, "branch.txt"), "branch before\n"),
    writeFile(resolve(repository, "staged.txt"), "staged before\n"),
    writeFile(resolve(repository, "unstaged.txt"), "unstaged before\n"),
    writeFile(resolve(repository, "other.txt"), "other before\n"),
  ]);
  await execFileAsync("git", ["add", "."], { cwd: repository });
  await execFileAsync(
    "git",
    ["-c", "user.name=ff tests", "-c", "user.email=ff@example.invalid", "commit", "-m", "base"],
    { cwd: repository },
  );
  await execFileAsync("git", ["branch", "review-base"], { cwd: repository });
  await execFileAsync("git", ["checkout", "-b", "review-feature"], { cwd: repository });
  await execFileAsync("git", ["branch", "--set-upstream-to=review-base", "review-feature"], { cwd: repository });
  await writeFile(resolve(repository, "branch.txt"), "branch after\n");
  await execFileAsync("git", ["add", "branch.txt"], { cwd: repository });
  await execFileAsync(
    "git",
    ["-c", "user.name=ff tests", "-c", "user.email=ff@example.invalid", "commit", "-m", "feature"],
    { cwd: repository },
  );

  const store = new Store(resolve(dataDir, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const project = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", {
    path: repository,
    name: "Review scopes",
  });
  const created = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: project.project.id,
    providerId: "fake",
  });

  await writeFile(resolve(repository, "staged.txt"), "staged after\n");
  await writeFile(resolve(repository, "unstaged.txt"), "unstaged after\n");
  await writeFile(resolve(repository, "other.txt"), "other after\n");
  await writeFile(resolve(repository, "new.txt"), "new untracked\n");
  await execFileAsync("git", ["add", "staged.txt"], { cwd: repository });
  store.createMessage({
    id: newId.message(),
    threadId: created.thread.id,
    role: "assistant",
    blocks: [{
      type: "tool_call",
      id: "write-last-turn",
      name: "write_file",
      input: {},
      status: "completed",
      locations: [resolve(repository, "unstaged.txt")],
    }],
    createdAt: nowIso(),
  });

  const getDiff = async (suffix = ""): Promise<ThreadDiffResponse> => {
    const response = await fetch(`${base}/api/threads/${created.thread.id}/diff${suffix}`);
    assert.equal(response.status, 200);
    return response.json() as Promise<ThreadDiffResponse>;
  };
  const legacy = await getDiff();
  assert.equal(legacy.scope, undefined);
  assert.equal(legacy.availability, undefined);
  assert.match(legacy.diff, /staged\.txt/u);
  assert.match(legacy.diff, /unstaged\.txt/u);
  assert.match(legacy.diff, /new\.txt/u);

  const lastTurn = await getDiff("?scope=last_turn");
  assert.equal(lastTurn.scope, "last_turn");
  assert.equal(lastTurn.availability, "best_effort", lastTurn.diff);
  assert.match(lastTurn.diff, /unstaged\.txt/u);
  assert.doesNotMatch(lastTurn.diff, /(?:^|\/)staged\.txt/u);
  assert.doesNotMatch(lastTurn.diff, /other\.txt/u);

  const unstaged = await getDiff("?scope=unstaged");
  assert.equal(unstaged.availability, "available");
  assert.match(unstaged.diff, /unstaged\.txt/u);
  assert.match(unstaged.diff, /new\.txt/u);
  assert.doesNotMatch(unstaged.diff, /(?:^|\/)staged\.txt/u);

  const staged = await getDiff("?scope=staged");
  assert.equal(staged.availability, "available");
  assert.match(staged.diff, /staged\.txt/u);
  assert.doesNotMatch(staged.diff, /unstaged\.txt/u);

  const branch = await getDiff("?scope=branch");
  assert.equal(branch.availability, "available");
  assert.match(branch.baseRevision ?? "", /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
  assert.match(branch.diff, /branch\.txt/u);
  assert.doesNotMatch(branch.diff, /(?:^|\/)staged\.txt/u);

  const invalid = await fetch(`${base}/api/threads/${created.thread.id}/diff?scope=staged&scope=branch`);
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json() as { code?: string }).code, "invalid_diff_scope");
});

async function jsonRequest<T>(base: string, path: string, input?: unknown): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method: input === undefined ? "GET" : "POST",
    headers: input === undefined ? undefined : { "content-type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input),
  });
  if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`);
  return response.json() as Promise<T>;
}

class MemoryCredentialStore implements ProviderCredentialStore {
  value: string | undefined;
  unavailable = false;

  available(): boolean { return !this.unavailable; }
  readGlmApiKey(): string | undefined { return this.value; }
  saveGlmApiKey(apiKey: string): void {
    if (this.unavailable) throw new CredentialStoreUnavailableError();
    this.value = apiKey;
  }
  deleteGlmApiKey(): void {
    if (this.unavailable) throw new CredentialStoreUnavailableError();
    this.value = undefined;
  }
}

test("provider connection verifies GLM before storing only in the injected system vault", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-provider-connection-"));
  const dataDir = resolve(directory, "data");
  const configPath = resolve(directory, "config.json");
  await mkdir(dataDir);
  await writeFile(configPath, "{}\n", { mode: 0o600 });
  const vault = new MemoryCredentialStore();
  const oldGlm: Provider = { ...fakeProvider, descriptor: { ...fakeProvider.descriptor, id: "glm", name: "Old GLM" } };
  let probed: { baseUrl: string; model: string; apiKey: string } | undefined;
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0 },
    configPath,
    dataDir,
    store: new Store(resolve(dataDir, "test.db")),
    providers: new Map([["glm", oldGlm]]),
    credentialStore: vault,
    providerConnectionProbe: async (connection) => { probed = connection; },
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const secret = "glm-never-echo-this-secret";
  const response = await fetch(`${base}/api/provider-connections`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "glm", apiKey: secret, defaultModel: "glm-5.3" }),
  });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.doesNotMatch(body, new RegExp(secret, "u"));
  assert.equal(JSON.parse(body).connection.health.readiness, "verified");
  assert.equal(vault.value, secret);
  assert.deepEqual(probed, {
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    model: "glm-5.3",
    apiKey: secret,
  });
  assert.notEqual((server as unknown as { options: { providers: Map<string, Provider> } }).options.providers.get("glm"), oldGlm);
  const savedConfig = await readFile(configPath, "utf8");
  assert.doesNotMatch(savedConfig, new RegExp(secret, "u"));
  const listed = await fetch(`${base}/api/provider-connections`);
  const listedText = await listed.text();
  assert.equal(listed.status, 200);
  assert.doesNotMatch(listedText, new RegExp(secret, "u"));
});

test("failed system-vault save never replaces the active GLM provider", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-provider-vault-failure-"));
  const dataDir = resolve(directory, "data");
  const configPath = resolve(directory, "config.json");
  await mkdir(dataDir);
  await writeFile(configPath, "{}\n", { mode: 0o600 });
  const vault = new MemoryCredentialStore();
  vault.unavailable = true;
  const oldGlm: Provider = { ...fakeProvider, descriptor: { ...fakeProvider.descriptor, id: "glm", name: "Old GLM" } };
  const providers = new Map<string, Provider>([["glm", oldGlm]]);
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0 },
    configPath,
    dataDir,
    store: new Store(resolve(dataDir, "test.db")),
    providers,
    credentialStore: vault,
    providerConnectionProbe: async () => undefined,
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const secret = "glm-vault-failure-secret";
  const response = await fetch(`http://${address.host}:${address.port}/api/provider-connections`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "glm", apiKey: secret }),
  });
  const body = await response.text();
  assert.equal(response.status, 503);
  assert.doesNotMatch(body, new RegExp(secret, "u"));
  assert.equal(providers.get("glm"), oldGlm);
});

test("environment file preview is local-only, bounded, and confined to the selected environment", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-file-preview-"));
  const outside = await mkdtemp(resolve(tmpdir(), "ff-server-file-preview-outside-"));
  const dataDir = resolve(directory, "data");
  await mkdir(dataDir);
  await writeFile(resolve(directory, "source.ts"), "export const value = 1;\n", "utf8");
  await writeFile(resolve(directory, "binary.bin"), Buffer.from([0x61, 0x00, 0x62]));
  await writeFile(resolve(outside, "secret.txt"), "private", "utf8");
  const store = new Store(resolve(dataDir, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const project = await jsonRequest<{ environment: Environment }>(base, "/api/projects", { path: directory });

  const valid = await fetch(`${base}/api/environments/${project.environment.id}/file?path=source.ts`);
  assert.equal(valid.status, 200);
  assert.deepEqual(await valid.json(), {
    path: "source.ts",
    content: "export const value = 1;\n",
    byteLength: Buffer.byteLength("export const value = 1;\n", "utf8"),
  });

  const binary = await fetch(`${base}/api/environments/${project.environment.id}/file?path=binary.bin`);
  assert.equal(binary.status, 415);
  assert.equal((await binary.json() as { code?: string }).code, "file_binary");

  const escaped = await fetch(`${base}/api/environments/${project.environment.id}/file?path=..%2Fsecret.txt`);
  assert.equal(escaped.status, 400);
  assert.equal((await escaped.json() as { code?: string }).code, "invalid_preview_path");

  const duplicate = await fetch(`${base}/api/environments/${project.environment.id}/file?path=source.ts&path=source.ts`);
  assert.equal(duplicate.status, 400);
  assert.equal((await duplicate.json() as { code?: string }).code, "invalid_preview_path");
});

test("immediate message HTTP endpoint interrupts once and has endpoint-specific durable idempotency", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-send-now-"));
  const store = new Store(resolve(directory, "test.db"));
  const prompts: string[] = [];
  let cancellations = 0;
  let releaseOld!: () => void;
  const gate = new Promise<void>((done) => { releaseOld = done; });
  const provider: Provider = {
    ...fakeProvider,
    async createSession() {
      return {
        async prompt(input) {
          prompts.push(input.text);
          if (input.text === "old") await gate;
          return { stopReason: input.text === "old" ? "cancelled" : "end_turn", blocks: [] };
        },
        respondPermission() {},
        async cancel() { cancellations++; releaseOld(); },
        async dispose() {},
      };
    },
  };
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory, store, providers: new Map([["fake", provider]]),
  });
  t.after(async () => { releaseOld(); await server.close(); await rm(directory, { recursive: true, force: true }); });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const { project } = await jsonRequest<{ project: Project }>(base, "/api/projects", { path: directory });
  const { thread } = await jsonRequest<{ thread: Thread }>(base, "/api/threads", { projectId: project.id, providerId: "fake" });
  const post = (path: string, input: unknown) => fetch(`${base}/api/threads/${thread.id}/${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  });
  const missingKey = await post("messages/now", { text: "missing key" });
  assert.equal(missingKey.status, 400);
  assert.equal((await post("messages", { text: "old" })).status, 202);
  for (let attempt = 0; prompts.length < 1 && attempt < 100; attempt++) await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(prompts, ["old"]);
  const input = { text: "new direction", clientMessageId: "priority-message" };
  const accepted = await post("messages/now", input);
  assert.equal(accepted.status, 202);
  const result = await accepted.json() as { message: Message; started: boolean };
  assert.equal(result.started, true);
  const replay = await post("messages/now", input);
  assert.equal(replay.status, 202);
  assert.equal((await replay.json() as { message: Message }).message.id, result.message.id);
  const wrongEndpoint = await post("messages", input);
  assert.equal(wrongEndpoint.status, 409);
  assert.equal((await wrongEndpoint.json() as { code: string }).code, "idempotency_key_reused");
  const changed = await post("messages/now", { ...input, text: "different payload" });
  assert.equal(changed.status, 409);
  assert.equal(cancellations, 1);
  const fingerprint = store.getMessageRequestByClientMessageId(thread.id, input.clientMessageId)!.requestFingerprint!;
  store.claimSendNowIntent(thread.id, "crash", fingerprint);
  const uncertain = await post("messages/now", { ...input, clientMessageId: "crash" });
  assert.equal(uncertain.status, 503, "an incomplete durable receipt is an ambiguous failure, not a fresh retry");
  assert.equal((await uncertain.json() as { code: string }).code, "send_now_recovery_required");
});

test("close retains HTTP and Store ownership when provider cleanup is unconfirmed", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-close-barrier-"));
  const store = new Store(resolve(directory, "test.db"));
  let disposeCalls = 0;
  const provider: Provider = {
    ...fakeProvider,
    descriptor: {
      ...fakeProvider.descriptor,
      id: "rejecting-acp",
      name: "Rejecting ACP",
      kind: "acp",
    },
    async createSession() {
      return {
        sessionId: "owned-acp-session",
        async prompt() { return { stopReason: "end_turn", blocks: [] }; },
        respondPermission() {},
        async cancel() {},
        async dispose() {
          disposeCalls += 1;
          throw new Error("owned ACP process did not exit");
        },
      };
    },
  };
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: provider.descriptor.id },
    dataDir: directory,
    store,
    providers: new Map([[provider.descriptor.id, provider]]),
  });
  t.after(async () => {
    if (server.http.listening) {
      await new Promise<void>((resolvePromise, reject) => {
        server.http.close((error) => error ? reject(error) : resolvePromise());
      });
    }
    server.events.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const project = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", {
    path: directory,
    name: "Shutdown barrier",
  });
  const created = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: project.project.id,
    providerId: provider.descriptor.id,
    prompt: "establish owned process",
  });
  for (let attempt = 0; attempt < 100 && server.runs.isRunning(created.thread.id); attempt++) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  assert.equal(server.runs.isRunning(created.thread.id), false);

  const shutdown = server.close();
  assert.strictEqual(server.close(), shutdown, "concurrent close calls must share one ownership barrier");
  await assert.rejects(shutdown, /owned ACP process did not exit/u);
  await assert.rejects(server.close(), /owned ACP process did not exit/u);
  assert.strictEqual(server.close(), shutdown, "failed close must remain idempotent");
  assert.equal(disposeCalls, 1);
  assert.equal(server.http.listening, true, "HTTP diagnostics must remain reachable after failed cleanup");
  assert.doesNotThrow(() => store.listProjects(), "Store must remain open with its lease held");

  const status = await fetch(`${base}/api/status`);
  assert.equal(status.status, 200);
  const lateWork = await fetch(`${base}/api/threads/${created.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "must stay blocked" }),
  });
  assert.equal(lateWork.status, 409);
  assert.equal((await lateWork.json() as { code?: string }).code, "manager_disposing");
});

test("ACP cold model discovery has a longer default budget than quick health probes", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-cold-acp-models-"));
  const store = new Store(resolve(directory, "test.db"));
  const models = [{ id: "cold-model", name: "Cold model", isDefault: true }];
  const provider: Provider = {
    ...fakeProvider,
    descriptor: { ...fakeProvider.descriptor, id: "acp-cold", kind: "acp" },
    async listModels() {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 3_100));
      return models;
    },
  };
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: provider.descriptor.id },
    dataDir: directory,
    store,
    providers: new Map([[provider.descriptor.id, provider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const catalog = await fetch(`${base}/api/providers/acp-cold/models`);
  assert.equal(catalog.status, 200, "a cold catalog must not time out at the 3-second health deadline");
  assert.deepEqual(await catalog.json(), models);
  const listing = await fetch(`${base}/api/providers`);
  assert.equal(listing.status, 200);
  const providers = await listing.json() as Array<{ health: { ok: boolean }; models: unknown[] }>;
  assert.equal(providers[0]?.health.ok, true);
  assert.deepEqual(providers[0]?.models, models, "provider overview must retain the real catalog, not a default placeholder");
});

test("timed-out ACP discovery is awaited by close and ownership loss holds the daemon lease", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-discovery-barrier-"));
  const store = new Store(resolve(directory, "test.db"));
  let rejectHealth!: (error: unknown) => void;
  let launchCount = 0;
  const provider: Provider = {
    ...fakeProvider,
    descriptor: { ...fakeProvider.descriptor, id: "acp-discovery-barrier", name: "ACP discovery barrier", kind: "acp" },
    health() {
      launchCount += 1;
      return new Promise((_resolve, reject) => { rejectHealth = reject; });
    },
    async listModels() {
      launchCount += 1;
      return [{ id: "never-started", name: "Never started", isDefault: true }];
    },
  };
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: provider.descriptor.id },
    dataDir: directory,
    store,
    providers: new Map([[provider.descriptor.id, provider]]),
    providerInfoTimeoutMs: 10,
  });
  t.after(async () => {
    if (server.http.listening) {
      await new Promise<void>((resolvePromise, reject) => {
        server.http.close((error) => error ? reject(error) : resolvePromise());
      });
    }
    server.events.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const discovery = await fetch(`${base}/api/providers`);
  assert.equal(discovery.status, 200);
  const discovered = await discovery.json() as Array<{ models: Array<{ id: string }> }>;
  assert.equal(discovered[0]?.models[0]?.id, "default", "timeout must still expose a usable ACP default model");
  assert.equal(launchCount, 1, "health and model discovery must not overlap after timeout");

  const shutdown = server.close();
  let shutdownState = "pending";
  void shutdown.then(
    () => { shutdownState = "resolved"; },
    () => { shutdownState = "rejected"; },
  );
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  assert.equal(shutdownState, "pending", "close must wait for the timed-out raw ACP operation");

  rejectHealth(Object.assign(new Error("discovery child ownership was lost"), { code: "ACP_PROCESS_OWNERSHIP_LOST" }));
  await assert.rejects(shutdown, /discovery child ownership was lost/u);
  assert.equal(launchCount, 1);
  assert.equal(server.http.listening, true);
  assert.doesNotThrow(() => store.listProjects());
});

test("oversized provider failures use the bounded emergency JSON responder", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-error-budget-"));
  const store = new Store(resolve(directory, "test.db"));
  const provider: Provider = {
    ...fakeProvider,
    descriptor: { ...fakeProvider.descriptor, id: "huge-error", name: "Huge error" },
    async listModels() {
      throw new Error("x".repeat(API_LIMITS.responseBodyBytes + 1024));
    },
  };
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: provider.descriptor.id },
    dataDir: directory,
    store,
    providers: new Map([[provider.descriptor.id, provider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const response = await fetch(`http://${address.host}:${address.port}/api/providers/${provider.descriptor.id}/models`);
  assert.equal(response.status, 504);
  const body = await response.text();
  assert.ok(Buffer.byteLength(body, "utf8") < 16 * 1024);
  assert.equal((JSON.parse(body) as { code?: string }).code, "provider_timeout");
});

test("HTTP vertical slice creates a project and runs a provider turn", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([
      ["fake", fakeProvider],
      ["fake-b", alternateProvider],
      ["fake-down", unavailableProvider],
    ]),
  });
  t.after(() => server.close());
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;

  const primitiveBody = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "null",
  });
  assert.equal(primitiveBody.status, 400);
  assert.equal(primitiveBody.headers.get("x-frame-options"), "DENY");
  assert.equal(primitiveBody.headers.get("content-security-policy"), "frame-ancestors 'none'");
  assert.equal((await primitiveBody.json() as { code?: string }).code, "invalid_request");

  const crossOrigin = await fetch(`${base}/api/status`, {
    headers: { origin: "https://attacker.invalid" },
  });
  assert.equal(crossOrigin.status, 403);

  const created = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", { path: directory, name: "Fixture" });
  const replayResponse = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: directory, name: "Must not replace the accepted project" }),
  });
  assert.equal(replayResponse.status, 200);
  const replay = await replayResponse.json() as { project: { id: string; name: string }; environment: Environment };
  assert.equal(replay.project.id, created.project.id);
  assert.equal(replay.project.name, "Fixture");
  assert.equal(replay.environment.kind, "checkout");
  assert.equal(store.listProjects().length, 1);
  assert.equal(store.listEnvironments(created.project.id).length, 1);
  const invalidDefaults = await fetch(`${base}/api/projects/${created.project.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ defaultProviderId: "fake", defaultModel: "missing-model" }),
  });
  assert.equal(invalidDefaults.status, 400);
  assert.equal((await invalidDefaults.json() as { code?: string }).code, "invalid_model");

  const defaults = await fetch(`${base}/api/projects/${created.project.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ defaultProviderId: "fake", defaultModel: "fake-1" }),
  });
  assert.equal(defaults.status, 200);
  const alternateDefault = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: created.project.id,
    providerId: "fake-b",
    title: "Alternate provider default",
  });
  assert.equal(alternateDefault.thread.providerId, "fake-b");
  assert.equal(
    alternateDefault.thread.model,
    "b-default",
    "an explicit provider must not inherit another provider's project model default",
  );
  const result = await jsonRequest<{ thread: { id: string } }>(base, "/api/threads", {
    projectId: created.project.id,
    providerId: "fake",
    reasoningEffort: "high",
    prompt: "ship it",
  });

  let detail: { thread: { status: string; usage: { outputTokens: number } }; messages: unknown[] } | undefined;
  for (let attempt = 0; attempt < 30; attempt++) {
    detail = await jsonRequest(base, `/api/threads/${result.thread.id}`);
    if (detail.thread.status === "idle" && detail.messages.length === 2) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  assert.equal(detail?.thread.status, "idle");
  assert.equal(detail?.messages.length, 2);
  assert.equal(detail?.thread.usage.outputTokens, 3);
  assert.equal(store.getThread(result.thread.id)?.mode, "chat", "new roots default to normal chat");
  assert.equal(store.getThread(result.thread.id)?.reasoningEffort, "high");

  const renamedResponse = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "  Release checklist  " }),
  });
  assert.equal(renamedResponse.status, 200);
  const renamed = await renamedResponse.json() as Thread;
  assert.equal(renamed.title, "Release checklist");
  assert.equal(renamed.status, "idle");
  assert.equal(store.listMessages(result.thread.id).length, 2);

  for (const title of ["   ", "🚀".repeat(121), null]) {
    const invalidTitle = await fetch(`${base}/api/threads/${result.thread.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    assert.equal(invalidTitle.status, 400);
    assert.equal((await invalidTitle.json() as { code?: string }).code, "invalid_thread_title");
  }
  assert.equal(store.getThread(result.thread.id)?.title, "Release checklist");

  const invalidArchived = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ archived: "yes" }),
  });
  assert.equal(invalidArchived.status, 400);
  assert.equal((await invalidArchived.json() as { code?: string }).code, "invalid_request");

  const archivedResponse = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ archived: true }),
  });
  assert.equal(archivedResponse.status, 200);
  assert.equal((await archivedResponse.json() as Thread).status, "archived");
  const sendToArchived = await fetch(`${base}/api/threads/${result.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "must restore first" }),
  });
  assert.equal(sendToArchived.status, 409);
  assert.equal((await sendToArchived.json() as { code?: string }).code, "thread_archived");
  assert.equal(store.listMessages(result.thread.id).length, 2);

  const restoredResponse = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ archived: false }),
  });
  assert.equal(restoredResponse.status, 200);
  assert.equal((await restoredResponse.json() as Thread).status, "idle");

  const beforeSwitch = store.getThread(result.thread.id)!;
  const messagesBeforeSwitch = store.listMessages(result.thread.id);
  const invalidSwitch = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "missing-model" }),
  });
  assert.equal(invalidSwitch.status, 400);
  assert.equal((await invalidSwitch.json() as { code?: string }).code, "invalid_model");
  assert.deepEqual(store.getThread(result.thread.id), beforeSwitch);

  const invalidEffort = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reasoningEffort: "xhigh" }),
  });
  assert.equal(invalidEffort.status, 400);
  assert.equal((await invalidEffort.json() as { code?: string }).code, "invalid_reasoning_effort");
  assert.deepEqual(store.getThread(result.thread.id), beforeSwitch, "invalid effort must preserve durable session settings");

  const validEffort = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reasoningEffort: "low" }),
  });
  assert.equal(validEffort.status, 200);
  assert.equal((await validEffort.json() as Thread).reasoningEffort, "low");

  const validSwitch = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fake-2" }),
  });
  assert.equal(validSwitch.status, 200);
  const switched = await validSwitch.json() as Thread & { thread?: unknown };
  assert.equal(switched.thread, undefined);
  assert.equal(switched.id, result.thread.id);
  assert.equal(switched.model, "fake-2");
  assert.equal(switched.reasoningEffort, "default", "a model switch falls back when the old effort is unsupported");
  assert.equal(switched.providerSessionId, undefined);
  assert.equal(switched.environmentId, beforeSwitch.environmentId);
  assert.deepEqual(switched.usage, beforeSwitch.usage);
  assert.deepEqual(store.listMessages(result.thread.id), messagesBeforeSwitch);

  const invalidPermission = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ permissionMode: "unsafe" }),
  });
  assert.equal(invalidPermission.status, 400);
  assert.equal((await invalidPermission.json() as { code?: string }).code, "invalid_permission_mode");

  const emptyUpdate = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(emptyUpdate.status, 400);
  assert.equal((await emptyUpdate.json() as { code?: string }).code, "invalid_request");

  const permissionSwitch = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ permissionMode: "auto" }),
  });
  assert.equal(permissionSwitch.status, 200);
  const permissionSwitched = await permissionSwitch.json() as Thread;
  assert.equal(permissionSwitched.model, "fake-2");
  assert.equal(permissionSwitched.permissionMode, "auto");
  assert.equal(permissionSwitched.providerSessionId, undefined);
  assert.deepEqual(store.listMessages(result.thread.id), messagesBeforeSwitch);

  const combinedSwitch = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fake-1", permissionMode: "read_only" }),
  });
  assert.equal(combinedSwitch.status, 200);
  const combined = await combinedSwitch.json() as Thread;
  assert.equal(combined.model, "fake-1");
  assert.equal(combined.permissionMode, "read_only");

  const beforeProviderSwitch = store.getThread(result.thread.id)!;
  const missingProvider = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "does-not-exist", model: "anything" }),
  });
  assert.equal(missingProvider.status, 400);
  assert.equal((await missingProvider.json() as { code?: string }).code, "invalid_provider");
  assert.deepEqual(store.getThread(result.thread.id), beforeProviderSwitch);

  const invalidTargetModel = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "fake-b", model: "missing-b-model" }),
  });
  assert.equal(invalidTargetModel.status, 400);
  assert.equal((await invalidTargetModel.json() as { code?: string }).code, "invalid_model");
  assert.deepEqual(store.getThread(result.thread.id), beforeProviderSwitch);

  const unavailableTarget = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "fake-down", model: "b-default" }),
  });
  assert.equal(unavailableTarget.status, 503);
  assert.equal((await unavailableTarget.json() as { code?: string }).code, "provider_unavailable");
  assert.deepEqual(store.getThread(result.thread.id), beforeProviderSwitch);

  const providerSwitch = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "fake-b", model: "b-2" }),
  });
  assert.equal(providerSwitch.status, 200);
  const providerSwitched = await providerSwitch.json() as Thread & { thread?: unknown };
  assert.equal(providerSwitched.thread, undefined);
  assert.equal(providerSwitched.providerId, "fake-b");
  assert.equal(providerSwitched.model, "b-2");
  assert.equal(providerSwitched.providerSessionId, undefined);
  assert.equal(providerSwitched.mode, beforeProviderSwitch.mode);
  assert.deepEqual(providerSwitched.usage, beforeProviderSwitch.usage);
  assert.deepEqual(store.listMessages(result.thread.id), messagesBeforeSwitch);

  const derivedModelSwitch = await fetch(`${base}/api/threads/${result.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "fake" }),
  });
  assert.equal(derivedModelSwitch.status, 200);
  const derivedModel = await derivedModelSwitch.json() as Thread;
  assert.equal(derivedModel.providerId, "fake");
  assert.equal(derivedModel.model, "fake-1");

  const chatAsParent = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      providerId: "fake",
      parentId: result.thread.id,
      title: "Rejected child",
    }),
  });
  assert.equal(chatAsParent.status, 400);
  assert.equal((await chatAsParent.json() as { code?: string }).code, "invalid_parent");

  const rootChildMode = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: created.project.id, providerId: "fake", mode: "child" }),
  });
  assert.equal(rootChildMode.status, 400);
  assert.equal((await rootChildMode.json() as { code?: string }).code, "invalid_thread_mode");

  const inheritedEnvironment = store.createEnvironment({
    id: newId.environment(),
    projectId: created.project.id,
    kind: "worktree",
    path: resolve(directory, "inherited-worktree"),
    branch: "ff/inherited",
    createdAt: nowIso(),
  });
  const parent = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: created.project.id,
    providerId: "fake",
    environmentId: inheritedEnvironment.id,
    mode: "chief",
    permissionMode: "auto",
    title: "Parent",
  });
  const child = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: created.project.id,
    providerId: "fake",
    parentId: parent.thread.id,
    title: "Child",
  });
  assert.equal(child.thread.parentId, parent.thread.id);
  assert.equal(child.thread.environmentId, inheritedEnvironment.id);
  assert.equal(parent.thread.mode, "chief");
  assert.equal(parent.thread.permissionMode, "auto");
  assert.equal(child.thread.mode, "child");

  const archivedParent = await fetch(`${base}/api/threads/${parent.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ archived: true }),
  });
  assert.equal(archivedParent.status, 200);
  const childOfArchivedParent = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      providerId: "fake",
      parentId: parent.thread.id,
      title: "Rejected archived child",
    }),
  });
  assert.equal(childOfArchivedParent.status, 409);
  assert.equal((await childOfArchivedParent.json() as { code?: string }).code, "parent_archived");

  const grandchild = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      providerId: "fake",
      parentId: child.thread.id,
      title: "Grandchild",
    }),
  });
  assert.equal(grandchild.status, 400);
  assert.equal((await grandchild.json() as { code?: string }).code, "invalid_parent");

  const blockedDelete = await fetch(`${base}/api/threads/${parent.thread.id}`, { method: "DELETE" });
  assert.equal(blockedDelete.status, 409);
  assert.equal((await blockedDelete.json() as { code?: string }).code, "children_exist");
  assert.equal((await fetch(`${base}/api/threads/${parent.thread.id}`)).status, 200);
});

test("the public project list exposes bounded stable keyset pages", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-project-pages-"));
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const timestamp = "2026-09-04T12:00:00.000Z";
  for (const suffix of ["a", "b", "c", "d", "e"]) {
    store.createProject({
      id: `proj_http_page_${suffix}`,
      name: `Project ${suffix}`,
      path: resolve(directory, `project-${suffix}`),
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;

  const first = await jsonRequest<ProjectListResponse>(base, "/api/projects?limit=2");
  assert.deepEqual(first.projects.map((project) => project.id), ["proj_http_page_e", "proj_http_page_d"]);
  assert.equal(first.page.limit, 2);
  assert.equal(first.page.hasMore, true);
  assert.ok(first.page.nextCursor);

  const second = await jsonRequest<ProjectListResponse>(
    base,
    `/api/projects?limit=2&cursor=${encodeURIComponent(first.page.nextCursor!)}`,
  );
  assert.deepEqual(second.projects.map((project) => project.id), ["proj_http_page_c", "proj_http_page_b"]);
  assert.equal(second.page.hasMore, true);
  assert.ok(second.page.nextCursor);

  const third = await jsonRequest<ProjectListResponse>(
    base,
    `/api/projects?limit=2&cursor=${encodeURIComponent(second.page.nextCursor!)}`,
  );
  assert.deepEqual(third.projects.map((project) => project.id), ["proj_http_page_a"]);
  assert.deepEqual(third.page, { limit: 2, hasMore: false });

  const defaultPage = await jsonRequest<ProjectListResponse>(base, "/api/projects");
  assert.equal(defaultPage.page.limit, API_LIMITS.projectListPageDefault);
  assert.equal(defaultPage.projects.length, 5);

  for (const path of [
    "/api/projects?limit=0",
    `/api/projects?limit=${API_LIMITS.projectListPageMax + 1}`,
    "/api/projects?cursor=not-a-cursor!",
  ]) {
    const invalid = await fetch(`${base}${path}`);
    assert.equal(invalid.status, 400, path);
    assert.equal((await invalid.json() as { code?: string }).code, "invalid_cursor", path);
  }
});

test("public thread lists expose bounded stable keyset pages", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-thread-pages-"));
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: { id: string }; environment: Environment }>(base, "/api/projects", {
    path: directory,
    name: "Paged threads",
  });
  const timestamp = "2026-09-04T12:00:00.000Z";
  for (const suffix of ["a", "b", "c", "d", "e"]) {
    store.createThread({
      id: `thr_http_page_${suffix}`,
      projectId: created.project.id,
      environmentId: created.environment.id,
      mode: "chat",
      title: `Page ${suffix}`,
      providerId: "fake",
      model: "fake-1",
      permissionMode: "ask",
      reasoningEffort: "default",
      status: "idle",
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }

  const firstResponse = await fetch(
    `${base}/api/threads?projectId=${encodeURIComponent(created.project.id)}&limit=2`,
  );
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json() as ThreadListResponse;
  assert.deepEqual(first.threads.map((thread) => thread.id), ["thr_http_page_e", "thr_http_page_d"]);
  assert.equal(first.page.limit, 2);
  assert.equal(first.page.hasMore, true);
  assert.ok(first.page.nextCursor);

  const secondResponse = await fetch(
    `${base}/api/threads?projectId=${encodeURIComponent(created.project.id)}&limit=2&cursor=${encodeURIComponent(first.page.nextCursor!)}`,
  );
  assert.equal(secondResponse.status, 200);
  const second = await secondResponse.json() as ThreadListResponse;
  assert.deepEqual(second.threads.map((thread) => thread.id), ["thr_http_page_c", "thr_http_page_b"]);
  assert.equal(second.page.hasMore, true);
  assert.ok(second.page.nextCursor);

  const third = await jsonRequest<ThreadListResponse>(
    base,
    `/api/threads?projectId=${encodeURIComponent(created.project.id)}&limit=2&cursor=${encodeURIComponent(second.page.nextCursor!)}`,
  );
  assert.deepEqual(third.threads.map((thread) => thread.id), ["thr_http_page_a"]);
  assert.deepEqual(third.page, { limit: 2, hasMore: false });
  assert.equal(new Set([...first.threads, ...second.threads, ...third.threads].map((thread) => thread.id)).size, 5);

  const projectPage = await jsonRequest<ProjectDetailResponse>(
    base,
    `/api/projects/${encodeURIComponent(created.project.id)}?limit=2&cursor=${encodeURIComponent(first.page.nextCursor!)}`,
  );
  assert.equal(projectPage.project.id, created.project.id);
  assert.equal(projectPage.environments.length, 1);
  assert.deepEqual(projectPage.threads.map((thread) => thread.id), ["thr_http_page_c", "thr_http_page_b"]);
  assert.equal(projectPage.threadPage.limit, 2);
  assert.equal(projectPage.threadPage.hasMore, true);

  const defaultPage = await jsonRequest<ThreadListResponse>(
    base,
    `/api/threads?projectId=${encodeURIComponent(created.project.id)}`,
  );
  assert.equal(defaultPage.page.limit, API_LIMITS.threadListPageDefault);
  assert.equal(defaultPage.page.hasMore, false);
  assert.equal(defaultPage.threads.length, 5);

  for (const path of [
    `/api/threads?projectId=${encodeURIComponent(created.project.id)}&limit=0`,
    `/api/threads?projectId=${encodeURIComponent(created.project.id)}&limit=${API_LIMITS.threadListPageMax + 1}`,
    `/api/threads?projectId=${encodeURIComponent(created.project.id)}&cursor=not-a-cursor!`,
    `/api/threads?limit=2&cursor=${encodeURIComponent(first.page.nextCursor!)}`,
    `/api/projects?cursor=${encodeURIComponent(first.page.nextCursor!)}`,
  ]) {
    const invalid = await fetch(`${base}${path}`);
    assert.equal(invalid.status, 400, path);
    assert.equal((await invalid.json() as { code?: string }).code, "invalid_cursor", path);
  }
});

test("project title search finds old chats and validates its explicit bounded contract", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-search-"));
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory, store, providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }); });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: { id: string }; environment: Environment }>(base, "/api/projects", { path: directory });
  const timestamp = "2026-09-04T12:00:00.000Z";
  for (let index = 0; index < 125; index++) {
    store.createThread({
      id: `thr_search_${String(index).padStart(3, "0")}`, projectId: created.project.id, environmentId: created.environment.id,
      mode: "chat", title: index === 0 ? "Старый ЁЖИК 100%_готов" : `Recent ${index}`, providerId: "fake", model: "fake-1",
      permissionMode: "ask", status: "idle", usage: { inputTokens: 0, outputTokens: 0 }, createdAt: timestamp, updatedAt: timestamp,
    });
  }
  const scope = `/api/threads?projectId=${encodeURIComponent(created.project.id)}`;
  const first = await jsonRequest<ThreadListResponse>(base, scope);
  assert.equal(first.threads.some((thread) => thread.id === "thr_search_000"), false);
  for (const query of ["старый ёжик", "%_готов"]) {
    const found = await jsonRequest<ThreadListResponse>(base, `${scope}&q=${encodeURIComponent(query)}`);
    assert.deepEqual(found.threads.map((thread) => thread.id), ["thr_search_000"]);
    assert.deepEqual(found.page, { limit: API_LIMITS.threadSearchDefault, hasMore: false });
  }
  const limited = await jsonRequest<ThreadListResponse>(base, `${scope}&q=recent&limit=2`);
  assert.equal(limited.threads.length, 2);
  assert.deepEqual(limited.page, { limit: 2, hasMore: true });
  const absent = await jsonRequest<ThreadListResponse>(base, `${scope}&q=nonexistent`);
  assert.deepEqual(absent.threads, []);
  assert.equal(absent.page.hasMore, false);
  for (const path of ["/api/threads?q=recent", `${scope}&q=`, `${scope}&q=%20`, `${scope}&q=${"x".repeat(API_LIMITS.threadSearchQueryChars + 1)}`, `${scope}&q=recent&cursor=ignored`]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 400, path);
    assert.equal((await response.json() as { code: string }).code, "invalid_search");
  }
  for (const limit of ["0", "1.5", "abc", String(API_LIMITS.threadSearchMax + 1)]) {
    const response = await fetch(`${base}${scope}&q=recent&limit=${limit}`);
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { code: string }).code, "invalid_limit");
  }
});

test("history search returns safe text snippets with query-bound keyset cursors", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-history-search-"));
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory, store, providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }); });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: { id: string }; environment: Environment }>(base, "/api/projects", { path: directory });
  const timestamp = "2026-09-06T12:00:00.000Z";
  for (const [id, title] of [["thr_history_http_ztext", "Чат текста"], ["thr_history_http_atitle", "Истории по названию"]] as const) {
    store.createThread({
      id, projectId: created.project.id, environmentId: created.environment.id, mode: "chat", title,
      providerId: "fake", model: "fake-1", permissionMode: "ask", status: "idle",
      usage: { inputTokens: 0, outputTokens: 0 }, createdAt: timestamp, updatedAt: timestamp,
    });
  }
  store.createMessage({
    id: "msg_history_http", threadId: "thr_history_http_ztext", role: "assistant", createdAt: timestamp,
    blocks: [
      { type: "tool_call", id: "tool_history_http", name: "shell", input: { secret: "tool-only-needle" }, output: "tool-only-needle", status: "completed" },
      { type: "text", text: "Проверил поиск по истории и сохранил результат." },
    ],
  });
  const endpoint = `/api/thread-history-search?projectId=${encodeURIComponent(created.project.id)}`;
  const text = await jsonRequest<{ matches: Array<{ thread: { id: string }; source: string; snippet: string; role?: string }>; page: { hasMore: boolean; nextCursor?: string } }>(base, `${endpoint}&q=${encodeURIComponent("истории")}&limit=1`);
  assert.equal(text.matches.length, 1);
  assert.equal(text.matches[0]?.thread.id, "thr_history_http_ztext");
  assert.equal(text.matches[0]?.source, "message");
  assert.equal(text.matches[0]?.role, "assistant");
  assert.match(text.matches[0]?.snippet ?? "", /истории/u);
  assert.equal(text.page.hasMore, true);
  assert.ok(text.page.nextCursor);
  const title = await jsonRequest<{ matches: Array<{ thread: { id: string }; source: string; snippet: string }> }>(base, `${endpoint}&q=${encodeURIComponent("названию")}`);
  assert.deepEqual(title.matches.map((match) => [match.thread.id, match.source, match.snippet]), [["thr_history_http_atitle", "title", "Истории по названию"]]);
  const toolOnly = await jsonRequest<{ matches: unknown[] }>(base, `${endpoint}&q=tool-only-needle`);
  assert.deepEqual(toolOnly.matches, []);
  const wrongCursor = await fetch(`${base}${endpoint}&q=другой&cursor=${encodeURIComponent(text.page.nextCursor!)}`);
  assert.equal(wrongCursor.status, 400);
  assert.equal((await wrongCursor.json() as { code: string }).code, "invalid_cursor");
});

test("thread team context keeps selected lineage mandatory and exposes partial bounds", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-team-context-"));
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: { id: string }; environment: Environment }>(
    base,
    "/api/projects",
    { path: directory, name: "Team context" },
  );
  const timestamp = "2026-09-04T12:00:00.000Z";
  const makeThread = (id: string, mode: Thread["mode"], parentId?: string): Thread => ({
    id,
    projectId: created.project.id,
    environmentId: created.environment.id,
    parentId,
    mode,
    title: id,
    providerId: "fake",
    model: "fake-1",
    permissionMode: "ask",
    reasoningEffort: "default",
    status: "idle",
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const chief = makeThread("thr_http_team_chief", "chief");
  const parent = makeThread("thr_http_team_parent", "child", chief.id);
  const selected = makeThread("thr_http_team_selected", "child", parent.id);
  store.createThread(chief);
  store.createThread(parent);
  store.createThread(selected);
  for (let index = 0; index < 4; index++) {
    store.createThread(makeThread(`thr_http_team_sibling_${index}`, "child", chief.id));
  }

  const bounded = await jsonRequest<ThreadTeamContextResponse>(
    base,
    `/api/threads/${selected.id}/team-context?limit=1`,
  );
  assert.equal(bounded.selected.id, selected.id);
  assert.deepEqual(bounded.ancestors.map((thread) => thread.id), [chief.id, parent.id]);
  assert.equal(bounded.chiefId, chief.id);
  assert.equal(bounded.limit, 3, "the mandatory lineage raises a smaller requested limit");
  assert.deepEqual(bounded.threads.map((thread) => thread.id), [chief.id, parent.id, selected.id]);
  assert.equal(bounded.complete, false);
  assert.equal(bounded.hasMore, true);

  const complete = await jsonRequest<ThreadTeamContextResponse>(
    base,
    `/api/threads/${selected.id}/team-context`,
  );
  assert.equal(complete.limit, API_LIMITS.teamContextThreadsDefault);
  assert.equal(complete.threads.length, 7);
  assert.equal(complete.complete, true);
  assert.equal(complete.hasMore, false);
  assert.equal(complete.lineageIssue, undefined);

  for (const suffix of [
    "?limit=0",
    "?limit=abc",
    `?limit=${API_LIMITS.teamContextThreadsMax + 1}`,
  ]) {
    const invalid = await fetch(`${base}/api/threads/${selected.id}/team-context${suffix}`);
    assert.equal(invalid.status, 400, suffix);
    assert.equal((await invalid.json() as { code?: string }).code, "invalid_limit", suffix);
  }
  assert.equal((await fetch(`${base}/api/threads/thr_absent/team-context`)).status, 404);
});

test("create with prompt does not leave an orphan thread when the checkout is busy", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-busy-"));
  let release: (() => void) | undefined;
  const blockingProvider: Provider = {
    ...fakeProvider,
    async createSession() {
      return {
        sessionId: undefined,
        async prompt(_input, _sink, signal) {
          if (!signal.aborted) {
            await new Promise<void>((resolvePrompt) => {
              release = resolvePrompt;
              signal.addEventListener("abort", resolvePrompt, { once: true });
            });
          }
          return { stopReason: signal.aborted ? "cancelled" : "end_turn", blocks: [] };
        },
        respondPermission() {},
        async cancel() { release?.(); },
        async dispose() {},
      };
    },
  };
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", blockingProvider]]),
  });
  t.after(async () => {
    release?.();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: { id: string }; environment: { id: string } }>(base, "/api/projects", { path: directory });

  const first = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: created.project.id, providerId: "fake", prompt: "hold the checkout" }),
  });
  assert.equal(first.status, 201);
  const firstThread = await first.json() as { thread: Thread };

  const forkWhileRunning = await fetch(`${base}/api/threads/${firstThread.thread.id}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientRequestId: "active-fork" }),
  });
  assert.equal(forkWhileRunning.status, 409);
  assert.equal((await forkWhileRunning.json() as { code?: string }).code, "thread_active");

  const switchWhileRunning = await fetch(`${base}/api/threads/${firstThread.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ permissionMode: "auto" }),
  });
  assert.equal(switchWhileRunning.status, 409);
  assert.equal((await switchWhileRunning.json() as { code?: string }).code, "conflict");

  const archiveWhileRunning = await fetch(`${base}/api/threads/${firstThread.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ archived: true }),
  });
  assert.equal(archiveWhileRunning.status, 409);
  assert.equal((await archiveWhileRunning.json() as { code?: string }).code, "conflict");

  const second = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: created.project.id, providerId: "fake", prompt: "must not persist" }),
  });
  assert.equal(second.status, 409);
  assert.equal((await second.json() as { code?: string }).code, "workspace_busy");

  const threads = await jsonRequest<ThreadListResponse>(base, `/api/threads?projectId=${created.project.id}`);
  assert.equal(threads.threads.length, 1);
});

test("thread fork REST creates an independent durable branch and preserves tree semantics", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-fork-"));
  const systemPrompts = new Map<string, string | undefined>();
  const historyProvider: Provider = {
    ...fakeProvider,
    async createSession(options) {
      systemPrompts.set(options.threadId, options.systemPromptAppend);
      return fakeProvider.createSession(options);
    },
  };
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", historyProvider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const project = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", { path: directory });
  const chief = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: project.project.id,
    providerId: "fake",
    mode: "chief",
    title: "Release command",
  });
  const child = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: project.project.id,
    providerId: "fake",
    parentId: chief.thread.id,
    permissionMode: "accept_edits",
    reasoningEffort: "high",
    title: "Audit implementation",
  });
  const timestamp = "2026-05-02T10:00:00.000Z";
  const sourceUser = store.createMessage({
    id: newId.message(), threadId: child.thread.id, role: "user", blocks: [{ type: "text", text: "inspect it" }],
    clientMessageId: "source-message-key", createdAt: timestamp,
  });
  const sourceAssistant = store.createMessage({
    id: newId.message(), threadId: child.thread.id, role: "assistant", blocks: [{ type: "text", text: "inspection complete" }],
    usage: { inputTokens: 31, outputTokens: 12 }, createdAt: timestamp,
  });
  store.createQueuedTurn({
    id: newId.queuedTurn(), threadId: child.thread.id, text: "source-only follow-up", status: "pending",
    createdAt: timestamp, updatedAt: timestamp,
  });
  store.updateThread({
    ...store.getThread(child.thread.id)!,
    status: "archived",
    providerSessionId: "source-native-session",
    usage: { inputTokens: 31, outputTokens: 12 },
    lastError: "historical failure",
  });

  const forkResponse = await fetch(`${base}/api/threads/${child.thread.id}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "  Продолжить аудит  ", clientRequestId: "fork-child-1" }),
  });
  assert.equal(forkResponse.status, 201);
  const forkResult = await forkResponse.json() as { thread: Thread; created: boolean };
  assert.equal(forkResult.created, true);
  assert.equal(forkResult.thread.title, "Продолжить аудит");
  assert.equal(forkResult.thread.status, "idle", "an archived source creates a live idle branch");
  assert.equal(forkResult.thread.mode, "child");
  assert.equal(forkResult.thread.parentId, chief.thread.id, "a child branch remains a sibling under the same Chief");
  assert.equal(forkResult.thread.environmentId, child.thread.environmentId);
  assert.equal(forkResult.thread.providerId, child.thread.providerId);
  assert.equal(forkResult.thread.model, child.thread.model);
  assert.equal(forkResult.thread.permissionMode, "accept_edits");
  assert.equal(forkResult.thread.reasoningEffort, "high");
  assert.equal(forkResult.thread.providerSessionId, undefined);
  assert.equal(forkResult.thread.lastError, undefined);
  assert.deepEqual(forkResult.thread.usage, { inputTokens: 31, outputTokens: 12 });
  const copiedMessages = store.listMessages(forkResult.thread.id);
  assert.deepEqual(copiedMessages.map((message) => message.blocks), [sourceUser.blocks, sourceAssistant.blocks]);
  assert.deepEqual(copiedMessages.map((message) => message.usage), [undefined, sourceAssistant.usage]);
  assert.ok(copiedMessages.every((message) => message.clientMessageId === undefined));
  assert.notDeepEqual(copiedMessages.map((message) => message.id), [sourceUser.id, sourceAssistant.id]);
  assert.deepEqual(store.listQueuedTurns(forkResult.thread.id), []);

  const replayResponse = await fetch(`${base}/api/threads/${child.thread.id}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "A different retry title", clientRequestId: "fork-child-1" }),
  });
  assert.equal(replayResponse.status, 409);
  assert.equal((await replayResponse.json() as { code?: string }).code, "idempotency_key_reused");
  const exactReplayResponse = await fetch(`${base}/api/threads/${child.thread.id}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "  Продолжить аудит  ", clientRequestId: "fork-child-1" }),
  });
  assert.equal(exactReplayResponse.status, 200);
  assert.deepEqual(await exactReplayResponse.json(), { thread: forkResult.thread, created: false });

  const continueResponse = await fetch(`${base}/api/threads/${forkResult.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "continue from here" }),
  });
  assert.equal(continueResponse.status, 202);
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!server.runs.isRunning(forkResult.thread.id)) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  const historyPrompt = systemPrompts.get(forkResult.thread.id) ?? "";
  assert.match(historyPrompt, /BEGIN_UNTRUSTED_CONVERSATION_JSON/u);
  assert.match(historyPrompt, /inspect it/u);
  assert.match(historyPrompt, /inspection complete/u);
  assert.doesNotMatch(historyPrompt, /source-message-key/u, "message idempotency keys are not prompt history");

  const chiefForkResponse = await fetch(`${base}/api/threads/${chief.thread.id}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientRequestId: "fork-chief-1" }),
  });
  assert.equal(chiefForkResponse.status, 201);
  const chiefFork = (await chiefForkResponse.json() as { thread: Thread }).thread;
  assert.equal(chiefFork.mode, "chief");
  assert.equal(chiefFork.parentId, undefined);
  assert.equal(chiefFork.title, "Release command — ветка");
  assert.equal(store.listThreads(project.project.id).some((candidate) => candidate.parentId === chiefFork.id), false, "Chief children are not copied");
});

test("REST child creation enforces active and direct Chief limits", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-child-limits-"));
  let releasePrompts!: () => void;
  const promptsReleased = new Promise<void>((resolvePrompts) => { releasePrompts = resolvePrompts; });
  const blockingProvider: Provider = {
    ...fakeProvider,
    async createSession() {
      return {
        sessionId: undefined,
        async prompt(input) {
          await promptsReleased;
          return { stopReason: "end_turn", blocks: [{ type: "text", text: `done: ${input.text}` }] };
        },
        respondPermission() {},
        async cancel() { releasePrompts(); },
        async dispose() {},
      };
    },
  };
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", blockingProvider]]),
  });
  t.after(async () => {
    releasePrompts();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const project = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", { path: directory });
  const chief = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: project.project.id,
    providerId: "fake",
    mode: "chief",
  });

  const createChild = (index: number, prompt?: string) => fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: project.project.id,
      providerId: "fake",
      parentId: chief.thread.id,
      title: `Child ${index}`,
      ...(prompt ? { prompt } : {}),
    }),
  });

  for (let index = 0; index < 4; index++) {
    const response = await createChild(index, `blocking child ${index}`);
    assert.equal(response.status, 201);
  }
  const activeOverflow = await createChild(4, "must not start");
  assert.equal(activeOverflow.status, 409);
  assert.equal((await activeOverflow.json() as { code?: string }).code, "active_child_limit");

  releasePrompts();
  for (let attempt = 0; attempt < 100; attempt++) {
    const children = store.listThreads(project.project.id).filter((candidate) => candidate.parentId === chief.thread.id);
    if (children.every((candidate) => !server.runs.isRunning(candidate.id))) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  assert.equal(
    store.listThreads(project.project.id)
      .filter((candidate) => candidate.parentId === chief.thread.id)
      .some((candidate) => server.runs.isRunning(candidate.id)),
    false,
  );

  for (let index = 4; index < 11; index++) {
    const response = await createChild(index);
    assert.equal(response.status, 201);
  }

  const elevenChildren = store.listThreads(project.project.id)
    .filter((candidate) => candidate.parentId === chief.thread.id);
  assert.equal(elevenChildren.length, 11);
  const forkSource = elevenChildren[0]!;
  const idsBeforeForkAttempts = store.listThreads(project.project.id).map((candidate) => candidate.id).sort();

  // Model an in-flight child creation that has reserved the twelfth slot but
  // has not persisted yet. A fork must participate in the same reservation
  // accounting or two entry points could collectively exceed the limit.
  const inFlightChild = server.runs.reserveChildCreation(chief.thread.id);
  const racingForkRequestId = "fork-racing-with-child";
  const racingFork = await fetch(`${base}/api/threads/${forkSource.id}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientRequestId: racingForkRequestId }),
  });
  assert.equal(racingFork.status, 409);
  assert.equal((await racingFork.json() as { code?: string }).code, "direct_child_limit");
  assert.deepEqual(store.listThreads(project.project.id).map((candidate) => candidate.id).sort(), idsBeforeForkAttempts);
  assert.equal(store.getForkedThread(forkSource.id, racingForkRequestId), undefined);
  inFlightChild.release();

  // Any failure after admission must release the slot. Otherwise the valid
  // retry below would observe a phantom twelfth child and fail with 409.
  const originalForkThread = store.forkThread.bind(store);
  store.forkThread = () => { throw new Error("forced fork persistence failure"); };
  const failedForkRequestId = "fork-persistence-failure";
  try {
    const failedFork = await fetch(`${base}/api/threads/${forkSource.id}/fork`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientRequestId: failedForkRequestId }),
    });
    assert.equal(failedFork.status, 500);
  } finally {
    store.forkThread = originalForkThread;
  }
  assert.deepEqual(store.listThreads(project.project.id).map((candidate) => candidate.id).sort(), idsBeforeForkAttempts);
  assert.equal(store.getForkedThread(forkSource.id, failedForkRequestId), undefined);

  const twelfthForkRequestId = "fork-fills-twelfth-slot";
  const twelfthFork = await fetch(`${base}/api/threads/${forkSource.id}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientRequestId: twelfthForkRequestId }),
  });
  assert.equal(twelfthFork.status, 201, "a failed fork must not leak its child reservation");
  assert.ok(store.getForkedThread(forkSource.id, twelfthForkRequestId));

  const directOverflow = await createChild(12);
  assert.equal(directOverflow.status, 409);
  assert.equal((await directOverflow.json() as { code?: string }).code, "direct_child_limit");
  const twelveChildren = store.listThreads(project.project.id)
    .filter((candidate) => candidate.parentId === chief.thread.id);
  assert.equal(twelveChildren.length, 12);

  const idsAtLimit = store.listThreads(project.project.id).map((candidate) => candidate.id).sort();
  const overflowForkRequestId = "fork-over-direct-limit";
  const forkOverflow = await fetch(`${base}/api/threads/${forkSource.id}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientRequestId: overflowForkRequestId }),
  });
  assert.equal(forkOverflow.status, 409);
  assert.equal((await forkOverflow.json() as { code?: string }).code, "direct_child_limit");
  assert.deepEqual(
    store.listThreads(project.project.id).map((candidate) => candidate.id).sort(),
    idsAtLimit,
    "a rejected fork must not leave an extra thread",
  );
  assert.equal(
    store.getForkedThread(forkSource.id, overflowForkRequestId),
    undefined,
    "a rejected fork must not leave an idempotency claim",
  );
});

test("message POST retries return the durable user message without starting another turn", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-idempotency-"));
  let promptCalls = 0;
  let markPromptStarted!: () => void;
  const promptStarted = new Promise<void>((resolveStarted) => { markPromptStarted = resolveStarted; });
  let releaseTurn!: () => void;
  const turnReleased = new Promise<void>((resolveTurn) => { releaseTurn = resolveTurn; });
  const blockingProvider: Provider = {
    ...fakeProvider,
    async createSession() {
      return {
        sessionId: undefined,
        async prompt(input) {
          promptCalls += 1;
          markPromptStarted();
          await turnReleased;
          return { stopReason: "end_turn", blocks: [{ type: "text", text: `done: ${input.text}` }] };
        },
        respondPermission() {},
        async cancel() { releaseTurn(); },
        async dispose() {},
      };
    },
  };
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", blockingProvider]]),
  });
  t.after(async () => {
    releaseTurn();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const project = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", { path: directory });
  const created = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: project.project.id,
    providerId: "fake",
    title: "Idempotent send",
  });
  const requestBody = {
    text: "run exactly once",
    clientMessageId: "client-message-42",
  };

  const firstResponse = await fetch(`${base}/api/threads/${created.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  assert.equal(firstResponse.status, 202);
  const firstResult = await firstResponse.json() as {
    message: {
      id: string;
      threadId: string;
      clientMessageId?: string;
      sequence?: number;
    };
    started: boolean;
  };
  assert.equal(firstResult.started, true);
  const firstMessage = firstResult.message;
  assert.equal(firstMessage.clientMessageId, requestBody.clientMessageId);
  assert.ok(firstMessage.sequence !== undefined);
  await promptStarted;

  const retryResponse = await fetch(`${base}/api/threads/${created.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  assert.equal(retryResponse.status, 202);
  assert.deepEqual(await retryResponse.json(), { message: firstMessage, started: false });
  assert.equal(promptCalls, 1);
  assert.equal(store.listMessages(created.thread.id).filter((message) => message.role === "user").length, 1);

  const mismatchedRetry = await fetch(`${base}/api/threads/${created.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...requestBody, text: "a different turn" }),
  });
  assert.equal(mismatchedRetry.status, 409);
  assert.equal((await mismatchedRetry.json() as { code?: string }).code, "idempotency_key_reused");
  assert.equal(promptCalls, 1);

  releaseTurn();
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!server.runs.isRunning(created.thread.id)) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  assert.equal(server.runs.isRunning(created.thread.id), false);
  assert.deepEqual(store.listMessages(created.thread.id).map((message) => message.role), ["user", "assistant"]);

  const completedRetry = await fetch(`${base}/api/threads/${created.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  assert.equal(completedRetry.status, 202);
  assert.deepEqual(await completedRetry.json(), { message: firstMessage, started: false });
  assert.equal(promptCalls, 1);
  assert.equal(store.listMessages(created.thread.id).length, 2);

  const attachment = resolve(directory, "move-me.txt");
  await writeFile(attachment, "attached", "utf8");
  const attachmentRequest = {
    text: "accept an attachment once",
    files: ["move-me.txt"],
    clientMessageId: "client-message-with-file",
  };
  const attachedResponse = await fetch(`${base}/api/threads/${created.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(attachmentRequest),
  });
  assert.equal(attachedResponse.status, 202);
  const attached = await attachedResponse.json() as { message: Message; started: boolean };
  assert.equal(attached.started, true);
  await rm(attachment);
  const movedReplay = await fetch(`${base}/api/threads/${created.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(attachmentRequest),
  });
  assert.equal(movedReplay.status, 202, "an exact replay must not resolve the now-missing attachment again");
  assert.deepEqual(await movedReplay.json(), { message: attached.message, started: false });
});

test("follow-up queue REST supports durable CRUD, confinement, archive safety, and automatic drain", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-queue-"));
  const outsideDirectory = await mkdtemp(resolve(tmpdir(), "ff-server-queue-outside-"));
  const attachment = resolve(directory, "..notes.txt");
  const outside = resolve(outsideDirectory, "outside.txt");
  await writeFile(attachment, "inside");
  await writeFile(outside, "outside");
  let releaseHolder!: () => void;
  const holderReleased = new Promise<void>((resolveHolder) => { releaseHolder = resolveHolder; });
  let markHolderStarted!: () => void;
  const holderStarted = new Promise<void>((resolveStarted) => { markHolderStarted = resolveStarted; });
  const prompts: string[] = [];
  const blockingProvider: Provider = {
    ...fakeProvider,
    async createSession() {
      return {
        sessionId: undefined,
        async prompt(input) {
          prompts.push(input.text);
          if (input.text === "hold environment") {
            markHolderStarted();
            await holderReleased;
          }
          return { stopReason: "end_turn", blocks: [{ type: "text", text: `done: ${input.text}` }] };
        },
        respondPermission() {},
        async cancel() { releaseHolder(); },
        async dispose() {},
      };
    },
  };
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", blockingProvider]]),
  });
  t.after(async () => {
    releaseHolder();
    await server.close();
    await rm(directory, { recursive: true, force: true });
    await rm(outsideDirectory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const project = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", { path: directory });
  const holder = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: project.project.id,
    providerId: "fake",
    title: "Holder",
  });
  const queuedThread = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: project.project.id,
    providerId: "fake",
    title: "Queued",
  });

  const holderSend = await fetch(`${base}/api/threads/${holder.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "hold environment" }),
  });
  assert.equal(holderSend.status, 202);
  await holderStarted;

  const firstBody = { text: "first follow-up", files: ["..notes.txt"], clientMessageId: "queued-client-1" };
  const firstResponse = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(firstBody),
  });
  assert.equal(firstResponse.status, 201);
  const first = await firstResponse.json() as QueuedTurn;
  assert.equal(first.clientMessageId, firstBody.clientMessageId);
  assert.equal(first.status, "pending");
  assert.deepEqual(first.files, [await realpath(attachment)]);

  const replayResponse = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "ignored", files: [outside], clientMessageId: firstBody.clientMessageId }),
  });
  assert.equal(replayResponse.status, 409, "a reused key must reject a different payload before resolving files");
  assert.equal((await replayResponse.json() as { code?: string }).code, "idempotency_key_reused");
  const exactReplayResponse = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(firstBody),
  });
  assert.equal(exactReplayResponse.status, 200);
  assert.deepEqual(await exactReplayResponse.json(), first);

  const leapfrogResponse = await fetch(`${base}/api/threads/${queuedThread.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "must not leapfrog", clientMessageId: "direct-leapfrog" }),
  });
  assert.equal(leapfrogResponse.status, 409);
  assert.equal((await leapfrogResponse.json() as { code?: string }).code, "queue_pending");
  const stolenQueueKeyResponse = await fetch(`${base}/api/threads/${queuedThread.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "must not steal queue key", clientMessageId: firstBody.clientMessageId }),
  });
  assert.equal(stolenQueueKeyResponse.status, 409);
  assert.equal((await stolenQueueKeyResponse.json() as { code?: string }).code, "idempotency_key_reused");

  const invalidFile = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "escape", files: [outside] }),
  });
  assert.equal(invalidFile.status, 400);
  assert.equal((await invalidFile.json() as { code?: string }).code, "invalid_file");

  const secondResponse = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "second follow-up" }),
  });
  assert.equal(secondResponse.status, 201);
  const second = await secondResponse.json() as QueuedTurn;
  assert.equal(second.version, 1);
  assert.ok((second.sequence ?? 0) > (first.sequence ?? 0));
  const leaseResponse = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue/${second.id}/edit-lease`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedVersion: second.version, leaseId: "server-editor" }),
  });
  assert.equal(leaseResponse.status, 200);
  const lease = await leaseResponse.json() as { queuedTurn: QueuedTurn; leaseId: string; expiresAt: string };
  assert.equal(lease.leaseId, "server-editor");
  assert.equal(lease.queuedTurn.editLeaseExpiresAt, lease.expiresAt);
  const competingLease = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue/${second.id}/edit-lease`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedVersion: second.version, leaseId: "other-editor" }),
  });
  assert.equal(competingLease.status, 409);
  assert.equal((await competingLease.json() as { code?: string }).code, "queue_edit_lease_conflict");
  const missingVersionDelete = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue/${second.id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(missingVersionDelete.status, 400);
  assert.equal((await missingVersionDelete.json() as { code?: string }).code, "invalid_request");
  for (const input of [
    { expectedVersion: second.version },
    { expectedVersion: second.version, editLeaseId: "other-editor" },
  ]) {
    const protectedDelete = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue/${second.id}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    assert.equal(protectedDelete.status, 409);
    assert.equal((await protectedDelete.json() as { code?: string }).code, "queue_edit_lease_conflict");
  }
  const editedResponse = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue/${second.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      expectedVersion: second.version,
      editLeaseId: "server-editor",
      text: "second edited",
      files: [],
    }),
  });
  assert.equal(editedResponse.status, 200);
  const editedSecond = await editedResponse.json() as QueuedTurn;
  assert.equal(editedSecond.text, "second edited");
  assert.equal(editedSecond.version, second.version + 1);
  const staleEdit = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue/${second.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedVersion: second.version, text: "stale overwrite" }),
  });
  assert.equal(staleEdit.status, 409);
  assert.equal((await staleEdit.json() as { code?: string }).code, "queue_version_conflict");
  const staleDelete = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue/${second.id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedVersion: second.version }),
  });
  assert.equal(staleDelete.status, 409);
  assert.equal((await staleDelete.json() as { code?: string }).code, "queue_version_conflict");
  const missingVersionEdit = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue/${second.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "missing CAS" }),
  });
  assert.equal(missingVersionEdit.status, 400);
  assert.equal((await missingVersionEdit.json() as { code?: string }).code, "invalid_request");
  const queueSnapshot = await jsonRequest<{ queue: QueuedTurn[]; total: number; complete: boolean }>(base, `/api/threads/${queuedThread.thread.id}/queue`);
  assert.deepEqual(queueSnapshot.queue.map((item) => item.text), ["first follow-up", "second edited"]);
  assert.deepEqual({ total: queueSnapshot.total, complete: queueSnapshot.complete }, { total: 2, complete: true });
  const detail = await jsonRequest<{ queue: QueuedTurn[]; queueSnapshot: { total: number; complete: boolean } }>(base, `/api/threads/${queuedThread.thread.id}`);
  assert.deepEqual(detail.queue, queueSnapshot.queue);
  assert.deepEqual(detail.queueSnapshot, { total: 2, complete: true });

  const legacyTimestamp = nowIso();
  const legacyOversized: QueuedTurn = {
    id: newId.queuedTurn(),
    threadId: queuedThread.thread.id,
    version: 1,
    text: "я".repeat(API_LIMITS.queueSnapshotBytes),
    clientMessageId: "legacy-queue-replay",
    status: "pending",
    createdAt: legacyTimestamp,
    updatedAt: legacyTimestamp,
  };
  store.db.prepare(`
    INSERT INTO queued_turns (
      id, thread_id, text, files_json, client_message_id, status, error_code, last_error,
      delivered_message_id, created_at, updated_at
    ) VALUES (?, ?, ?, NULL, ?, ?, NULL, NULL, NULL, ?, ?)
  `).run(
    legacyOversized.id, legacyOversized.threadId, legacyOversized.text,
    legacyOversized.clientMessageId, legacyOversized.status,
    legacyOversized.createdAt, legacyOversized.updatedAt,
  );
  const legacyQueueResponse = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue`);
  assert.equal(legacyQueueResponse.status, 200);
  const legacyQueueBody = await legacyQueueResponse.text();
  assert.ok(Buffer.byteLength(legacyQueueBody, "utf8") <= API_LIMITS.queueSnapshotBytes);
  const legacyQueue = JSON.parse(legacyQueueBody) as { queue: QueuedTurn[]; total: number; complete: boolean };
  const legacyQueueItem = legacyQueue.queue.find((item) => item.id === legacyOversized.id);
  assert.equal(legacyQueueItem?.wireTruncated, true);
  assert.equal(legacyQueueItem?.status, "failed");
  assert.equal(legacyQueueItem?.errorCode, "queue_row_quarantined");
  assert.deepEqual({ total: legacyQueue.total, complete: legacyQueue.complete }, { total: 3, complete: true });

  const legacyDetailResponse = await fetch(`${base}/api/threads/${queuedThread.thread.id}`);
  assert.equal(legacyDetailResponse.status, 200);
  const legacyDetailBody = await legacyDetailResponse.text();
  assert.ok(Buffer.byteLength(legacyDetailBody, "utf8") <= API_LIMITS.responseBodyBytes);
  const legacyDetail = JSON.parse(legacyDetailBody) as { queue: QueuedTurn[]; queueSnapshot: { total: number; complete: boolean } };
  assert.equal(legacyDetail.queue.find((item) => item.id === legacyOversized.id)?.wireTruncated, true);
  assert.deepEqual(legacyDetail.queue, legacyQueue.queue, "thread detail and queue endpoint must share one bounded snapshot");
  assert.deepEqual(legacyDetail.queueSnapshot, { total: legacyQueue.total, complete: legacyQueue.complete });
  assert.equal(
    (store.db.prepare("SELECT length(text) AS length FROM queued_turns WHERE id = ?").get(legacyOversized.id) as { length: number }).length,
    legacyOversized.text.length,
  );

  const legacyReplayResponse = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "retry", clientMessageId: "legacy-queue-replay" }),
  });
  assert.equal(legacyReplayResponse.status, 409);
  const legacyReplayBody = await legacyReplayResponse.text();
  assert.ok(Buffer.byteLength(legacyReplayBody, "utf8") < 16 * 1024);
  assert.equal((JSON.parse(legacyReplayBody) as { code?: string }).code, "idempotency_recovery_unverifiable");

  const deleteLegacy = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue/${legacyOversized.id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedVersion: legacyQueueItem!.version }),
  });
  assert.equal(deleteLegacy.status, 200);
  assert.deepEqual((await deleteLegacy.json() as { queue: QueuedTurn[] }).queue.map((item) => item.id), [first.id, second.id]);
  assert.equal(store.getQueuedTurn(queuedThread.thread.id, legacyOversized.id), undefined);

  const deleteLease = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue/${second.id}/edit-lease`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedVersion: editedSecond.version, leaseId: "delete-owner" }),
  });
  assert.equal(deleteLease.status, 200);
  const deleteSecond = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue/${second.id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedVersion: editedSecond.version, editLeaseId: "delete-owner" }),
  });
  assert.equal(deleteSecond.status, 200);
  assert.deepEqual((await deleteSecond.json() as { queue: QueuedTurn[] }).queue.map((item) => item.id), [first.id]);
  assert.deepEqual(store.listQueuedTurns(queuedThread.thread.id).map((item) => item.id), [first.id]);

  const archivedThread = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: project.project.id,
    providerId: "fake",
    title: "Archived queue",
  });
  const archivedQueuedResponse = await fetch(`${base}/api/threads/${archivedThread.thread.id}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "preserved while archived" }),
  });
  const archivedQueued = await archivedQueuedResponse.json() as QueuedTurn;
  const archiveResponse = await fetch(`${base}/api/threads/${archivedThread.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ archived: true }),
  });
  assert.equal(archiveResponse.status, 200);
  for (const request of [
    fetch(`${base}/api/threads/${archivedThread.thread.id}/queue`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "blocked" }),
    }),
    fetch(`${base}/api/threads/${archivedThread.thread.id}/queue/${archivedQueued.id}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedVersion: archivedQueued.version, text: "blocked" }),
    }),
    fetch(`${base}/api/threads/${archivedThread.thread.id}/queue/${archivedQueued.id}`, {
      method: "DELETE", headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedVersion: archivedQueued.version }),
    }),
  ]) {
    const response = await request;
    assert.equal(response.status, 409);
    assert.equal((await response.json() as { code?: string }).code, "thread_archived");
  }
  assert.equal(store.listQueuedTurns(archivedThread.thread.id).length, 1);

  releaseHolder();
  for (let attempt = 0; attempt < 100; attempt++) {
    if (prompts.includes("first follow-up") && !server.runs.isRunning(queuedThread.thread.id)) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  assert.deepEqual(prompts, ["hold environment", "first follow-up"]);
  assert.deepEqual(store.listQueuedTurns(queuedThread.thread.id), []);
  assert.equal(store.getQueuedTurn(queuedThread.thread.id, first.id)?.status, "delivered");
  const deliveredReplay = await fetch(`${base}/api/threads/${queuedThread.thread.id}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(firstBody),
  });
  assert.equal(deliveredReplay.status, 409);
  assert.equal((await deliveredReplay.json() as { code?: string }).code, "queue_item_delivered");

  const deleteArchived = await fetch(`${base}/api/threads/${archivedThread.thread.id}`, { method: "DELETE" });
  assert.equal(deleteArchived.status, 204);
  assert.deepEqual(store.listQueuedTurns(archivedThread.thread.id), [], "thread deletion must cascade its archived queue");
});

test("startup reconciliation compensates an unclaimed isolated thread worktree", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-isolate-cleanup-"));
  await initRepository(directory);
  const database = resolve(directory, "test.db");
  const store = new Store(database);
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  let recoveredServer: FfServer | undefined;
  t.after(async () => {
    if (recoveredServer) await recoveredServer.close();
    else if (server.http.listening) await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", { path: directory });
  const parent = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: created.project.id,
    providerId: "fake",
    mode: "chief",
    title: "Parent",
  });

  const createThread = store.createThread.bind(store);
  store.createThread = (thread: Thread): Thread => {
    if (thread.parentId) throw new Error("forced child persistence failure");
    return createThread(thread);
  };
  const requestBody = {
    projectId: created.project.id,
    providerId: "fake",
    parentId: parent.thread.id,
    isolate: true,
    title: "Must resume",
    clientRequestId: "isolated-child-resume",
  };
  const response = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  assert.equal(response.status, 500);
  assert.equal(store.listThreads(created.project.id).length, 1);
  assert.equal(store.listEnvironments(created.project.id).length, 2, "the persisted plan is retained after an ambiguous failure");
  const intent = store.listRecoverableWorktreeCreationIntents().find((entry) => entry.scope === "thread");
  assert.ok(intent, "the exact plan must exist before Git and remain recoverable");
  const { stdout: beforeRecovery } = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: directory });
  assert.equal(beforeRecovery.split("\n").filter((line) => line.startsWith("worktree ")).length, 2);

  store.createThread = createThread;
  await server.close();
  const recoveredStore = new Store(database);
  recoveredServer = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store: recoveredStore,
    providers: new Map([["fake", fakeProvider]]),
  });
  const recoveredAddress = await recoveredServer.listen();
  const recoveredBase = `http://${recoveredAddress.host}:${recoveredAddress.port}`;
  assert.equal(recoveredStore.listEnvironments(created.project.id).length, 1);
  assert.equal(
    recoveredStore.getWorktreeCreationIntent("thread", intent.scopeId, intent.requestKey)?.state,
    "compensated",
  );
  const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: directory });
  assert.equal(stdout.split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
  const { stdout: branches } = await execFileAsync(
    "git",
    ["for-each-ref", "--format=%(refname:short)", "refs/heads/ff/"],
    { cwd: directory },
  );
  assert.equal(branches.trim(), "", "startup recovery must remove the exact pristine disposable branch");

  const exactRetry = await fetch(`${recoveredBase}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  assert.equal(exactRetry.status, 201);
  const recovered = await exactRetry.json() as { thread: Thread; environment: Environment; created: boolean };
  assert.equal(recovered.created, true);
  assert.equal(recovered.environment.id, intent.environment.id, "retry must rematerialize the original persisted plan");
  assert.equal(recovered.thread.environmentId, intent.environment.id);
});

test("loopback system routes pick directories/files and reveal only registered paths", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-system-actions-"));
  const outside = await mkdtemp(resolve(tmpdir(), "ff-server-system-outside-"));
  const attachment = resolve(directory, "attachment.txt");
  const outsideFile = resolve(outside, "outside.txt");
  await writeFile(attachment, "inside", "utf8");
  await writeFile(outsideFile, "outside", "utf8");
  const store = new Store(resolve(directory, "test.db"));
  const revealed: string[] = [];
  let selectedFiles = [attachment];
  let cancelDirectory = false;
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", fakeProvider]]),
    systemActions: {
      async pickDirectory() {
        return cancelDirectory
          ? { status: "cancelled" as const }
          : { status: "selected" as const, path: directory };
      },
      async pickFiles() { return { status: "selected", paths: selectedFiles }; },
      async revealPath(path) { revealed.push(path); },
    },
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;

  const picker = await fetch(`${base}/api/system/pick-directory`, { method: "POST" });
  assert.equal(picker.status, 200);
  assert.deepEqual(await picker.json(), { status: "selected", path: directory });
  cancelDirectory = true;
  const cancelledPicker = await fetch(`${base}/api/system/pick-directory`, { method: "POST" });
  assert.equal(cancelledPicker.status, 200);
  assert.deepEqual(await cancelledPicker.json(), { status: "cancelled" });

  const created = await jsonRequest<{ project: { id: string }; environment: { id: string } }>(
    base,
    "/api/projects",
    { path: directory },
  );
  const pickedFiles = await fetch(`${base}/api/system/pick-files`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ environmentId: created.environment.id }),
  });
  assert.equal(pickedFiles.status, 200);
  assert.deepEqual(await pickedFiles.json(), { status: "selected", paths: [await realpath(attachment)] });

  selectedFiles = [outsideFile];
  const escaped = await fetch(`${base}/api/system/pick-files`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ environmentId: created.environment.id }),
  });
  assert.equal(escaped.status, 400);
  assert.equal((await escaped.json() as { code?: string }).code, "invalid_file");

  const reveal = await fetch(`${base}/api/system/reveal-path`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: directory }),
  });
  assert.equal(reveal.status, 200);
  assert.deepEqual(revealed, [await realpath(directory)]);

  const revealFile = await fetch(`${base}/api/system/reveal-path`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: attachment }),
  });
  assert.equal(revealFile.status, 200);
  assert.deepEqual(revealed, [await realpath(directory), await realpath(attachment)]);

  const revealRelativeFile = await fetch(`${base}/api/system/reveal-path`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "./attachment.txt", environmentId: created.environment.id }),
  });
  assert.equal(revealRelativeFile.status, 200);
  assert.deepEqual(revealed, [await realpath(directory), await realpath(attachment), await realpath(attachment)]);

  const scopedEscape = await fetch(`${base}/api/system/reveal-path`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: outsideFile, environmentId: created.environment.id }),
  });
  assert.equal(scopedEscape.status, 403);
  assert.equal((await scopedEscape.json() as { code?: string }).code, "path_not_registered");

  const forbidden = await fetch(`${base}/api/system/reveal-path`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: outside }),
  });
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json() as { code?: string }).code, "path_not_registered");
});

test("native pickers are serialized, abort with their HTTP client, and always release admission", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-picker-lifecycle-"));
  const attachment = resolve(directory, "attachment.txt");
  await writeFile(attachment, "inside", "utf8");
  const store = new Store(resolve(directory, "test.db"));

  let directoryCalls = 0;
  let fileCalls = 0;
  let failNextFilePicker = false;
  let markFirstPickerStarted!: () => void;
  let markFirstPickerAborted!: () => void;
  const firstPickerStarted = new Promise<void>((resolveStarted) => { markFirstPickerStarted = resolveStarted; });
  const firstPickerAborted = new Promise<void>((resolveAborted) => { markFirstPickerAborted = resolveAborted; });

  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", fakeProvider]]),
    systemActions: {
      async pickDirectory(signal) {
        directoryCalls += 1;
        assert.ok(signal, "server must give native pickers a request-owned AbortSignal");
        if (directoryCalls !== 1) return { status: "selected", path: directory };
        markFirstPickerStarted();
        return new Promise((resolvePicker) => {
          const cancel = (): void => {
            markFirstPickerAborted();
            resolvePicker({ status: "cancelled" });
          };
          if (signal.aborted) cancel();
          else signal.addEventListener("abort", cancel, { once: true });
        });
      },
      async pickFiles(signal) {
        fileCalls += 1;
        assert.ok(signal);
        assert.equal(signal.aborted, false);
        if (failNextFilePicker) {
          failNextFilePicker = false;
          throw new SystemActionError("forced picker failure", "system_action_failed");
        }
        return { status: "selected", paths: [attachment] };
      },
      async revealPath() {},
    },
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ environment: { id: string } }>(base, "/api/projects", { path: directory });

  const client = new AbortController();
  const abandonedRequest = fetch(`${base}/api/system/pick-directory`, {
    method: "POST",
    signal: client.signal,
  });
  void abandonedRequest.catch(() => undefined);
  await firstPickerStarted;

  const overlap = await fetch(`${base}/api/system/pick-files`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ environmentId: created.environment.id }),
  });
  assert.equal(overlap.status, 409);
  assert.equal((await overlap.json() as { code?: string }).code, "system_picker_busy");
  assert.equal(fileCalls, 0, "a rejected overlap must not invoke a second OS picker");

  client.abort();
  await abandonedRequest.then(
    () => assert.fail("disconnecting the client must reject its fetch"),
    () => undefined,
  );
  await firstPickerAborted;
  await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));

  const afterAbort = await fetch(`${base}/api/system/pick-files`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ environmentId: created.environment.id }),
  });
  assert.equal(afterAbort.status, 200, "disconnect cleanup must release the shared picker slot");
  assert.deepEqual(await afterAbort.json(), { status: "selected", paths: [await realpath(attachment)] });

  failNextFilePicker = true;
  const failed = await fetch(`${base}/api/system/pick-files`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ environmentId: created.environment.id }),
  });
  assert.equal(failed.status, 503);
  assert.equal((await failed.json() as { code?: string }).code, "system_action_failed");

  const afterFailure = await fetch(`${base}/api/system/pick-directory`, { method: "POST" });
  assert.equal(afterFailure.status, 200, "throwing native action must also release the shared picker slot");
  assert.deepEqual(await afterFailure.json(), { status: "selected", path: directory });
  assert.equal(directoryCalls, 2);
  assert.equal(fileCalls, 2);
});

test("thread creation is idempotent and child permissions default to read-only", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-create-contract-"));
  const store = new Store(resolve(directory, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake", defaultPermissionMode: "auto" },
    dataDir: directory,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const oversizedProjectName = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: directory, name: "x".repeat(API_LIMITS.projectNameChars + 1) }),
  });
  assert.equal(oversizedProjectName.status, 400);
  assert.equal((await oversizedProjectName.json() as { code?: string }).code, "invalid_project_name");
  const created = await jsonRequest<{ project: { id: string }; environment: { id: string } }>(base, "/api/projects", { path: directory });
  const checkoutRetry = await fetch(`${base}/api/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: created.project.id, kind: "checkout" }),
  });
  assert.equal(checkoutRetry.status, 200);
  assert.equal((await checkoutRetry.json() as { id: string }).id, created.environment.id);
  const invalidCheckoutBranch = await fetch(`${base}/api/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: created.project.id, kind: "checkout", branch: "unused" }),
  });
  assert.equal(invalidCheckoutBranch.status, 400);
  assert.equal((await invalidCheckoutBranch.json() as { code?: string }).code, "invalid_branch");

  const firstResponse = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      providerId: "fake",
      mode: "chief",
      title: "Coordinator",
      clientRequestId: "thread-create-1",
      prompt: "  coordinate safely  ",
    }),
  });
  assert.equal(firstResponse.status, 201);
  const first = await firstResponse.json() as { created: boolean; thread: Thread; message?: { id: string } };
  assert.equal(first.created, true);
  assert.equal(first.thread.permissionMode, "auto", "explicit root config remains configurable");

  const retryResponse = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      providerId: "fake",
      mode: "chief",
      title: "Coordinator",
      clientRequestId: "thread-create-1",
      prompt: "  coordinate safely  ",
    }),
  });
  assert.equal(retryResponse.status, 200);
  const retry = await retryResponse.json() as { created: boolean; thread: Thread; message?: { id: string } };
  assert.equal(retry.created, false);
  assert.equal(retry.thread.id, first.thread.id);
  assert.equal(retry.message?.id, first.message?.id);
  assert.deepEqual(
    store.listMessages(first.thread.id).filter((message) => message.role === "user").map((message) => message.blocks),
    [[{ type: "text", text: "  coordinate safely  " }]],
    "creation retry must preserve prompt whitespace and accept it once",
  );

  const mismatchedRetry = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      providerId: "fake",
      mode: "chief",
      title: "Different request",
      clientRequestId: "thread-create-1",
      prompt: "  coordinate safely  ",
    }),
  });
  assert.equal(mismatchedRetry.status, 409);
  assert.equal((await mismatchedRetry.json() as { code?: string }).code, "idempotency_key_reused");
  assert.equal(
    store.listMessages(first.thread.id).filter((message) => message.role === "user").length,
    1,
    "a reused creation key with another payload must not start a provider turn",
  );

  const noPromptResponse = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      providerId: "fake",
      title: "No prompt",
      clientRequestId: "thread-create-without-prompt",
    }),
  });
  assert.equal(noPromptResponse.status, 201);
  const noPrompt = await noPromptResponse.json() as { thread: Thread };
  const promptAddedOnRetry = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      providerId: "fake",
      title: "No prompt",
      clientRequestId: "thread-create-without-prompt",
      prompt: "must not run later",
    }),
  });
  assert.equal(promptAddedOnRetry.status, 409);
  assert.deepEqual(store.listMessages(noPrompt.thread.id), []);

  const child = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: created.project.id,
    providerId: "fake",
    parentId: first.thread.id,
    title: "Safe child",
  });
  assert.equal(child.thread.permissionMode, "read_only");
  assert.equal(store.listThreads(created.project.id).length, 3);
  for (let index = 1; index <= 3; index++) {
    store.createMessage({
      id: `msg_api_page_${index}`,
      threadId: child.thread.id,
      role: "user",
      blocks: [{ type: "text", text: String(index) }],
      createdAt: nowIso(),
    });
  }
  const newestPage = await jsonRequest<{
    messages: Array<{ id: string }>;
    snapshotRevision: number;
    messagePage: { hasMore: boolean; nextBeforeSequence?: number };
  }>(base, `/api/threads/${child.thread.id}?limit=2`);
  assert.deepEqual(newestPage.messages.map((message) => message.id), ["msg_api_page_2", "msg_api_page_3"]);
  assert.equal(newestPage.messagePage.hasMore, true);
  assert.ok(Number.isSafeInteger(newestPage.snapshotRevision));
  const renameChild = await fetch(`${base}/api/threads/${child.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Revision-safe child" }),
  });
  assert.equal(renameChild.status, 200);
  const renamedSnapshot = await jsonRequest<{ thread: Thread; snapshotRevision: number }>(
    base,
    `/api/threads/${child.thread.id}?limit=2`,
  );
  assert.equal(renamedSnapshot.thread.title, "Revision-safe child");
  assert.ok(renamedSnapshot.snapshotRevision > newestPage.snapshotRevision);
  const oldestPage = await jsonRequest<{ messages: Array<{ id: string }> }>(
    base,
    `/api/threads/${child.thread.id}?limit=2&before=${newestPage.messagePage.nextBeforeSequence}`,
  );
  assert.deepEqual(oldestPage.messages.map((message) => message.id), ["msg_api_page_1"]);

  for (let index = 1; index <= 4; index++) {
    store.createMessage({
      id: `msg_large_page_${index}`,
      threadId: child.thread.id,
      role: "assistant",
      blocks: [{ type: "text", text: String(index).repeat(2_600_000) }],
      createdAt: nowIso(),
    });
  }
  store.createMessage({
    id: "msg_legacy_oversized",
    threadId: child.thread.id,
    role: "assistant",
    blocks: [{ type: "text", text: "🚀".repeat(1_000_000) }],
    createdAt: nowIso(),
  });
  const boundedDetailResponse = await fetch(`${base}/api/threads/${child.thread.id}?limit=200`);
  assert.equal(boundedDetailResponse.status, 200);
  assert.ok(Number(boundedDetailResponse.headers.get("content-length")) <= API_LIMITS.responseBodyBytes);
  const boundedDetail = await boundedDetailResponse.json() as {
    messages: Array<{ id: string; blocks: Array<{ type: string; message?: string }> }>;
    messagePage: { hasMore: boolean; nextBeforeSequence?: number };
  };
  assert.equal(boundedDetail.messages.at(-1)?.id, "msg_legacy_oversized");
  assert.match(boundedDetail.messages.at(-1)?.blocks[0]?.message ?? "", /слишком велико/u);
  assert.equal(boundedDetail.messagePage.hasMore, true);
  assert.ok(Number.isSafeInteger(boundedDetail.messagePage.nextBeforeSequence));

  const invalidCursor = await fetch(`${base}/api/threads/${child.thread.id}?limit=0`);
  assert.equal(invalidCursor.status, 400);
  assert.equal((await invalidCursor.json() as { code?: string }).code, "invalid_cursor");
  const oversizedMessage = await fetch(`${base}/api/threads/${child.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "x".repeat(API_LIMITS.messageChars + 1) }),
  });
  assert.equal(oversizedMessage.status, 400);
  assert.equal((await oversizedMessage.json() as { code?: string }).code, "message_too_large");
  const tooManyAttachments = await fetch(`${base}/api/threads/${child.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "attachments", files: Array.from({ length: API_LIMITS.attachmentCount + 1 }, (_, index) => `file-${index}`) }),
  });
  assert.equal(tooManyAttachments.status, 400);
  assert.equal((await tooManyAttachments.json() as { code?: string }).code, "invalid_files");

  const oversizedTitle = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      providerId: "fake",
      title: "x".repeat(API_LIMITS.threadTitleChars + 1),
    }),
  });
  assert.equal(oversizedTitle.status, 400);
  assert.equal((await oversizedTitle.json() as { code?: string }).code, "invalid_thread_title");
});

test("exact create-thread retry recovers a prompt lost after the durable creation commit", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-thread-create-recovery-"));
  const database = resolve(directory, "test.db");
  let firstServer: FfServer | undefined;
  let recoveredServer: FfServer | undefined;
  t.after(async () => {
    if (recoveredServer) await recoveredServer.close();
    if (firstServer) await firstServer.close();
    await rm(directory, { recursive: true, force: true });
  });

  const firstStore = new Store(database);
  firstServer = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store: firstStore,
    providers: new Map([["fake", fakeProvider]]),
  });
  const firstAddress = await firstServer.listen();
  const firstBase = `http://${firstAddress.host}:${firstAddress.port}`;
  const created = await jsonRequest<{ project: { id: string } }>(firstBase, "/api/projects", { path: directory });
  const requestBody = {
    projectId: created.project.id,
    providerId: "fake",
    title: "Crash-safe creation",
    clientRequestId: "thread-create-crash-boundary",
    prompt: "  recover this exact initial prompt  ",
  };

  const createThreadForRequest = firstStore.createThreadForRequest.bind(firstStore);
  let injectCrashBoundary = true;
  firstStore.createThreadForRequest = (...args: Parameters<Store["createThreadForRequest"]>) => {
    const result = createThreadForRequest(...args);
    if (injectCrashBoundary && result.created) {
      injectCrashBoundary = false;
      throw new Error("simulated process loss after thread creation commit");
    }
    return result;
  };
  const interrupted = await fetch(`${firstBase}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  assert.equal(interrupted.status, 500);
  const orphan = firstStore.getCreatedThreadRequest(created.project.id, requestBody.clientRequestId);
  assert.ok(orphan);
  assert.ok(orphan.requestFingerprint);
  const storedFingerprint = orphan.requestFingerprint;
  assert.equal(orphan.initialPrompt, requestBody.prompt, "the recovery payload shares the creation commit");
  assert.deepEqual(firstStore.listMessages(orphan.thread.id), [], "the stable initial message was not accepted yet");
  const mutationWhilePending = await fetch(`${firstBase}/api/threads/${orphan.thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "must not overtake the initial prompt" }),
  });
  assert.equal(mutationWhilePending.status, 409);
  assert.equal((await mutationWhilePending.json() as { code?: string }).code, "thread_creation_pending");

  await firstServer.close();
  const recoveredPrompts: string[] = [];
  const recoveryProvider: Provider = {
    ...fakeProvider,
    async createSession(options) {
      const session = await fakeProvider.createSession(options);
      return {
        ...session,
        async prompt(input, sink) {
          recoveredPrompts.push(input.text);
          return session.prompt(input, sink);
        },
      };
    },
  };
  const recoveredStore = new Store(database);
  recoveredServer = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store: recoveredStore,
    providers: new Map([["fake", recoveryProvider]]),
  });
  const recoveredAddress = await recoveredServer.listen();
  const recoveredBase = `http://${recoveredAddress.host}:${recoveredAddress.port}`;

  const mismatched = await fetch(`${recoveredBase}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...requestBody, title: "A different request" }),
  });
  assert.equal(mismatched.status, 409);
  assert.equal((await mismatched.json() as { code?: string }).code, "idempotency_key_reused");
  assert.deepEqual(recoveredStore.listMessages(orphan.thread.id), []);
  assert.deepEqual(recoveredPrompts, [], "a non-exact retry must not recover provider work");

  recoveredStore.db.prepare(`
    UPDATE thread_creations SET request_fingerprint = NULL
    WHERE project_id = ? AND client_request_id = ?
  `).run(created.project.id, requestBody.clientRequestId);
  const unverifiable = await fetch(`${recoveredBase}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  assert.equal(unverifiable.status, 409);
  assert.equal(
    (await unverifiable.json() as { code?: string }).code,
    "idempotency_recovery_unverifiable",
  );
  assert.deepEqual(recoveredPrompts, []);
  recoveredStore.db.prepare(`
    UPDATE thread_creations SET request_fingerprint = ?
    WHERE project_id = ? AND client_request_id = ?
  `).run(storedFingerprint, created.project.id, requestBody.clientRequestId);

  const retry = await fetch(`${recoveredBase}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  assert.equal(retry.status, 200);
  const recovered = await retry.json() as { created: boolean; thread: Thread; message?: Message };
  assert.equal(recovered.created, false);
  assert.equal(recovered.thread.id, orphan.thread.id);
  assert.ok(recovered.message?.id);
  assert.equal(recovered.message?.clientMessageId, `thread-create:${requestBody.clientRequestId}`);
  assert.deepEqual(
    recoveredStore.listMessages(orphan.thread.id).filter((message) => message.role === "user").map((message) => message.blocks),
    [[{ type: "text", text: requestBody.prompt }]],
  );

  const replay = await fetch(`${recoveredBase}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  assert.equal(replay.status, 200);
  const replayed = await replay.json() as { message?: Message };
  assert.equal(replayed.message?.id, recovered.message?.id);
  assert.equal(
    recoveredStore.listMessages(orphan.thread.id).filter((message) => message.role === "user").length,
    1,
    "the stable message key must prevent a second provider turn",
  );
  for (let attempt = 0; attempt < 100 && recoveredPrompts.length === 0; attempt++) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  assert.deepEqual(recoveredPrompts, [requestBody.prompt]);
});

test("concurrent idempotent isolated thread creation leaves one thread, worktree, and branch", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-thread-isolate-idempotency-"));
  const repository = resolve(directory, "repository");
  const dataDir = resolve(directory, "data");
  await mkdir(repository, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await initRepository(repository);

  let releaseModelDiscovery!: () => void;
  const modelDiscoveryRendezvous = new Promise<void>((resolveRendezvous) => {
    releaseModelDiscovery = resolveRendezvous;
  });
  let modelDiscoveryCalls = 0;
  const provider: Provider = {
    ...fakeProvider,
    async listModels() {
      modelDiscoveryCalls++;
      if (modelDiscoveryCalls === 2) releaseModelDiscovery();
      await modelDiscoveryRendezvous;
      return fakeProvider.listModels();
    },
  };
  const store = new Store(resolve(dataDir, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir,
    store,
    providers: new Map([["fake", provider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", { path: repository });
  const requestBody = JSON.stringify({
    projectId: created.project.id,
    providerId: "fake",
    isolate: true,
    title: "Exactly once",
    clientRequestId: "thread-isolated-concurrent",
  });

  const [leftResponse, rightResponse] = await Promise.all([
    fetch(`${base}/api/threads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: requestBody,
    }),
    fetch(`${base}/api/threads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: requestBody,
    }),
  ]);
  assert.equal(modelDiscoveryCalls, 2, "both requests must pass the optimistic replay check before setup");
  assert.deepEqual([leftResponse.status, rightResponse.status].sort(), [200, 201]);
  const [left, right] = await Promise.all([
    leftResponse.json() as Promise<{ created: boolean; thread: Thread; environment: Environment }>,
    rightResponse.json() as Promise<{ created: boolean; thread: Thread; environment: Environment }>,
  ]);
  assert.deepEqual([left.created, right.created].sort(), [false, true]);
  assert.equal(left.thread.id, right.thread.id);
  assert.equal(left.environment.id, right.environment.id);
  assert.equal(store.getCreatedThread(created.project.id, "thread-isolated-concurrent")?.id, left.thread.id);
  assert.deepEqual(store.listThreads(created.project.id).map((thread) => thread.id), [left.thread.id]);

  const environments = store.listEnvironments(created.project.id);
  const persistedWorktrees = environments.filter((environment) => environment.kind === "worktree");
  assert.equal(environments.filter((environment) => environment.kind === "checkout").length, 1);
  assert.deepEqual(persistedWorktrees.map((environment) => environment.id), [left.environment.id]);
  const { stdout: worktreeList } = await execFileAsync(
    "git",
    ["worktree", "list", "--porcelain"],
    { cwd: repository },
  );
  assert.equal(
    worktreeList.split("\n").filter((line) => line.startsWith("worktree ")).length,
    2,
    "Git must contain only the checkout and winning isolated worktree",
  );
  const { stdout: branchList } = await execFileAsync(
    "git",
    ["for-each-ref", "--format=%(refname:short)", "refs/heads/ff/"],
    { cwd: repository },
  );
  assert.deepEqual(
    branchList.trim().split("\n").filter(Boolean),
    [left.environment.branch],
    "the losing retry must leave no disposable ff branch",
  );
});

test("worktree environment retry resumes the persisted plan across pre-Git and post-materialization faults", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-worktree-intent-faults-"));
  const repository = resolve(directory, "repository");
  const dataDir = resolve(directory, "data");
  const database = resolve(dataDir, "test.db");
  await mkdir(repository, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await initRepository(repository);

  const store = new Store(database);
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  let recoveredServer: FfServer | undefined;
  t.after(async () => {
    if (recoveredServer) await recoveredServer.close();
    else if (server.http.listening) await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", { path: repository });

  const createIntent = store.createOrGetWorktreeCreationIntent.bind(store);
  let failAfterIntentCommit = true;
  store.createOrGetWorktreeCreationIntent = (...args: Parameters<Store["createOrGetWorktreeCreationIntent"]>) => {
    const result = createIntent(...args);
    if (failAfterIntentCommit && result.created) {
      failAfterIntentCommit = false;
      throw new Error("fault after intent commit");
    }
    return result;
  };
  const preGitBody = {
    projectId: created.project.id,
    kind: "worktree",
    branch: "ff/resume-before-git",
    clientRequestId: "resume-before-git",
  };
  const preGitFailure = await fetch(`${base}/api/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(preGitBody),
  });
  assert.equal(preGitFailure.status, 500);
  const persistedPlan = store.getWorktreeCreationIntent("environment", created.project.id, preGitBody.clientRequestId);
  assert.equal(persistedPlan?.state, "planned");
  assert.equal(store.getEnvironment(persistedPlan!.environment.id), undefined);
  store.createOrGetWorktreeCreationIntent = createIntent;

  const preGitRetry = await fetch(`${base}/api/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(preGitBody),
  });
  assert.equal(preGitRetry.status, 201);
  const resumed = await preGitRetry.json() as Environment;
  assert.equal(resumed.id, persistedPlan?.environment.id, "retry must reuse the precommitted environment identity");
  assert.equal(store.getWorktreeCreationIntent("environment", created.project.id, preGitBody.clientRequestId)?.state, "claimed");

  const finalizeIntent = store.finalizeEnvironmentWorktreeIntent.bind(store);
  let failBeforeFinalization = true;
  store.finalizeEnvironmentWorktreeIntent = (...args: Parameters<Store["finalizeEnvironmentWorktreeIntent"]>) => {
    if (failBeforeFinalization) {
      failBeforeFinalization = false;
      throw new Error("fault before finalization");
    }
    return finalizeIntent(...args);
  };
  const postMaterializationBody = {
    projectId: created.project.id,
    kind: "worktree",
    branch: "ff/resume-after-git",
    clientRequestId: "resume-after-git",
  };
  const postMaterializationFailure = await fetch(`${base}/api/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(postMaterializationBody),
  });
  assert.equal(postMaterializationFailure.status, 500);
  const ready = store.getWorktreeCreationIntent(
    "environment",
    created.project.id,
    postMaterializationBody.clientRequestId,
  );
  assert.equal(ready?.state, "environment_ready");
  assert.ok(store.getEnvironment(ready!.environment.id));
  const deleteUnclaimed = await fetch(`${base}/api/environments/${ready!.environment.id}`, { method: "DELETE" });
  assert.equal(deleteUnclaimed.status, 409);
  assert.equal(
    (await deleteUnclaimed.json() as { code?: string }).code,
    "worktree_creation_in_progress",
  );
  assert.ok(store.getEnvironment(ready!.environment.id), "DELETE must not race the atomic intent owner claim");

  store.finalizeEnvironmentWorktreeIntent = finalizeIntent;
  await server.close();
  const recoveredStore = new Store(database);
  recoveredServer = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir,
    store: recoveredStore,
    providers: new Map([["fake", fakeProvider]]),
  });
  const recoveredAddress = await recoveredServer.listen();
  const recoveredBase = `http://${recoveredAddress.host}:${recoveredAddress.port}`;
  assert.equal(
    recoveredStore.getWorktreeCreationIntent("environment", created.project.id, postMaterializationBody.clientRequestId)?.state,
    "claimed",
    "startup must finalize an exact materialized public-environment intent before listening",
  );
  const recoveredReplay = await fetch(`${recoveredBase}/api/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(postMaterializationBody),
  });
  assert.equal(recoveredReplay.status, 200);
  assert.equal((await recoveredReplay.json() as Environment).id, ready?.environment.id);
});

test("environment creation replays exact payloads, rejects key reuse, and serializes contenders", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-environment-idempotency-"));
  const repository = resolve(directory, "repository");
  const dataDir = resolve(directory, "data");
  await mkdir(repository, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await initRepository(repository);
  const store = new Store(resolve(dataDir, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", { path: repository });

  const emptyRequestId = await fetch(`${base}/api/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: created.project.id, kind: "worktree", clientRequestId: "  " }),
  });
  assert.equal(emptyRequestId.status, 400);
  assert.equal((await emptyRequestId.json() as { code?: string }).code, "invalid_request");
  const oversizedRequestId = await fetch(`${base}/api/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      kind: "worktree",
      clientRequestId: "x".repeat(API_LIMITS.idempotencyKeyChars + 1),
    }),
  });
  assert.equal(oversizedRequestId.status, 400);
  assert.equal((await oversizedRequestId.json() as { code?: string }).code, "invalid_request");

  const firstResponse = await fetch(`${base}/api/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      kind: "worktree",
      clientRequestId: "environment-lost-response",
    }),
  });
  assert.equal(firstResponse.status, 201);
  await firstResponse.body?.cancel(); // Simulate a caller losing the response body after the daemon committed.
  const first = store.getCreatedEnvironment(created.project.id, "environment-lost-response");
  assert.ok(first);

  const replayResponse = await fetch(`${base}/api/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      kind: "worktree",
      clientRequestId: "environment-lost-response",
    }),
  });
  assert.equal(replayResponse.status, 200);
  const replay = await replayResponse.json() as Environment;
  assert.equal(replay.id, first.id);
  assert.equal(replay.branch, first.branch);
  assert.equal(store.getCreatedEnvironment(created.project.id, "environment-lost-response")?.id, first.id);

  const mismatchedReplay = await fetch(`${base}/api/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: created.project.id,
      kind: "worktree",
      branch: "ff/must-not-be-created",
      clientRequestId: "environment-lost-response",
    }),
  });
  assert.equal(mismatchedReplay.status, 409);
  assert.equal((await mismatchedReplay.json() as { code?: string }).code, "idempotency_key_reused");
  assert.equal(store.listEnvironments(created.project.id).filter((environment) => environment.kind === "worktree").length, 1);

  const concurrentRequest = JSON.stringify({
    projectId: created.project.id,
    kind: "worktree",
    branch: "ff/concurrent-idempotent",
    clientRequestId: "environment-concurrent",
  });
  const [leftResponse, rightResponse] = await Promise.all([
    fetch(`${base}/api/environments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: concurrentRequest,
    }),
    fetch(`${base}/api/environments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: concurrentRequest,
    }),
  ]);
  assert.deepEqual([leftResponse.status, rightResponse.status].sort(), [200, 201]);
  const [left, right] = await Promise.all([
    leftResponse.json() as Promise<Environment>,
    rightResponse.json() as Promise<Environment>,
  ]);
  assert.equal(left.id, right.id);
  assert.equal(store.getCreatedEnvironment(created.project.id, "environment-concurrent")?.id, left.id);

  const persistedWorktrees = store.listEnvironments(created.project.id)
    .filter((environment) => environment.kind === "worktree");
  assert.equal(persistedWorktrees.length, 2, "only one environment may survive each request id");
  const { stdout: worktreeList } = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: repository });
  assert.equal(
    worktreeList.split("\n").filter((line) => line.startsWith("worktree ")).length,
    3,
    "Git must contain the checkout and exactly two claimed worktrees",
  );
  const { stdout: branchList } = await execFileAsync(
    "git",
    ["for-each-ref", "--format=%(refname:short)", "refs/heads/ff/"],
    { cwd: repository },
  );
  assert.deepEqual(
    branchList.trim().split("\n").filter(Boolean).sort(),
    persistedWorktrees.map((environment) => environment.branch!).sort(),
    "the concurrent loser must leave neither a worktree nor a branch",
  );
});

test("thread creation rejects empty idempotency keys before creating a thread or worktree", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-thread-empty-request-id-"));
  const repository = resolve(directory, "repository");
  const dataDir = resolve(directory, "data");
  await mkdir(repository, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await initRepository(repository);
  const store = new Store(resolve(dataDir, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", { path: repository });

  for (const clientRequestId of ["", "  \t\n"]) {
    const response = await fetch(`${base}/api/threads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId: created.project.id,
        providerId: "fake",
        isolate: true,
        clientRequestId,
      }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { code?: string }).code, "invalid_request");
  }

  assert.deepEqual(store.listThreads(created.project.id), []);
  assert.equal(
    store.listEnvironments(created.project.id).filter((environment) => environment.kind === "worktree").length,
    0,
  );
  const { stdout: worktreeList } = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: repository });
  assert.equal(worktreeList.split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
  const { stdout: branchList } = await execFileAsync(
    "git",
    ["for-each-ref", "--format=%(refname:short)", "refs/heads/ff/"],
    { cwd: repository },
  );
  assert.equal(branchList.trim(), "");
});

test("project deletion preserves an accepted queue while a thread mutation awaits provider I/O", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-project-thread-mutation-"));
  const store = new Store(resolve(directory, "test.db"));
  let releaseOwner!: () => void;
  const ownerReleased = new Promise<void>((resolvePromise) => { releaseOwner = resolvePromise; });
  let markOwnerStarted!: () => void;
  const ownerStarted = new Promise<void>((resolvePromise) => { markOwnerStarted = resolvePromise; });
  let releaseDiscovery!: () => void;
  const discoveryReleased = new Promise<void>((resolvePromise) => { releaseDiscovery = resolvePromise; });
  let markDiscoveryStarted!: () => void;
  const discoveryStarted = new Promise<void>((resolvePromise) => { markDiscoveryStarted = resolvePromise; });
  const holdingProvider: Provider = {
    ...fakeProvider,
    descriptor: { ...fakeProvider.descriptor, id: "holding", name: "Holding provider" },
    async createSession() {
      return {
        sessionId: undefined,
        async prompt(input) {
          if (input.text === "hold checkout") {
            markOwnerStarted();
            await ownerReleased;
          }
          return { stopReason: "end_turn", blocks: [{ type: "text", text: input.text }] };
        },
        respondPermission() {},
        async cancel() { releaseOwner(); },
        async dispose() {},
      };
    },
  };
  const slowProvider: Provider = {
    ...fakeProvider,
    descriptor: { ...fakeProvider.descriptor, id: "slow", name: "Slow provider" },
    async listModels() {
      markDiscoveryStarted();
      await discoveryReleased;
      return [{ id: "slow-1", name: "Slow 1", isDefault: true }];
    },
  };
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "holding" },
    dataDir: directory,
    store,
    providers: new Map([["holding", holdingProvider], ["slow", slowProvider]]),
  });
  t.after(async () => {
    releaseDiscovery();
    releaseOwner();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", { path: directory });
  const target = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: created.project.id,
    providerId: "holding",
    title: "Queued target",
  });
  const owner = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: created.project.id,
    providerId: "holding",
    title: "Checkout owner",
    prompt: "hold checkout",
  });
  await ownerStarted;
  assert.equal(server.runs.isRunning(owner.thread.id), true);

  const queueResponse = await fetch(`${base}/api/threads/${target.thread.id}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "accepted before deletion", clientMessageId: "preserve-queue" }),
  });
  assert.equal(queueResponse.status, 201);
  const queued = await queueResponse.json() as QueuedTurn;
  assert.equal(server.runs.listQueue(target.thread.id).some((item) => item.id === queued.id), true);

  const mutation = fetch(`${base}/api/threads/${target.thread.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "slow", model: "slow-1" }),
  });
  await discoveryStarted;
  const deletion = await fetch(`${base}/api/projects/${created.project.id}`, { method: "DELETE" });
  assert.equal(deletion.status, 409);
  assert.equal((await deletion.json() as { code?: string }).code, "project_mutation_in_progress");
  assert.ok(store.getProject(created.project.id));
  assert.ok(store.getThread(target.thread.id));
  assert.equal(server.runs.listQueue(target.thread.id).some((item) => item.id === queued.id), true);

  releaseDiscovery();
  assert.equal((await mutation).status, 200);
  releaseOwner();
});

test("project deletion preserves a blocked worktree recovery intent without a persisted environment", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-project-blocked-intent-"));
  const repository = resolve(directory, "repository");
  const dataDir = resolve(directory, "data");
  await mkdir(repository, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await initRepository(repository);
  const { stdout: expectedHead } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repository });
  const store = new Store(resolve(dataDir, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: ProjectDetailResponse["project"] }>(base, "/api/projects", { path: repository });
  const timestamp = nowIso();
  const intent: WorktreeCreationIntent = {
    scope: "thread",
    scopeId: created.project.id,
    requestKey: "blocked-project-delete",
    clientRequestId: "blocked-project-delete",
    requestFingerprint: "b".repeat(64),
    environment: {
      id: newId.environment(),
      projectId: created.project.id,
      kind: "worktree",
      path: resolve(dataDir, "worktrees", created.project.id, "blocked"),
      branch: "ff/blocked-project-delete",
      createdAt: timestamp,
    },
    expectedHead: expectedHead.trim(),
    state: "planned",
  };
  store.createOrGetWorktreeCreationIntent(intent);
  const key = {
    scope: intent.scope,
    scopeId: intent.scopeId,
    requestKey: intent.requestKey,
    requestFingerprint: intent.requestFingerprint,
  };
  store.blockWorktreeCreationIntent(key, "preserve for operator recovery");
  assert.equal(store.getEnvironment(intent.environment.id), undefined);

  const deletion = await fetch(`${base}/api/projects/${created.project.id}`, { method: "DELETE" });
  assert.equal(deletion.status, 409);
  assert.equal((await deletion.json() as { code?: string }).code, "worktree_recovery_incomplete");
  assert.ok(store.getProject(created.project.id));
  assert.equal(
    store.getWorktreeCreationIntent(intent.scope, intent.scopeId, intent.requestKey)?.state,
    "blocked",
  );
});

test("provider discovery times out per provider and project deletion cannot race thread setup", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-provider-timeout-"));
  const store = new Store(resolve(directory, "test.db"));
  let discoveryStarted!: () => void;
  const started = new Promise<void>((resolvePromise) => { discoveryStarted = resolvePromise; });
  let discoveryCalls = 0;
  const never = new Promise<never>(() => undefined);
  const hungProvider: Provider = {
    ...fakeProvider,
    descriptor: { ...fakeProvider.descriptor, id: "hung", name: "Hung provider" },
    health: () => never,
    listModels: () => {
      discoveryCalls++;
      if (discoveryCalls >= 2) discoveryStarted();
      return never;
    },
  };
  const configuredProvider: Provider = {
    ...fakeProvider,
    descriptor: { ...fakeProvider.descriptor, id: "configured", name: "Configured provider" },
    async health() {
      return {
        ok: true,
        readiness: "configured" as const,
        credentialSource: "OpenCode Z.AI Coding Plan",
        detail: "Credential found; API access has not been probed yet",
      };
    },
  };
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", fakeProvider], ["hung", hungProvider], ["configured", configuredProvider]]),
    providerInfoTimeoutMs: 200,
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const created = await jsonRequest<{ project: { id: string }; environment: { id: string } }>(base, "/api/projects", { path: directory });

  const providerStartedAt = Date.now();
  const providersResponse = await fetch(`${base}/api/providers`);
  assert.equal(providersResponse.status, 200);
  const providers = await providersResponse.json() as Array<{
    id: string;
    health: { ok: boolean; readiness?: string; credentialSource?: string; detail?: string };
    models: unknown[];
  }>;
  assert.ok(Date.now() - providerStartedAt < 1_000, "a hung ACP probe must not hang the whole provider list");
  assert.equal(providers.find((provider) => provider.id === "fake")?.health.ok, true);
  assert.equal(providers.find((provider) => provider.id === "hung")?.health.ok, false);
  assert.match(providers.find((provider) => provider.id === "hung")?.health.detail ?? "", /timed out/);
  assert.deepEqual(providers.find((provider) => provider.id === "hung")?.models, []);
  assert.deepEqual(providers.find((provider) => provider.id === "configured")?.health, {
    ok: true,
    readiness: "configured",
    credentialSource: "OpenCode Z.AI Coding Plan",
    detail: "Credential found; API access has not been probed yet",
  }, "structured readiness and the safe credential source must survive the provider-info boundary");
  const statusResponse = await fetch(`${base}/api/status`);
  assert.equal(statusResponse.status, 200);
  const statusBody = await statusResponse.json() as { providers: typeof providers };
  assert.deepEqual(
    statusBody.providers.find((provider) => provider.id === "configured")?.health,
    providers.find((provider) => provider.id === "configured")?.health,
    "status must report the same qualified readiness instead of flattening it to online/offline",
  );

  const createRequest = fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: created.project.id, providerId: "hung", title: "Timeout" }),
  });
  await started;
  const deleteDuringCreate = await fetch(`${base}/api/projects/${created.project.id}`, { method: "DELETE" });
  assert.equal(deleteDuringCreate.status, 409);
  assert.equal((await deleteDuringCreate.json() as { code?: string }).code, "project_creation_in_progress");
  const deleteEnvironmentDuringCreate = await fetch(`${base}/api/environments/${created.environment.id}`, {
    method: "DELETE",
  });
  assert.equal(deleteEnvironmentDuringCreate.status, 409);
  assert.equal(
    (await deleteEnvironmentDuringCreate.json() as { code?: string }).code,
    "project_creation_in_progress",
  );
  assert.ok(store.getEnvironment(created.environment.id), "the project reservation must retain its environment");
  const timedOutCreate = await createRequest;
  assert.equal(timedOutCreate.status, 504);
  assert.equal((await timedOutCreate.json() as { code?: string }).code, "provider_timeout");
  assert.equal(store.listThreads(created.project.id).length, 0);

  const deleteAfterRollback = await fetch(`${base}/api/projects/${created.project.id}`, { method: "DELETE" });
  assert.equal(deleteAfterRollback.status, 204, "timeout must release the lifecycle reservation");
});

test("server rejects invalid runtime permission defaults before accepting requests", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-invalid-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(resolve(directory, "test.db"));
  assert.throws(() => new FfServer({
    config: { ...DEFAULT_CONFIG, defaultPermissionMode: "invalid" as never },
    dataDir: directory,
    store,
    providers: new Map([["fake", fakeProvider]]),
  }), /Invalid defaultPermissionMode/);
  store.close();
});

test("project creation rolls back when its primary environment cannot persist", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-project-rollback-"));
  const store = new Store(resolve(directory, "test.db"));
  const createEnvironment = store.createEnvironment.bind(store);
  store.createEnvironment = () => { throw new Error("forced environment failure"); };
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir: directory,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => {
    store.createEnvironment = createEnvironment;
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const response = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: directory }),
  });
  assert.equal(response.status, 500);
  assert.deepEqual(store.listProjects(), []);
});

test("thread snapshots expose the authoritative revision after folded live state", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-snapshot-revision-"));
  const store = new Store(resolve(directory, "test.db"));
  let markDelta!: () => void;
  let releaseTurn!: () => void;
  const deltaEmitted = new Promise<void>((resolvePromise) => { markDelta = resolvePromise; });
  const turnReleased = new Promise<void>((resolvePromise) => { releaseTurn = resolvePromise; });
  const streamingProvider: Provider = {
    ...fakeProvider,
    descriptor: { ...fakeProvider.descriptor, id: "streaming" },
    async createSession() {
      return {
        sessionId: undefined,
        async prompt(_input, sink) {
          sink({ type: "text_delta", text: "already folded" });
          markDelta();
          await turnReleased;
          return { stopReason: "end_turn", blocks: [{ type: "text", text: "already folded" }] };
        },
        respondPermission() {},
        async cancel() {},
        async dispose() {},
      };
    },
  };
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "streaming" },
    dataDir: directory,
    store,
    providers: new Map([["streaming", streamingProvider]]),
  });
  t.after(async () => {
    releaseTurn();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const project = await jsonRequest<{ project: { id: string } }>(base, "/api/projects", { path: directory });
  const created = await jsonRequest<{ thread: Thread }>(base, "/api/threads", {
    projectId: project.project.id,
    providerId: "streaming",
    prompt: "start",
  });
  await deltaEmitted;

  const live = await jsonRequest<{
    snapshotRevision: number;
    liveBlocks?: Array<{ type: string; text?: string }>;
  }>(base, `/api/threads/${created.thread.id}`);
  assert.equal(live.snapshotRevision, server.events.snapshotRevision(created.thread.id));
  assert.deepEqual(live.liveBlocks, [{ type: "text", text: "already folded" }]);

  const liveRevision = live.snapshotRevision;
  releaseTurn();
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!server.runs.isRunning(created.thread.id)) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  const completed = await jsonRequest<{ snapshotRevision: number; messages: unknown[]; liveBlocks?: unknown[] }>(
    base,
    `/api/threads/${created.thread.id}`,
  );
  assert.ok(completed.snapshotRevision > liveRevision);
  assert.equal(completed.messages.length, 2);
  assert.equal(completed.liveBlocks, undefined);
});

test("thread creation preserves an explicit project and isolates only that project's worktree", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-thread-project-worktree-"));
  const repositoryA = resolve(directory, "repository-a");
  const repositoryB = resolve(directory, "repository-b");
  const dataDir = resolve(directory, "data");
  await Promise.all([mkdir(repositoryA), mkdir(repositoryB), mkdir(dataDir)]);
  await Promise.all([initRepository(repositoryA), initRepository(repositoryB)]);
  const managedDataDir = await realpath(dataDir);

  const store = new Store(resolve(dataDir, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake" },
    dataDir,
    store,
    providers: new Map([["fake", fakeProvider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const [projectA, projectB] = await Promise.all([
    jsonRequest<{ project: Project; environment: Environment }>(base, "/api/projects", { path: repositoryA }),
    jsonRequest<{ project: Project; environment: Environment }>(base, "/api/projects", { path: repositoryB }),
  ]);

  const normal = await jsonRequest<{ thread: Thread; environment: Environment }>(base, "/api/threads", {
    projectId: projectB.project.id,
    providerId: "fake",
    title: "Shared B",
  });
  assert.equal(normal.thread.projectId, projectB.project.id);
  assert.equal(normal.thread.environmentId, projectB.environment.id);
  assert.equal(normal.environment.id, projectB.environment.id);
  assert.equal(normal.environment.kind, "checkout");

  const isolated = await jsonRequest<{ thread: Thread; environment: Environment }>(base, "/api/threads", {
    projectId: projectA.project.id,
    providerId: "fake",
    isolate: true,
    title: "Isolated A",
  });
  assert.equal(isolated.thread.projectId, projectA.project.id);
  assert.equal(isolated.environment.projectId, projectA.project.id);
  assert.equal(isolated.environment.kind, "worktree");
  assert.equal(isolated.thread.environmentId, isolated.environment.id);
  assert.notEqual(isolated.environment.id, projectA.environment.id);
  assert.equal(
    isolated.environment.path,
    resolve(managedDataDir, "worktrees", projectA.project.id, isolated.environment.id),
  );
  assert.equal(store.listEnvironments(projectA.project.id).filter((environment) => environment.kind === "worktree").length, 1);
  assert.equal(store.listEnvironments(projectB.project.id).filter((environment) => environment.kind === "worktree").length, 0);

  const blankEnvironment = await fetch(`${base}/api/threads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: projectA.project.id,
      providerId: "fake",
      environmentId: "  ",
      title: "Must not fall back",
    }),
  });
  assert.equal(blankEnvironment.status, 400);
  assert.equal(store.listThreads(projectA.project.id).length, 1);
  assert.equal(store.listEnvironments(projectA.project.id).filter((environment) => environment.kind === "worktree").length, 1);
});

test("ordinary chats create no-project threads in distinct private directories and replay safely", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-server-projectless-"));
  const dataDir = resolve(directory, "data");
  await mkdir(dataDir);
  const createdSessions: import("@ff/shared").CreateSessionOptions[] = [];
  const observingProvider: Provider = {
    ...fakeProvider,
    async createSession(options) {
      createdSessions.push(options);
      return fakeProvider.createSession(options);
    },
  };
  const store = new Store(resolve(dataDir, "test.db"));
  const server = new FfServer({
    config: { ...DEFAULT_CONFIG, host: "127.0.0.1", port: 0, defaultProviderId: "fake", defaultPermissionMode: "auto" },
    dataDir,
    store,
    providers: new Map([["fake", observingProvider]]),
  });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = await server.listen();
  const base = `http://${address.host}:${address.port}`;
  const request = { providerId: "fake", title: "Без папки", clientRequestId: "ordinary-chat-1", prompt: "привет" };
  const firstResponse = await fetch(`${base}/api/threads`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
  });
  assert.equal(firstResponse.status, 201);
  const first = await firstResponse.json() as { thread: Thread; environment: Environment; created: boolean };
  assert.equal(first.thread.projectId, "proj_projectless");
  assert.equal(first.thread.permissionMode, "read_only");
  assert.match(first.environment.path, /data\/projectless-chats\/env_projectless_/u);
  assert.equal(first.environment.path.startsWith(dataDir), true);

  const retryResponse = await fetch(`${base}/api/threads`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
  });
  assert.equal(retryResponse.status, 200);
  const retry = await retryResponse.json() as { thread: Thread; environment: Environment; created: boolean };
  assert.equal(retry.created, false);
  assert.equal(retry.thread.id, first.thread.id);
  assert.equal(retry.environment.id, first.environment.id);

  const second = await jsonRequest<{ thread: Thread; environment: Environment }>(base, "/api/threads", {
    providerId: "fake", title: "Другой обычный чат",
  });
  assert.notEqual(second.environment.id, first.environment.id);
  assert.notEqual(second.environment.path, first.environment.path);
  for (let attempt = 0; attempt < 20 && createdSessions.length === 0; attempt += 1) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  assert.equal(createdSessions[0]?.workspaceAccess, "none");
  assert.equal(createdSessions[0]?.permissionMode, "read_only");
  assert.equal(createdSessions[0]?.cwd, first.environment.path);

  const forbidden = await fetch(`${base}/api/threads`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "fake", isolate: true, title: "bad" }),
  });
  assert.equal(forbidden.status, 400);
  assert.equal((await forbidden.json() as { code?: string }).code, "projectless_workspace_forbidden");
});
