import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  AgentEvent,
  ChildAgentHost,
  ChildAgentInfo,
  ChildAgentSpawnRequest,
  CreateSessionOptions,
  PermissionRequest,
} from "@ff/shared";
import {
  API_LIMITS,
  observeProcessInventory,
  posixProcessGroupPolicy,
  windowsEscalatedTreeCleanupVerified,
  windowsTreeSignalPolicy,
} from "@ff/shared";
import { createGlmProvider, GlmProvider } from "./index.js";
import type { FetchLike } from "./api.js";
import { resolveGlmCredential } from "./provider.js";
import { setFileToolSecurityHookForTests } from "./secure-files.js";
import { executeTool, setReadToolSecurityHookForTests, ShellProcessOwnershipError } from "./tools.js";

test("GLM process cleanup policy fails closed for Windows fallback and a POSIX exit race", async () => {
  assert.deepEqual(windowsTreeSignalPolicy("taskkill_succeeded"), {
    treeVerified: true,
    signalRootFallback: false,
  });
  assert.deepEqual(windowsTreeSignalPolicy("taskkill_failed"), {
    treeVerified: false,
    signalRootFallback: true,
  });
  assert.deepEqual(windowsTreeSignalPolicy("root_unavailable"), {
    treeVerified: false,
    signalRootFallback: false,
  });
  assert.deepEqual(windowsTreeSignalPolicy("normal_exit"), {
    treeVerified: true,
    signalRootFallback: false,
  });
  assert.equal(windowsEscalatedTreeCleanupVerified(true, true), true);
  assert.equal(
    windowsEscalatedTreeCleanupVerified(false, true),
    true,
    "a successful hard taskkill /T /F can recover a failed soft attempt",
  );
  assert.equal(windowsEscalatedTreeCleanupVerified(true, false), false);
  assert.equal(windowsEscalatedTreeCleanupVerified(false, false), false);

  let rootExited = false;
  const observation = await observeProcessInventory(
    () => rootExited,
    async () => {
      await Promise.resolve();
      rootExited = true;
      return [4312, 4313];
    },
  );
  assert.deepEqual(
    posixProcessGroupPolicy(
      4312,
      observation.inventory,
      [],
      observation.rootExitedBeforeInventory,
      observation.rootExitedAfterInventory,
    ),
    { signalGroup: false, treeVerified: false },
    "a PGID observed across the root-exit inventory window may have been recycled",
  );
  assert.deepEqual(
    posixProcessGroupPolicy(4312, [4312, 4313], [], false, false),
    { signalGroup: true, treeVerified: true },
  );
  assert.deepEqual(
    posixProcessGroupPolicy(4312, [4313], [], true, true),
    { signalGroup: false, treeVerified: false },
    "a leaderless group is still ambiguous after the launcher exits",
  );
  assert.deepEqual(
    posixProcessGroupPolicy(4312, [4313], [4313], true, true),
    { signalGroup: false, treeVerified: true },
    "post-root group members remain safe only through individual token attribution",
  );
  assert.deepEqual(
    posixProcessGroupPolicy(4312, [], [], false, true),
    { signalGroup: false, treeVerified: true },
  );
});

interface CapturedRequest {
  url: string;
  init?: RequestInit;
  body: Record<string, unknown>;
}

test("exposes a stable native provider descriptor and configured models", async () => {
  const provider = createGlmProvider({ apiKey: "test-key", defaultModel: "glm-custom", models: ["glm-extra"] });
  assert.equal(provider.descriptor.id, "glm");
  assert.equal(provider.descriptor.kind, "native");
  assert.deepEqual(provider.descriptor.capabilities, {
    resume: false,
    thinking: true,
    permissions: true,
    usage: true,
  });
  assert.deepEqual(await provider.health(), {
    ok: true,
    readiness: "configured",
    credentialSource: "provider configuration",
    detail: "Credential found from provider configuration; API access has not been probed yet",
  });
  const models = await provider.listModels();
  assert.equal(models[0]?.id, "glm-custom");
  assert.equal(models[0]?.isDefault, true);
  assert.deepEqual(models[0]?.reasoningEfforts, ["default", "none", "high"]);
  assert.ok(models.some((model) => model.id === "glm-5.2"));
  assert.ok(models.some((model) => model.id === "glm-extra"));
});

test("discovers the OpenCode Coding Plan credential before the Claude fallback", async (t) => {
  const homeDir = await tempWorkspace(t);
  await writeJson(path.join(homeDir, ".local", "share", "opencode", "auth.json"), {
    zai: { type: "api", key: "unrelated-zai-secret" },
    "zai-coding-plan": { type: "api", key: "opencode-plan-secret" },
  });
  await writeJson(path.join(homeDir, ".claude", "settings.json"), {
    env: {
      ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
      ANTHROPIC_AUTH_TOKEN: "claude-fallback-secret",
    },
  });

  const credential = resolveGlmCredential(undefined, {}, homeDir);

  assert.equal(credential.apiKey, "opencode-plan-secret");
  assert.match(credential.source ?? "", /OpenCode/u);
  assert.doesNotMatch(credential.source ?? "", /opencode-plan-secret|claude-fallback-secret/u);
});

test("credential precedence is configuration, FF, ZAI, ZHIPU, OpenCode, then Claude", async (t) => {
  const homeDir = await tempWorkspace(t);
  await writeJson(path.join(homeDir, ".local", "share", "opencode", "auth.json"), {
    "zai-coding-plan": { type: "api", key: "opencode-secret" },
  });
  await writeJson(path.join(homeDir, ".claude", "settings.json"), {
    env: {
      ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
      ANTHROPIC_AUTH_TOKEN: "claude-secret",
    },
  });

  const cases: Array<{
    name: string;
    configured?: string;
    env: NodeJS.ProcessEnv;
    expectedKey: string;
    expectedSource: RegExp;
  }> = [
    {
      name: "provider configuration",
      configured: "configured-secret",
      env: { FF_GLM_API_KEY: "ff-secret", ZAI_API_KEY: "zai-secret", ZHIPU_API_KEY: "zhipu-secret" },
      expectedKey: "configured-secret",
      expectedSource: /configuration/u,
    },
    {
      name: "FF_GLM_API_KEY",
      env: { FF_GLM_API_KEY: "ff-secret", ZAI_API_KEY: "zai-secret", ZHIPU_API_KEY: "zhipu-secret" },
      expectedKey: "ff-secret",
      expectedSource: /FF_GLM_API_KEY/u,
    },
    {
      name: "ZAI_API_KEY",
      env: { ZAI_API_KEY: "zai-secret", ZHIPU_API_KEY: "zhipu-secret" },
      expectedKey: "zai-secret",
      expectedSource: /ZAI_API_KEY/u,
    },
    {
      name: "ZHIPU_API_KEY",
      env: { ZHIPU_API_KEY: "zhipu-secret" },
      expectedKey: "zhipu-secret",
      expectedSource: /ZHIPU_API_KEY/u,
    },
    {
      name: "OpenCode Coding Plan",
      env: {},
      expectedKey: "opencode-secret",
      expectedSource: /OpenCode/u,
    },
  ];

  for (const testCase of cases) {
    const credential = resolveGlmCredential(testCase.configured, testCase.env, homeDir);
    assert.equal(credential.apiKey, testCase.expectedKey, testCase.name);
    assert.match(credential.source ?? "", testCase.expectedSource, testCase.name);
    assert.doesNotMatch(credential.source ?? "", /-secret/u, testCase.name);
  }

  const claudeHome = await tempWorkspace(t);
  await writeJson(path.join(claudeHome, ".claude", "settings.json"), {
    env: {
      ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
      ANTHROPIC_AUTH_TOKEN: "claude-secret",
    },
  });
  const claudeCredential = resolveGlmCredential(undefined, {}, claudeHome);
  assert.equal(claudeCredential.apiKey, "claude-secret");
  assert.match(claudeCredential.source ?? "", /Claude/u);
});

test("health exposes the exact safe environment credential source without probing upstream", async () => {
  let fetchCalls = 0;
  const fetch: FetchLike = async () => {
    fetchCalls += 1;
    throw new Error("health must not call the inference API");
  };
  const cases = [
    ["FF_GLM_API_KEY", { FF_GLM_API_KEY: "ff-health-secret" }],
    ["ZAI_API_KEY", { ZAI_API_KEY: "zai-health-secret" }],
    ["ZHIPU_API_KEY", { ZHIPU_API_KEY: "zhipu-health-secret" }],
  ] as const;

  for (const [source, credentialEnvironment] of cases) {
    const health = await new GlmProvider({
      credentialEnvironment,
      credentialHomeDirectory: "/definitely-not-a-real-home",
      fetch,
    }).health();
    assert.equal(health.ok, true);
    assert.equal(health.readiness, "configured");
    assert.equal(health.credentialSource, source);
    assert.match(health.detail, /API access has not been probed yet/u);
    assert.doesNotMatch(JSON.stringify(health), /health-secret/u);
  }
  assert.equal(fetchCalls, 0);
});

test("malformed, oversized, and non-string OpenCode credentials are ignored", async (t) => {
  const fixtures: Array<{ name: string; contents: string }> = [
    {
      name: "malformed JSON",
      contents: '{"zai-coding-plan":{"type":"api","key":"malformed-secret"}',
    },
    {
      name: "oversized file",
      contents: JSON.stringify({
        "zai-coding-plan": { type: "api", key: "oversized-secret" },
        padding: "x".repeat(1_000_000),
      }),
    },
    {
      name: "non-string key",
      contents: JSON.stringify({
        "zai-coding-plan": { type: "api", key: { value: "nested-secret" } },
      }),
    },
  ];

  for (const fixture of fixtures) {
    await t.test(fixture.name, async (subtest) => {
      const homeDir = await tempWorkspace(subtest);
      const authPath = path.join(homeDir, ".local", "share", "opencode", "auth.json");
      await mkdir(path.dirname(authPath), { recursive: true });
      await writeFile(authPath, fixture.contents, "utf8");
      await writeJson(path.join(homeDir, ".claude", "settings.json"), {
        env: {
          ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
          ANTHROPIC_AUTH_TOKEN: "safe-claude-fallback",
        },
      });

      const credential = resolveGlmCredential(undefined, {}, homeDir);
      assert.equal(credential.apiKey, "safe-claude-fallback");
      assert.match(credential.source ?? "", /Claude/u);
      assert.doesNotMatch(JSON.stringify(credential.source), /malformed-secret|oversized-secret|nested-secret/u);
    });
  }
});

test("discovered credentials are used without appearing in health or API errors", async (t) => {
  const homeDir = await tempWorkspace(t);
  const cwd = await tempWorkspace(t);
  const apiKey = "never-log-this-plan-secret";
  await writeJson(path.join(homeDir, ".local", "share", "opencode", "auth.json"), {
    "zai-coding-plan": { type: "api", key: apiKey },
  });
  const { fetch, requests } = mockFetch([
    new Response(JSON.stringify({ error: { message: `Authentication Failed for Bearer ${apiKey}; credential=${apiKey}` } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    }),
  ]);
  const provider = new GlmProvider({ credentialEnvironment: {}, credentialHomeDirectory: homeDir, fetch });

  const health = await provider.health();
  assert.equal(health.ok, true);
  assert.equal(health.readiness, "configured");
  assert.equal(health.credentialSource, "OpenCode Z.AI Coding Plan");
  assert.match(health.detail ?? "", /OpenCode/u);
  assert.doesNotMatch(JSON.stringify(health), new RegExp(apiKey, "u"));
  assert.equal(requests.length, 0, "health must not turn status polling into an upstream API probe");

  const events: AgentEvent[] = [];
  const session = await provider.createSession(sessionOptions(cwd));
  const result = await session.prompt({ text: "Hello" }, (event) => events.push(event), new AbortController().signal);
  assert.ok(
    new Headers(requests[0]?.init?.headers).get("authorization") === `Bearer ${apiKey}`,
    "the provider should use the isolated synthetic credential",
  );
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /HTTP 401: Authentication Failed for Bearer \[REDACTED\]; credential=\[REDACTED\]/u);
  assert.doesNotMatch(JSON.stringify({ health, result, events }), new RegExp(apiKey, "u"));
});

test("ambient CLI credentials are never forwarded to custom endpoints", async (t) => {
  const homeDir = await tempWorkspace(t);
  const cwd = await tempWorkspace(t);
  await writeJson(path.join(homeDir, ".local", "share", "opencode", "auth.json"), {
    "zai-coding-plan": { type: "api", key: "ambient-plan-secret" },
  });
  await writeJson(path.join(homeDir, ".claude", "settings.json"), {
    env: {
      ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
      ANTHROPIC_AUTH_TOKEN: "ambient-claude-secret",
    },
  });
  let fetchCalls = 0;
  const fetch: FetchLike = async () => {
    fetchCalls += 1;
    throw new Error("the custom endpoint must not receive a request");
  };
  const provider = new GlmProvider({
    baseUrl: "https://proxy.example.test/v1",
    credentialEnvironment: {},
    credentialHomeDirectory: homeDir,
    fetch,
  });

  const health = await provider.health();
  assert.equal(health.ok, false);
  assert.equal(health.readiness, "unavailable");
  assert.equal(health.credentialSource, undefined);
  assert.match(health.detail ?? "", /custom endpoints require an explicit/u);
  assert.doesNotMatch(JSON.stringify(health), /ambient-plan-secret/u);

  const session = await provider.createSession(sessionOptions(cwd));
  const result = await session.prompt({ text: "Hello" }, () => {}, new AbortController().signal);
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /API key is not configured/u);
  assert.equal(fetchCalls, 0);

  const claudeOnlyHome = await tempWorkspace(t);
  await writeJson(path.join(claudeOnlyHome, ".claude", "settings.json"), {
    env: {
      ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
      ANTHROPIC_AUTH_TOKEN: "ambient-claude-only-secret",
    },
  });
  assert.deepEqual(
    resolveGlmCredential(undefined, {}, claudeOnlyHome, "https://proxy.example.test/v1"),
    {},
  );
});

test("explicit environment credentials remain available to custom endpoints", () => {
  const credential = resolveGlmCredential(
    undefined,
    { FF_GLM_API_KEY: "explicit-custom-secret" },
    "/unused",
    "http://127.0.0.1:9876/v1",
  );

  assert.equal(credential.apiKey, "explicit-custom-secret");
  assert.equal(credential.source, "FF_GLM_API_KEY");
});

test("ambient CLI credentials require the exact trusted Z.AI HTTPS origin", async (t) => {
  const homeDir = await tempWorkspace(t);
  await writeJson(path.join(homeDir, ".local", "share", "opencode", "auth.json"), {
    "zai-coding-plan": { type: "api", key: "trusted-origin-secret" },
  });

  assert.equal(
    resolveGlmCredential(undefined, {}, homeDir, "https://api.z.ai:443/api/coding/paas/v4").apiKey,
    "trusted-origin-secret",
  );
  for (const untrusted of [
    "http://api.z.ai/api/coding/paas/v4",
    "https://api.z.ai:444/api/coding/paas/v4",
    "https://api.z.ai.example.test/api/coding/paas/v4",
    "https://user@api.z.ai/api/coding/paas/v4",
  ]) {
    assert.deepEqual(resolveGlmCredential(undefined, {}, homeDir, untrusted), {}, untrusted);
  }
});

test("XDG_DATA_HOME accepts absolute paths and ignores relative paths", async (t) => {
  const homeDir = await tempWorkspace(t);
  const xdgDir = await tempWorkspace(t);
  await writeJson(path.join(homeDir, ".local", "share", "opencode", "auth.json"), {
    "zai-coding-plan": { type: "api", key: "home-secret" },
  });
  await writeJson(path.join(xdgDir, "opencode", "auth.json"), {
    "zai-coding-plan": { type: "api", key: "absolute-xdg-secret" },
  });

  assert.equal(resolveGlmCredential(undefined, { XDG_DATA_HOME: xdgDir }, homeDir).apiKey, "absolute-xdg-secret");
  assert.equal(resolveGlmCredential(undefined, { XDG_DATA_HOME: "relative-data" }, homeDir).apiKey, "home-secret");
});

test("streams reasoning/text, uses the Coding Plan endpoint, and reports usage", async (t) => {
  const cwd = await tempWorkspace(t);
  const { fetch, requests } = mockFetch([
    sseResponse([
      { choices: [{ delta: { reasoning_content: "inspect " } }] },
      { choices: [{ delta: { reasoning_content: "first" } }] },
      { choices: [{ delta: { content: "Done" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 } } },
    ]),
  ]);
  const provider = new GlmProvider({ apiKey: "secret-test-key", fetch });
  const session = await provider.createSession(sessionOptions(cwd, "auto", "glm-5.2", "Project instructions"));
  const events: AgentEvent[] = [];
  const result = await session.prompt({ text: "Do the work" }, (event) => events.push(event), new AbortController().signal);

  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.blocks, [
    { type: "thinking", text: "inspect first" },
    { type: "text", text: "Done" },
  ]);
  assert.deepEqual(result.usage, {
    inputTokens: 12,
    outputTokens: 4,
    cacheReadTokens: 3,
    cacheWriteTokens: 0,
    costUsd: 0,
  });
  assert.deepEqual(
    events.filter((event) => event.type === "thinking_delta").map((event) => event.text),
    ["inspect ", "first"],
  );
  assert.deepEqual(events.filter((event) => event.type === "text_delta").map((event) => event.text), ["Done"]);
  assert.equal(events.at(-1)?.type, "usage");

  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, "https://api.z.ai/api/coding/paas/v4/chat/completions");
  const headers = new Headers(requests[0]?.init?.headers);
  assert.equal(headers.get("authorization"), "Bearer secret-test-key");
  assert.equal(requests[0]?.body.model, "glm-5.2");
  assert.equal(requests[0]?.body.stream, true);
  assert.equal(requests[0]?.body.tool_stream, true);
  assert.deepEqual(requests[0]?.body.thinking, { type: "enabled", clear_thinking: false });
  const messages = requests[0]?.body.messages as Array<{ role: string; content: string }>;
  assert.match(messages[0]?.content ?? "", /Project instructions/u);
  assert.equal(messages[1]?.content, "Do the work");
});

test("maps only truthful GLM reasoning controls to thinking.type", async (t) => {
  const cwd = await tempWorkspace(t);
  const disabled = mockFetch([
    sseResponse([{ choices: [{ delta: { content: "Direct" }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch: disabled.fetch }).createSession({
    ...sessionOptions(cwd),
    reasoningEffort: "none",
  });
  await session.prompt({ text: "Answer directly" }, () => {}, new AbortController().signal);
  assert.deepEqual(disabled.requests[0]?.body.thinking, { type: "disabled", clear_thinking: false });

  await assert.rejects(
    new GlmProvider({ apiKey: "key", fetch: disabled.fetch }).createSession({
      ...sessionOptions(cwd),
      reasoningEffort: "medium",
    }),
    /does not support reasoning effort medium/u,
  );
});

test("advertises real child-agent tools only to a chief session with a host", async (t) => {
  const cwd = await tempWorkspace(t);
  const host = childAgentHost();
  const chiefFetch = mockFetch([
    sseResponse([{ choices: [{ delta: { content: "Ready." }, finish_reason: "stop" }] }]),
  ]);
  const chief = await new GlmProvider({ apiKey: "key", fetch: chiefFetch.fetch }).createSession({
    ...sessionOptions(cwd),
    agentRole: "chief_of_staff",
    childAgents: host,
  });
  await chief.prompt({ text: "Plan the work" }, () => {}, new AbortController().signal);

  const chiefTools = chiefFetch.requests[0]?.body.tools as Array<{
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }>;
  const chiefToolNames = chiefTools.map((tool) => tool.function.name);
  assert.ok(chiefToolNames.includes("spawn_child_agent"));
  assert.ok(chiefToolNames.includes("list_child_agents"));
  assert.ok(chiefToolNames.includes("wait_for_child_agents"));
  const spawnDefinition = chiefTools.find((tool) => tool.function.name === "spawn_child_agent");
  assert.ok(spawnDefinition);
  assert.match(spawnDefinition.function.description, /real child-agent thread/u);
  const spawnProperties = spawnDefinition.function.parameters.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual(spawnProperties.permission_mode?.enum, ["read_only", "ask", "accept_edits", "auto"]);
  assert.equal(spawnProperties.task?.maxLength, 32_000);
  assert.equal(spawnProperties.title?.maxLength, API_LIMITS.threadTitleChars);
  assert.equal(spawnProperties.provider_id?.maxLength, 128);
  assert.match(String(spawnProperties.provider_id?.description), /acp-grok/u);
  assert.equal(spawnProperties.model?.maxLength, 256);
  assert.match(String(spawnProperties.model?.description), /omitting it/u);
  assert.match(String(spawnProperties.isolate?.description), /Defaults to false/u);
  const waitDefinition = chiefTools.find((tool) => tool.function.name === "wait_for_child_agents");
  assert.ok(waitDefinition);
  const waitProperties = waitDefinition.function.parameters.properties as Record<string, Record<string, unknown>>;
  assert.equal(waitProperties.thread_ids?.maxItems, 12);
  assert.equal((waitProperties.thread_ids?.items as Record<string, unknown>)?.maxLength, 128);
  const chiefMessages = chiefFetch.requests[0]?.body.messages as Array<{ role: string; content: string }>;
  assert.match(chiefMessages[0]?.content ?? "", /Chief of Staff/u);
  assert.match(chiefMessages[0]?.content ?? "", /spawn_child_agent/u);

  const childFetch = mockFetch([
    sseResponse([{ choices: [{ delta: { content: "Working." }, finish_reason: "stop" }] }]),
  ]);
  const child = await new GlmProvider({ apiKey: "key", fetch: childFetch.fetch }).createSession({
    ...sessionOptions(cwd),
    agentRole: "child",
    // Enforce the provider boundary even if a buggy caller supplies a host.
    childAgents: host,
  });
  await child.prompt({ text: "Do the subtask" }, () => {}, new AbortController().signal);
  const childTools = childFetch.requests[0]?.body.tools as Array<{ function: { name: string } }>;
  assert.equal(childTools.some((tool) => tool.function.name.includes("child_agent")), false);
  const childMessages = childFetch.requests[0]?.body.messages as Array<{ role: string; content: string }>;
  assert.doesNotMatch(childMessages[0]?.content ?? "", /spawn_child_agent/u);

  const chatFetch = mockFetch([
    sseResponse([{ choices: [{ delta: { content: "Chatting." }, finish_reason: "stop" }] }]),
  ]);
  const chat = await new GlmProvider({ apiKey: "key", fetch: chatFetch.fetch }).createSession({
    ...sessionOptions(cwd),
    agentRole: "chat",
    // A normal chat must not gain orchestration tools even from a bad caller.
    childAgents: host,
  });
  await chat.prompt({ text: "Help directly" }, () => {}, new AbortController().signal);
  const chatTools = chatFetch.requests[0]?.body.tools as Array<{ function: { name: string } }>;
  assert.equal(chatTools.some((tool) => tool.function.name.includes("child_agent")), false);
  const chatMessages = chatFetch.requests[0]?.body.messages as Array<{ role: string; content: string }>;
  assert.doesNotMatch(chatMessages[0]?.content ?? "", /spawn_child_agent/u);
});

test("spawn_child_agent always requires approval, calls core, and folds the child result back", async (t) => {
  const cwd = await tempWorkspace(t);
  const spawnRequests: ChildAgentSpawnRequest[] = [];
  const completedChild = childAgentInfo({
    threadId: "thr_child_done",
    title: "Audit provider",
    result: "The provider audit passed.",
  });
  const host: ChildAgentHost = {
    spawn: async (request) => {
      spawnRequests.push(request);
      return completedChild;
    },
    list: () => [],
    wait: async () => [],
  };
  const { fetch, requests } = mockFetch([
    toolCallResponse("spawn-1", "spawn_child_agent", {
      task: "Audit the provider implementation and report evidence.",
      title: "Audit provider",
      provider_id: "glm",
      model: "glm-5.3",
    }),
    sseResponse([{ choices: [{ delta: { content: "Integrated the child audit." }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession({
    ...sessionOptions(cwd, "read_only"),
    childAgents: host,
  });
  const permission = deferred<PermissionRequest>();
  const events: AgentEvent[] = [];
  const turn = session.prompt(
    { text: "Delegate the audit" },
    (event) => {
      events.push(event);
      if (event.type === "permission_request") permission.resolve(event.request);
    },
    new AbortController().signal,
  );

  const request = await permission.promise;
  assert.equal(request.toolCall.name, "spawn_child_agent");
  assert.deepEqual(request.options, ["allow_once", "deny_once"]);
  assert.equal(spawnRequests.length, 0, "core must not be called before approval");
  session.respondPermission(request.requestId, "allow_once");
  const result = await turn;

  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(spawnRequests, [{
    requestId: "spawn-1",
    task: "Audit the provider implementation and report evidence.",
    title: "Audit provider",
    providerId: "glm",
    model: "glm-5.3",
    permissionMode: "read_only",
    isolate: false,
  }]);
  const tool = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(tool && tool.type === "tool_call");
  assert.equal(tool.status, "completed");
  const displayed = JSON.parse(tool.output ?? "{}") as { child?: { thread_id?: string; result?: string } };
  assert.equal(displayed.child?.thread_id, "thr_child_done");
  assert.equal(displayed.child?.result, "The provider audit passed.");
  assert.ok(events.some((event) => event.type === "permission_resolved" && event.decision === "allow_once"));

  const continuation = requests[1]?.body.messages as Array<{ role: string; content?: string }>;
  const toolEnvelope = JSON.parse(continuation.at(-1)?.content ?? "{}") as { ok?: boolean; output?: string };
  assert.equal(toolEnvelope.ok, true);
  assert.match(toolEnvelope.output ?? "", /The provider audit passed\./u);
});

test("each spawn needs a fresh one-shot approval when its impact changes", async (t) => {
  const cwd = await tempWorkspace(t);
  const spawnRequests: ChildAgentSpawnRequest[] = [];
  const host: ChildAgentHost = {
    spawn: async (request) => {
      spawnRequests.push(request);
      return childAgentInfo({
        threadId: `thr_spawn_${spawnRequests.length}`,
        providerId: request.providerId ?? "glm",
        model: request.model ?? "default",
      });
    },
    list: () => [],
    wait: async () => [],
  };
  const { fetch } = mockFetch([
    toolCallResponse("spawn-read", "spawn_child_agent", {
      task: "Inspect the tests without changing files.",
      title: "Read-only audit",
    }),
    toolCallResponse("spawn-write", "spawn_child_agent", {
      task: "Implement the approved fix.",
      title: "Grok implementation",
      provider_id: "acp-grok",
      permission_mode: "accept_edits",
      isolate: true,
    }),
    sseResponse([{ choices: [{ delta: { content: "Both children started." }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession({
    ...sessionOptions(cwd, "accept_edits"),
    childAgents: host,
  });
  const permissions: PermissionRequest[] = [];
  const firstPermission = deferred<PermissionRequest>();
  const secondPermission = deferred<PermissionRequest>();
  const turn = session.prompt({ text: "Delegate both tasks" }, (event) => {
    if (event.type !== "permission_request") return;
    permissions.push(event.request);
    if (permissions.length === 1) firstPermission.resolve(event.request);
    if (permissions.length === 2) secondPermission.resolve(event.request);
  }, new AbortController().signal);

  const first = await firstPermission.promise;
  assert.deepEqual(first.options, ["allow_once", "deny_once"]);
  session.respondPermission(first.requestId, "allow_once");
  const second = await secondPermission.promise;
  assert.equal(spawnRequests.length, 1);
  assert.deepEqual(second.options, ["allow_once", "deny_once"]);
  assert.equal((second.toolCall.input as { provider_id?: string }).provider_id, "acp-grok");
  session.respondPermission(second.requestId, "allow_once");
  const result = await turn;

  assert.equal(result.stopReason, "end_turn");
  assert.equal(permissions.length, 2);
  assert.deepEqual(spawnRequests, [
    {
      requestId: "spawn-read",
      task: "Inspect the tests without changing files.",
      title: "Read-only audit",
      permissionMode: "read_only",
      isolate: false,
    },
    {
      requestId: "spawn-write",
      task: "Implement the approved fix.",
      title: "Grok implementation",
      providerId: "acp-grok",
      permissionMode: "accept_edits",
      isolate: true,
    },
  ]);
});

test("list_child_agents and wait_for_child_agents are read operations with bounded results", async (t) => {
  const cwd = await tempWorkspace(t);
  const runningChild = childAgentInfo({ threadId: "thr_running", status: "running", result: undefined });
  const rawSkCredential = ("sk-p" + "roj-abcdefghijklmnopqrstuvwxyz123456");
  const githubCredential = ("ghp_" + "abcdefghijklmnopqrstuvwxyz123456");
  const awsCredential = ("AKIA" + "1234567890ABCDEF");
  const googleCredential = ("AIza" + "abcdefghijklmnopqrstuvwxyz1234567890");
  const slackCredential = ("xoxb" + "-1234567890-abcdefghijk");
  const verboseChild = childAgentInfo({
    threadId: "thr_verbose",
    result: [
      '{"apiKey":"json-secret","access_token": "json-access-secret"}',
      "OPENAI_API_KEY='quoted-env-secret'",
      `Raw credentials: ${rawSkCredential} ${githubCredential} ${awsCredential} ${googleCredential} ${slackCredential}`,
      "-----BEGIN PRIVATE KEY-----\nprivate-key-material\n-----END PRIVATE KEY-----",
      "The Secret Garden is a benign title and must stay visible.",
      "x".repeat(100_000),
    ].join("\n"),
    error: 'password: "quoted-error-secret"',
  });
  const doneChild = childAgentInfo({ threadId: "thr_done", status: "idle", result: "Finished with evidence." });
  const waitedFor: Array<string[] | undefined> = [];
  const host: ChildAgentHost = {
    spawn: async () => doneChild,
    list: () => [runningChild, verboseChild],
    wait: async (threadIds) => {
      waitedFor.push(threadIds);
      return [doneChild];
    },
  };
  const { fetch, requests } = mockFetch([
    sseResponse([
      {
        choices: [{
          delta: {
            tool_calls: [
              { index: 0, id: "list-children", type: "function", function: { name: "list_child_agents", arguments: "{}" } },
              {
                index: 1,
                id: "wait-children",
                type: "function",
                function: { name: "wait_for_child_agents", arguments: JSON.stringify({ thread_ids: ["thr_done"] }) },
              },
            ],
          },
          finish_reason: "tool_calls",
        }],
      },
    ]),
    sseResponse([{ choices: [{ delta: { content: "Children checked." }, finish_reason: "stop" }] }]),
  ]);
  const events: AgentEvent[] = [];
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession({
    ...sessionOptions(cwd, "read_only"),
    childAgents: host,
  });
  const result = await session.prompt({ text: "Check children" }, (event) => events.push(event), new AbortController().signal);

  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(waitedFor, [["thr_done"]]);
  assert.equal(events.some((event) => event.type === "permission_request"), false);
  const tools = result.blocks.filter((block) => block.type === "tool_call");
  assert.equal(tools.length, 2);
  assert.ok(tools.every((tool) => tool.status === "completed"));
  assert.ok(tools.every((tool) => (tool.output?.length ?? Infinity) <= 48_000));
  assert.doesNotMatch(
    tools[0]?.output ?? "",
    /json-secret|json-access-secret|quoted-env-secret|quoted-error-secret|private-key-material|sk-proj-|ghp_|AKIA1234567890ABCDEF|AIza|xoxb-/u,
  );
  assert.match(tools[0]?.output ?? "", /\[REDACTED/u);
  assert.match(tools[0]?.output ?? "", /The Secret Garden is a benign title and must stay visible\./u);
  assert.equal((JSON.parse(tools[0]?.output ?? "{}") as { truncated?: boolean }).truncated, true);
  assert.match(tools[0]?.output ?? "", /thr_running/u);
  assert.match(tools[1]?.output ?? "", /Finished with evidence\./u);
  const continuation = requests[1]?.body.messages as Array<{ role: string; content?: string }>;
  assert.equal(continuation.filter((message) => message.role === "tool").length, 2);
});

test("child tools report queue readiness without treating an idle thread as completed", async (t) => {
  const cwd = await tempWorkspace(t);
  const queued = childAgentInfo({
    status: "idle", result: undefined, completionState: "pending", pendingQueueCount: 1, failedQueueCount: 0,
  });
  const failed = childAgentInfo({
    status: "idle", result: undefined, completionState: "failed", pendingQueueCount: 0, failedQueueCount: 1,
    error: "A queued follow-up failed to start.",
  });
  const host: ChildAgentHost = { spawn: async () => queued, list: () => [queued], wait: async () => [failed] };
  const { fetch } = mockFetch([
    toolCallResponse("pending-list", "list_child_agents", {}),
    toolCallResponse("failed-wait", "wait_for_child_agents", {}),
    sseResponse([{ choices: [{ delta: { content: "The child still needs attention." }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession({
    ...sessionOptions(cwd, "read_only"), childAgents: host,
  });
  const result = await session.prompt({ text: "Check children" }, () => {}, new AbortController().signal);
  const outputs = result.blocks.flatMap((block) => block.type === "tool_call" && block.output
    ? [JSON.parse(block.output).children[0] as Record<string, unknown>] : []);
  assert.equal(outputs.length, 2);
  assert.equal(outputs[0]?.completion_state, "pending");
  assert.equal(outputs[0]?.pending_queue_count, 1);
  assert.equal(outputs[1]?.completion_state, "failed");
  assert.equal(outputs[1]?.failed_queue_count, 1);
  assert.ok(outputs.every((output) => output.result === undefined));
});

test("cancel propagates to wait_for_child_agents", async (t) => {
  const cwd = await tempWorkspace(t);
  const waitStarted = deferred<void>();
  let childWaitSignal: AbortSignal | undefined;
  const host: ChildAgentHost = {
    spawn: async () => childAgentInfo(),
    list: () => [],
    wait: (_threadIds, signal) => new Promise<ChildAgentInfo[]>((_resolve, reject) => {
      childWaitSignal = signal;
      waitStarted.resolve();
      signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")), { once: true });
    }),
  };
  const { fetch, requests } = mockFetch([
    toolCallResponse("wait-cancel", "wait_for_child_agents", {}),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession({
    ...sessionOptions(cwd),
    childAgents: host,
  });
  const events: AgentEvent[] = [];
  const turn = session.prompt(
    { text: "Wait for the team" },
    (event) => events.push(event),
    new AbortController().signal,
  );
  await waitStarted.promise;
  await session.cancel();
  const result = await turn;

  assert.equal(result.stopReason, "cancelled");
  assert.equal(childWaitSignal?.aborted, true);
  assert.equal(requests.length, 1);
  const tool = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(tool && tool.type === "tool_call");
  assert.equal(tool.status, "failed");
  assert.equal(tool.output, "Cancelled");
  assert.ok(events.some((event) =>
    event.type === "tool_call_update"
      && event.id === "wait-cancel"
      && event.status === "failed"
      && event.output === "Cancelled"));
});

test("shell ownership loss outranks a concurrent abort at the provider boundary", async (t) => {
  const cwd = await tempWorkspace(t);
  const controller = new AbortController();
  const host: ChildAgentHost = {
    spawn: async () => childAgentInfo(),
    list: () => {
      controller.abort();
      throw new ShellProcessOwnershipError("forced cleanup race");
    },
    wait: async () => [],
  };
  const { fetch } = mockFetch([
    toolCallResponse("ownership-race", "list_child_agents", {}),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession({
    ...sessionOptions(cwd),
    childAgents: host,
  });
  const events: AgentEvent[] = [];

  const result = await session.prompt(
    { text: "Inspect process ownership" },
    (event) => events.push(event),
    controller.signal,
  );

  assert.equal(controller.signal.aborted, true);
  assert.equal(result.stopReason, "error");
  assert.equal(result.errorCode, "GLM_SHELL_PROCESS_OWNERSHIP_LOST");
  assert.match(result.errorMessage ?? "", /forced cleanup race/u);
  const tool = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(tool?.type === "tool_call");
  assert.equal(tool.status, "failed");
  assert.match(tool.output ?? "", /GLM_SHELL_PROCESS_OWNERSHIP_LOST/u);
  assert.doesNotMatch(tool.output ?? "", /^Cancelled$/u);
  assert.ok(events.some((event) => event.type === "error" && /forced cleanup race/u.test(event.message)));
});

test("cancel finalizes a spawn that is still waiting for approval", async (t) => {
  const cwd = await tempWorkspace(t);
  let spawnCalls = 0;
  const host: ChildAgentHost = {
    spawn: async () => {
      spawnCalls += 1;
      return childAgentInfo();
    },
    list: () => [],
    wait: async () => [],
  };
  const { fetch } = mockFetch([
    toolCallResponse("spawn-cancel", "spawn_child_agent", { task: "Do not start" }),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession({
    ...sessionOptions(cwd, "read_only"),
    childAgents: host,
  });
  const permissionSeen = deferred<void>();
  const events: AgentEvent[] = [];
  const turn = session.prompt({ text: "Start a child" }, (event) => {
    events.push(event);
    if (event.type === "permission_request") permissionSeen.resolve();
  }, new AbortController().signal);
  await permissionSeen.promise;
  await session.cancel();
  const result = await turn;

  assert.equal(result.stopReason, "cancelled");
  assert.equal(spawnCalls, 0);
  const tool = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(tool && tool.type === "tool_call");
  assert.equal(tool.status, "failed");
  assert.equal(tool.output, "Cancelled");
  assert.ok(events.some((event) =>
    event.type === "tool_call_update"
      && event.id === "spawn-cancel"
      && event.status === "failed"
      && event.output === "Cancelled"));
});

test("ordinary projectless sessions advertise no tools and reject supplied attachments", async (t) => {
  const cwd = await tempWorkspace(t);
  const { fetch, requests } = mockFetch([
    sseResponse([{ choices: [{ delta: { content: "Hello" }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession({
    ...sessionOptions(cwd, "read_only"),
    agentRole: "chat",
    workspaceAccess: "none",
  });
  const result = await session.prompt({ text: "Hello" }, () => {}, new AbortController().signal);
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(requests[0]?.body.tools, []);
  assert.match(String((requests[0]?.body.messages as Array<{ content?: string }>)[0]?.content), /without a project folder/u);

  const attachmentSession = await new GlmProvider({ apiKey: "key", fetch: async () => {
    throw new Error("must not call upstream for unavailable attachments");
  } }).createSession({
    ...sessionOptions(cwd, "read_only"), agentRole: "chat", workspaceAccess: "none",
  });
  const attachmentResult = await attachmentSession.prompt(
    { text: "Hello", files: ["outside.txt"] }, () => {}, new AbortController().signal,
  );
  assert.equal(attachmentResult.stopReason, "error");
  assert.match(attachmentResult.errorMessage ?? "", /Attachments are unavailable/u);
});

test("executes a fragmented read_file tool call and returns preserved reasoning/tool output", async (t) => {
  const cwd = await tempWorkspace(t);
  await writeFile(path.join(cwd, "sample.txt"), "hello\nworld\n", "utf8");
  const first = sseText([
    { choices: [{ delta: { reasoning_content: "I should read." } }] },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "call_read", type: "function", function: { name: "read_file", arguments: "{\"path\":\"sam" } },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: "ple.txt\",\"line_count\":2}" } }] },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    },
  ]);
  const fragmentedFirst = new Response(
    streamFromChunks([first.slice(0, 13), first.slice(13, 71), first.slice(71, 150), first.slice(150)]),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
  const { fetch, requests } = mockFetch([
    fragmentedFirst,
    sseResponse([
      { choices: [{ delta: { content: "The file says hello." }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } },
    ]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "ask"));
  const events: AgentEvent[] = [];
  const result = await session.prompt({ text: "Read it" }, (event) => events.push(event), new AbortController().signal);

  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.usage, { inputTokens: 30, outputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 0, costUsd: 0 });
  const toolBlock = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(toolBlock && toolBlock.type === "tool_call");
  assert.equal(toolBlock.status, "completed");
  assert.match(toolBlock.output ?? "", /hello/u);
  assert.equal(events.some((event) => event.type === "permission_request"), false);
  assert.deepEqual(
    events.filter((event) => event.type === "tool_call_update").map((event) => event.status),
    ["running", "completed"],
  );

  assert.equal(requests.length, 2);
  const secondMessages = requests[1]?.body.messages as Array<Record<string, unknown>>;
  assert.deepEqual(secondMessages.map((message) => message.role), ["system", "user", "assistant", "tool"]);
  assert.equal(secondMessages[2]?.reasoning_content, "I should read.");
  const toolResult = JSON.parse(String(secondMessages[3]?.content)) as { ok: boolean; output: string };
  assert.equal(toolResult.ok, true);
  assert.match(toolResult.output, /1 \| hello/u);
});

test("ask mode waits for permission before writing and honours allow_once", async (t) => {
  const cwd = await tempWorkspace(t);
  const { fetch } = mockFetch([
    toolCallResponse("write-1", "write_file", { path: "created.txt", content: "approved" }),
    sseResponse([{ choices: [{ delta: { content: "Created." }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "ask"));
  const permission = deferred<PermissionRequest>();
  const events: AgentEvent[] = [];
  const turn = session.prompt(
    { text: "Create a file" },
    (event) => {
      events.push(event);
      if (event.type === "permission_request") permission.resolve(event.request);
    },
    new AbortController().signal,
  );

  const request = await permission.promise;
  await assert.rejects(access(path.join(cwd, "created.txt")));
  assert.equal(request.toolCall.name, "write_file");
  assert.equal(request.threadId, "thread-1");
  session.respondPermission(request.requestId, "allow_once");
  const result = await turn;

  assert.equal(result.stopReason, "end_turn");
  assert.equal(await readFile(path.join(cwd, "created.txt"), "utf8"), "approved");
  assert.ok(events.some((event) => event.type === "permission_resolved" && event.decision === "allow_once"));
});

test("read_only denies edits without prompting or changing the workspace", async (t) => {
  const cwd = await tempWorkspace(t);
  const { fetch, requests } = mockFetch([
    toolCallResponse("write-denied", "write_file", { path: "nope.txt", content: "no" }),
    sseResponse([{ choices: [{ delta: { content: "I could not write it." }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "read_only"));
  const events: AgentEvent[] = [];
  const result = await session.prompt({ text: "Try an edit" }, (event) => events.push(event), new AbortController().signal);

  assert.equal(result.stopReason, "end_turn");
  await assert.rejects(access(path.join(cwd, "nope.txt")));
  assert.equal(events.some((event) => event.type === "permission_request"), false);
  const denied = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(denied && denied.type === "tool_call");
  assert.equal(denied.status, "denied");
  const secondMessages = requests[1]?.body.messages as Array<Record<string, unknown>>;
  const toolResult = JSON.parse(String(secondMessages.at(-1)?.content)) as { ok: boolean; output: string };
  assert.equal(toolResult.ok, false);
  assert.match(toolResult.output, /read_only/u);
});

test("accept_edits still asks before running a shell command", async (t) => {
  const cwd = await tempWorkspace(t);
  const { fetch } = mockFetch([
    toolCallResponse("shell-1", "run_shell", { command: "printf should-not-run" }),
    sseResponse([{ choices: [{ delta: { content: "Denied." }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "accept_edits"));
  const permission = deferred<PermissionRequest>();
  const turn = session.prompt(
    { text: "Run it" },
    (event) => {
      if (event.type === "permission_request") permission.resolve(event.request);
    },
    new AbortController().signal,
  );
  const request = await permission.promise;
  assert.equal(request.toolCall.name, "run_shell");
  session.respondPermission(request.requestId, "deny_once");
  const result = await turn;
  const tool = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(tool && tool.type === "tool_call");
  assert.equal(tool.status, "denied");
});

test("list, search, patch, and shell tools execute in a real multi-tool loop", async (t) => {
  if (!(await shellProcessInventoryAvailable())) {
    t.skip("the execution sandbox blocks local process inventory");
    return;
  }
  const cwd = await tempWorkspace(t);
  await writeFile(path.join(cwd, "code.txt"), "a needle value\n", "utf8");
  const { fetch, requests } = mockFetch([
    sseResponse([
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "list-1",
                  type: "function",
                  function: { name: "list_files", arguments: JSON.stringify({ path: ".", depth: 1 }) },
                },
                {
                  index: 1,
                  id: "search-1",
                  type: "function",
                  function: { name: "search_text", arguments: JSON.stringify({ query: "needle", path: "." }) },
                },
                {
                  index: 2,
                  id: "patch-1",
                  type: "function",
                  function: {
                    name: "apply_patch",
                    arguments: JSON.stringify({ path: "code.txt", old_text: "needle", new_text: "updated" }),
                  },
                },
                {
                  index: 3,
                  id: "shell-1",
                  type: "function",
                  function: { name: "run_shell", arguments: JSON.stringify({ command: "node -e \"process.stdout.write('shell-ok')\"" }) },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    ]),
    sseResponse([{ choices: [{ delta: { content: "All tools completed." }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "auto"));
  const events: AgentEvent[] = [];
  const result = await session.prompt(
    { text: "Use all tools" },
    (event) => events.push(event),
    new AbortController().signal,
  );

  assert.equal(result.stopReason, "end_turn");
  const tools = result.blocks.filter((block) => block.type === "tool_call");
  assert.equal(tools.length, 4);
  assert.ok(tools.every((tool) => tool.status === "completed"));
  assert.match(tools[0]?.output ?? "", /code\.txt/u);
  assert.match(tools[1]?.output ?? "", /needle/u);
  assert.match(tools[2]?.output ?? "", /Replaced 1 occurrence/u);
  assert.match(tools[3]?.output ?? "", /shell-ok/u);
  assert.equal(events.some((event) => event.type === "permission_request"), false);
  assert.equal(await readFile(path.join(cwd, "code.txt"), "utf8"), "a updated value\n");
  const secondMessages = requests[1]?.body.messages as Array<Record<string, unknown>>;
  assert.deepEqual(secondMessages.slice(-4).map((message) => message.role), ["tool", "tool", "tool", "tool"]);
});

test("bounds the aggregate durable GLM turn before many tool results can strand a chat", async (t) => {
  const cwd = await tempWorkspace(t);
  await writeFile(path.join(cwd, "large-result.txt"), "r".repeat(70_000), "utf8");
  const toolCalls = Array.from({ length: 128 }, (_, index) => ({
    index,
    id: `read-${index}`,
    type: "function",
    function: {
      name: "read_file",
      arguments: JSON.stringify({ path: "large-result.txt" }),
    },
  }));
  const { fetch } = mockFetch([sseResponse([
    {
      choices: [{
        delta: { tool_calls: toolCalls },
        finish_reason: "tool_calls",
      }],
    },
  ])]);
  const session = await new GlmProvider({ apiKey: "key", fetch })
    .createSession(sessionOptions(cwd, "auto"));

  const result = await session.prompt(
    { text: "read repeatedly" },
    () => undefined,
    new AbortController().signal,
  );

  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /turn blocks exceeded.*persistence limit/u);
  assert.ok(
    Buffer.byteLength(JSON.stringify(result.blocks), "utf8") <= 3 * 1024 * 1024,
  );
  assert.ok(result.blocks.some((block) => block.type === "tool_call"));
});

test("semantic turn compaction retains the newest answer and tool identity within the JSON-byte budget", async (t) => {
  const cwd = await tempWorkspace(t);
  await writeFile(path.join(cwd, "escaped-result.txt"), "\u0004".repeat(64_000), "utf8");
  const oldThinking = "\u0001".repeat(180_000);
  const oldText = "\u0002".repeat(180_000);
  const finalAnswer = "FINAL_ANSWER_MUST_SURVIVE";
  const { fetch } = mockFetch([
    sseResponse([{
      choices: [{
        delta: {
          reasoning_content: oldThinking,
          content: oldText,
          tool_calls: [{
            index: 0,
            id: "escaped-read-id",
            type: "function",
            function: {
              name: "read_file",
              arguments: JSON.stringify({ path: "escaped-result.txt" }),
            },
          }],
        },
        finish_reason: "tool_calls",
      }],
    }]),
    sseResponse([{
      choices: [{
        delta: { content: `${"\u0003".repeat(120_000)}${finalAnswer}` },
        finish_reason: "stop",
      }],
    }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch })
    .createSession(sessionOptions(cwd, "auto"));

  const result = await session.prompt(
    { text: "exercise semantic persistence compaction" },
    () => undefined,
    new AbortController().signal,
  );

  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /turn blocks exceeded.*persistence limit/u);
  assert.ok(result.blocks.some((block) => block.type === "text" && block.text.includes(finalAnswer)));
  assert.ok(result.blocks.some((block) =>
    block.type === "error" && /Earlier GLM output was truncated by ff/u.test(block.message)));
  const tool = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(tool?.type === "tool_call");
  assert.equal(tool.id, "escaped-read-id");
  assert.equal(tool.status, "completed");
  assert.ok(Buffer.byteLength(JSON.stringify(result.blocks), "utf8") <= 3 * 1024 * 1024);
});

test("run_shell cancellation waits until the owned process group is actually closed", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group semantics");
    return;
  }
  if (!(await shellProcessInventoryAvailable())) {
    t.skip("the execution sandbox blocks local process inventory");
    return;
  }
  const cwd = await tempWorkspace(t);
  const script = path.join(cwd, "slow-sigterm.mjs");
  const ready = path.join(cwd, "ready.marker");
  const closed = path.join(cwd, "closed.marker");
  await writeFile(script, [
    "import { writeFileSync } from 'node:fs';",
    `writeFileSync(${JSON.stringify(ready)}, 'ready');`,
    "process.on('SIGTERM', () => {",
    `  setTimeout(() => { writeFileSync(${JSON.stringify(closed)}, 'closed'); process.exit(0); }, 80);`,
    "});",
    "setInterval(() => {}, 1000);",
  ].join("\n"));
  const controller = new AbortController();
  const execution = executeTool(
    "run_shell",
    { command: `node ${JSON.stringify(script)}`, timeout_ms: 5_000 },
    cwd,
    controller.signal,
  );
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await access(ready);
      break;
    } catch {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
    }
  }
  await access(ready);

  const abortedAt = Date.now();
  controller.abort();
  await assert.rejects(execution, (error: unknown) => error instanceof Error && error.name === "AbortError");
  assert.ok(Date.now() - abortedAt >= 60, "cancellation resolved before the child handled SIGTERM");
  assert.equal(await readFile(closed, "utf8"), "closed");
});

test("run_shell cleans a marked child that escapes after a successful command", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group semantics");
    return;
  }
  if (!(await shellProcessInventoryAvailable())) {
    t.skip("the execution sandbox blocks local process inventory");
    return;
  }
  const cwd = await tempWorkspace(t);
  const fixture = await escapedShellFixture(t, cwd, false);

  const result = await executeTool(
    "run_shell",
    { command: `node ${JSON.stringify(fixture.script)}`, timeout_ms: 5_000 },
    cwd,
    new AbortController().signal,
  );

  assert.equal(result.ok, true);
  assert.match(result.output, /launcher-ready/u);
  const escapedPid = Number(await readFile(fixture.pidPath, "utf8"));
  assert.ok(Number.isSafeInteger(escapedPid) && escapedPid > 0);
  await waitForProcessExit(escapedPid);
});

test("run_shell fails closed for a marker-cleared group after the launcher exits", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group semantics");
    return;
  }
  if (!(await shellProcessInventoryAvailable())) {
    t.skip("the execution sandbox blocks local process inventory");
    return;
  }
  const cwd = await tempWorkspace(t);
  const fixture = await markerClearedSameGroupShellFixture(t, cwd);

  await assert.rejects(
    executeTool(
      "run_shell",
      { command: `node ${JSON.stringify(fixture.script)}`, timeout_ms: 5_000 },
      cwd,
      new AbortController().signal,
    ),
    (error: unknown) => error instanceof ShellProcessOwnershipError,
  );

  const childPid = Number(await readFile(fixture.pidPath, "utf8"));
  assert.ok(Number.isSafeInteger(childPid) && childPid > 0);
  assert.doesNotThrow(
    () => process.kill(childPid, 0),
    "ambiguous markerless group must not be signalled after launcher exit",
  );
});

test("run_shell escalates from SIGTERM to SIGKILL for a stubborn marked child", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group semantics");
    return;
  }
  if (!(await shellProcessInventoryAvailable())) {
    t.skip("the execution sandbox blocks local process inventory");
    return;
  }
  const cwd = await tempWorkspace(t);
  const fixture = await escapedShellFixture(t, cwd, false, true);

  const startedAt = Date.now();
  const result = await executeTool(
    "run_shell",
    { command: `node ${JSON.stringify(fixture.script)}`, timeout_ms: 5_000 },
    cwd,
    new AbortController().signal,
  );

  const elapsedMs = Date.now() - startedAt;
  assert.equal(result.ok, true);
  assert.ok(elapsedMs >= 800, `SIGKILL escalation happened too early (${elapsedMs}ms)`);
  assert.ok(elapsedMs < 3_500, `SIGKILL cleanup exceeded its bounded deadline (${elapsedMs}ms)`);
  const escapedPid = Number(await readFile(fixture.pidPath, "utf8"));
  await waitForProcessExit(escapedPid);
});

test("run_shell cancellation cleans a marked child in a separate process group", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group semantics");
    return;
  }
  if (!(await shellProcessInventoryAvailable())) {
    t.skip("the execution sandbox blocks local process inventory");
    return;
  }
  const cwd = await tempWorkspace(t);
  const fixture = await escapedShellFixture(t, cwd, true);
  const controller = new AbortController();
  const execution = executeTool(
    "run_shell",
    { command: `node ${JSON.stringify(fixture.script)}`, timeout_ms: 5_000 },
    cwd,
    controller.signal,
  );
  await waitForFile(fixture.pidPath);
  const escapedPid = Number(await readFile(fixture.pidPath, "utf8"));

  controller.abort();
  await assert.rejects(
    execution,
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  await waitForProcessExit(escapedPid);
});

test("run_shell timeout cleans a marked child in a separate process group", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group semantics");
    return;
  }
  if (!(await shellProcessInventoryAvailable())) {
    t.skip("the execution sandbox blocks local process inventory");
    return;
  }
  const cwd = await tempWorkspace(t);
  const fixture = await escapedShellFixture(t, cwd, true);

  const result = await executeTool(
    "run_shell",
    { command: `node ${JSON.stringify(fixture.script)}`, timeout_ms: 500 },
    cwd,
    new AbortController().signal,
  );

  assert.equal(result.ok, false);
  assert.match(result.output, /timed out after 500 ms/u);
  const escapedPid = Number(await readFile(fixture.pidPath, "utf8"));
  assert.ok(Number.isSafeInteger(escapedPid) && escapedPid > 0);
  await waitForProcessExit(escapedPid);
});

test("run_shell does not inherit ambient credentials", async (t) => {
  if (!(await shellProcessInventoryAvailable())) {
    t.skip("the execution sandbox blocks local process inventory");
    return;
  }
  const cwd = await tempWorkspace(t);
  const previousSecret = process.env.CUSTOM_TOOL_TOKEN;
  const previousNormal = process.env.FF_TOOL_NORMAL_VALUE;
  process.env.CUSTOM_TOOL_TOKEN = "must-not-reach-shell";
  process.env.FF_TOOL_NORMAL_VALUE = "visible";
  try {
    const script = path.join(cwd, "env-probe.mjs");
    await writeFile(
      script,
      "process.stdout.write(String('CUSTOM_TOOL_TOKEN' in process.env) + '|' + process.env.FF_TOOL_NORMAL_VALUE);",
    );
    const result = await executeTool(
      "run_shell",
      { command: `node ${JSON.stringify(script)}` },
      cwd,
      new AbortController().signal,
    );
    assert.equal(result.ok, true);
    assert.equal(result.output, "false|visible");
  } finally {
    if (previousSecret === undefined) delete process.env.CUSTOM_TOOL_TOKEN;
    else process.env.CUSTOM_TOOL_TOKEN = previousSecret;
    if (previousNormal === undefined) delete process.env.FF_TOOL_NORMAL_VALUE;
    else process.env.FF_TOOL_NORMAL_VALUE = previousNormal;
  }
});

test("cancel aborts a turn waiting on permission", async (t) => {
  const cwd = await tempWorkspace(t);
  const { fetch, requests } = mockFetch([toolCallResponse("write-cancel", "write_file", { path: "cancelled.txt", content: "no" })]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "ask"));
  const permission = deferred<PermissionRequest>();
  const turn = session.prompt(
    { text: "Create it" },
    (event) => {
      if (event.type === "permission_request") permission.resolve(event.request);
    },
    new AbortController().signal,
  );
  await permission.promise;
  await session.cancel();
  const result = await turn;

  assert.equal(result.stopReason, "cancelled");
  assert.equal(requests.length, 1);
  const tool = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(tool && tool.type === "tool_call");
  assert.equal(tool.status, "failed");
  assert.equal(tool.output, "Cancelled");
  await assert.rejects(access(path.join(cwd, "cancelled.txt")));
});

test("cancel compacts an oversized pending tool turn before returning it", async (t) => {
  const cwd = await tempWorkspace(t);
  const controller = new AbortController();
  const { fetch } = mockFetch([sseResponse([{
    choices: [{
      delta: {
        reasoning_content: "\u0001".repeat(225_000),
        content: "\u0002".repeat(225_000),
        tool_calls: [{
          index: 0,
          id: "cancel-large-input",
          type: "function",
          function: {
            name: "write_file",
            arguments: JSON.stringify({ path: "must-not-exist.txt", content: "x".repeat(500_000) }),
          },
        }],
      },
      finish_reason: "tool_calls",
    }],
  }])]);
  const session = await new GlmProvider({ apiKey: "key", fetch })
    .createSession(sessionOptions(cwd, "ask"));

  const result = await session.prompt(
    { text: "prepare a large edit" },
    (event) => {
      if (event.type === "permission_request") controller.abort();
    },
    controller.signal,
  );

  assert.equal(result.stopReason, "cancelled");
  assert.ok(result.blocks.some((block) =>
    block.type === "error" && /Earlier GLM output was truncated by ff/u.test(block.message)));
  const tool = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(tool?.type === "tool_call");
  assert.equal(tool.id, "cancel-large-input");
  assert.equal(tool.status, "failed");
  assert.equal(tool.output, "Cancelled");
  assert.ok(Buffer.byteLength(JSON.stringify(result.blocks), "utf8") <= 3 * 1024 * 1024);
  await assert.rejects(access(path.join(cwd, "must-not-exist.txt")));
});

test("cancel propagates to an active HTTP request", async (t) => {
  const cwd = await tempWorkspace(t);
  const started = deferred<void>();
  let requestSignal: AbortSignal | null | undefined;
  const fetch: FetchLike = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      requestSignal = init?.signal;
      started.resolve();
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("The operation was aborted", "AbortError")),
        { once: true },
      );
    });
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "auto"));
  const turn = session.prompt({ text: "Wait" }, () => {}, new AbortController().signal);
  await started.promise;
  await session.cancel();
  const result = await turn;

  assert.equal(requestSignal?.aborted, true);
  assert.equal(result.stopReason, "cancelled");
});

test("a cancelled tool turn is rolled back before the next prompt", async (t) => {
  const cwd = await tempWorkspace(t);
  const { fetch, requests } = mockFetch([
    toolCallResponse("write-cancelled", "write_file", { path: "cancelled.txt", content: "no" }),
    sseResponse([{ choices: [{ delta: { content: "Fresh turn works." }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "ask"));
  const permissionSeen = deferred<void>();
  const first = session.prompt({ text: "Start then stop" }, (event) => {
    if (event.type === "permission_request") permissionSeen.resolve();
  }, new AbortController().signal);
  await permissionSeen.promise;
  await session.cancel();
  assert.equal((await first).stopReason, "cancelled");

  const second = await session.prompt({ text: "A fresh request" }, () => {}, new AbortController().signal);
  assert.equal(second.stopReason, "end_turn");
  const messages = requests[1]?.body.messages as Array<{ role: string; content?: string }>;
  assert.deepEqual(messages.map((message) => message.role), ["system", "user"]);
  assert.equal(messages[1]?.content, "A fresh request");
});

test("compacts completed history before it can grow without bound", async (t) => {
  const cwd = await tempWorkspace(t);
  const largeAnswer = "x".repeat(550_000);
  const { fetch, requests } = mockFetch(Array.from(
    { length: 6 },
    () => sseResponse([{ choices: [{ delta: { content: largeAnswer }, finish_reason: "stop" }] }]),
  ));
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "read_only"));

  for (let index = 0; index < 6; index += 1) {
    const result = await session.prompt({ text: `prompt-${index}` }, () => {}, new AbortController().signal);
    assert.equal(result.stopReason, "end_turn");
  }

  const finalMessages = requests[5]?.body.messages as Array<{ role: string; content?: string }>;
  assert.ok(finalMessages.some((message) => message.role === "system" && /compacted locally/u.test(message.content ?? "")));
  assert.equal(finalMessages.some((message) => message.content === "prompt-0"), false);
  assert.equal(finalMessages.some((message) => message.content === "prompt-5"), true);
  assert.ok(JSON.stringify(finalMessages).length < 3 * 1024 * 1024);
});

test("API failures become error results instead of rejected prompt promises", async (t) => {
  const cwd = await tempWorkspace(t);
  const { fetch } = mockFetch([
    new Response(JSON.stringify({ error: { message: "plan quota exhausted" } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    }),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "auto"));
  const events: AgentEvent[] = [];
  const result = await session.prompt({ text: "Hello" }, (event) => events.push(event), new AbortController().signal);

  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /HTTP 429: plan quota exhausted/u);
  assert.ok(events.some((event) => event.type === "error" && /HTTP 429/u.test(event.message)));
});

test("tool paths cannot escape the thread workspace", async (t) => {
  const cwd = await tempWorkspace(t);
  const outside = path.join(path.dirname(cwd), `outside-${Date.now()}.txt`);
  await writeFile(outside, "top secret", "utf8");
  t.after(() => rm(outside, { force: true }));
  const { fetch, requests } = mockFetch([
    toolCallResponse("escape-1", "read_file", { path: `../${path.basename(outside)}` }),
    sseResponse([{ choices: [{ delta: { content: "Blocked." }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "auto"));
  const result = await session.prompt({ text: "Read outside" }, () => {}, new AbortController().signal);

  assert.equal(result.stopReason, "end_turn");
  const tool = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(tool && tool.type === "tool_call");
  assert.equal(tool.status, "failed");
  assert.match(tool.output ?? "", /escapes the workspace/u);
  const secondMessages = requests[1]?.body.messages as Array<Record<string, unknown>>;
  assert.doesNotMatch(String(secondMessages.at(-1)?.content), /top secret/u);
});

test("read_file rejects a final symlink swapped in after canonical resolution", async (t) => {
  const cwd = await tempWorkspace(t);
  const victim = path.join(cwd, "victim.txt");
  const outside = path.join(path.dirname(cwd), `read-swap-outside-${Date.now()}.txt`);
  await writeFile(victim, "safe-inside", "utf8");
  await writeFile(outside, "must-never-be-returned", "utf8");
  t.after(() => rm(outside, { force: true }));
  let swapped = false;
  const restoreHook = setFileToolSecurityHookForTests(async (checkpoint) => {
    if (checkpoint !== "read_file:resolved" || swapped) return;
    swapped = true;
    await rm(victim);
    await symlink(outside, victim);
  });
  t.after(restoreHook);

  const result = await executeTool(
    "read_file",
    { path: "victim.txt" },
    cwd,
    new AbortController().signal,
  );

  assert.equal(swapped, true);
  assert.equal(result.ok, false);
  assert.match(result.output, /Symbolic links are not allowed|too many levels of symbolic links/iu);
  assert.doesNotMatch(result.output, /must-never-be-returned/u);
  assert.equal(await readFile(outside, "utf8"), "must-never-be-returned");
});

test("read_file validates the opened descriptor before exposing a parent-symlink swap", async (t) => {
  const cwd = await tempWorkspace(t);
  const directory = path.join(cwd, "source");
  const parkedDirectory = path.join(cwd, "source-parked");
  const outsideDirectory = await tempWorkspace(t);
  await mkdir(directory);
  await writeFile(path.join(directory, "data.txt"), "safe-inside", "utf8");
  await writeFile(path.join(outsideDirectory, "data.txt"), "outside-parent-secret", "utf8");
  let swapped = false;
  const restoreHook = setFileToolSecurityHookForTests(async (checkpoint) => {
    if (checkpoint !== "read_file:resolved" || swapped) return;
    swapped = true;
    await rename(directory, parkedDirectory);
    await symlink(outsideDirectory, directory);
  });
  t.after(restoreHook);

  const result = await executeTool(
    "read_file",
    { path: "source/data.txt" },
    cwd,
    new AbortController().signal,
  );

  assert.equal(swapped, true);
  assert.equal(result.ok, false);
  assert.match(result.output, /escapes the workspace|Parent directory changed/iu);
  assert.doesNotMatch(result.output, /outside-parent-secret/u);
});

test("read_file revalidates an opened file before reading after a final-path swap", async (t) => {
  const cwd = await tempWorkspace(t);
  const victim = path.join(cwd, "opened.txt");
  const outside = path.join(path.dirname(cwd), `opened-read-swap-${Date.now()}.txt`);
  await writeFile(victim, "safe-before-open", "utf8");
  await writeFile(outside, "secret-after-open", "utf8");
  t.after(() => rm(outside, { force: true }));
  let swapped = false;
  const restoreHook = setFileToolSecurityHookForTests(async (checkpoint) => {
    if (checkpoint !== "read_file:opened" || swapped) return;
    swapped = true;
    await rm(victim);
    await symlink(outside, victim);
  });
  t.after(restoreHook);

  const result = await executeTool(
    "read_file",
    { path: "opened.txt" },
    cwd,
    new AbortController().signal,
  );

  assert.equal(result.ok, false);
  assert.match(result.output, /File changed|Path changed|escapes the workspace/iu);
  assert.doesNotMatch(result.output, /secret-after-open/u);
});

test("read_file enforces the byte limit from the opened descriptor after a path swap", async (t) => {
  const cwd = await tempWorkspace(t);
  const victim = path.join(cwd, "growing.txt");
  await writeFile(victim, "small", "utf8");
  let swapped = false;
  const restoreHook = setFileToolSecurityHookForTests(async (checkpoint) => {
    if (checkpoint !== "read_file:resolved" || swapped) return;
    swapped = true;
    await writeFile(victim, Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
  });
  t.after(restoreHook);

  const result = await executeTool(
    "read_file",
    { path: "growing.txt" },
    cwd,
    new AbortController().signal,
  );

  assert.equal(result.ok, false);
  assert.match(result.output, /too large to read.*2097152/iu);
  assert.ok(Buffer.byteLength(result.output, "utf8") < 1_000);
});

test("write_file refuses a final symlink introduced immediately before commit", async (t) => {
  const cwd = await tempWorkspace(t);
  const victim = path.join(cwd, "replace.txt");
  const outside = path.join(path.dirname(cwd), `write-swap-outside-${Date.now()}.txt`);
  await writeFile(victim, "original-inside", "utf8");
  await writeFile(outside, "outside-unchanged", "utf8");
  t.after(() => rm(outside, { force: true }));
  let swapped = false;
  const restoreHook = setFileToolSecurityHookForTests(async (checkpoint) => {
    if (checkpoint !== "write_file:before_commit" || swapped) return;
    swapped = true;
    await rm(victim);
    await symlink(outside, victim);
  });
  t.after(restoreHook);

  const result = await executeTool(
    "write_file",
    { path: "replace.txt", content: "attacker-wanted-this-outside" },
    cwd,
    new AbortController().signal,
  );

  assert.equal(swapped, true);
  assert.equal(result.ok, false);
  assert.match(result.output, /escapes the workspace|different file|Path changed|File changed/iu);
  assert.equal(await readFile(outside, "utf8"), "outside-unchanged");
  assert.equal((await readdir(cwd)).some((entry) => entry.startsWith(".ff-") && entry.endsWith(".tmp")), false);
});

test("write_file refuses a symlink created at a previously missing destination", async (t) => {
  const cwd = await tempWorkspace(t);
  const victim = path.join(cwd, "new.txt");
  const outside = path.join(path.dirname(cwd), `new-write-swap-outside-${Date.now()}.txt`);
  await writeFile(outside, "outside-unchanged", "utf8");
  t.after(() => rm(outside, { force: true }));
  let swapped = false;
  const restoreHook = setFileToolSecurityHookForTests(async (checkpoint) => {
    if (checkpoint !== "write_file:before_commit" || swapped) return;
    swapped = true;
    await symlink(outside, victim);
  });
  t.after(restoreHook);

  const result = await executeTool(
    "write_file",
    { path: "new.txt", content: "must-stay-inside" },
    cwd,
    new AbortController().signal,
  );

  assert.equal(result.ok, false);
  assert.match(result.output, /Target changed/iu);
  assert.equal(await readFile(outside, "utf8"), "outside-unchanged");
});

test("write_file does not create missing directories through a symlinked parent", async (t) => {
  const cwd = await tempWorkspace(t);
  const outsideDirectory = await tempWorkspace(t);
  await symlink(outsideDirectory, path.join(cwd, "linked-parent"));

  const result = await executeTool(
    "write_file",
    { path: "linked-parent/new-directory/file.txt", content: "must-not-escape" },
    cwd,
    new AbortController().signal,
  );

  assert.equal(result.ok, false);
  assert.match(result.output, /Symbolic-link parent directories are not allowed/iu);
  await assert.rejects(access(path.join(outsideDirectory, "new-directory")));
});

test("apply_patch aborts before rename when its parent directory is replaced", async (t) => {
  const cwd = await tempWorkspace(t);
  const directory = path.join(cwd, "code");
  const parkedDirectory = path.join(cwd, "code-parked");
  const outsideDirectory = await tempWorkspace(t);
  await mkdir(directory);
  await writeFile(path.join(directory, "app.ts"), "const value = 'inside';\n", "utf8");
  await writeFile(path.join(outsideDirectory, "app.ts"), "const value = 'outside';\n", "utf8");
  let swapped = false;
  const restoreHook = setFileToolSecurityHookForTests(async (checkpoint) => {
    if (checkpoint !== "apply_patch:before_commit" || swapped) return;
    swapped = true;
    await rename(directory, parkedDirectory);
    await symlink(outsideDirectory, directory);
  });
  t.after(restoreHook);

  const result = await executeTool(
    "apply_patch",
    { path: "code/app.ts", old_text: "inside", new_text: "patched" },
    cwd,
    new AbortController().signal,
  );

  assert.equal(swapped, true);
  assert.equal(result.ok, false);
  assert.match(result.output, /escapes the workspace|Parent directory changed/iu);
  assert.equal(await readFile(path.join(outsideDirectory, "app.ts"), "utf8"), "const value = 'outside';\n");
  assert.equal(await readFile(path.join(parkedDirectory, "app.ts"), "utf8"), "const value = 'inside';\n");
});

test("apply_patch never follows a final symlink swapped in before commit", async (t) => {
  const cwd = await tempWorkspace(t);
  const victim = path.join(cwd, "patch.txt");
  const outside = path.join(path.dirname(cwd), `patch-swap-outside-${Date.now()}.txt`);
  await writeFile(victim, "inside-original", "utf8");
  await writeFile(outside, "outside-original", "utf8");
  t.after(() => rm(outside, { force: true }));
  let swapped = false;
  const restoreHook = setFileToolSecurityHookForTests(async (checkpoint) => {
    if (checkpoint !== "apply_patch:before_commit" || swapped) return;
    swapped = true;
    await rm(victim);
    await symlink(outside, victim);
  });
  t.after(restoreHook);

  const result = await executeTool(
    "apply_patch",
    { path: "patch.txt", old_text: "inside", new_text: "patched" },
    cwd,
    new AbortController().signal,
  );

  assert.equal(result.ok, false);
  assert.match(result.output, /File changed|Path changed|different file|escapes the workspace/iu);
  assert.equal(await readFile(outside, "utf8"), "outside-original");
});

test("write_file and apply_patch retain normal atomic file-tool behavior", async (t) => {
  const cwd = await tempWorkspace(t);
  const controller = new AbortController();
  const created = await executeTool(
    "write_file",
    { path: "nested/example.txt", content: "alpha alpha\n" },
    cwd,
    controller.signal,
  );
  assert.equal(created.ok, true);
  const patched = await executeTool(
    "apply_patch",
    { path: "nested/example.txt", old_text: "alpha", new_text: "beta", replace_all: true },
    cwd,
    controller.signal,
  );
  assert.equal(patched.ok, true);
  assert.equal(await readFile(path.join(cwd, "nested", "example.txt"), "utf8"), "beta beta\n");
});

test("search_text enforces max_results across the whole workspace", async (t) => {
  const cwd = await tempWorkspace(t);
  for (const name of ["a.txt", "b.txt", "c.txt"]) {
    await writeFile(path.join(cwd, name), "global-needle one\nglobal-needle two\n", "utf8");
  }

  const result = await executeTool(
    "search_text",
    { query: "global-needle", path: ".", max_results: 2 },
    cwd,
    new AbortController().signal,
  );

  assert.equal(result.ok, true);
  const matches = result.output.split(/\r?\n/u).filter(Boolean);
  assert.equal(matches.length, 2);
  assert.ok(matches.every((line) => line.includes("global-needle")));
});

test("list_files reads only enough directory entries to prove honest truncation", async (t) => {
  const cwd = await tempWorkspace(t);
  const directory = path.join(cwd, "many");
  await mkdir(directory);
  await Promise.all(Array.from({ length: 256 }, (_, index) =>
    writeFile(path.join(directory, `entry-${String(index).padStart(3, "0")}.txt`), "fixture", "utf8")));
  const canonicalDirectory = await realpath(directory);
  let scannedEntries = 0;
  const restoreHook = setReadToolSecurityHookForTests((checkpoint, context) => {
    if (checkpoint === "list_files:directory_entry" && path.dirname(context.targetPath) === canonicalDirectory) {
      scannedEntries += 1;
    }
  });
  t.after(restoreHook);

  const result = await executeTool(
    "list_files",
    { path: "many", depth: 1, limit: 3 },
    cwd,
    new AbortController().signal,
  );

  assert.equal(result.ok, true);
  assert.match(result.output, /… stopped after 3 entries$/u);
  assert.equal(result.output.split(/\r?\n/u).length, 4, "three entries plus the truncation notice");
  assert.equal(scannedEntries, 4, "the iterator must consume only the requested entries plus one proof entry");

  const exactDirectory = path.join(cwd, "exact");
  await mkdir(exactDirectory);
  await Promise.all(["one", "two", "three"].map((name) =>
    writeFile(path.join(exactDirectory, `${name}.txt`), "fixture", "utf8")));
  const exactResult = await executeTool(
    "list_files",
    { path: "exact", depth: 1, limit: 3 },
    cwd,
    new AbortController().signal,
  );
  assert.equal(exactResult.ok, true);
  assert.equal(exactResult.output.split(/\r?\n/u).length, 3);
  assert.doesNotMatch(exactResult.output, /stopped after/u, "an exact fit is not truncated");
});

test("list_files discards its snapshot when the verified root is replaced before return", async (t) => {
  const cwd = await tempWorkspace(t);
  const root = path.join(cwd, "listed");
  const parkedRoot = path.join(cwd, "listed-parked");
  const outsideRoot = await tempWorkspace(t);
  await mkdir(root);
  await writeFile(path.join(root, "safe-list-result.txt"), "safe", "utf8");
  await writeFile(path.join(outsideRoot, "outside-list-secret.txt"), "must-never-leak", "utf8");
  let swapped = false;
  const restoreHook = setReadToolSecurityHookForTests(async (checkpoint) => {
    if (checkpoint !== "list_files:before_return" || swapped) return;
    swapped = true;
    await rename(root, parkedRoot);
    await symlink(outsideRoot, root);
  });
  t.after(restoreHook);

  const result = await executeTool(
    "list_files",
    { path: "listed", depth: 1, limit: 20 },
    cwd,
    new AbortController().signal,
  );

  assert.equal(swapped, true);
  assert.equal(result.ok, false);
  assert.match(result.output, /escapes the workspace|Read-tool path changed/iu);
  assert.doesNotMatch(result.output, /safe-list-result|outside-list-secret|must-never-leak/u);
});

test("search_text discards matches when the verified root is replaced before return", async (t) => {
  const cwd = await tempWorkspace(t);
  const root = path.join(cwd, "searched");
  const parkedRoot = path.join(cwd, "searched-parked");
  const outsideRoot = await tempWorkspace(t);
  await mkdir(root);
  await writeFile(path.join(root, "safe.txt"), "race-query safe-search-result", "utf8");
  await writeFile(path.join(outsideRoot, "secret.txt"), "race-query outside-search-secret", "utf8");
  let swapped = false;
  const restoreHook = setReadToolSecurityHookForTests(async (checkpoint) => {
    if (checkpoint !== "search_text:before_return" || swapped) return;
    swapped = true;
    await rename(root, parkedRoot);
    await symlink(outsideRoot, root);
  });
  t.after(restoreHook);

  const result = await executeTool(
    "search_text",
    { query: "race-query", path: "searched", max_results: 20 },
    cwd,
    new AbortController().signal,
  );

  assert.equal(swapped, true);
  assert.equal(result.ok, false);
  assert.match(result.output, /escapes the workspace|Read-tool path changed/iu);
  assert.doesNotMatch(result.output, /safe-search-result|outside-search-secret/u);
});

test("attached files are bounded to regular non-symlink files inside the workspace", async (t) => {
  const cwd = await tempWorkspace(t);
  const outside = path.join(path.dirname(cwd), `attachment-outside-${Date.now()}.txt`);
  await writeFile(outside, "outside-secret", "utf8");
  t.after(() => rm(outside, { force: true }));
  await writeFile(path.join(cwd, "inside.txt"), "inside-visible", "utf8");
  await symlink(outside, path.join(cwd, "linked.txt"));
  const { fetch, requests } = mockFetch([
    sseResponse([{ choices: [{ delta: { content: "Checked." }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "read_only"));

  const result = await session.prompt(
    { text: "Inspect attachments", files: [path.join(cwd, "inside.txt"), outside, path.join(cwd, "linked.txt")] },
    () => {},
    new AbortController().signal,
  );

  assert.equal(result.stopReason, "end_turn");
  const messages = requests[0]?.body.messages as Array<{ role: string; content?: string }>;
  const prompt = messages.find((message) => message.role === "user")?.content ?? "";
  assert.match(prompt, /inside-visible/u);
  assert.match(prompt, /escapes the workspace/u);
  assert.match(prompt, /Symbolic-link attachments are not allowed/u);
  assert.doesNotMatch(prompt, /outside-secret/u);
});

test("attached files retain bounded truncation without reading past the attachment limit", async (t) => {
  const cwd = await tempWorkspace(t);
  await writeFile(path.join(cwd, "large.txt"), `visible-prefix-${"x".repeat(100_000)}-hidden-tail`, "utf8");
  const { fetch, requests } = mockFetch([
    sseResponse([{ choices: [{ delta: { content: "Checked." }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "read_only"));

  const result = await session.prompt(
    { text: "Inspect the large attachment", files: [path.join(cwd, "large.txt")] },
    () => {},
    new AbortController().signal,
  );

  assert.equal(result.stopReason, "end_turn");
  const messages = requests[0]?.body.messages as Array<{ role: string; content?: string }>;
  const prompt = messages.find((message) => message.role === "user")?.content ?? "";
  assert.match(prompt, /visible-prefix/u);
  assert.match(prompt, /\[truncated after 100000 bytes\]/u);
  assert.doesNotMatch(prompt, /hidden-tail/u);
});

test("attached files never follow a final symlink swapped in after resolution", async (t) => {
  const cwd = await tempWorkspace(t);
  const victim = path.join(cwd, "attachment.txt");
  const parked = path.join(cwd, "attachment-parked.txt");
  const outside = path.join(path.dirname(cwd), `attachment-swap-outside-${Date.now()}.txt`);
  await writeFile(victim, "inside-original", "utf8");
  await writeFile(outside, "attachment-secret-must-not-leak", "utf8");
  t.after(() => rm(outside, { force: true }));
  let swapped = false;
  const restoreHook = setFileToolSecurityHookForTests(async (checkpoint) => {
    if (checkpoint !== "read_file:resolved" || swapped) return;
    swapped = true;
    await rename(victim, parked);
    await symlink(outside, victim);
  });
  t.after(restoreHook);
  const { fetch, requests } = mockFetch([
    sseResponse([{ choices: [{ delta: { content: "Checked." }, finish_reason: "stop" }] }]),
  ]);
  const session = await new GlmProvider({ apiKey: "key", fetch }).createSession(sessionOptions(cwd, "read_only"));

  const result = await session.prompt(
    { text: "Inspect the attachment", files: [victim] },
    () => {},
    new AbortController().signal,
  );

  assert.equal(result.stopReason, "end_turn");
  assert.equal(swapped, true);
  const messages = requests[0]?.body.messages as Array<{ role: string; content?: string }>;
  const prompt = messages.find((message) => message.role === "user")?.content ?? "";
  assert.match(prompt, /Symbolic-link attachments are not allowed/u);
  assert.doesNotMatch(prompt, /attachment-secret-must-not-leak/u);
  assert.equal(await readFile(outside, "utf8"), "attachment-secret-must-not-leak");
});

function sessionOptions(
  cwd: string,
  permissionMode: CreateSessionOptions["permissionMode"] = "auto",
  model = "glm-5.2",
  systemPromptAppend?: string,
): CreateSessionOptions {
  return {
    threadId: "thread-1",
    cwd,
    model,
    permissionMode,
    reasoningEffort: "default",
    agentRole: "chief_of_staff",
    systemPromptAppend,
  };
}

function childAgentInfo(overrides: Partial<ChildAgentInfo> = {}): ChildAgentInfo {
  return {
    threadId: "thr_child",
    parentId: "thread-1",
    title: "Child task",
    status: "idle",
    providerId: "glm",
    model: "glm-5.3",
    ...overrides,
  };
}

function childAgentHost(): ChildAgentHost {
  return {
    spawn: async () => childAgentInfo(),
    list: () => [],
    wait: async () => [],
  };
}

function mockFetch(responses: Response[]): { fetch: FetchLike; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const fetch: FetchLike = async (input, init) => {
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    requests.push({ url: String(input), init, body });
    const response = responses.shift();
    if (!response) throw new Error("Unexpected fetch call");
    return response;
  };
  return { fetch, requests };
}

function toolCallResponse(id: string, name: string, args: Record<string, unknown>): Response {
  return sseResponse([
    {
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    },
  ]);
}

function sseResponse(chunks: unknown[]): Response {
  return new Response(sseText(chunks), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function sseText(chunks: unknown[]): string {
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("")}data: [DONE]\r\n\r\n`;
}

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value?: T) => void } {
  let resolve!: (value?: T) => void;
  const promise = new Promise<T>((promiseResolve) => {
    resolve = (value) => promiseResolve(value as T);
  });
  return { promise, resolve };
}

async function tempWorkspace(t: { after: (fn: () => void | Promise<void>) => void }): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "ff-provider-glm-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function shellProcessInventoryAvailable(): Promise<boolean> {
  if (process.platform === "win32") return true;
  return await new Promise<boolean>((resolveProbe) => {
    let probe;
    try {
      probe = spawn(
        "/bin/ps",
        process.platform === "darwin"
          ? ["-Eww", "-A", "-o", "pid=,command="]
          : ["eww", "-A", "-o", "pid=,command="],
        { stdio: "ignore" },
      );
    } catch {
      resolveProbe(false);
      return;
    }
    probe.once("error", () => resolveProbe(false));
    probe.once("close", (code) => resolveProbe(code === 0));
  });
}

async function escapedShellFixture(
  t: { after: (fn: () => void | Promise<void>) => void },
  cwd: string,
  keepLauncherAlive: boolean,
  ignoreSigterm = false,
): Promise<{ script: string; pidPath: string }> {
  const script = path.join(cwd, `escaped-${keepLauncherAlive ? "active" : "success"}.mjs`);
  const pidPath = path.join(cwd, `escaped-${keepLauncherAlive ? "active" : "success"}.pid`);
  const childReadyPath = path.join(cwd, `escaped-${keepLauncherAlive ? "active" : "success"}.child-ready`);
  const childSource = [
    ...(ignoreSigterm ? ["process.on('SIGTERM', () => undefined);"] : []),
    `require('node:fs').writeFileSync(${JSON.stringify(childReadyPath)}, 'ready');`,
    "setInterval(() => undefined, 1000);",
  ].join("\n");
  await writeFile(script, [
    "import { spawn } from 'node:child_process';",
    "import { existsSync, writeFileSync } from 'node:fs';",
    `const child = spawn(process.execPath, ['--eval', ${JSON.stringify(childSource)}], {`,
    "  detached: true,",
    "  stdio: 'ignore',",
    "  env: process.env,",
    "});",
    `writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));`,
    "child.unref();",
    "const childReadyDeadline = Date.now() + 2000;",
    `while (!existsSync(${JSON.stringify(childReadyPath)}) && Date.now() < childReadyDeadline) {`,
    "  await new Promise((resolveReady) => setTimeout(resolveReady, 5));",
    "}",
    `if (!existsSync(${JSON.stringify(childReadyPath)})) {`,
    "  try { child.kill('SIGKILL'); } catch {}",
    "  throw new Error('detached child did not become ready');",
    "}",
    "process.stdout.write('launcher-ready');",
    ...(keepLauncherAlive ? ["setInterval(() => undefined, 1000);"] : []),
  ].join("\n"));
  t.after(async () => {
    try {
      const pid = Number(await readFile(pidPath, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
    } catch {
      // The ownership cleanup already removed it, or the fixture never began.
    }
  });
  return { script, pidPath };
}

async function markerClearedSameGroupShellFixture(
  t: { after: (fn: () => void | Promise<void>) => void },
  cwd: string,
): Promise<{ script: string; pidPath: string }> {
  const script = path.join(cwd, "marker-cleared-same-group.mjs");
  const pidPath = path.join(cwd, "marker-cleared-same-group.pid");
  const childSource = "setInterval(() => undefined, 1000)";
  await writeFile(script, [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    "const childEnv = { ...process.env };",
    "delete childEnv.FF_GLM_SHELL_OWNER_TOKEN;",
    `const child = spawn(process.execPath, ['--eval', ${JSON.stringify(childSource)}], {`,
    "  stdio: 'ignore',",
    "  env: childEnv,",
    "});",
    `writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));`,
    "child.unref();",
    "process.stdout.write('launcher-ready');",
  ].join("\n"));
  t.after(async () => {
    try {
      const pid = Number(await readFile(pidPath, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
    } catch {
      // The process-group cleanup already removed it, or spawn never began.
    }
  });
  return { script, pidPath };
}

async function waitForFile(filePath: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await access(filePath);
      return;
    } catch {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
  }
  await access(filePath);
}

async function waitForProcessExit(pid: number, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  assert.fail(`process ${pid} remained alive after ${timeoutMs}ms`);
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value), "utf8");
}
