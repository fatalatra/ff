import type {
  ContentBlock,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  ReasoningEffort,
  ThreadStatus,
  ToolCallStatus,
  Usage,
} from "./domain.js";

/**
 * Provider SPI. A provider is an agent backend (native GLM runtime, ACP agent like
 * Grok Build, ...). Core owns threads/messages/persistence; providers only produce
 * a stream of AgentEvents for a prompt and honour cancel/permission replies.
 */

export interface ModelInfo {
  id: string;
  name: string;
  /** Context window size in tokens, if known. */
  contextWindow?: number;
  /** Max output tokens, if known. */
  maxOutput?: number;
  isDefault?: boolean;
  /** Values the provider truthfully supports for this exact model. */
  reasoningEfforts?: ReasoningEffort[];
  /** Initial value for new threads. Defaults to `default`. */
  defaultReasoningEffort?: ReasoningEffort;
}

export interface ProviderCapabilities {
  /** Provider can resume a previous session by providerSessionId. */
  resume: boolean;
  /** Provider emits thinking/reasoning deltas. */
  thinking: boolean;
  /** Provider asks core for permission (vs. deciding itself). */
  permissions: boolean;
  /** Provider reports token usage. */
  usage: boolean;
}

export interface ProviderDescriptor {
  id: string; // e.g. "glm", "acp-grok"
  name: string; // e.g. "GLM Coding Plan", "Grok Build"
  kind: "native" | "acp";
  capabilities: ProviderCapabilities;
}

export interface ProviderHealth {
  /**
   * Whether core may attempt a provider run. This is an admission signal, not
   * proof that an upstream inference API is reachable or that authentication
   * will succeed. Consumers that describe connectivity must also inspect
   * `readiness`.
   */
  ok: boolean;
  /**
   * What health() actually established. `configured` means only local
   * prerequisites (for example a credential) were found; no upstream request
   * was made. Older providers may omit this field, in which case clients must
   * not infer more than the human-readable detail states.
   */
  readiness?: "configured" | "verified" | "unavailable";
  /**
   * Safe, non-secret name of the credential source when readiness is
   * `configured`. Providers must never put credential material in this field.
   */
  credentialSource?: string;
  /** Short human-readable status: "logged in as ...", "API key missing", "binary not found". */
  detail: string;
}

/** The orchestration role core assigns to a provider session. */
export type AgentRole = "chat" | "chief_of_staff" | "child";

/**
 * Whether a session is attached to a user-selected workspace.  `none` is for
 * ordinary, projectless chats: providers must not expose ff's file, shell, or
 * child-agent tools and core gives the provider a private empty directory.
 * This is an integration boundary, not an OS sandbox for third-party CLIs.
 */
export type WorkspaceAccess = "workspace" | "none";

/** A bounded, independent task a chief-of-staff session delegates to a child. */
export interface ChildAgentSpawnRequest {
  /**
   * Stable provider tool-call identity, scoped to the parent thread. Providers
   * must reuse it when replaying the same call after reconnect/restart.
   */
  requestId: string;
  task: string;
  title?: string;
  /** Defaults to the parent provider. */
  providerId?: string;
  /** Defaults to the parent model when the provider is unchanged. */
  model?: string;
  /** Defaults to read_only. */
  permissionMode?: PermissionMode;
  /** Create a dedicated Git worktree instead of sharing the parent environment. */
  isolate?: boolean;
}

/** Durable child-thread state returned to a provider orchestration tool. */
export interface ChildAgentInfo {
  threadId: string;
  parentId: string;
  title: string;
  status: ThreadStatus;
  providerId: string;
  model: string;
  /** Whole-child readiness, including accepted follow-ups that have not finished. */
  completionState?: "ready" | "pending" | "failed" | "unavailable";
  pendingQueueCount?: number;
  failedQueueCount?: number;
  /** Bounded latest answer only when there is no unfinished or failed work. */
  result?: string;
  error?: string;
}

/**
 * Core-owned child-agent runtime. Providers decide when spawning is appropriate
 * (and whether that action needs approval); core validates and runs the thread.
 */
export interface ChildAgentHost {
  spawn(request: ChildAgentSpawnRequest): Promise<ChildAgentInfo>;
  list(): ChildAgentInfo[];
  /** Wait for their currently active turns, then report readiness, including queued work. */
  wait(threadIds: string[] | undefined, signal: AbortSignal): Promise<ChildAgentInfo[]>;
}

export interface CreateSessionOptions {
  threadId: string;
  /** Absolute working directory the agent operates in. */
  cwd: string;
  model: string;
  permissionMode: PermissionMode;
  reasoningEffort: ReasoningEffort;
  /** Core-derived orchestration role; never provider/user asserted. */
  agentRole: AgentRole;
  /** Defaults to a normal user-selected workspace for backwards compatibility. */
  workspaceAccess?: WorkspaceAccess;
  /** Present only for a root chief-of-staff session. */
  childAgents?: ChildAgentHost;
  /** Resume an existing provider session, if capabilities.resume. */
  resumeSessionId?: string;
  /**
   * Core's last durable cumulative usage for that exact resumed session.
   * Providers whose wire protocol reports session totals use it to return a
   * per-turn delta instead of charging the whole session again.
   */
  resumeUsageBaseline?: Usage;
  /** Extra system instructions core wants injected (AGENTS.md content etc.). */
  systemPromptAppend?: string;
}

/** Prompt content core sends to a provider. Text plus optional attached file paths. */
export interface PromptInput {
  text: string;
  /** Absolute paths of files the user attached / @-mentioned. */
  files?: string[];
}

export type StopReason = "end_turn" | "cancelled" | "max_turns" | "error" | "refusal";

export interface TurnResult {
  stopReason: StopReason;
  /** Final assistant blocks for this turn (core persists them as one message). */
  blocks: ContentBlock[];
  usage?: Usage;
  errorMessage?: string;
  /** Stable provider failure code for lifecycle barriers and localized clients. */
  errorCode?: string;
}

/**
 * Streaming events a provider emits during a turn. Core forwards them over WS
 * to UIs and folds them into persisted messages at turn end.
 */
export type AgentEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_call"; id: string; name: string; title?: string; input: unknown; locations?: string[] }
  | { type: "tool_call_update"; id: string; status: ToolCallStatus; output?: string; locations?: string[] }
  | { type: "permission_request"; request: PermissionRequest }
  | { type: "permission_resolved"; requestId: string; decision: PermissionDecision }
  | { type: "usage"; usage: Usage }
  | { type: "status"; text: string }
  | { type: "error"; message: string };

export type EventSink = (event: AgentEvent) => void;

export interface ProviderSession {
  /** Provider-native session id (for resume). May be assigned lazily after first prompt. */
  readonly sessionId: string | undefined;
  /**
   * Last cumulative usage for this exact provider-native session. Core stores
   * it alongside sessionId so a resumed adapter can derive the next turn's
   * delta without confusing it with aggregate thread usage.
   */
  readonly usageCheckpoint?: Usage;
  /**
   * Run one turn. Resolves when the provider finishes (end_turn) or the signal aborts.
   * Must never throw for model/tool errors — return stopReason "error" instead.
   */
  prompt(input: PromptInput, sink: EventSink, signal: AbortSignal): Promise<TurnResult>;
  /** Answer a pending permission_request. */
  respondPermission(requestId: string, decision: PermissionDecision): void;
  /** Abort the running turn, if any. Idempotent. */
  cancel(): Promise<void>;
  /** Release process/network resources. Idempotent. */
  dispose(): Promise<void>;
}

export interface Provider {
  readonly descriptor: ProviderDescriptor;
  health(): Promise<ProviderHealth>;
  listModels(): Promise<ModelInfo[]>;
  createSession(opts: CreateSessionOptions): Promise<ProviderSession>;
}

/** Providers are registered with core through this factory (config is provider-specific). */
export type ProviderFactory = (config: Record<string, unknown>) => Provider;
