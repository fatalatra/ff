/**
 * ff domain model. These types are the source of truth shared by core (daemon),
 * providers, CLI and web UI. Keep them JSON-serializable.
 */

export type ISODate = string;

/** Reserved internal project backing ordinary chats that have no chosen folder. */
export const PROJECTLESS_PROJECT_ID = "proj_projectless";

// ---------------------------------------------------------------------------
// Projects / Environments / Threads
// ---------------------------------------------------------------------------

export interface Project {
  id: string; // "proj_<ulid>"
  name: string;
  /** Absolute path of the repository root (primary checkout). */
  path: string;
  /** Remembered defaults used when spawning threads without explicit provider/model. */
  defaultProviderId?: string;
  defaultModel?: string;
  createdAt: ISODate;
  updatedAt: ISODate;
}

export type EnvironmentKind = "checkout" | "worktree";

export interface Environment {
  id: string; // "env_<ulid>"
  projectId: string;
  kind: EnvironmentKind;
  /** Absolute working directory of this environment. */
  path: string;
  /** Git branch checked out in this environment (worktrees always have one). */
  branch?: string;
  createdAt: ISODate;
}

export type ThreadStatus =
  | "idle" // no turn running
  | "running" // provider is producing a turn
  | "waiting_permission" // a tool call is blocked on user approval
  | "error" // last turn failed
  | "archived";

/** Persisted product role. Only chief roots may own direct child threads. */
export type ThreadMode = "chat" | "chief" | "child";

/**
 * Provider reasoning control. `default` deliberately means "do not override
 * the provider/model default"; the other values are only valid when exposed
 * by the selected ModelInfo.
 */
export type ReasoningEffort = "default" | "none" | "low" | "medium" | "high" | "xhigh";

export interface Thread {
  id: string; // "thr_<ulid>"
  projectId: string;
  environmentId: string;
  /** Parent thread that spawned this one (child threads report lifecycle to the parent). */
  parentId?: string;
  /** Root threads are chat/chief; a thread with parentId is always child. */
  mode: ThreadMode;
  title: string;
  providerId: string;
  model: string;
  permissionMode: PermissionMode;
  /** Persisted provider reasoning setting. Legacy clients may omit it. */
  reasoningEffort?: ReasoningEffort;
  status: ThreadStatus;
  /** Opaque provider-native session id, used to resume (e.g. ACP sessionId). */
  providerSessionId?: string;
  /**
   * Last cumulative usage reported by this exact provider session. This is a
   * provider-resume checkpoint, not the aggregate usage for the whole thread.
   */
  providerSessionUsage?: Usage;
  /** Aggregated usage across all turns. */
  usage: Usage;
  lastError?: string;
  createdAt: ISODate;
  updatedAt: ISODate;
}

/**
 * A durable follow-up waiting to become the next user turn for a thread.
 * Paths in `files` are canonical absolute paths confined to the thread's
 * registered environment by core before this record is persisted.
 */
export type QueuedTurnStatus = "pending" | "failed" | "delivered";

export interface QueuedTurn {
  id: string; // "qturn_<ulid>"
  threadId: string;
  /** Monotonic SQLite insertion identity. FIFO never uses wall-clock time. */
  sequence?: number;
  /** Content/status revision used by optimistic queue-edit CAS. */
  version: number;
  text: string;
  files?: string[];
  /** Client-generated or core-generated idempotency key, scoped to the thread. */
  clientMessageId?: string;
  /** Delivered tombstones are retained for idempotency but omitted from queue listings/events. */
  status: QueuedTurnStatus;
  /** Stable machine-readable failure code for a failed item. */
  errorCode?: string;
  /** Bounded diagnostic for a failed item. */
  error?: string;
  /** User message produced by a delivered item. */
  deliveredMessageId?: string;
  /** While present and in the future, automatic delivery is paused at this item. */
  editLeaseExpiresAt?: ISODate;
  createdAt: ISODate;
  updatedAt: ISODate;
  /** Wire-only legacy safeguard: displayed payload is a preview and must not be written back. */
  wireTruncated?: boolean;
  /** Wire-only flag: the failure diagnostic was shortened; prompt/files remain authoritative. */
  wireErrorTruncated?: boolean;
}

// ---------------------------------------------------------------------------
// Messages and content blocks
// ---------------------------------------------------------------------------

export type MessageRole = "user" | "assistant" | "system";

export interface Message {
  id: string; // "msg_<ulid>"
  threadId: string;
  role: MessageRole;
  blocks: ContentBlock[];
  /** Client-generated idempotency key for a user send, scoped to its thread. */
  clientMessageId?: string;
  /** Durable insertion order assigned by core storage (SQLite rowid). */
  sequence?: number;
  /** Usage for this single assistant turn, if known. */
  usage?: Usage;
  createdAt: ISODate;
}

export type ToolCallStatus = "pending" | "running" | "completed" | "failed" | "denied";

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ThinkingBlock {
  type: "thinking";
  text: string;
}

export interface ToolCallBlock {
  type: "tool_call";
  id: string;
  name: string;
  /** Human readable one-liner, e.g. "Read src/index.ts". */
  title?: string;
  input: unknown;
  status: ToolCallStatus;
  /** Text output or error message, truncated by the provider if huge. */
  output?: string;
  /** File paths touched by the tool, for UI diff views. */
  locations?: string[];
}

export interface ErrorBlock {
  type: "error";
  message: string;
}

export type ContentBlock = TextBlock | ThinkingBlock | ToolCallBlock | ErrorBlock;

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Tokens served from prompt cache, when the provider reports it. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Estimated cost in USD when known (subscription plans report 0/undefined). */
  costUsd?: number;
}

export const EMPTY_USAGE: Usage = { inputTokens: 0, outputTokens: 0 };

export const MAX_USAGE_VALUE = Number.MAX_SAFE_INTEGER;

function usageNumber(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative number`);
  }
  return Math.min(value, MAX_USAGE_VALUE);
}

/** Validate provider counters and cap values to a JSON-safe exact range. */
export function normalizeUsage(usage: Usage, label = "usage"): Usage {
  return {
    inputTokens: usageNumber(usage.inputTokens, `${label}.inputTokens`),
    outputTokens: usageNumber(usage.outputTokens, `${label}.outputTokens`),
    ...(usage.cacheReadTokens === undefined
      ? {}
      : { cacheReadTokens: usageNumber(usage.cacheReadTokens, `${label}.cacheReadTokens`) }),
    ...(usage.cacheWriteTokens === undefined
      ? {}
      : { cacheWriteTokens: usageNumber(usage.cacheWriteTokens, `${label}.cacheWriteTokens`) }),
    ...(usage.costUsd === undefined
      ? {}
      : { costUsd: usageNumber(usage.costUsd, `${label}.costUsd`) }),
  };
}

function addUsageNumber(a: number, b: number): number {
  return Math.min(MAX_USAGE_VALUE, a + b);
}

export function addUsage(a: Usage, b: Usage | undefined): Usage {
  const left = normalizeUsage(a, "usage accumulator");
  if (!b) return left;
  const right = normalizeUsage(b, "provider usage");
  return {
    inputTokens: addUsageNumber(left.inputTokens, right.inputTokens),
    outputTokens: addUsageNumber(left.outputTokens, right.outputTokens),
    cacheReadTokens: addUsageNumber(left.cacheReadTokens ?? 0, right.cacheReadTokens ?? 0),
    cacheWriteTokens: addUsageNumber(left.cacheWriteTokens ?? 0, right.cacheWriteTokens ?? 0),
    costUsd: addUsageNumber(left.costUsd ?? 0, right.costUsd ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

/**
 * - "ask": every write/exec tool call needs approval
 * - "accept_edits": file edits auto-approved, shell/network still ask
 * - "auto": all provider tool actions are approved without prompting
 * - "read_only": deny all mutating tools
 */
export type PermissionMode = "ask" | "accept_edits" | "auto" | "read_only";

export type PermissionDecision = "allow_once" | "allow_always" | "deny_once" | "deny_always";

export interface PermissionRequest {
  requestId: string;
  threadId: string;
  toolCall: Pick<ToolCallBlock, "id" | "name" | "title" | "input" | "locations">;
  /** Decisions the provider is able to honour for this request. */
  options: PermissionDecision[];
}
