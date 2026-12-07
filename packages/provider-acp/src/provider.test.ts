import * as acp from "@agentclientprotocol/sdk";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { PassThrough, Readable, Writable } from "node:stream";

import type {
  AgentEvent,
  CreateSessionOptions,
  Environment,
  PermissionRequest,
  Project,
  Thread,
} from "@ff/shared";
import {
  EMPTY_USAGE,
  newId,
  nowIso,
  observeProcessInventory,
  posixProcessGroupPolicy,
  windowsEscalatedTreeCleanupVerified,
  windowsTreeSignalPolicy,
} from "@ff/shared";
import { EventHub } from "../../core/src/events.js";
import { RunManager } from "../../core/src/run-manager.js";
import { Store } from "../../core/src/store.js";

import {
  GROK_BUILD_PRESET,
  createAcpProvider,
  createGrokBuildProvider,
  formatAcpError,
  parseModelList,
  verifyAcpCleanupPhase,
  type AcpChildProcess,
  type AcpSpawn,
} from "./provider.js";

test("ACP POSIX cleanup recovers a failed scan only with a fresh empty inventory after close", async () => {
  const order: string[] = ["old scan unavailable", "transport close"];
  const phase = { platform: "darwin" as const, closed: true, descendantsGone: false, signalInventoryVerified: false };
  assert.equal(await verifyAcpCleanupPhase(phase, () => true, async () => {
    order.push("fresh scan");
    return { markedPids: [], groupPids: [] };
  }), true);
  assert.deepEqual(order, ["old scan unavailable", "transport close", "fresh scan"]);

  const stalePolicy = posixProcessGroupPolicy(4312, [4312], [], false, true);
  assert.equal(stalePolicy.signalGroup, false, "a root-exit race must still prohibit group signalling");
  let freshScans = 0;
  assert.equal(await verifyAcpCleanupPhase({
    ...phase, descendantsGone: true, signalInventoryVerified: stalePolicy.treeVerified,
  }, () => true, async () => {
    freshScans++;
    return { markedPids: [], groupPids: [] };
  }), true);
  assert.equal(freshScans, 1, "even a previous empty wait snapshot cannot replace the post-close scan");
});

test("ACP POSIX cleanup stays blocked when the post-close inventory is denied or nonempty", async () => {
  const phase = { platform: "darwin" as const, closed: true, descendantsGone: true, signalInventoryVerified: false };
  for (const inventory of [undefined, { markedPids: [4313], groupPids: [] }, { markedPids: [], groupPids: [4313] }]) {
    assert.equal(await verifyAcpCleanupPhase(phase, () => true, async () => inventory), false);
  }
  assert.equal(await verifyAcpCleanupPhase(phase, () => true, async () => {
    throw new Error("Process inventory denied");
  }), false);
});

test("ACP POSIX cleanup cannot use an empty scan before transport close", async () => {
  let scans = 0;
  const inspect = async () => {
    scans++;
    return { markedPids: [], groupPids: [] };
  };
  const phase = { platform: "darwin" as const, closed: false, descendantsGone: true, signalInventoryVerified: false };
  assert.equal(await verifyAcpCleanupPhase(phase, () => false, inspect), false);
  assert.equal(await verifyAcpCleanupPhase({ ...phase, closed: true }, () => false, inspect), false);
  assert.equal(await verifyAcpCleanupPhase({ ...phase, signalInventoryVerified: true }, () => false, inspect), false);
  assert.equal(await verifyAcpCleanupPhase({ ...phase, closed: true, signalInventoryVerified: true }, () => false, inspect), false);
  assert.equal(scans, 0);
});

test("ACP fresh POSIX inventory does not replace Windows taskkill proof", async () => {
  let scans = 0;
  const inspect = async () => {
    scans++;
    return { markedPids: [], groupPids: [] };
  };
  const phase = { platform: "win32" as const, closed: true, descendantsGone: true, signalInventoryVerified: false };
  assert.equal(await verifyAcpCleanupPhase(phase, () => true, inspect), false);
  assert.equal(await verifyAcpCleanupPhase({ ...phase, signalInventoryVerified: true }, () => true, inspect), true);
  assert.equal(scans, 0);
});

test("ACP process cleanup policy fails closed for Windows fallback and a POSIX exit race", async () => {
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

test("formats OS sandbox failures separately from model safety refusals", () => {
  const error = Object.assign(new Error("Permission denied."), {
    data: { code: "FS_PERMISSION_DENIED", detail: "Operation not permitted" },
  });
  const message = formatAcpError(error);
  assert.match(message, /filesystem access denied.*FS_PERMISSION_DENIED/iu);
  assert.match(message, /OS\/sandbox permission problem/iu);
  assert.match(message, /not a model safety refusal/iu);
});

interface FakeAgentState {
  authenticatedWith?: string;
  cancelled: string[];
  closeCount: number;
  createdCwds: string[];
  killSignals: Array<NodeJS.Signals | number>;
  launched: Array<{
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  }>;
  permissionOutcome?: acp.RequestPermissionOutcome;
  prompts: acp.PromptRequest[];
  resumed: string[];
  selectedModels: string[];
  sessionMetas: Array<Record<string, unknown> | null | undefined>;
}

interface FakeAgentOptions {
  blockPromptUntilCancel?: boolean;
  configOptions?: acp.SessionConfigOption[];
  ignoreCancel?: boolean;
  ignoreClose?: boolean;
  modelOutput?: string;
  modelOutputAfterExit?: boolean;
  thoughtText?: string;
  responseText?: string;
  rawInput?: unknown;
  toolId?: string;
  toolName?: string;
  toolTitle?: string;
  toolLocations?: string[];
  toolOutput?: string;
  sessionId?: string;
  resumeFailure?: boolean;
  usageByPrompt?: acp.Usage[];
}

class FakeChild extends EventEmitter implements AcpChildProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  private connection: acp.AgentConnection | undefined;
  private exited = false;

  constructor(
    private readonly onKill: (signal: NodeJS.Signals | number) => void,
  ) {
    super();
  }

  attach(connection: acp.AgentConnection): void {
    this.connection = connection;
  }

  complete(code: number): void {
    if (this.exited) return;
    this.exited = true;
    this.stdin.end();
    this.stdout.end();
    this.stderr.end();
    queueMicrotask(() => {
      this.emit("exit", code, null);
      queueMicrotask(() => this.emit("close", code, null));
    });
  }

  completeWithTrailingOutput(code: number, output: string): void {
    if (this.exited) return;
    this.exited = true;
    this.stdin.end();
    queueMicrotask(() => {
      this.emit("exit", code, null);
      queueMicrotask(() => {
        this.stdout.end(output);
        this.stderr.end();
        this.emit("close", code, null);
      });
    });
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.exited) return false;
    this.onKill(signal);
    this.connection?.close();
    this.complete(nullCodeForSignal(signal));
    return true;
  }
}

class StubbornChild extends FakeChild {
  constructor(private readonly onIgnoredKill: (signal: NodeJS.Signals | number) => void) {
    super(() => undefined);
  }

  override kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    this.onIgnoredKill(signal);
    return true;
  }
}

function nullCodeForSignal(_signal: NodeJS.Signals | number): number {
  // The process contract permits `null`; EventEmitter does not need a stricter
  // representation for these tests, and zero keeps command probes deterministic.
  return 0;
}

const MODEL_CONFIG: acp.SessionConfigOption = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "model-a",
  options: [
    { value: "model-a", name: "Model A" },
    {
      value: "model-b",
      name: "Model B",
      _meta: { contextWindow: 200_000, maxOutput: 16_000 },
    },
  ],
};

function createFakeSpawn(
  state: FakeAgentState,
  options: FakeAgentOptions = {},
): AcpSpawn {
  let sessionSequence = 0;
  return (command, args, spawnOptions) => {
    state.launched.push({
      command,
      args: [...args],
      cwd: spawnOptions.cwd,
      env: { ...spawnOptions.env },
    });
    const child = new FakeChild((signal) => state.killSignals.push(signal));

    if (args.length === 1 && args[0] === "models") {
      const output = options.modelOutput ??
        [
          "You are logged in with grok.com.",
          "Default model: grok-4.6",
          "Available models:",
          "  * grok-4.6 (default)",
          "  - grok-4.5",
        ].join("\n");
      queueMicrotask(() => {
        if (options.modelOutputAfterExit) child.completeWithTrailingOutput(0, output);
        else {
          child.stdout.end(output);
          child.complete(0);
        }
      });
      return child;
    }

    let finishCancelledPrompt: (() => void) | undefined;
    const agent = acp
      .agent({ name: "ff-fake-agent" })
      .onRequest(acp.methods.agent.initialize, () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        agentInfo: { name: "fake-acp", title: "Fake ACP", version: "1.2.3" },
        authMethods: [{ id: "cached_token", name: "Cached login" }],
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {} },
        },
      }))
      .onRequest(acp.methods.agent.authenticate, ({ params }) => {
        state.authenticatedWith = params.methodId;
        return {};
      })
      .onRequest(acp.methods.agent.session.new, ({ params }) => {
        state.createdCwds.push(params.cwd);
        state.sessionMetas.push(params._meta ?? null);
        return {
          sessionId: options.sessionId ?? `session-${++sessionSequence}`,
          configOptions: options.configOptions ?? [MODEL_CONFIG],
        };
      })
      .onRequest(acp.methods.agent.session.resume, ({ params }) => {
        state.resumed.push(params.sessionId);
        if (options.resumeFailure) throw new Error("stale ACP session");
        return { configOptions: options.configOptions ?? [MODEL_CONFIG] };
      })
      .onRequest(acp.methods.agent.session.load, ({ params }) => {
        state.resumed.push(params.sessionId);
        return { configOptions: options.configOptions ?? [MODEL_CONFIG] };
      })
      .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
        state.selectedModels.push(String(params.value));
        return {
          configOptions: [
            {
              ...MODEL_CONFIG,
              currentValue: String(params.value),
            },
          ],
        };
      })
      .onRequest(acp.methods.agent.session.close, () => {
        state.closeCount += 1;
        if (!options.ignoreClose) finishCancelledPrompt?.();
        return {};
      })
      .onRequest(acp.methods.agent.session.prompt, async (context) => {
        state.prompts.push(context.params);
        if (options.blockPromptUntilCancel) {
          await new Promise<void>((resolve) => {
            finishCancelledPrompt = resolve;
          });
          return { stopReason: "cancelled" };
        }

        const sessionId = context.params.sessionId;
        const toolId = options.toolId ?? "tool-1";
        const toolName = options.toolName ?? "write_file";
        const toolTitle = options.toolTitle ?? "Write src/demo.ts";
        const toolLocations = (options.toolLocations ?? ["/work/src/demo.ts"])
          .map((path) => ({ path }));
        await context.client.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: options.thoughtText ?? "Careful thought" },
          },
        });
        await context.client.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: toolId,
            name: toolName,
            title: toolTitle,
            kind: "edit",
            status: "pending",
            rawInput: options.rawInput ?? { path: "src/demo.ts", content: "ok" },
            locations: toolLocations,
          },
        });
        const permission = await context.client.request(
          acp.methods.client.session.requestPermission,
          {
            sessionId,
            toolCall: {
              toolCallId: toolId,
              name: toolName,
              title: toolTitle,
              kind: "edit",
              status: "pending",
              rawInput: options.rawInput ?? { path: "src/demo.ts", content: "ok" },
              locations: toolLocations,
            },
            options: [
              { optionId: "yes", name: "Allow once", kind: "allow_once" },
              { optionId: "no", name: "Deny once", kind: "reject_once" },
            ],
          },
        );
        state.permissionOutcome = permission.outcome;
        await context.client.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: toolId,
            status:
              permission.outcome.outcome === "selected" &&
              permission.outcome.optionId === "yes"
                ? "completed"
                : "failed",
            content: [
              {
                type: "content",
                content: { type: "text", text: options.toolOutput ?? "wrote src/demo.ts" },
              },
            ],
          },
        });
        await context.client.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: options.responseText ?? "Done." },
          },
        });
        return {
          stopReason: "end_turn",
          usage: options.usageByPrompt?.[state.prompts.length - 1] ?? {
            totalTokens: 15,
            inputTokens: 10,
            outputTokens: 5,
            cachedReadTokens: 3,
          },
        };
      })
      .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
        state.cancelled.push(params.sessionId);
        if (!options.ignoreCancel) finishCancelledPrompt?.();
      });

    const connection = agent.connect(
      acp.ndJsonStream(
        Writable.toWeb(child.stdout) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdin) as ReadableStream<Uint8Array>,
      ),
    );
    child.attach(connection);
    return child;
  };
}

function emptyState(): FakeAgentState {
  return {
    cancelled: [],
    closeCount: 0,
    createdCwds: [],
    killSignals: [],
    launched: [],
    prompts: [],
    resumed: [],
    selectedModels: [],
    sessionMetas: [],
  };
}

function sessionOptions(
  overrides: Partial<CreateSessionOptions> = {},
): CreateSessionOptions {
  return {
    threadId: "thr-test",
    cwd: "/work",
    model: "model-b",
    permissionMode: "ask",
    reasoningEffort: "default",
    agentRole: "chief_of_staff",
    ...overrides,
  };
}

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  const timeoutAt = Date.now() + 2_000;
  while (Date.now() < timeoutAt) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for fake ACP event");
}

test("parseModelList handles Grok and labelled ACP model output", () => {
  assert.deepEqual(
    parseModelList(
      [
        "Default model: grok-4.6",
        "Available models:",
        "* grok-4.6 (default)",
        "- grok-4.5",
        "vendor/model-a - Model A (current)",
      ].join("\n"),
    ),
    [
      { id: "grok-4.6", name: "grok-4.6", isDefault: true },
      { id: "grok-4.5", name: "grok-4.5", isDefault: false },
      { id: "vendor/model-a", name: "Model A", isDefault: false },
    ],
  );
});

test("parseModelList bounds, validates, and deterministically deduplicates hostile output", () => {
  const oversizedAsciiId = "i".repeat(257);
  const oversizedUtf8Id = "界".repeat(86);
  const oversizedAsciiName = "n".repeat(513);
  const oversizedUtf8Name = "界".repeat(171);
  const output = [
    "Default model: model-299",
    "duplicate - First label",
    "duplicate - Later label (default)",
    `* ${oversizedAsciiId}`,
    `* ${oversizedUtf8Id}`,
    `bad-ascii-name - ${oversizedAsciiName}`,
    `bad-utf8-name - ${oversizedUtf8Name}`,
    ...Array.from({ length: 300 }, (_, index) => `model-${index} - Model ${index}`),
  ].join("\n");

  const models = parseModelList(output);
  assert.equal(models.length, 256);
  assert.deepEqual(models[0], {
    id: "duplicate",
    name: "First label",
    isDefault: true,
  });
  assert.equal(models[1]?.id, "model-0");
  assert.equal(models.at(-1)?.id, "model-254");
  assert.equal(models.some((model) => model.id === "model-299"), false);
  assert.equal(models.some((model) => model.id.startsWith("bad-")), false);
  assert.equal(models.filter((model) => model.id === "duplicate").length, 1);
  assert.deepEqual(parseModelList(output), models, "bounded parsing must be deterministic");

  const beyondScanBudget = `${"x".repeat(512 * 1024 + 1)}\n* too-late`;
  assert.deepEqual(parseModelList(beyondScanBudget), []);
});

test("native ACP model config is bounded, deduplicated, and selectable only when retained", async () => {
  const selectOptions: acp.SessionConfigSelectOption[] = [
    { value: "duplicate", name: "First label" },
    { value: "duplicate", name: "Later label" },
    { value: "i".repeat(257), name: "Oversized ASCII id" },
    { value: "界".repeat(86), name: "Oversized UTF-8 id" },
    { value: "bad-ascii-name", name: "n".repeat(513) },
    { value: "bad-utf8-name", name: "界".repeat(171) },
    ...Array.from({ length: 300 }, (_, index) => ({
      value: `native-${index}`,
      name: `Native ${index}`,
      _meta: index === 0
        ? { contextWindow: Number.MAX_VALUE, maxOutput: Number.POSITIVE_INFINITY }
        : undefined,
    })),
  ];
  const configOptions: acp.SessionConfigOption[] = [
    {
      id: "x".repeat(257),
      name: "Invalid model config",
      category: "model",
      type: "select",
      currentValue: "ignored",
      options: [{ value: "ignored", name: "Ignored" }],
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "native-299",
      options: selectOptions,
    },
  ];
  const state = emptyState();
  const provider = createAcpProvider({
    id: "acp-hostile-native-models",
    name: "Bounded native models",
    command: "fake-acp",
    models: [{ id: "fallback", name: "Fallback", isDefault: true }],
    spawn: createFakeSpawn(state, { configOptions }),
  });

  const models = await provider.listModels();
  assert.equal(models.length, 256);
  assert.deepEqual(models[0], {
    id: "duplicate",
    name: "First label",
    isDefault: true,
    reasoningEfforts: ["default"],
    defaultReasoningEffort: "default",
  });
  assert.equal(models.at(-1)?.id, "native-254");
  assert.equal(models.some((model) => model.id === "native-299"), false);
  assert.equal(models.some((model) => model.id.startsWith("bad-")), false);
  assert.equal(models.find((model) => model.id === "native-0")?.contextWindow, undefined);
  assert.equal(models.find((model) => model.id === "native-0")?.maxOutput, undefined);

  const retained = await provider.createSession(sessionOptions({ model: "native-254" }));
  assert.deepEqual(state.selectedModels, ["native-254"]);
  await retained.dispose();
  await assert.rejects(
    provider.createSession(sessionOptions({ model: "native-255" })),
    /does not advertise model/u,
  );
  const launchesBeforeOversizedSelection = state.launched.length;
  await assert.rejects(
    provider.createSession(sessionOptions({ model: "界".repeat(86) })),
    /model id.*256 UTF-8 bytes/iu,
  );
  assert.equal(
    state.launched.length,
    launchesBeforeOversizedSelection,
    "an invalid selection must be rejected before spawning an ACP process",
  );

  const lateModelState = emptyState();
  const lateModelProvider = createAcpProvider({
    id: "acp-late-native-model-config",
    name: "Bounded native config list",
    command: "fake-acp",
    models: [{ id: "fallback", name: "Fallback", isDefault: true }],
    spawn: createFakeSpawn(lateModelState, {
      configOptions: [
        ...Array.from({ length: 256 }, (_, index): acp.SessionConfigOption => ({
          id: `flag-${index}`,
          name: `Flag ${index}`,
          type: "boolean",
          currentValue: false,
        })),
        {
          id: "model",
          name: "Model beyond config scan limit",
          category: "model",
          type: "select",
          currentValue: "too-late",
          options: [{ value: "too-late", name: "Too late" }],
        },
      ],
    }),
  });
  assert.deepEqual(
    (await lateModelProvider.listModels()).map((model) => model.id),
    ["fallback"],
  );
});

test("passes only provider-declared ambient credentials without leaking unrelated secrets", async () => {
  const ambient = {
    PATH: "/ambient/bin",
    HOME: "/ambient/home",
    SSH_AUTH_SOCK: "/ambient/ssh-agent.sock",
    XAI_API_KEY: "ambient-xai",
    FF_GLM_API_KEY: "ambient-ff-glm",
    ZAI_API_KEY: "ambient-zai",
    ANTHROPIC_API_KEY: "ambient-anthropic",
    OPENAI_API_KEY: "ambient-openai",
    AWS_ACCESS_KEY_ID: "ambient-aws-access",
    AWS_SECRET_ACCESS_KEY: "ambient-aws-secret",
    AWS_SESSION_TOKEN: "ambient-aws-session",
    GITHUB_TOKEN: "ambient-github",
    FF_OVERRIDE_TEST: "ambient",
  } satisfies Record<string, string>;
  const previous = new Map(
    Object.keys(ambient).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, ambient);

  const state = emptyState();
  try {
    const provider = createAcpProvider({
      id: "acp-env-filter",
      name: "Env filter ACP",
      command: "fake-acp",
      args: ["serve"],
      env: {
        CUSTOM_VENDOR_TOKEN: "explicit-vendor-token",
        FF_OVERRIDE_TEST: "explicit",
      },
      spawn: createFakeSpawn(state),
    });
    const session = await provider.createSession(
      sessionOptions({ model: "default" }),
    );
    const env = state.launched.at(-1)?.env;
    assert.ok(env);

    assert.equal(env.PATH, "/ambient/bin");
    assert.equal(env.HOME, "/ambient/home");
    assert.equal(env.SSH_AUTH_SOCK, "/ambient/ssh-agent.sock");
    for (const name of [
      "XAI_API_KEY",
      "FF_GLM_API_KEY",
      "ZAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "GITHUB_TOKEN",
    ]) {
      assert.equal(env[name], undefined, `${name} must not be inherited`);
    }
    assert.equal(env.CUSTOM_VENDOR_TOKEN, "explicit-vendor-token");
    assert.equal(env.FF_OVERRIDE_TEST, "explicit");
    await session.dispose();

    const grokState = emptyState();
    const grokProvider = createAcpProvider({
      ...GROK_BUILD_PRESET,
      spawn: createFakeSpawn(grokState),
    });
    const grokSession = await grokProvider.createSession(
      sessionOptions({ model: "grok-4.6" }),
    );
    const grokEnv = grokState.launched.at(-1)?.env;
    assert.ok(grokEnv);
    assert.equal(grokEnv.XAI_API_KEY, "ambient-xai");
    assert.equal(grokEnv.OPENAI_API_KEY, undefined);
    await grokSession.dispose();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("redacts inherited and explicit credentials from ACP stderr and provider health", async () => {
  const inheritedSecret = "xai-inherited-must-not-leak";
  const explicitSecret = "vendor-explicit-must-not-leak";
  const previous = process.env.XAI_API_KEY;
  process.env.XAI_API_KEY = inheritedSecret;
  try {
    const provider = createAcpProvider({
      id: "acp-stderr-redaction",
      name: "ACP stderr redaction",
      command: "fake-acp",
      authMethodPreference: ["xai.api_key"],
      env: { CUSTOM_VENDOR_TOKEN: explicitSecret },
      spawn: () => {
        const child = new FakeChild(() => undefined);
        queueMicrotask(() => {
          child.stderr.write(`fatal auth ${inheritedSecret} / ${explicitSecret}`);
          child.complete(7);
        });
        return child;
      },
    });

    const health = await provider.health();
    assert.equal(health.ok, false);
    assert.match(health.detail, /\[REDACTED\]/u);
    assert.doesNotMatch(health.detail, new RegExp(inheritedSecret, "u"));
    assert.doesNotMatch(health.detail, new RegExp(explicitSecret, "u"));
  } finally {
    if (previous === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previous;
  }
});

test("streams thought, tool, permission, text and usage through the ff SPI", async () => {
  const state = emptyState();
  const provider = createAcpProvider({
    id: "acp-fake",
    name: "Fake ACP",
    command: "fake-acp",
    args: ["serve"],
    authMethodPreference: ["cached_token"],
    spawn: createFakeSpawn(state),
  });
  const session = await provider.createSession(
    sessionOptions({ systemPromptAppend: "Always add tests." }),
  );
  assert.equal(session.sessionId, "session-1");
  assert.equal(state.authenticatedWith, "cached_token");
  assert.deepEqual(state.selectedModels, ["model-b"]);

  const events: AgentEvent[] = [];
  const turn = session.prompt(
    { text: "Implement it", files: ["/work/README.md"] },
    (event) => events.push(event),
    new AbortController().signal,
  );
  const permission = await waitFor(() =>
    events.find((event): event is { type: "permission_request"; request: PermissionRequest } =>
      event.type === "permission_request",
    ),
  );
  assert.deepEqual(permission.request.options, ["allow_once", "deny_once"]);
  session.respondPermission(permission.request.requestId, "allow_once");

  const result = await turn;
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.usage, {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 3,
  });
  assert.deepEqual(state.permissionOutcome, {
    outcome: "selected",
    optionId: "yes",
  });
  assert.deepEqual(
    events.map((event) => event.type),
    [
      "thinking_delta",
      "tool_call",
      "tool_call_update",
      "permission_request",
      "permission_resolved",
      "tool_call_update",
      "text_delta",
      "usage",
    ],
  );
  assert.deepEqual(result.blocks, [
    { type: "thinking", text: "Careful thought" },
    {
      type: "tool_call",
      id: "tool-1",
      name: "write_file",
      title: "Write src/demo.ts",
      input: { path: "src/demo.ts", content: "ok" },
      status: "completed",
      output: "wrote src/demo.ts",
      locations: ["/work/src/demo.ts"],
    },
    { type: "text", text: "Done." },
  ]);
  assert.equal(state.prompts.length, 1);
  assert.match(
    (state.prompts[0]!.prompt[0] as acp.TextContent & { type: "text" }).text,
    /<system_instructions>\nAlways add tests\./u,
  );
  assert.deepEqual(state.prompts[0]!.prompt[2], {
    type: "resource_link",
    uri: "file:///work/README.md",
    name: "README.md",
    title: "README.md",
    description: "File attached from /work/README.md",
  });

  await session.dispose();
  await session.dispose();
  assert.equal(state.closeCount, 1);
});

test("converts ACP session-cumulative usage into durable per-turn deltas", async () => {
  const state = emptyState();
  const provider = createAcpProvider({
    id: "acp-fake",
    name: "Fake ACP",
    command: "fake-acp",
    spawn: createFakeSpawn(state, {
      usageByPrompt: [
        { totalTokens: 15, inputTokens: 10, outputTokens: 5, cachedReadTokens: 3 },
        { totalTokens: 36, inputTokens: 24, outputTokens: 12, cachedReadTokens: 8 },
      ],
    }),
  });
  const session = await provider.createSession(sessionOptions({ permissionMode: "auto" }));
  const first = await session.prompt(
    { text: "first" },
    () => undefined,
    new AbortController().signal,
  );
  const second = await session.prompt(
    { text: "second" },
    () => undefined,
    new AbortController().signal,
  );
  assert.deepEqual(first.usage, {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 3,
  });
  assert.deepEqual(second.usage, {
    inputTokens: 14,
    outputTokens: 7,
    cacheReadTokens: 5,
  });
  assert.deepEqual(session.usageCheckpoint, {
    inputTokens: 24,
    outputTokens: 12,
    cacheReadTokens: 8,
  });
  await session.dispose();
});

test("uses the durable usage baseline when an ACP session is resumed", async () => {
  const state = emptyState();
  const provider = createAcpProvider({
    id: "acp-fake",
    name: "Fake ACP",
    command: "fake-acp",
    capabilities: { resume: true },
    spawn: createFakeSpawn(state, {
      usageByPrompt: [
        { totalTokens: 36, inputTokens: 24, outputTokens: 12, cachedReadTokens: 8 },
      ],
    }),
  });
  const session = await provider.createSession(sessionOptions({
    resumeSessionId: "session-existing",
    permissionMode: "auto",
    resumeUsageBaseline: {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 3,
    },
  }));
  const result = await session.prompt(
    { text: "after restart" },
    () => undefined,
    new AbortController().signal,
  );
  assert.deepEqual(result.usage, {
    inputTokens: 14,
    outputTokens: 7,
    cacheReadTokens: 5,
  });
  assert.deepEqual(session.usageCheckpoint, {
    inputTokens: 24,
    outputTokens: 12,
    cacheReadTokens: 8,
  });
  assert.deepEqual(state.resumed, ["session-existing"]);
  await session.dispose();
});

test("drops a stale usage checkpoint when ACP resume falls back to a new session", async () => {
  const state = emptyState();
  const provider = createAcpProvider({
    id: "acp-fake",
    name: "Fake ACP",
    command: "fake-acp",
    capabilities: { resume: true },
    spawn: createFakeSpawn(state, {
      resumeFailure: true,
      usageByPrompt: [
        { totalTokens: 7, inputTokens: 4, outputTokens: 3, cachedReadTokens: 1 },
      ],
    }),
  });
  const session = await provider.createSession(sessionOptions({
    resumeSessionId: "stale-session",
    permissionMode: "auto",
    resumeUsageBaseline: {
      inputTokens: 1_000,
      outputTokens: 500,
      cacheReadTokens: 100,
    },
  }));
  const result = await session.prompt(
    { text: "new fallback session" },
    () => undefined,
    new AbortController().signal,
  );

  assert.deepEqual(state.resumed, ["stale-session"]);
  assert.deepEqual(result.usage, {
    inputTokens: 4,
    outputTokens: 3,
    cacheReadTokens: 1,
  });
  assert.deepEqual(session.usageCheckpoint, {
    inputTokens: 4,
    outputTokens: 3,
    cacheReadTokens: 1,
  });
  await session.dispose();
});

test("rejects an oversized ACP session id and reaps its transport", async () => {
  const state = emptyState();
  const provider = createAcpProvider({
    id: "acp-fake",
    name: "Fake ACP",
    command: "fake-acp",
    spawn: createFakeSpawn(state, { sessionId: "s".repeat(5 * 1024) }),
  });
  await assert.rejects(
    provider.createSession(sessionOptions()),
    /session id.*4096 bytes/iu,
  );
  assert.ok(state.killSignals.length > 0, "invalid session creation must reap the ACP child");
});

test("bounds aggregate ACP text, raw tool input, and tool output", async () => {
  const state = emptyState();
  const provider = createAcpProvider({
    id: "acp-bounds",
    name: "Bounded ACP",
    command: "fake-acp",
    spawn: createFakeSpawn(state, {
      thoughtText: "t".repeat(40),
      responseText: "r".repeat(40),
      rawInput: { path: "src/demo.ts", content: "x".repeat(200) },
      toolOutput: "o".repeat(200),
    }),
    maxTurnTextChars: 30,
    maxRawInputChars: 24,
    maxOutputChars: 256,
    maxAggregateToolOutputChars: 20,
  });
  const session = await provider.createSession(sessionOptions({ permissionMode: "auto" }));
  const result = await session.prompt(
    { text: "exercise bounds" },
    () => undefined,
    new AbortController().signal,
  );

  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /exceeds/u);
  const retainedText = result.blocks
    .filter((block) => block.type === "text" || block.type === "thinking")
    .reduce((total, block) => total + block.text.length, 0);
  assert.ok(retainedText <= 30);
  const tool = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(tool?.type === "tool_call");
  assert.equal(typeof tool.input, "string");
  assert.ok((tool.input as string).length <= 24);
  assert.ok((tool.output?.length ?? 0) <= 20);
  await session.dispose();
});

test("compacts escaped and unicode-heavy terminal blocks by UTF-8 JSON bytes while keeping the final answer", async () => {
  const state = emptyState();
  const hostilePayload = "\u0000\n\r\t\"\\😀".repeat(80_000);
  const finalAnswer = "FINAL_RESPONSE_🏁";
  const provider = createAcpProvider({
    id: "acp-json-byte-budget",
    name: "JSON byte bounded ACP",
    command: "fake-acp",
    spawn: createFakeSpawn(state, {
      thoughtText: hostilePayload,
      responseText: `Completed after large payload. ${finalAnswer}`,
      rawInput: { command: hostilePayload, nested: [hostilePayload.slice(0, 20_000)] },
      toolOutput: hostilePayload,
      toolTitle: "\u0000😀".repeat(1_000),
      toolLocations: Array.from({ length: 4 }, (_, index) =>
        `/work/${index}/${"\u0000😀".repeat(1_000)}`),
    }),
    maxTurnTextChars: 2 * 1024 * 1024,
    maxRawInputChars: 3 * 1024 * 1024,
    maxOutputChars: 1024 * 1024,
    maxAggregateToolOutputChars: 1024 * 1024,
    maxTransportLineBytes: 4 * 1024 * 1024,
  });
  const session = await provider.createSession(sessionOptions({ permissionMode: "auto" }));
  const result = await session.prompt(
    { text: "exercise UTF-8 JSON budget" },
    () => undefined,
    new AbortController().signal,
  );

  const encodedBytes = Buffer.byteLength(JSON.stringify(result.blocks), "utf8");
  assert.ok(encodedBytes <= 2_500 * 1024, `terminal blocks used ${encodedBytes} JSON bytes`);
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /persistence budget/u);
  assert.match(JSON.stringify(result.blocks), /truncated by ff/u);
  assert.ok(result.blocks.some((block) => block.type === "text" && block.text.includes(finalAnswer)));
  const tool = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(tool?.type === "tool_call");
  assert.equal(tool.id, "tool-1");
  assert.equal(tool.status, "completed");
  assert.ok(Buffer.byteLength(JSON.stringify(tool.input), "utf8") <= 1_024);
  assert.ok(Buffer.byteLength(JSON.stringify(tool.output), "utf8") <= 2_048);
  assert.ok(Buffer.byteLength(JSON.stringify(tool.name), "utf8") <= 256);
  assert.ok(Buffer.byteLength(JSON.stringify(tool.title), "utf8") <= 512);
  assert.ok((tool.locations ?? []).every((location) =>
    Buffer.byteLength(JSON.stringify(location), "utf8") <= 384));
  const idleSession = session as unknown as {
    currentBlocks: unknown[];
    tools: Map<string, unknown>;
    turnTextChars: number;
    rawInputChars: number;
    toolOutputChars: number;
    toolMetadataChars: number;
  };
  assert.deepEqual(idleSession.currentBlocks, [], "idle session must release the full vendor payload");
  assert.equal(idleSession.tools.size, 0, "idle session must release retained tool payloads");
  assert.deepEqual(
    [idleSession.turnTextChars, idleSession.rawInputChars, idleSession.toolOutputChars, idleSession.toolMetadataChars],
    [0, 0, 0, 0],
  );
  await session.dispose();
});

test("bounds ACP tool identity, title, and locations before retaining them", async () => {
  const metadataState = emptyState();
  const provider = createAcpProvider({
    id: "acp-metadata-bounds",
    name: "Metadata bounded ACP",
    command: "fake-acp",
    spawn: createFakeSpawn(metadataState, {
      toolName: "n".repeat(4_000),
      toolTitle: "t".repeat(20_000),
      toolLocations: Array.from(
        { length: 100 },
        (_, index) => `/work/${index}/${"p".repeat(8_000)}`,
      ),
    }),
  });
  const session = await provider.createSession(sessionOptions({ permissionMode: "auto" }));
  const result = await session.prompt(
    { text: "exercise metadata bounds" },
    () => undefined,
    new AbortController().signal,
  );

  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /tool metadata exceeds/u);
  const tool = result.blocks.find((block) => block.type === "tool_call");
  assert.ok(tool?.type === "tool_call");
  assert.ok(tool.name.length <= 512);
  assert.ok((tool.title?.length ?? 0) <= 4_096);
  assert.ok((tool.locations?.length ?? 0) <= 64);
  assert.ok((tool.locations ?? []).every((location) => location.length <= 4_096));
  assert.ok(JSON.stringify(tool).length < 300_000);
  await session.dispose();

  const identityState = emptyState();
  const identityProvider = createAcpProvider({
    id: "acp-identity-bounds",
    name: "Identity bounded ACP",
    command: "fake-acp",
    spawn: createFakeSpawn(identityState, { toolId: "i".repeat(10_000) }),
  });
  const identitySession = await identityProvider.createSession(
    sessionOptions({ permissionMode: "auto" }),
  );
  const identityResult = await identitySession.prompt(
    { text: "exercise identity bounds" },
    () => undefined,
    new AbortController().signal,
  );
  assert.equal(identityResult.stopReason, "error");
  assert.match(identityResult.errorMessage ?? "", /tool-call id exceeds/u);
  assert.equal(identityResult.blocks.some((block) => block.type === "tool_call"), false);
  await identitySession.dispose();
});

test("rejects and terminates an oversized ACP transport frame", async () => {
  const state = emptyState();
  const provider = createAcpProvider({
    id: "acp-frame-limit",
    name: "Frame limited ACP",
    command: "fake-acp",
    spawn: createFakeSpawn(state),
    maxTransportLineBytes: 64,
    requestTimeoutMs: 500,
  });

  await assert.rejects(
    provider.createSession(sessionOptions()),
    /exceeds 64 bytes|ACP agent exited/u,
  );
  assert.equal(state.killSignals.includes("SIGTERM"), true);
});

test("resumes an ACP session and cancels a running prompt", async () => {
  const state = emptyState();
  const provider = createAcpProvider({
    id: "acp-cancel",
    name: "Cancelable ACP",
    command: "fake-acp",
    spawn: createFakeSpawn(state, { blockPromptUntilCancel: true }),
    cancelGraceMs: 50,
    capabilities: { resume: true },
  });
  const session = await provider.createSession(
    sessionOptions({
      model: "default",
      resumeSessionId: "existing-session",
    }),
  );
  assert.equal(session.sessionId, "existing-session");
  assert.deepEqual(state.resumed, ["existing-session"]);

  const controller = new AbortController();
  const turn = session.prompt(
    { text: "Long task" },
    () => undefined,
    controller.signal,
  );
  await waitFor(() => (state.prompts.length > 0 ? true : undefined));
  controller.abort();
  const result = await turn;
  assert.equal(result.stopReason, "cancelled");
  await waitFor(() =>
    state.cancelled.includes("existing-session") ? true : undefined,
  );
  await session.dispose();
});

test("terminates a non-settling agent before releasing a cancelled turn", async () => {
  const state = emptyState();
  const provider = createAcpProvider({
    id: "acp-stubborn-cancel",
    name: "Stubborn cancel ACP",
    command: "fake-acp",
    spawn: createFakeSpawn(state, {
      blockPromptUntilCancel: true,
      ignoreCancel: true,
      ignoreClose: true,
    }),
    cancelGraceMs: 20,
  });
  const session = await provider.createSession(sessionOptions({ model: "default" }));
  const controller = new AbortController();
  const first = session.prompt(
    { text: "Keep editing" },
    () => undefined,
    controller.signal,
  );
  await waitFor(() => (state.prompts.length === 1 ? true : undefined));

  controller.abort();
  const result = await first;
  assert.equal(result.stopReason, "cancelled");
  assert.deepEqual(state.cancelled, [session.sessionId]);
  assert.equal(state.killSignals.includes("SIGTERM"), true);

  const events: AgentEvent[] = [];
  const next = await session.prompt(
    { text: "A second turn must not overlap" },
    (event) => events.push(event),
    new AbortController().signal,
  );
  assert.equal(next.stopReason, "error");
  assert.match(next.errorMessage ?? "", /did not settle/u);
  assert.equal(state.prompts.length, 1);
  assert.equal(events.at(-1)?.type, "error");
  await session.dispose();
});

test("terminates a non-settling agent when the prompt deadline expires", async () => {
  const state = emptyState();
  const provider = createAcpProvider({
    id: "acp-stubborn-timeout",
    name: "Stubborn timeout ACP",
    command: "fake-acp",
    spawn: createFakeSpawn(state, {
      blockPromptUntilCancel: true,
      ignoreCancel: true,
      ignoreClose: true,
    }),
    promptTimeoutMs: 20,
    cancelGraceMs: 20,
  });
  const session = await provider.createSession(sessionOptions({ model: "default" }));
  const events: AgentEvent[] = [];
  const result = await session.prompt(
    { text: "Never settles" },
    (event) => events.push(event),
    new AbortController().signal,
  );

  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /timed out after 20ms/u);
  assert.deepEqual(state.cancelled, [session.sessionId]);
  assert.equal(state.killSignals.includes("SIGTERM"), true);

  const next = await session.prompt(
    { text: "Must be rejected" },
    () => undefined,
    new AbortController().signal,
  );
  assert.equal(next.stopReason, "error");
  assert.match(next.errorMessage ?? "", /did not settle/u);
  assert.equal(state.prompts.length, 1);
  await session.dispose();
});

test("projectless Grok uses private cwd, denies permissions and rejects attachments", async () => {
  const state = emptyState();
  const provider = createGrokBuildProvider({ cwd: "/user-project", spawn: createFakeSpawn(state), authMethodPreference: ["cached_token"] });
  const session = await provider.createSession(sessionOptions({ model: "grok-4.6", cwd: "/private-chat", workspaceAccess: "none", permissionMode: "full_access" }));
  try {
    assert.equal(state.launched.at(-1)?.cwd, "/private-chat");
    assert.ok(state.launched.at(-1)?.args.includes("plan"));
    const attachment = await session.prompt({ text: "read", files: ["/user-project/secret"] }, () => {}, new AbortController().signal);
    assert.equal(attachment.stopReason, "error");
    assert.equal(state.prompts.length, 0);
    await session.prompt({ text: "hello" }, () => {}, new AbortController().signal);
    assert.match(JSON.stringify(state.prompts[0]?.prompt), /ordinary conversation without a project folder/);
    assert.notEqual(state.permissionOutcome && "optionId" in state.permissionOutcome ? state.permissionOutcome.optionId : undefined, "yes");
  } finally { await session.dispose(); }
});

test("Grok preset discovers models and builds Grok-compatible launch argv", async () => {
  const state = emptyState();
  const provider = createGrokBuildProvider({
    spawn: createFakeSpawn(state),
    authMethodPreference: ["cached_token"],
  });

  assert.deepEqual(await provider.listModels(), [
    {
      id: "grok-4.6",
      name: "grok-4.6",
      isDefault: true,
      reasoningEfforts: ["default", "low", "medium", "high", "xhigh"],
      defaultReasoningEffort: "default",
    },
    {
      id: "grok-4.5",
      name: "grok-4.5",
      isDefault: false,
      reasoningEfforts: ["default", "low", "medium", "high"],
      defaultReasoningEffort: "default",
    },
  ]);
  const session = await provider.createSession(
    sessionOptions({ model: "grok-4.6", permissionMode: "auto" }),
  );
  assert.deepEqual(state.launched.at(-1)?.args, [
    "--model",
    "grok-4.6",
    "--always-approve",
    "agent",
    "stdio",
  ]);
  assert.deepEqual(state.sessionMetas.at(-1), { yoloMode: true });

  const events: AgentEvent[] = [];
  const result = await session.prompt(
    { text: "Implement" },
    (event) => events.push(event),
    new AbortController().signal,
  );
  assert.equal(result.stopReason, "end_turn");
  assert.equal(
    events.some((event) => event.type === "permission_request"),
    false,
  );
  assert.equal(
    events.some((event) => event.type === "permission_resolved"),
    true,
  );
  assert.deepEqual(state.permissionOutcome, {
    outcome: "selected",
    optionId: "yes",
  });
  await session.dispose();

  const readOnly = await provider.createSession(
    sessionOptions({ model: "grok-4.6", permissionMode: "read_only" }),
  );
  assert.deepEqual(state.launched.at(-1)?.args, [
    "--model",
    "grok-4.6",
    "--permission-mode",
    "plan",
    "agent",
    "stdio",
  ]);
  await readOnly.dispose();

  const acceptEdits = await provider.createSession(
    sessionOptions({ model: "grok-4.6", permissionMode: "accept_edits" }),
  );
  assert.deepEqual(state.launched.at(-1)?.args, [
    "--model",
    "grok-4.6",
    "--permission-mode",
    "acceptEdits",
    "agent",
    "stdio",
  ]);
  await acceptEdits.dispose();

  const xhigh = await provider.createSession(
    sessionOptions({ model: "grok-4.6", reasoningEffort: "xhigh" }),
  );
  assert.deepEqual(state.launched.at(-1)?.args, [
    "--model",
    "grok-4.6",
    "--reasoning-effort",
    "xhigh",
    "agent",
    "stdio",
  ]);
  await xhigh.dispose();

  await assert.rejects(
    provider.createSession(sessionOptions({ model: "grok-4.5", reasoningEffort: "xhigh" })),
    /not supported/u,
  );
});

test("coalesces identical probes and serializes health with model discovery", async () => {
  const state = emptyState();
  const baseSpawn = createFakeSpawn(state);
  let activeProcesses = 0;
  let maxActiveProcesses = 0;
  const trackedSpawn: AcpSpawn = (command, args, options) => {
    const child = baseSpawn(command, args, options);
    activeProcesses += 1;
    maxActiveProcesses = Math.max(maxActiveProcesses, activeProcesses);
    child.once("close", () => { activeProcesses -= 1; });
    return child;
  };
  const provider = createAcpProvider({
    id: "acp-serialized-discovery",
    name: "Serialized discovery ACP",
    command: "fake-acp",
    args: ["serve"],
    modelCli: { listArgs: ["models"] },
    spawn: trackedSpawn,
  });

  const [firstHealth, firstModels, secondHealth, secondModels] = await Promise.all([
    provider.health(),
    provider.listModels(),
    provider.health(),
    provider.listModels(),
  ]);

  assert.equal(firstHealth.ok, true);
  assert.equal(secondHealth.ok, true);
  assert.deepEqual(secondHealth, firstHealth);
  assert.deepEqual(secondModels, firstModels);
  assert.deepEqual(firstModels.map((model) => model.id), ["grok-4.6", "grok-4.5"]);
  assert.equal(maxActiveProcesses, 1, "temporary ACP processes must never overlap per provider");
  assert.equal(activeProcesses, 0);
  assert.equal(state.launched.length, 2, "identical concurrent callers should share their probe");
});

test("model discovery waits for stdio close and includes output delivered after exit", async () => {
  const state = emptyState();
  const provider = createAcpProvider({
    id: "acp-late-models",
    name: "Late models",
    command: "late-models",
    models: [],
    modelCli: { listArgs: ["models"] },
    spawn: createFakeSpawn(state, {
      modelOutputAfterExit: true,
      modelOutput: "Default model: late-a\nAvailable models:\n  * late-a (default)\n  - late-b",
    }),
  });

  assert.deepEqual((await provider.listModels()).map((model) => model.id), ["late-a", "late-b"]);
});

test(
  "timed-out discovery terminates descendants that retain the transport pipes",
  { skip: process.platform === "win32" },
  async (t) => {
    const processInventoryAvailable = await new Promise<boolean>((resolveProbe) => {
      let probe;
      try {
        probe = spawn(
          "/bin/ps",
          process.platform === "darwin"
            ? ["-Eww", "-A", "-o", "pid=,ppid=,pgid=,command="]
            : ["eww", "-A", "-o", "pid=,ppid=,pgid=,command="],
          { stdio: "ignore" },
        );
      } catch {
        resolveProbe(false);
        return;
      }
      probe.once("error", () => resolveProbe(false));
      probe.once("close", (code) => resolveProbe(code === 0));
    });
    if (!processInventoryAvailable) {
      t.skip("the execution sandbox blocks local process inventory");
      return;
    }
    const provider = createAcpProvider({
      id: "acp-process-tree",
      name: "Process tree fixture",
      command: "/bin/sh",
      models: [{ id: "fallback", name: "Fallback", isDefault: true }],
      modelCli: {
        listArgs: [
          "-c",
          "printf 'Default model: orphan\\nAvailable models:\\n  * orphan (default)\\n'; sleep 30 & wait",
        ],
      },
      modelListTimeoutMs: 75,
      cancelGraceMs: 250,
    });

    const startedAt = Date.now();
    const models = await provider.listModels();
    const elapsedMs = Date.now() - startedAt;

    assert.deepEqual(models.map((model) => model.id), ["fallback"]);
    assert.ok(
      elapsedMs < 2_000,
      `process-tree cleanup took ${elapsedMs}ms; a descendant likely retained stdio`,
    );
  },
);

test(
  "terminates a marked descendant that escapes into its own process group",
  { skip: process.platform === "win32" },
  async (t) => {
    const processInventoryAvailable = await new Promise<boolean>((resolveProbe) => {
      let probe;
      try {
        probe = spawn("/bin/ps", ["-p", String(process.pid)], { stdio: "ignore" });
      } catch {
        resolveProbe(false);
        return;
      }
      probe.once("error", () => resolveProbe(false));
      probe.once("close", (code) => resolveProbe(code === 0));
    });
    if (!processInventoryAvailable) {
      t.skip("the execution sandbox blocks local process inventory");
      return;
    }
    const directory = await mkdtemp(resolve(tmpdir(), "ff-acp-escaped-tree-"));
    const pidPath = resolve(directory, "escaped.pid");
    let escapedPid: number | undefined;
    t.after(async () => {
      if (escapedPid) {
        try { process.kill(escapedPid, "SIGKILL"); } catch { /* already reaped */ }
      }
      await rm(directory, { recursive: true, force: true });
    });
    const childSource = "setInterval(() => undefined, 1000)";
    const launcherSource = [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      `const child = spawn(process.execPath, ['--eval', ${JSON.stringify(childSource)}], {`,
      "  detached: true,",
      "  stdio: 'ignore',",
      "  env: process.env,",
      "});",
      `writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));`,
      "child.unref();",
      "process.stdout.write('Default model: escaped\\nAvailable models:\\n  * escaped (default)\\n');",
    ].join("\n");
    const provider = createAcpProvider({
      id: "acp-escaped-process-tree",
      name: "Escaped process tree fixture",
      command: process.execPath,
      discoveryCwd: directory,
      models: [{ id: "fallback", name: "Fallback", isDefault: true }],
      modelCli: { listArgs: ["--eval", launcherSource] },
      // This case exercises cleanup after a successful short-lived discovery
      // command, not discovery timeout. Use the production discovery budget so
      // host scheduler load cannot divert it into the fallback-model branch.
      cancelGraceMs: 500,
    });

    assert.deepEqual((await provider.listModels()).map((model) => model.id), ["escaped"]);
    escapedPid = Number(await readFile(pidPath, "utf8"));
    assert.ok(Number.isSafeInteger(escapedPid) && escapedPid > 0);
    await waitFor(() => {
      try {
        process.kill(escapedPid!, 0);
        return undefined;
      } catch (error) {
        return error && typeof error === "object" && "code" in error && error.code === "ESRCH"
          ? true
          : undefined;
      }
    });
  },
);

test(
  "fails closed for a marker-cleared group after the ACP launcher exits",
  { skip: process.platform === "win32" },
  async (t) => {
    const processInventoryAvailable = await new Promise<boolean>((resolveProbe) => {
      let probe;
      try {
        probe = spawn(
          "/bin/ps",
          process.platform === "darwin"
            ? ["-Eww", "-A", "-o", "pid=,ppid=,pgid=,command="]
            : ["eww", "-A", "-o", "pid=,ppid=,pgid=,command="],
          { stdio: "ignore" },
        );
      } catch {
        resolveProbe(false);
        return;
      }
      probe.once("error", () => resolveProbe(false));
      probe.once("close", (code) => resolveProbe(code === 0));
    });
    if (!processInventoryAvailable) {
      t.skip("the execution sandbox blocks local process inventory");
      return;
    }
    const directory = await mkdtemp(resolve(tmpdir(), "ff-acp-marker-cleared-group-"));
    const pidPath = resolve(directory, "child.pid");
    let childPid: number | undefined;
    t.after(async () => {
      if (childPid) {
        try { process.kill(childPid, "SIGKILL"); } catch { /* already reaped */ }
      }
      await rm(directory, { recursive: true, force: true });
    });
    const childSource = "setInterval(() => undefined, 1000)";
    const launcherSource = [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const childEnv = { ...process.env };",
      "delete childEnv.FF_ACP_OWNER_TOKEN;",
      `const child = spawn(process.execPath, ['--eval', ${JSON.stringify(childSource)}], {`,
      "  stdio: 'ignore',",
      "  env: childEnv,",
      "});",
      `writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));`,
      "child.unref();",
      "process.stdout.write('Default model: same-group\\nAvailable models:\\n  * same-group (default)\\n');",
    ].join("\n");
    const provider = createAcpProvider({
      id: "acp-marker-cleared-group",
      name: "Marker-cleared process-group fixture",
      command: process.execPath,
      discoveryCwd: directory,
      models: [{ id: "fallback", name: "Fallback", isDefault: true }],
      modelCli: { listArgs: ["--eval", launcherSource] },
      modelListTimeoutMs: 100,
      cancelGraceMs: 500,
    });

    await assert.rejects(
      provider.listModels(),
      (error: unknown) => error instanceof Error
        && error.name === "AcpProcessOwnershipError"
        && "code" in error
        && error.code === "ACP_PROCESS_OWNERSHIP_LOST",
    );
    childPid = Number(await readFile(pidPath, "utf8"));
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0);
    assert.doesNotThrow(
      () => process.kill(childPid!, 0),
      "ambiguous markerless group must not be signalled after launcher exit",
    );
  },
);

test("health and model discovery surface process ownership loss while blocking new sessions", async () => {
  const signals: Array<NodeJS.Signals | number> = [];
  let launchCount = 0;
  const provider = createAcpProvider({
    id: "acp-unreaped-process",
    name: "Unreaped process fixture",
    command: "fixture",
    models: [{ id: "fallback", name: "Fallback", isDefault: true }],
    modelCli: { listArgs: ["models"] },
    modelListTimeoutMs: 10,
    cancelGraceMs: 10,
    spawn: () => {
      launchCount += 1;
      return new StubbornChild((signal) => signals.push(signal));
    },
  });

  const isOwnershipFailure = (error: unknown): boolean =>
    error instanceof Error
      && error.name === "AcpProcessOwnershipError"
      && "code" in error
      && error.code === "ACP_PROCESS_OWNERSHIP_LOST";
  const failedModelProbe = provider.listModels();
  const queuedHealthProbe = provider.health();
  await assert.rejects(failedModelProbe, isOwnershipFailure);
  await assert.rejects(queuedHealthProbe, isOwnershipFailure);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(launchCount, 1);

  await assert.rejects(provider.health(), isOwnershipFailure);
  await assert.rejects(
    provider.createSession(sessionOptions()),
    isOwnershipFailure,
  );
  assert.equal(launchCount, 1, "a poisoned provider must not launch another process");

  const healthSignals: Array<NodeJS.Signals | number> = [];
  let healthLaunchCount = 0;
  const healthProvider = createAcpProvider({
    id: "acp-unreaped-health-process",
    name: "Unreaped health fixture",
    command: "fixture",
    requestTimeoutMs: 10,
    cancelGraceMs: 10,
    spawn: () => {
      healthLaunchCount += 1;
      return new StubbornChild((signal) => healthSignals.push(signal));
    },
  });
  await assert.rejects(healthProvider.health(), isOwnershipFailure);
  assert.deepEqual(healthSignals, ["SIGTERM", "SIGKILL"]);
  await assert.rejects(healthProvider.listModels(), isOwnershipFailure);
  assert.equal(healthLaunchCount, 1, "health ownership poison must prevent model probing");
});

test("RunManager model and permission reconfiguration give ACP fresh non-resumed launches", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "ff-acp-model-switch-"));
  const state = emptyState();
  const provider = createGrokBuildProvider({
    spawn: createFakeSpawn(state),
    authMethodPreference: ["cached_token"],
  });
  const store = new Store(resolve(directory, "test.db"));
  const events = new EventHub();
  const manager = new RunManager(
    store,
    events,
    new Map([[provider.descriptor.id, provider]]),
    directory,
  );
  t.after(async () => {
    await manager.dispose();
    events.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const timestamp = nowIso();
  const project: Project = {
    id: newId.project(),
    name: "ACP switch fixture",
    path: directory,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const environment: Environment = {
    id: newId.environment(),
    projectId: project.id,
    kind: "checkout",
    path: directory,
    createdAt: timestamp,
  };
  const thread: Thread = {
    id: newId.thread(),
    projectId: project.id,
    environmentId: environment.id,
    mode: "chat",
    title: "Switch Grok model",
    providerId: provider.descriptor.id,
    model: "grok-4.6",
    permissionMode: "read_only",
    status: "idle",
    usage: { ...EMPTY_USAGE },
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  store.createProject(project);
  store.createEnvironment(environment);
  store.createThread(thread);

  await manager.send(thread.id, { text: "first turn" });
  await waitFor(() => manager.isRunning(thread.id) ? undefined : true);
  assert.equal(store.getThread(thread.id)?.providerSessionId, "session-1");
  // Reconfiguration health checks briefly initialize a flagless ACP transport;
  // select the real model-bound provider sessions for launch assertions.
  const agentLaunches = () => state.launched.filter((launch) => launch.args.includes("--model"));
  assert.deepEqual(agentLaunches()[0]?.args, [
    "--model",
    "grok-4.6",
    "--permission-mode",
    "plan",
    "agent",
    "stdio",
  ]);

  const switched = await manager.reconfigureModel(thread.id, "grok-4.5");
  assert.equal(switched.model, "grok-4.5");
  assert.equal(switched.providerSessionId, undefined);
  assert.deepEqual(state.resumed, []);
  assert.equal(state.closeCount, 1);

  await manager.send(thread.id, { text: "second turn" });
  await waitFor(() => manager.isRunning(thread.id) ? undefined : true);

  assert.equal(store.getThread(thread.id)?.providerSessionId, "session-2");
  assert.deepEqual(state.resumed, []);
  assert.equal(state.createdCwds.length, 2);
  assert.deepEqual(agentLaunches()[1]?.args, [
    "--model",
    "grok-4.5",
    "--permission-mode",
    "plan",
    "agent",
    "stdio",
  ]);

  const auto = await manager.reconfigureThread(thread.id, { permissionMode: "auto" });
  assert.equal(auto.model, "grok-4.5");
  assert.equal(auto.permissionMode, "auto");
  assert.equal(auto.providerSessionId, undefined);
  assert.equal(state.closeCount, 2);

  await manager.send(thread.id, { text: "third turn without prompts" });
  await waitFor(() => manager.isRunning(thread.id) ? undefined : true);

  assert.equal(store.getThread(thread.id)?.providerSessionId, "session-3");
  assert.deepEqual(state.resumed, []);
  assert.equal(state.createdCwds.length, 3);
  assert.deepEqual(agentLaunches()[2]?.args, [
    "--model",
    "grok-4.5",
    "--always-approve",
    "agent",
    "stdio",
  ]);
});

test("health reports an unavailable executable without throwing", async () => {
  const missing = Object.assign(new Error("spawn missing ENOENT"), {
    code: "ENOENT",
  });
  const provider = createAcpProvider({
    id: "acp-missing",
    name: "Missing ACP",
    command: "does-not-exist",
    spawn: () => {
      throw missing;
    },
  });
  assert.deepEqual(await provider.health(), {
    ok: false,
    detail: "does-not-exist not found",
  });
});
