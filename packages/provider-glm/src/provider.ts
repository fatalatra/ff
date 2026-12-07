import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type {
  AgentEvent,
  ChildAgentHost,
  ChildAgentInfo,
  ChildAgentSpawnRequest,
  ContentBlock,
  CreateSessionOptions,
  EventSink,
  ModelInfo,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  PromptInput,
  Provider,
  ProviderDescriptor,
  ProviderHealth,
  ProviderSession,
  ToolCallBlock,
  TurnResult,
  Usage,
  GlmProviderConfig,
} from "@ff/shared";
import { addUsage, API_LIMITS, EMPTY_USAGE } from "@ff/shared";
import { createChatCompletion, type ApiMessage, type ApiToolCall, type FetchLike } from "./api.js";
import { secureReadBytes } from "./secure-files.js";
import {
  executeTool,
  isAbortError,
  ShellProcessOwnershipError,
  type ToolDefinition,
  type ToolExecutionResult,
  toolDefinitions,
  toolLocations,
  toolPermissionClass,
  toolTitle,
} from "./tools.js";

const DEFAULT_BASE_URL = "https://api.z.ai/api/coding/paas/v4";
const DEFAULT_MODEL = "glm-5.2";
const DEFAULT_MAX_TURNS = 200;
const DEFAULT_MAX_OUTPUT_TOKENS = 32_768;
const MAX_CREDENTIAL_FILE_BYTES = 1_000_000;
const MAX_ATTACHMENT_BYTES = 100_000;
const MAX_TOTAL_ATTACHMENT_BYTES = 300_000;
const MAX_ATTACHMENT_COUNT = 10;
const MAX_CHILD_AGENTS_IN_RESULT = 100;
const MAX_CHILD_AGENT_TOOL_OUTPUT = 48_000;
const MAX_PROMPT_CHARS = 640_000;
const MAX_TOOL_RESULT_CHARS = 96_000;
const MAX_SESSION_HISTORY_CHARS = 3 * 1024 * 1024;
const HISTORY_COMPACTION_TARGET_CHARS = 2_400_000;
const MAX_SESSION_MESSAGES = 180;
const MAX_TURN_BLOCK_BYTES = 3 * 1024 * 1024;
const TURN_COMPACTION_RESERVE_BYTES = 32 * 1024;
const MAX_COMPACTED_THINKING_JSON_BYTES = 64 * 1024;
const TURN_COMPACTION_MARKER = "Earlier GLM output was truncated by ff to keep this turn safe to persist.";
const INLINE_EARLIER_TRUNCATION_MARKER = "[earlier content truncated by ff]\n";
const INLINE_LATER_TRUNCATION_MARKER = "\n[later content truncated by ff]";
const HISTORY_COMPACTION_NOTICE = "Earlier completed turns were compacted locally to keep this session within its context budget.";

const BUILTIN_MODELS = [
  "glm-5.3",
  "glm-5.3-highspeed",
  "glm-5.3-flash",
  "glm-5.2",
  "glm-5.2-highspeed",
  "glm-5-turbo",
  "glm-4.7",
] as const;

export type CredentialEnvironment = Readonly<Record<string, string | undefined>>;

export interface ResolvedGlmCredential {
  apiKey?: string;
  source?: string;
}

export interface GlmProviderOptions extends GlmProviderConfig {
  /** Injectable HTTP transport for tests/embedders. Defaults to global fetch. */
  fetch?: FetchLike;
  /** @internal Injectable credential environment for deterministic tests/embedders. */
  credentialEnvironment?: CredentialEnvironment;
  /** @internal Injectable home directory for deterministic tests/embedders. */
  credentialHomeDirectory?: string;
}

interface ResolvedOptions {
  enabled: boolean;
  apiKey?: string;
  credentialSource?: string;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  maxTurns: number;
  maxOutputTokens: number;
  thinking: boolean;
  fetch: FetchLike;
}

interface PendingPermission {
  toolName: string;
  sink: EventSink;
  resolve: (decision: PermissionDecision) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}

export class GlmProvider implements Provider {
  readonly descriptor: ProviderDescriptor = {
    id: "glm",
    name: "GLM Coding Plan",
    kind: "native",
    capabilities: {
      resume: false,
      thinking: true,
      permissions: true,
      usage: true,
    },
  };

  private readonly options: ResolvedOptions;

  constructor(options: GlmProviderOptions = {}) {
    this.options = resolveOptions(options);
  }

  async health(): Promise<ProviderHealth> {
    if (!this.options.enabled) {
      return { ok: false, readiness: "unavailable", detail: "disabled by configuration" };
    }
    if (!this.options.apiKey) {
      if (!isTrustedZaiBaseUrl(this.options.baseUrl)) {
        return {
          ok: false,
          readiness: "unavailable",
          detail: "Credentials missing: custom endpoints require an explicit key in provider configuration, FF_GLM_API_KEY, ZAI_API_KEY, or ZHIPU_API_KEY",
        };
      }
      return {
        ok: false,
        readiness: "unavailable",
        detail: "Credentials missing (configure ff, FF_GLM_API_KEY, ZAI_API_KEY, ZHIPU_API_KEY, OpenCode, or Claude)",
      };
    }
    const credentialSource = this.options.credentialSource ?? "provider configuration";
    return {
      ok: true,
      readiness: "configured",
      credentialSource,
      detail: `Credential found from ${credentialSource}; API access has not been probed yet`,
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    const ids = unique([this.options.defaultModel, ...this.options.models, ...BUILTIN_MODELS]);
    return ids.map((id) => ({
      id,
      name: id.toUpperCase(),
      maxOutput: 131_072,
      isDefault: id === this.options.defaultModel,
      // Z.AI exposes a binary thinking.type control, not a graded effort
      // scale. `default` preserves provider configuration, `none` disables it,
      // and `high` explicitly enables it.
      reasoningEfforts: ["default", "none", "high"],
      defaultReasoningEffort: "default",
    }));
  }

  async createSession(options: CreateSessionOptions): Promise<ProviderSession> {
    if (!["default", "none", "high"].includes(options.reasoningEffort)) {
      throw new TypeError(`GLM does not support reasoning effort ${options.reasoningEffort}; use default, none, or high`);
    }
    return new GlmSession(this.options, options);
  }
}

/** Stable package-root factory used by core provider registration. */
export function createGlmProvider(config: GlmProviderOptions = {}): Provider {
  return new GlmProvider(config);
}

class GlmSession implements ProviderSession {
  readonly sessionId: string | undefined = undefined;

  private readonly messages: ApiMessage[];
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly alwaysAllowed = new Set<string>();
  private readonly alwaysDenied = new Set<string>();
  private readonly childAgents: ChildAgentHost | undefined;
  private readonly tools: ToolDefinition[];
  private runningController: AbortController | undefined;
  private disposed = false;

  constructor(
    private readonly provider: ResolvedOptions,
    private readonly options: CreateSessionOptions,
  ) {
    // Core only supplies the host to the lead session, but enforce the role at
    // the provider boundary as defense in depth: children cannot recursively
    // create grandchildren or inspect sibling orchestration state.
    this.childAgents = options.agentRole === "chief_of_staff" ? options.childAgents : undefined;
    this.tools = options.workspaceAccess === "none"
      ? []
      : toolDefinitions(Boolean(this.childAgents));
    this.messages = [{ role: "system", content: systemPrompt(options) }];
  }

  async prompt(input: PromptInput, sink: EventSink, signal: AbortSignal): Promise<TurnResult> {
    if (this.disposed) return this.errorResult("GLM session is disposed", sink);
    if (this.runningController) return this.errorResult("A turn is already running in this GLM session", sink);
    if (!this.provider.enabled) return this.errorResult("GLM provider is disabled", sink);
    if (!this.provider.apiKey) return this.errorResult("GLM API key is not configured", sink);

    const controller = new AbortController();
    this.runningController = controller;
    const combinedSignal = AbortSignal.any([signal, controller.signal]);
    compactSessionHistory(this.messages);
    const messageCheckpoint = this.messages.length;
    let usage = EMPTY_USAGE;
    let hasUsage = false;
    const blocks: ContentBlock[] = [];

    try {
      if (combinedSignal.aborted) return { stopReason: "cancelled", blocks };
      const userContent = await formatPromptInput(input, this.options.cwd, combinedSignal, this.options.workspaceAccess);
      if (userContent.length > MAX_PROMPT_CHARS) {
        throw new Error(`Prompt exceeds the ${MAX_PROMPT_CHARS}-character provider safety limit`);
      }
      this.messages.push({ role: "user", content: userContent });

      for (let iteration = 0; iteration < this.provider.maxTurns; iteration += 1) {
        assertSessionHistoryWithinBudget(this.messages);
        sink({ type: "status", text: iteration === 0 ? "Thinking" : "Continuing after tool results" });
        const completion = await createChatCompletion(
          this.provider.fetch,
          this.provider.baseUrl,
          this.provider.apiKey,
          {
            model: this.options.model || this.provider.defaultModel,
            messages: this.messages,
            tools: this.tools,
            maxTokens: this.provider.maxOutputTokens,
            thinking: this.provider.thinking,
            reasoningEffort: this.options.reasoningEffort,
            requestId: `ff-${randomUUID()}`,
          },
          combinedSignal,
          (text) => sink({ type: "text_delta", text }),
          (text) => sink({ type: "thinking_delta", text }),
        );

        if (completion.usage) {
          usage = addUsage(usage, completion.usage);
          hasUsage = true;
        }
        if (completion.reasoningContent) blocks.push({ type: "thinking", text: completion.reasoningContent });
        if (completion.content) blocks.push({ type: "text", text: completion.content });
        assertTurnBlocksWithinBudget(blocks);

        const assistantMessage: ApiMessage = {
          role: "assistant",
          content: completion.content,
          ...(completion.reasoningContent ? { reasoning_content: completion.reasoningContent } : {}),
          ...(completion.toolCalls.length > 0 ? { tool_calls: completion.toolCalls } : {}),
        };
        this.messages.push(assistantMessage);

        if (completion.toolCalls.length === 0) {
          const terminal = terminalResult(completion.finishReason, blocks, hasUsage ? usage : undefined);
          if (terminal.stopReason === "error" && terminal.errorMessage) sink({ type: "error", message: terminal.errorMessage });
          if (hasUsage) sink({ type: "usage", usage });
          return terminal;
        }

        for (const call of completion.toolCalls) {
          const toolMessage = await this.runToolCall(call, blocks, sink, combinedSignal);
          this.messages.push(toolMessage);
          assertTurnBlocksWithinBudget(blocks);
        }
      }

      const errorMessage = `GLM agent reached the configured tool-loop limit (${this.provider.maxTurns})`;
      sink({ type: "error", message: errorMessage });
      if (hasUsage) sink({ type: "usage", usage });
      return { stopReason: "max_turns", blocks, usage: hasUsage ? usage : undefined, errorMessage };
    } catch (error) {
      const ownershipLost = error instanceof ShellProcessOwnershipError;
      // Cleanup ownership is a stronger terminal fact than cancellation. A
      // cancel can race with process teardown, but it must never downgrade an
      // unverified descendant into an ordinary, reusable cancelled session.
      if (!ownershipLost && (combinedSignal.aborted || isAbortError(error))) {
        finalizeOpenToolBlocks(blocks, sink, "Cancelled");
        this.messages.length = messageCheckpoint;
        compactTerminalTurnIfNeeded(blocks);
        if (hasUsage) sink({ type: "usage", usage });
        return { stopReason: "cancelled", blocks, usage: hasUsage ? usage : undefined };
      }
      const message = boundedText(error instanceof Error ? error.message : String(error), 4_000);
      finalizeOpenToolBlocks(blocks, sink, `Failed: ${boundedText(message, 4_000)}`);
      this.messages.length = messageCheckpoint;
      blocks.push({ type: "error", message });
      compactTerminalTurnIfNeeded(blocks);
      sink({ type: "error", message });
      if (hasUsage) sink({ type: "usage", usage });
      return {
        stopReason: "error",
        blocks,
        usage: hasUsage ? usage : undefined,
        errorMessage: message,
        ...(ownershipLost ? { errorCode: error.code } : {}),
      };
    } finally {
      if (this.runningController === controller) this.runningController = undefined;
      this.rejectPendingPermissions(new DOMException("The turn has ended", "AbortError"));
    }
  }

  respondPermission(requestId: string, decision: PermissionDecision): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return;
    this.pendingPermissions.delete(requestId);
    pending.cleanup();
    // Delegation varies materially by task, provider, permissions, and
    // isolation. Never turn one spawn approval/denial into a remembered rule.
    if (toolPermissionClass(pending.toolName) !== "delegate") {
      if (decision === "allow_always") this.alwaysAllowed.add(pending.toolName);
      if (decision === "deny_always") this.alwaysDenied.add(pending.toolName);
    }
    pending.sink({ type: "permission_resolved", requestId, decision });
    pending.resolve(decision);
  }

  async cancel(): Promise<void> {
    this.runningController?.abort();
    this.rejectPendingPermissions(new DOMException("The operation was aborted", "AbortError"));
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.cancel();
    this.messages.length = 0;
  }

  private async runToolCall(
    call: ApiToolCall,
    blocks: ContentBlock[],
    sink: EventSink,
    signal: AbortSignal,
  ): Promise<ApiMessage> {
    const parsed = parseToolInput(call.function.arguments);
    const input = parsed.ok ? parsed.value : { raw_arguments: call.function.arguments };
    const title = toolTitle(call.function.name, input);
    const initialLocations = toolLocations(call.function.name, input, this.options.cwd);
    const block: ToolCallBlock = {
      type: "tool_call",
      id: call.id,
      name: call.function.name,
      title,
      input,
      status: "pending",
      locations: initialLocations,
    };
    blocks.push(block);
    sink({ type: "tool_call", id: call.id, name: call.function.name, title, input, locations: initialLocations });

    // Some upstreams can emit a stale/unsolicited tool call even when the
    // request advertised no tools. Never let that turn into a local action in
    // an ordinary projectless chat.
    if (this.options.workspaceAccess === "none") {
      const output = "Tools are unavailable because this chat has no project folder";
      updateToolBlock(block, "denied", output, undefined);
      sink({ type: "tool_call_update", id: call.id, status: "denied", output });
      return toolResultMessage(call.id, false, output);
    }

    if (!parsed.ok) {
      const output = boundedText(`Invalid JSON tool arguments: ${parsed.error}`, MAX_TOOL_RESULT_CHARS);
      updateToolBlock(block, "failed", output, initialLocations);
      sink({ type: "tool_call_update", id: call.id, status: "failed", output, locations: initialLocations });
      return toolResultMessage(call.id, false, output);
    }

    if (isChildAgentTool(call.function.name) && !this.childAgents) {
      const output = "Child-agent orchestration is unavailable in this session";
      updateToolBlock(block, "failed", output, initialLocations);
      sink({ type: "tool_call_update", id: call.id, status: "failed", output, locations: initialLocations });
      return toolResultMessage(call.id, false, output);
    }

    try {
      const permission = await this.authorizeTool(call, input, title, initialLocations, sink, signal);
      if (!permission.allowed) {
        const output = boundedText(permission.reason, MAX_TOOL_RESULT_CHARS);
        updateToolBlock(block, "denied", output, initialLocations);
        sink({ type: "tool_call_update", id: call.id, status: "denied", output, locations: initialLocations });
        return toolResultMessage(call.id, false, output);
      }

      updateToolBlock(block, "running", undefined, initialLocations);
      sink({ type: "tool_call_update", id: call.id, status: "running", locations: initialLocations });
      const result = isChildAgentTool(call.function.name) && this.childAgents
        ? await executeChildAgentTool(call.function.name, call.id, input, this.childAgents, signal)
        : await executeTool(call.function.name, input, this.options.cwd, signal);
      const locations = result.locations ?? initialLocations;
      const output = boundedText(result.output, MAX_TOOL_RESULT_CHARS);
      const status = result.ok ? "completed" : "failed";
      updateToolBlock(block, status, output, locations);
      sink({ type: "tool_call_update", id: call.id, status, output, locations });
      return toolResultMessage(call.id, result.ok, output);
    } catch (error) {
      if (block.status === "pending" || block.status === "running") {
        const output = error instanceof ShellProcessOwnershipError
          ? boundedText(`Failed: ${error.message}`, MAX_TOOL_RESULT_CHARS)
          : signal.aborted || isAbortError(error)
            ? "Cancelled"
            : boundedText(`Failed: ${error instanceof Error ? error.message : String(error)}`, MAX_TOOL_RESULT_CHARS);
        updateToolBlock(block, "failed", output, initialLocations);
        sink({ type: "tool_call_update", id: call.id, status: "failed", output, locations: initialLocations });
      }
      throw error;
    }
  }

  private async authorizeTool(
    call: ApiToolCall,
    input: unknown,
    title: string,
    locations: string[] | undefined,
    sink: EventSink,
    signal: AbortSignal,
  ): Promise<{ allowed: boolean; reason: string }> {
    const permissionClass = toolPermissionClass(call.function.name);
    if (!permissionClass || permissionClass === "read") return { allowed: true, reason: "" };
    if (permissionClass === "delegate") {
      const decision = await this.waitForPermission(
        {
          requestId: `perm_${randomUUID()}`,
          threadId: this.options.threadId,
          toolCall: {
            id: call.id,
            name: call.function.name,
            title,
            input,
            locations,
          },
          options: ["allow_once", "deny_once"],
        },
        sink,
        signal,
      );
      return decision === "allow_once"
        ? { allowed: true, reason: "" }
        : { allowed: false, reason: `User denied permission for ${call.function.name}` };
    }
    if (this.alwaysDenied.has(call.function.name)) {
      return { allowed: false, reason: `Permission denied by remembered decision for ${call.function.name}` };
    }
    if (this.alwaysAllowed.has(call.function.name)) return { allowed: true, reason: "" };
    if (this.options.permissionMode === "read_only") {
      return { allowed: false, reason: `Permission mode read_only denies ${call.function.name}` };
    }
    if (this.options.permissionMode === "auto") return { allowed: true, reason: "" };
    if (this.options.permissionMode === "accept_edits" && permissionClass === "edit") {
      return { allowed: true, reason: "" };
    }

    const decision = await this.waitForPermission(
      {
        requestId: `perm_${randomUUID()}`,
        threadId: this.options.threadId,
        toolCall: {
          id: call.id,
          name: call.function.name,
          title,
          input,
          locations,
        },
        options: ["allow_once", "allow_always", "deny_once", "deny_always"],
      },
      sink,
      signal,
    );
    return decision === "allow_once" || decision === "allow_always"
      ? { allowed: true, reason: "" }
      : { allowed: false, reason: `User denied permission for ${call.function.name}` };
  }

  private waitForPermission(request: PermissionRequest, sink: EventSink, signal: AbortSignal): Promise<PermissionDecision> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException("The operation was aborted", "AbortError"));
        return;
      }
      const onAbort = (): void => {
        const pending = this.pendingPermissions.get(request.requestId);
        if (!pending) return;
        this.pendingPermissions.delete(request.requestId);
        pending.cleanup();
        reject(new DOMException("The operation was aborted", "AbortError"));
      };
      const cleanup = (): void => signal.removeEventListener("abort", onAbort);
      this.pendingPermissions.set(request.requestId, {
        toolName: request.toolCall.name,
        sink,
        resolve,
        reject,
        cleanup,
      });
      signal.addEventListener("abort", onAbort, { once: true });
      sink({ type: "permission_request", request });
    });
  }

  private rejectPendingPermissions(error: unknown): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(requestId);
      pending.cleanup();
      pending.reject(error);
    }
  }

  private errorResult(message: string, sink: EventSink): TurnResult {
    const event: AgentEvent = { type: "error", message };
    sink(event);
    return { stopReason: "error", blocks: [{ type: "error", message }], errorMessage: message };
  }
}

function resolveOptions(options: GlmProviderOptions): ResolvedOptions {
  const baseUrl = nonEmpty(options.baseUrl)?.replace(/\/+$/u, "") ?? DEFAULT_BASE_URL;
  const credential = resolveGlmCredential(
    options.apiKey,
    options.credentialEnvironment ?? process.env,
    options.credentialHomeDirectory ?? homedir(),
    baseUrl,
  );
  const defaultModel = nonEmpty(options.defaultModel) ?? DEFAULT_MODEL;
  const configuredModels = Array.isArray(options.models) ? options.models.filter((model) => nonEmpty(model)).map((model) => model.trim()) : [];
  return {
    enabled: options.enabled !== false,
    apiKey: credential.apiKey,
    credentialSource: credential.source,
    baseUrl,
    defaultModel,
    models: configuredModels,
    maxTurns: boundedInteger(options.maxTurns, DEFAULT_MAX_TURNS, 1, 1000),
    maxOutputTokens: boundedInteger(options.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS, 1, 131_072),
    thinking: options.thinking !== false,
    fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
  };
}

/**
 * Resolve a Coding Plan credential without copying it into ff-owned storage.
 * Exported from this module (but not the package root) for deterministic tests.
 */
export function resolveGlmCredential(
  configuredApiKey: string | undefined,
  environment: CredentialEnvironment = process.env,
  homeDirectory = homedir(),
  baseUrl = DEFAULT_BASE_URL,
): ResolvedGlmCredential {
  const configured = nonEmpty(configuredApiKey);
  if (configured) return { apiKey: configured, source: "provider configuration" };

  const environmentSources = [
    ["FF_GLM_API_KEY", environment.FF_GLM_API_KEY],
    ["ZAI_API_KEY", environment.ZAI_API_KEY],
    ["ZHIPU_API_KEY", environment.ZHIPU_API_KEY],
  ] as const;
  for (const [source, value] of environmentSources) {
    const apiKey = nonEmpty(value);
    if (apiKey) return { apiKey, source };
  }

  // Credentials discovered from another CLI were not explicitly assigned to ff.
  // Never forward them to a custom endpoint; those endpoints must use a key from
  // ff configuration or one of the explicit environment variables above.
  if (!isTrustedZaiBaseUrl(baseUrl)) return {};

  const openCodeKey = openCodeCodingPlanApiKey(environment, homeDirectory);
  if (openCodeKey) return { apiKey: openCodeKey, source: "OpenCode Z.AI Coding Plan" };

  const claudeKey = claudeSettingsApiKey(homeDirectory);
  if (claudeKey) return { apiKey: claudeKey, source: "Claude Z.AI settings" };

  return {};
}

function isTrustedZaiBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && url.hostname === "api.z.ai"
      && (url.port === "" || url.port === "443")
      && url.username === ""
      && url.password === "";
  } catch {
    return false;
  }
}

function openCodeCodingPlanApiKey(environment: CredentialEnvironment, homeDirectory: string): string | undefined {
  const configuredDataDirectory = nonEmpty(environment.XDG_DATA_HOME);
  const dataDirectory = configuredDataDirectory && path.isAbsolute(configuredDataDirectory)
    ? configuredDataDirectory
    : path.join(homeDirectory, ".local", "share");
  const parsed = readSmallJsonObject(path.join(dataDirectory, "opencode", "auth.json"));
  if (!parsed) return undefined;
  const provider = parsed["zai-coding-plan"];
  if (!provider || typeof provider !== "object" || Array.isArray(provider)) return undefined;
  const values = provider as Record<string, unknown>;
  if (values.type !== "api") return undefined;
  return typeof values.key === "string" ? nonEmpty(values.key) : undefined;
}

function claudeSettingsApiKey(homeDirectory: string): string | undefined {
  try {
    const parsed = readSmallJsonObject(path.join(homeDirectory, ".claude", "settings.json"));
    if (!parsed) return undefined;
    const env = parsed.env;
    if (!env || typeof env !== "object" || Array.isArray(env)) return undefined;
    const values = env as Record<string, unknown>;
    const baseUrl = typeof values.ANTHROPIC_BASE_URL === "string" ? values.ANTHROPIC_BASE_URL : "";
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" || url.hostname !== "api.z.ai") return undefined;
    return typeof values.ANTHROPIC_AUTH_TOKEN === "string" ? nonEmpty(values.ANTHROPIC_AUTH_TOKEN) : undefined;
  } catch {
    return undefined;
  }
}

function readSmallJsonObject(filePath: string): Record<string, unknown> | undefined {
  try {
    const file = statSync(filePath);
    if (!file.isFile() || file.size > MAX_CREDENTIAL_FILE_BYTES) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function systemPrompt(options: CreateSessionOptions): string {
  const permissionInstruction: Record<PermissionMode, string> = {
    ask: "Edits and shell commands require explicit user approval.",
    accept_edits: "File edits are pre-approved; shell commands require explicit user approval.",
    auto: "Tools are pre-approved, but keep all changes scoped to the task.",
    read_only: "The workspace is read-only; edits and shell commands will be denied.",
  };
  const orchestrationInstruction = options.agentRole === "chief_of_staff" && options.childAgents
    ? [
        "You are the Chief of Staff and can delegate bounded independent work through real child-agent tools.",
        "Use spawn_child_agent to create an actual child thread, list_child_agents to inspect direct children, and wait_for_child_agents to collect completed results before synthesizing them.",
        "Every spawn requires a fresh user approval; approvals never carry over. Children share this workspace and are read-only by default; request isolate=true only for a separate git worktree. Use permission_mode=accept_edits for edits, and permission_mode=auto only for an explicitly trusted child that also needs shell access without prompts.",
        "Never claim a child was started or completed until the corresponding tool result confirms it.",
      ].join(" ")
    : undefined;
  const projectlessInstruction = options.workspaceAccess === "none"
    ? "This is an ordinary chat without a project folder. Do not use filesystem, shell, attachment, or child-agent tools; answer conversationally from the user's message only."
    : undefined;
  return [
    "You are a coding agent running inside ff.",
    options.workspaceAccess === "none" ? undefined : `Your workspace root is ${options.cwd}.`,
    options.workspaceAccess === "none" ? undefined : "Inspect the repository before changing it. Use the provided tools for every filesystem change and command; never claim that an operation succeeded without its tool result.",
    options.workspaceAccess === "none" ? undefined : "Keep reads targeted, make minimal coherent edits, and run relevant verification when permissions permit.",
    options.workspaceAccess === "none" ? undefined : "Paths supplied to file tools must remain inside the workspace.",
    permissionInstruction[options.permissionMode],
    projectlessInstruction,
    orchestrationInstruction,
    options.systemPromptAppend?.trim(),
  ]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
}

async function formatPromptInput(
  input: PromptInput,
  cwd: string,
  signal: AbortSignal,
  workspaceAccess: CreateSessionOptions["workspaceAccess"],
): Promise<string> {
  if (workspaceAccess === "none" && input.files?.length) {
    throw new Error("Attachments are unavailable because this chat has no project folder");
  }
  if (!input.files?.length) return input.text;
  const sections = [input.text, "\nExplicitly attached files:"];
  let totalBytes = 0;
  for (const suppliedPath of input.files.slice(0, MAX_ATTACHMENT_COUNT)) {
    if (signal.aborted) throw new DOMException("The operation was aborted", "AbortError");
    try {
      const remaining = Math.max(0, MAX_TOTAL_ATTACHMENT_BYTES - totalBytes);
      if (remaining === 0) {
        sections.push(`\n<file path=${JSON.stringify(suppliedPath)}>Omitted: attachment budget exhausted.</file>`);
        continue;
      }
      const maxBytes = Math.min(MAX_ATTACHMENT_BYTES, remaining);
      const { contents: selected, size } = await secureReadBytes(cwd, suppliedPath, maxBytes);
      totalBytes += selected.byteLength;
      if (selected.subarray(0, 8192).includes(0)) {
        sections.push(`\n<file path=${JSON.stringify(suppliedPath)}>Binary file (${size} bytes); content omitted.</file>`);
        continue;
      }
      const suffix = size > selected.byteLength ? `\n[truncated after ${selected.byteLength} bytes]` : "";
      sections.push(`\n<file path=${JSON.stringify(suppliedPath)}>\n${selected.toString("utf8")}${suffix}\n</file>`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const detail = /Symbolic links are not allowed/iu.test(message)
        ? "Symbolic-link attachments are not allowed."
        : /is not a regular file/iu.test(message)
          ? "Not a regular file."
          : `Unavailable: ${message}`;
      sections.push(`\n<file path=${JSON.stringify(suppliedPath)}>${detail}</file>`);
    }
  }
  if (input.files.length > MAX_ATTACHMENT_COUNT) {
    sections.push(`\n${input.files.length - MAX_ATTACHMENT_COUNT} attachment(s) omitted: limit is ${MAX_ATTACHMENT_COUNT}.`);
  }
  return sections.join("\n");
}

function parseToolInput(argumentsText: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    const value: unknown = JSON.parse(argumentsText || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, error: "arguments must decode to a JSON object" };
    }
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

type ChildAgentToolName = "spawn_child_agent" | "list_child_agents" | "wait_for_child_agents";

function isChildAgentTool(name: string): name is ChildAgentToolName {
  return name === "spawn_child_agent" || name === "list_child_agents" || name === "wait_for_child_agents";
}

async function executeChildAgentTool(
  name: ChildAgentToolName,
  toolCallId: string,
  input: unknown,
  host: ChildAgentHost,
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  if (signal.aborted) throw new DOMException("The operation was aborted", "AbortError");
  const args = input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
  try {
    switch (name) {
      case "spawn_child_agent": {
        const request: ChildAgentSpawnRequest = {
          requestId: toolCallId,
          task: requiredChildString(args, "task", 32_000),
          permissionMode: childPermissionMode(args.permission_mode),
          isolate: optionalChildBoolean(args, "isolate") ?? false,
        };
        const title = optionalChildString(args, "title", API_LIMITS.threadTitleChars);
        const providerId = optionalChildString(args, "provider_id", 128);
        const model = optionalChildString(args, "model", 256);
        if (title) request.title = title;
        if (providerId) request.providerId = providerId;
        if (model) request.model = model;
        const child = await host.spawn(request);
        if (signal.aborted) throw new DOMException("The operation was aborted", "AbortError");
        return { ok: true, output: serializeChildAgentOutput("child", [child]) };
      }
      case "list_child_agents": {
        const children = host.list();
        if (signal.aborted) throw new DOMException("The operation was aborted", "AbortError");
        return { ok: true, output: serializeChildAgentOutput("children", children) };
      }
      case "wait_for_child_agents": {
        const threadIds = optionalThreadIds(args.thread_ids);
        const children = await host.wait(threadIds, signal);
        if (signal.aborted) throw new DOMException("The operation was aborted", "AbortError");
        return { ok: true, output: serializeChildAgentOutput("children", children) };
      }
    }
  } catch (error) {
    if (signal.aborted || isAbortError(error)) throw error;
    return {
      ok: false,
      output: JSON.stringify({ error: redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 4_000) }),
    };
  }
}

function requiredChildString(args: Record<string, unknown>, key: string, maxLength: number): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${key} must be a non-empty string`);
  if (value.length > maxLength) throw new Error(`${key} exceeds ${maxLength} characters`);
  return value.trim();
}

function optionalChildString(args: Record<string, unknown>, key: string, maxLength: number): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  if (value.length > maxLength) throw new Error(`${key} exceeds ${maxLength} characters`);
  return value.trim() || undefined;
}

function optionalChildBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
  return value;
}

function childPermissionMode(value: unknown): PermissionMode {
  if (value === undefined) return "read_only";
  if (value === "read_only" || value === "ask" || value === "accept_edits" || value === "auto") return value;
  throw new Error("permission_mode must be read_only, ask, accept_edits, or auto");
}

function optionalThreadIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 12) {
    throw new Error("thread_ids must be an array containing at most 12 child thread IDs");
  }
  const ids = value.map((item) => {
    if (typeof item !== "string" || item.trim().length === 0 || item.length > 128) {
      throw new Error("each thread_ids entry must be a non-empty string no longer than 128 characters");
    }
    return item.trim();
  });
  return [...new Set(ids)];
}

function serializeChildAgentOutput(kind: "child" | "children", allChildren: ChildAgentInfo[]): string {
  let children = allChildren.slice(0, MAX_CHILD_AGENTS_IN_RESULT);
  let resultLimit = kind === "child" ? 16_000 : 2_000;
  while (true) {
    let fieldTruncated = false;
    const serializable = children.map((child) => {
      const result = boundedChildString(child.result, resultLimit);
      const error = boundedChildString(child.error, Math.min(resultLimit, 4_000));
      fieldTruncated ||= result.truncated || error.truncated;
      return {
        thread_id: boundedChildString(child.threadId, 240).value,
        parent_id: boundedChildString(child.parentId, 240).value,
        title: boundedChildString(child.title, 500).value,
        status: child.status,
        ...(child.completionState !== undefined ? { completion_state: child.completionState } : {}),
        ...(child.pendingQueueCount !== undefined ? { pending_queue_count: child.pendingQueueCount } : {}),
        ...(child.failedQueueCount !== undefined ? { failed_queue_count: child.failedQueueCount } : {}),
        provider_id: boundedChildString(child.providerId, 240).value,
        model: boundedChildString(child.model, 240).value,
        ...(result.value !== undefined ? { result: result.value } : {}),
        ...(error.value !== undefined ? { error: error.value } : {}),
      };
    });
    const omitted = allChildren.length - children.length;
    const payload = kind === "child"
      ? { child: serializable[0], truncated: fieldTruncated || omitted > 0 }
      : { children: serializable, ...(omitted > 0 ? { omitted } : {}), truncated: fieldTruncated || omitted > 0 };
    const json = JSON.stringify(payload);
    if (json.length <= MAX_CHILD_AGENT_TOOL_OUTPUT) return json;
    if (resultLimit > 256) {
      resultLimit = Math.max(256, Math.floor(resultLimit / 2));
      continue;
    }
    if (children.length > 1) {
      children = children.slice(0, Math.ceil(children.length / 2));
      continue;
    }
    return JSON.stringify({ error: "Child-agent result exceeded the tool output limit", truncated: true });
  }
}

function boundedChildString(value: string | undefined, maxLength: number): { value?: string; truncated: boolean } {
  if (value === undefined) return { truncated: false };
  const safe = redactSensitiveText(value);
  return safe.length <= maxLength
    ? { value: safe, truncated: false }
    : { value: `${safe.slice(0, Math.max(0, maxLength - 1))}…`, truncated: true };
}

function redactSensitiveText(value: string): string {
  const labelSource = [
    String.raw`(?:[a-z][a-z0-9]{0,31}_){1,4}(?:api_key|auth_token|access_token|refresh_token|secret_access_key|token|secret|password|private_key)`,
    String.raw`api[_-]?key`,
    String.raw`auth[_-]?token`,
    String.raw`access[_-]?token`,
    String.raw`refresh[_-]?token`,
    String.raw`secret[_-]?access[_-]?key`,
    "token",
    "secret",
    "password",
    "authorization",
    String.raw`private[_-]?key`,
  ].join("|");
  const label = String.raw`(?:["']?(?:${labelSource})["']?)`;
  const doubleQuotedAssignment = new RegExp(
    String.raw`(${label}\s*[:=]\s*)"(?:\\.|[^"\\\r\n])*"`,
    "giu",
  );
  const singleQuotedAssignment = new RegExp(
    String.raw`(${label}\s*[:=]\s*)'(?:\\.|[^'\\\r\n])*'`,
    "giu",
  );
  const unquotedAssignment = new RegExp(
    String.raw`(${label}\s*[:=]\s*)[^\s,;&}\]"']+`,
    "giu",
  );

  let safe = value
    .replace(
      /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\r\n]*PRIVATE KEY-----/giu,
      "[REDACTED PRIVATE KEY]",
    )
    .replace(/(\bBearer\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/giu, "$1[REDACTED]")
    .replace(doubleQuotedAssignment, '$1"[REDACTED]"')
    .replace(singleQuotedAssignment, "$1'[REDACTED]'")
    .replace(unquotedAssignment, "$1[REDACTED]");

  // Redact only well-known credential shapes here. Avoid treating every long
  // high-entropy identifier as a secret: child reports legitimately contain
  // hashes, thread IDs, and commit SHAs.
  for (const pattern of [
    /\b(?:sk-|xai[-_]|zai[-_])[a-z0-9][a-z0-9._-]{15,}\b/giu,
    /\bgh[pousr]_[a-z0-9]{20,}\b/giu,
    /\bgithub_pat_[a-z0-9_]{20,}\b/giu,
    /\bAKIA[0-9A-Z]{16}\b/gu,
    /\bAIza[0-9A-Za-z_-]{30,}\b/gu,
    /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/giu,
  ]) {
    safe = safe.replace(pattern, "[REDACTED CREDENTIAL]");
  }
  return safe;
}

function toolResultMessage(toolCallId: string, ok: boolean, output: string): ApiMessage {
  return { role: "tool", tool_call_id: toolCallId, content: JSON.stringify({ ok, output: boundedText(output, MAX_TOOL_RESULT_CHARS) }) };
}

function updateToolBlock(
  block: ToolCallBlock,
  status: ToolCallBlock["status"],
  output: string | undefined,
  locations: string[] | undefined,
): void {
  block.status = status;
  block.output = output;
  block.locations = locations;
}

function terminalResult(
  finishReason: string | undefined,
  blocks: ContentBlock[],
  usage: Usage | undefined,
): TurnResult {
  switch (finishReason) {
    case undefined:
    case "stop":
      return { stopReason: "end_turn", blocks, usage };
    case "length":
      return { stopReason: "max_turns", blocks, usage, errorMessage: "GLM reached its output-token limit" };
    case "sensitive":
      return { stopReason: "refusal", blocks, usage, errorMessage: "GLM refused the request due to a safety policy" };
    case "tool_calls":
      return { stopReason: "error", blocks, usage, errorMessage: "GLM reported tool_calls without returning a tool call" };
    default:
      return { stopReason: "error", blocks, usage, errorMessage: `GLM stopped with reason: ${finishReason}` };
  }
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function boundedText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const suffix = "\n[truncated by ff provider safety limit]";
  return `${value.slice(0, Math.max(0, maxLength - suffix.length))}${suffix}`;
}

function turnBlockBytes(blocks: ContentBlock[]): number {
  return Buffer.byteLength(JSON.stringify(blocks), "utf8");
}

function jsonStringBytes(value: string): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function sliceWithoutBrokenSurrogate(value: string, units: number, fromEnd: boolean): string {
  if (units <= 0) return "";
  if (fromEnd) {
    let start = Math.max(0, value.length - units);
    if (start < value.length && /[\uDC00-\uDFFF]/u.test(value[start]!)) start += 1;
    return value.slice(start);
  }
  let end = Math.min(value.length, units);
  if (end > 0 && /[\uD800-\uDBFF]/u.test(value[end - 1]!)) end -= 1;
  return value.slice(0, end);
}

/** Bounds the JSON representation, not merely UTF-8 source bytes (control characters expand on stringify). */
function boundedJsonString(value: string, maxJsonBytes: number, fromEnd = false): string {
  if (maxJsonBytes <= 2) return "";
  if (jsonStringBytes(value) <= maxJsonBytes) return value;
  const marker = fromEnd ? INLINE_EARLIER_TRUNCATION_MARKER : INLINE_LATER_TRUNCATION_MARKER;
  if (jsonStringBytes(marker) > maxJsonBytes) return "";
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const slice = sliceWithoutBrokenSurrogate(value, middle, fromEnd);
    const candidate = fromEnd ? `${marker}${slice}` : `${slice}${marker}`;
    if (jsonStringBytes(candidate) <= maxJsonBytes) low = middle;
    else high = middle - 1;
  }
  const slice = sliceWithoutBrokenSurrogate(value, low, fromEnd);
  return fromEnd ? `${marker}${slice}` : `${slice}${marker}`;
}

function serializedToolInput(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? String(value) : serialized;
  } catch {
    return "[unserializable tool input]";
  }
}

function compactToolBlock(block: ToolCallBlock): ToolCallBlock {
  return {
    type: "tool_call",
    // IDs and terminal status are reconciliation keys and must remain exact.
    id: block.id,
    status: block.status,
    name: boundedJsonString(block.name, 512),
    ...(block.title ? { title: boundedJsonString(block.title, 512) } : {}),
    input: boundedJsonString(serializedToolInput(block.input), 2_048),
    ...(block.output ? { output: boundedJsonString(block.output, 2_048) } : {}),
    ...(block.locations ? {
      locations: block.locations.slice(0, 8).map((location) => boundedJsonString(location, 512)),
    } : {}),
  };
}

function setTextWithinTurnBudget(
  blocks: ContentBlock[],
  index: number,
  value: string,
  maxTurnBytes: number,
  fromEnd: boolean,
): boolean {
  const block = blocks[index];
  if (!block || (block.type !== "text" && block.type !== "thinking")) return true;
  block.text = value;
  if (turnBlockBytes(blocks) <= maxTurnBytes) return true;

  block.text = "";
  let low = 0;
  let high = value.length;
  let best = "";
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const slice = sliceWithoutBrokenSurrogate(value, middle, fromEnd);
    const marker = fromEnd ? INLINE_EARLIER_TRUNCATION_MARKER : INLINE_LATER_TRUNCATION_MARKER;
    const candidate = fromEnd ? `${marker}${slice}` : `${slice}${marker}`;
    block.text = candidate;
    if (turnBlockBytes(blocks) <= maxTurnBytes) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  block.text = best;
  return false;
}

/**
 * Compacts in semantic priority order: tool reconciliation keys and errors,
 * newest answer text, older answer text, then (only if space remains) thinking.
 */
function compactTurnBlocks(blocks: ContentBlock[]): boolean {
  const originals = blocks.map((block) => block.type === "text" || block.type === "thinking" ? block.text : undefined);
  const compacted: ContentBlock[] = blocks.map((block) => {
    if (block.type === "text" || block.type === "thinking") return { ...block, text: "" };
    if (block.type === "error") return { ...block, message: boundedJsonString(block.message, 8_192, true) };
    return compactToolBlock(block);
  });
  compacted.push({ type: "error", message: TURN_COMPACTION_MARKER });

  const targetBytes = MAX_TURN_BLOCK_BYTES - TURN_COMPACTION_RESERVE_BYTES;
  if (turnBlockBytes(compacted) > targetBytes) {
    // It is mathematically impossible to retain every tool identity/status in
    // the persistence envelope. Fail closed with an explicit durable record.
    blocks.splice(0, blocks.length, {
      type: "error",
      message: `${TURN_COMPACTION_MARKER} Tool metadata alone exceeded the persistence limit.`,
    });
    return false;
  }

  // A final answer is normally the newest text block. Fill newest-to-oldest;
  // if a single answer must be shortened, retain its tail where conclusions
  // and summaries conventionally live.
  for (let index = compacted.length - 2; index >= 0; index -= 1) {
    const block = compacted[index];
    const original = originals[index];
    if (block?.type !== "text" || original === undefined) continue;
    if (!setTextWithinTurnBudget(compacted, index, original, targetBytes, true)) break;
  }

  // Reasoning is useful context but never displaces the final answer. Give it
  // a small, exact JSON-byte budget only after all retainable answer text.
  const thinkingTarget = Math.min(
    targetBytes,
    turnBlockBytes(compacted) + MAX_COMPACTED_THINKING_JSON_BYTES,
  );
  for (let index = compacted.length - 2; index >= 0; index -= 1) {
    const block = compacted[index];
    const original = originals[index];
    if (block?.type !== "thinking" || original === undefined) continue;
    if (!setTextWithinTurnBudget(compacted, index, original, thinkingTarget, true)) break;
  }

  blocks.splice(0, blocks.length, ...compacted);
  return true;
}

function compactTerminalTurnIfNeeded(blocks: ContentBlock[]): void {
  if (turnBlockBytes(blocks) <= MAX_TURN_BLOCK_BYTES) return;
  compactTurnBlocks(blocks);
  if (turnBlockBytes(blocks) <= MAX_TURN_BLOCK_BYTES) return;
  blocks.splice(0, blocks.length, { type: "error", message: TURN_COMPACTION_MARKER });
}

function assertTurnBlocksWithinBudget(blocks: ContentBlock[]): void {
  if (turnBlockBytes(blocks) <= MAX_TURN_BLOCK_BYTES) return;
  compactTurnBlocks(blocks);
  throw new Error(`GLM turn blocks exceeded the ${MAX_TURN_BLOCK_BYTES}-byte persistence limit`);
}

function finalizeOpenToolBlocks(blocks: ContentBlock[], sink: EventSink, output: string): void {
  for (const block of blocks) {
    if (block.type !== "tool_call" || (block.status !== "pending" && block.status !== "running")) continue;
    const safeOutput = boundedText(output, MAX_TOOL_RESULT_CHARS);
    updateToolBlock(block, "failed", safeOutput, block.locations);
    sink({ type: "tool_call_update", id: block.id, status: "failed", output: safeOutput, locations: block.locations });
  }
}

function compactSessionHistory(messages: ApiMessage[]): void {
  if (historySize(messages) <= HISTORY_COMPACTION_TARGET_CHARS && messages.length <= MAX_SESSION_MESSAGES) return;
  const system = messages[0];
  if (!system || system.role !== "system") throw new Error("GLM session history is missing its system message");

  const groups: ApiMessage[][] = [];
  for (const message of messages.slice(1)) {
    if (message.role === "user" || groups.length === 0) groups.push([]);
    groups.at(-1)?.push(message);
  }

  const retained: ApiMessage[][] = [];
  let retainedSize = messageSize(system) + HISTORY_COMPACTION_NOTICE.length;
  let retainedCount = 2;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index] ?? [];
    const groupSize = historySize(group);
    if (retained.length > 0 && (
      retainedSize + groupSize > HISTORY_COMPACTION_TARGET_CHARS
      || retainedCount + group.length > MAX_SESSION_MESSAGES
    )) break;
    if (retainedSize + groupSize > MAX_SESSION_HISTORY_CHARS) break;
    retained.unshift(group);
    retainedSize += groupSize;
    retainedCount += group.length;
  }

  const retainedMessages = retained.flat();
  const dropped = retainedMessages.length < messages.length - 1;
  messages.splice(
    0,
    messages.length,
    system,
    ...(dropped ? [{ role: "system" as const, content: HISTORY_COMPACTION_NOTICE }] : []),
    ...retainedMessages,
  );
}

function assertSessionHistoryWithinBudget(messages: ApiMessage[]): void {
  const size = historySize(messages);
  if (size > MAX_SESSION_HISTORY_CHARS || messages.length > MAX_SESSION_MESSAGES) {
    throw new Error(
      `GLM session context exceeded its local safety budget (${size} characters across ${messages.length} messages)`,
    );
  }
}

function historySize(messages: ApiMessage[]): number {
  return messages.reduce((total, message) => total + messageSize(message), 0);
}

function messageSize(message: ApiMessage): number {
  switch (message.role) {
    case "system":
    case "user":
    case "tool":
      return message.content.length + 64;
    case "assistant":
      return message.content.length
        + (message.reasoning_content?.length ?? 0)
        + (message.tool_calls?.reduce(
          (total, call) => total + call.id.length + call.function.name.length + call.function.arguments.length + 64,
          0,
        ) ?? 0)
        + 64;
  }
}
