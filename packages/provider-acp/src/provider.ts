import * as acp from "@agentclientprotocol/sdk";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  FF_VERSION,
  normalizeUsage,
  observeProcessInventory,
  posixProcessGroupPolicy,
  windowsEscalatedTreeCleanupVerified,
  windowsTreeSignalPolicy,
} from "@ff/shared";

import type {
  AgentEvent,
  ContentBlock as FfContentBlock,
  CreateSessionOptions,
  EventSink,
  ModelInfo,
  PermissionDecision,
  PermissionMode,
  Provider,
  ProviderCapabilities,
  ProviderDescriptor,
  ProviderFactory,
  ProviderHealth,
  ProviderSession,
  PromptInput,
  ReasoningEffort,
  StopReason,
  ToolCallBlock,
  ToolCallStatus,
  TurnResult,
  Usage,
} from "@ff/shared";

export const ACP_DEFAULT_MODEL_ID = "default";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MODEL_LIST_TIMEOUT_MS = 10_000;
const DEFAULT_CANCEL_GRACE_MS = 2_000;
const DEFAULT_MAX_OUTPUT_CHARS = 64 * 1024;
const DEFAULT_MAX_STDERR_CHARS = 16 * 1024;
const DEFAULT_MAX_TURN_TEXT_CHARS = 512 * 1024;
const DEFAULT_MAX_RAW_INPUT_CHARS = 64 * 1024;
const DEFAULT_MAX_AGGREGATE_TOOL_OUTPUT_CHARS = 512 * 1024;
const DEFAULT_MAX_TOOL_CALLS = 256;
const DEFAULT_MAX_TRANSPORT_LINE_BYTES = 2 * 1024 * 1024;
const MAX_DISCOVERED_MODELS = 256;
const MAX_MODEL_ID_CHARS = 256;
const MAX_MODEL_ID_UTF8_BYTES = 256;
const MAX_MODEL_NAME_CHARS = 512;
const MAX_MODEL_NAME_UTF8_BYTES = 512;
const MAX_MODEL_LIST_SCAN_CHARS = 512 * 1024;
const MAX_MODEL_LIST_LINES = 4_096;
const MAX_MODEL_LIST_LINE_CHARS = 4_096;
const MAX_MODEL_CANDIDATES_TO_SCAN = 4_096;
const MAX_CONFIG_OPTIONS_TO_SCAN = 256;
const MAX_SELECT_OPTIONS_TO_SCAN = 4_096;
const MAX_TOOL_ID_CHARS = 2_048;
const MAX_TOOL_NAME_CHARS = 512;
const MAX_TOOL_TITLE_CHARS = 4_096;
const MAX_TOOL_LOCATION_CHARS = 4_096;
const MAX_TOOL_LOCATIONS = 64;
const MAX_AGGREGATE_TOOL_METADATA_CHARS = 256 * 1024;
// Core replaces an individual message above 3 MiB. Keep half a MiB of room
// for the Message envelope, usage and future protocol fields.
const MAX_TERMINAL_BLOCK_JSON_BYTES = 2_500 * 1024;
const MAX_TOOL_ID_JSON_BYTES = 2_048;
const MAX_COMPACTED_TEXT_JSON_BYTES = 384 * 1024;
const MAX_COMPACTED_THINKING_JSON_BYTES = 64 * 1024;
const ACP_TURN_TRUNCATION_MESSAGE =
  "ACP turn content was truncated by ff to fit the persistence budget; the newest answer and tool identities/statuses were preserved.";
const ACP_FIELD_TRUNCATION_MARKER = "…[truncated by ff]";
const ACP_OWNER_TOKEN_ENV = "FF_ACP_OWNER_TOKEN";
const PROCESS_SCAN_TIMEOUT_MS = 2_000;
const execFileAsync = promisify(execFile);

class AcpProcessOwnershipError extends Error {
  readonly code = "ACP_PROCESS_OWNERSHIP_LOST";

  constructor(detail: string) {
    super(`ACP process cleanup could not be verified: ${detail}. Restart ff before starting another agent.`);
    this.name = "AcpProcessOwnershipError";
  }
}

/**
 * Portable ACP containment covers the launcher's original POSIX process group
 * independently of environment state, plus descendants that retain
 * FF_ACP_OWNER_TOKEN after moving to another group/session. A deliberately
 * hostile descendant that both calls setsid(2), deletes the marker, and
 * outlives/reparents away from the launcher cannot be correlated afterwards by
 * Node on both macOS and Linux. Strict containment of that case requires a
 * native supervisor (such as Linux cgroups/pidfds or a macOS process helper).
 * Inventory denial and ambiguous PID/PGID reuse fail closed. A negative-pid
 * signal is allowed only when read-only inventory confirms a live group while
 * the original launcher stays alive across the scan; after launcher exit only
 * individually marker-attributed descendants can be signalled portably.
 * Windows keeps trusted normal CLI exit working, but cancellation/timeout tree
 * proof requires a successful taskkill /T (or /T /F escalation). Strict proof
 * for already-exited Windows roots requires a native Job Object supervisor.
 */

const processOwnershipFailures = new WeakMap<
  AcpProviderConfig,
  AcpProcessOwnershipError
>();

function recordProcessOwnershipFailure(
  config: AcpProviderConfig,
  error: unknown,
): void {
  if (error instanceof AcpProcessOwnershipError) {
    processOwnershipFailures.set(config, error);
  }
}

export interface AcpSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Minimal child-process contract; intentionally injectable for deterministic tests. */
export interface AcpChildProcess {
  /**
   * OS pid when available. The built-in launcher starts a dedicated POSIX
   * process group whose id is this pid so cancellation can own descendants.
   */
  readonly pid?: number;
  /** Marker inherited by descendants, including processes that leave the root PGID. */
  readonly ownedProcessToken?: string;
  /** Dedicated POSIX PGID created by the built-in launcher. */
  readonly ownedProcessGroupId?: number;
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
}

export type AcpSpawn = (
  command: string,
  args: readonly string[],
  options: AcpSpawnOptions,
) => AcpChildProcess;

export interface AcpModelCliConfig {
  /** Arguments used for a short-lived model-list command, for example `["models"]`. */
  listArgs: string[];
  /** Launch flag used to choose a model, for example `--model`. */
  selectFlag?: string;
  /** Preferred ordering for model ids returned by the list command. */
  primaryModels?: string[];
  /** Put the selection before or after the ACP server arguments. Defaults to before. */
  selectFlagPlacement?: "before" | "after";
}

export interface AcpPermissionCliConfig {
  /** Extra launch args for each ff permission mode. */
  ask?: string[];
  acceptEdits?: string[];
  auto?: string[];
  readOnly?: string[];
  /** Insert permission args after this many base args. Defaults to zero. */
  insertAfterArgs?: number;
}

export interface AcpReasoningCliConfig {
  /** CLI flag used before the agent subcommand, e.g. --reasoning-effort. */
  flag: string;
  /** Explicit values supported when a model has no narrower override. */
  efforts: ReasoningEffort[];
  /** Exact model-specific capability overrides. */
  modelEfforts?: Record<string, ReasoningEffort[]>;
  defaultEffort?: ReasoningEffort;
  /** Insert after this many base args. Defaults to zero. */
  insertAfterArgs?: number;
}

export interface AcpProviderConfig {
  id: string;
  name: string;
  command: string;
  args?: string[];
  /** Fixed process cwd. Thread cwd is used when omitted. */
  cwd?: string;
  /**
   * Explicit environment additions. Non-secret ambient process variables are
   * inherited; entries here (including credentials) are passed verbatim and
   * take precedence over ambient values.
   */
  env?: Record<string, string>;
  models?: ModelInfo[];
  defaultModel?: string;
  /** Model discovery working directory. Defaults to the provider cwd or process.cwd(). */
  discoveryCwd?: string;
  /** Prefer a CLI model command; otherwise discover ACP session config options. */
  modelCli?: AcpModelCliConfig;
  permissionCli?: AcpPermissionCliConfig;
  reasoningCli?: AcpReasoningCliConfig;
  /** Agent-handled auth methods to try after initialize, in priority order. */
  authMethodPreference?: string[];
  requestTimeoutMs?: number;
  /** Optional whole-turn deadline. Omitted means coding turns have no wall-clock limit. */
  promptTimeoutMs?: number;
  modelListTimeoutMs?: number;
  cancelGraceMs?: number;
  maxOutputChars?: number;
  /** Aggregate assistant text/thinking retained for one turn. */
  maxTurnTextChars?: number;
  /** Maximum serialized rawInput retained for one tool call. */
  maxRawInputChars?: number;
  /** Aggregate tool output retained for one turn. */
  maxAggregateToolOutputChars?: number;
  /** Maximum tool calls retained for one turn. */
  maxToolCalls?: number;
  /** Maximum bytes in one ACP NDJSON frame. */
  maxTransportLineBytes?: number;
  capabilities?: Partial<ProviderCapabilities>;
  /** Test/embedding seam. Normal callers should leave this unset. */
  spawn?: AcpSpawn;
}

export const GROK_BUILD_PRESET: Readonly<AcpProviderConfig> = Object.freeze({
  id: "acp-grok",
  name: "Grok Build",
  command: "grok",
  args: ["agent", "stdio"],
  defaultModel: ACP_DEFAULT_MODEL_ID,
  models: [
    {
      id: ACP_DEFAULT_MODEL_ID,
      name: "Grok Build default",
      isDefault: true,
    },
  ],
  modelCli: {
    listArgs: ["models"],
    selectFlag: "--model",
    selectFlagPlacement: "before",
    primaryModels: ["grok-4.6", "grok-4.5", "grok-composer-2.5-fast"],
  },
  permissionCli: {
    acceptEdits: ["--permission-mode", "acceptEdits"],
    // Fast "auto" is the product's Full access. Grok's own `auto` mode is a
    // classifier that still prompts; Full access maps to always-approve/yolo.
    auto: ["--always-approve"],
    readOnly: ["--permission-mode", "plan"],
    // `--permission-mode` and `--always-approve` are top-level Grok flags
    // and must precede the `agent` command.
    insertAfterArgs: 0,
  },
  reasoningCli: {
    flag: "--reasoning-effort",
    efforts: ["default", "low", "medium", "high"],
    modelEfforts: {
      "grok-4.6": ["default", "low", "medium", "high", "xhigh"],
      "grok-4.5": ["default", "low", "medium", "high"],
    },
    defaultEffort: "default",
    insertAfterArgs: 0,
  },
  authMethodPreference: ["xai.api_key", "cached_token"],
  capabilities: { resume: true },
} satisfies AcpProviderConfig);

/**
 * Parses the common ACP-agent CLI formats, including Grok Build's bulleted
 * `grok models` output and `id - Display Name` lists.
 */
export function parseModelList(output: string): ModelInfo[] {
  const parsed: ModelInfo[] = [];
  const seen = new Set<string>();
  let declaredDefault: string | undefined;
  forEachBoundedModelLine(output, (sourceLine) => {
    const line = sourceLine.trim();
    if (!line) return true;

    const defaultMatch = /^default\s+model\s*:\s*(\S+)/iu.exec(line);
    if (defaultMatch?.[1]) {
      if (validModelId(defaultMatch[1])) declaredDefault = defaultMatch[1];
      return true;
    }

    const bullet = /^[*-]\s+(\S+)(?:\s+\(([^)]*)\))?$/u.exec(line);
    if (bullet?.[1]) {
      appendBoundedModel(parsed, seen, {
        id: bullet[1],
        name: bullet[1],
        isDefault: /\b(?:default|current)\b/iu.test(bullet[2] ?? ""),
      });
      return parsed.length < MAX_DISCOVERED_MODELS;
    }

    const labelled = /^(\S+)\s+-\s+(.+)$/u.exec(line);
    if (labelled?.[1] && labelled[2]) {
      appendBoundedModel(parsed, seen, {
        id: labelled[1],
        name: labelled[2].replace(/\s*\((?:default|current)\)\s*$/iu, ""),
        isDefault: /\((?:default|current)\)\s*$/iu.test(labelled[2]),
      });
      return parsed.length < MAX_DISCOVERED_MODELS;
    }

    // Provider/model ids are unambiguous; bare model ids are accepted only in
    // a list-looking line to avoid treating banners as models.
    if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+$/u.test(line)) {
      appendBoundedModel(parsed, seen, { id: line, name: line });
    }
    return parsed.length < MAX_DISCOVERED_MODELS;
  });
  return ensureOneDefault(parsed, declaredDefault);
}

function forEachBoundedModelLine(
  output: string,
  visitor: (line: string) => boolean,
): void {
  const scanEnd = Math.min(output.length, MAX_MODEL_LIST_SCAN_CHARS);
  let lineStart = 0;
  let lines = 0;
  for (let index = 0; index <= scanEnd && lines < MAX_MODEL_LIST_LINES; index += 1) {
    const atInputEnd = index === output.length;
    const atScanEnd = index === scanEnd;
    if (!atInputEnd && !atScanEnd && output.charCodeAt(index) !== 0x0a) continue;

    // Do not accept a partial line when hostile output exceeds the scan budget.
    if (atScanEnd && scanEnd < output.length && output.charCodeAt(index) !== 0x0a) return;
    let lineEnd = index;
    if (lineEnd > lineStart && output.charCodeAt(lineEnd - 1) === 0x0d) lineEnd -= 1;
    lines += 1;
    if (
      lineEnd - lineStart <= MAX_MODEL_LIST_LINE_CHARS
      && !visitor(output.slice(lineStart, lineEnd))
    ) return;
    lineStart = index + 1;
  }
}

function validBoundedModelText(
  value: unknown,
  maxChars: number,
  maxUtf8Bytes: number,
): value is string {
  return (
    typeof value === "string"
    && value.length > 0
    && value.length <= maxChars
    && Buffer.byteLength(value, "utf8") <= maxUtf8Bytes
  );
}

function validModelId(value: unknown): value is string {
  return validBoundedModelText(value, MAX_MODEL_ID_CHARS, MAX_MODEL_ID_UTF8_BYTES);
}

function validModelName(value: unknown): value is string {
  return validBoundedModelText(value, MAX_MODEL_NAME_CHARS, MAX_MODEL_NAME_UTF8_BYTES);
}

function appendBoundedModel(
  target: ModelInfo[],
  seen: Set<string>,
  candidate: ModelInfo,
): void {
  if (
    !candidate
    || typeof candidate !== "object"
    || target.length >= MAX_DISCOVERED_MODELS
    || !validModelId(candidate.id)
  ) return;
  const name = candidate.name || candidate.id;
  if (!validModelName(name) || seen.has(candidate.id)) return;
  seen.add(candidate.id);
  const contextWindow = Number.isSafeInteger(candidate.contextWindow)
    && (candidate.contextWindow ?? 0) > 0
    ? candidate.contextWindow
    : undefined;
  const maxOutput = Number.isSafeInteger(candidate.maxOutput)
    && (candidate.maxOutput ?? 0) > 0
    ? candidate.maxOutput
    : undefined;
  target.push({
    id: candidate.id,
    name,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutput === undefined ? {} : { maxOutput }),
    ...(candidate.isDefault === undefined ? {} : { isDefault: candidate.isDefault === true }),
  });
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: AcpSpawnOptions,
): AcpChildProcess {
  const ownedProcessToken = randomUUID();
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: { ...options.env, [ACP_OWNER_TOKEN_ENV]: ownedProcessToken },
    stdio: ["pipe", "pipe", "pipe"],
    // A coding agent can launch terminals, language servers, and other
    // grandchildren. Giving each owned agent its own POSIX process group lets
    // us terminate the complete tree without signalling ff itself.
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  return Object.assign(child, {
    ownedProcessToken,
    ownedProcessGroupId: process.platform === "win32" ? undefined : child.pid,
  });
}

function assertConfig(config: AcpProviderConfig): void {
  if (!config || typeof config !== "object") {
    throw new TypeError("ACP provider config must be an object");
  }
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(config.id)) {
    throw new TypeError(`Invalid ACP provider id: ${JSON.stringify(config.id)}`);
  }
  if (!config.name?.trim()) throw new TypeError("ACP provider name is required");
  if (!config.command?.trim()) throw new TypeError("ACP provider command is required");
  for (const [label, value] of [
    ["requestTimeoutMs", config.requestTimeoutMs],
    ["promptTimeoutMs", config.promptTimeoutMs],
    ["modelListTimeoutMs", config.modelListTimeoutMs],
    ["cancelGraceMs", config.cancelGraceMs],
    ["maxOutputChars", config.maxOutputChars],
  ] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
      throw new TypeError(`${label} must be a positive number`);
    }
  }
}

function cloneModels(models: readonly ModelInfo[]): ModelInfo[] {
  return models.map((model) => ({ ...model }));
}

function ensureOneDefault(models: readonly ModelInfo[], fallbackId?: string): ModelInfo[] {
  const boundedModels: ModelInfo[] = [];
  const seen = new Set<string>();
  let scanned = 0;
  for (const model of models) {
    scanned += 1;
    if (scanned > MAX_MODEL_CANDIDATES_TO_SCAN) break;
    appendBoundedModel(boundedModels, seen, model);
    if (boundedModels.length >= MAX_DISCOVERED_MODELS) break;
  }
  if (boundedModels.length === 0) return [];
  const preferred =
    (validModelId(fallbackId)
      ? boundedModels.find((model) => model.id === fallbackId)?.id
      : undefined) ??
    boundedModels.find((model) => model.isDefault)?.id ??
    boundedModels[0]!.id;
  return boundedModels.map((model) => ({ ...model, isDefault: model.id === preferred }));
}

export function formatAcpError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!error || typeof error !== "object" || !("data" in error)) return message;
  const data = (error as { data?: unknown }).data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return message;
  const rawCode = (data as { code?: unknown }).code;
  const code = typeof rawCode === "string" && /^[A-Z0-9_.-]{1,80}$/u.test(rawCode)
    ? rawCode
    : undefined;
  if (code === "FS_PERMISSION_DENIED") {
    return "ACP filesystem access denied (FS_PERMISSION_DENIED). The provider process cannot access the workspace or its own data directory; this is an OS/sandbox permission problem, not a model safety refusal.";
  }
  return code && !message.includes(code) ? `${message} (${code})` : message;
}

function errorText(error: unknown, config?: AcpProviderConfig): string {
  const formatted = formatAcpError(error);
  return boundedJsonString(config ? redactAcpSecrets(formatted, config) : formatted, 8 * 1024).value;
}

function validatedSessionId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value || jsonBytes(value) > 4 * 1024) {
    throw new Error(`${label} returned an invalid or oversized session id (maximum 4096 bytes)`);
  }
  return value;
}

function isMissingExecutable(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function bounded(text: string, maxChars: number): string {
  return boundedExact(text, maxChars);
}

function boundedExact(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const marker = "\n…[truncated]";
  if (maxChars <= marker.length) return marker.slice(0, maxChars);
  return `${text.slice(0, maxChars - marker.length)}${marker}`;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
}

function safePrefix(value: string, length: number): string {
  let end = Math.max(0, Math.min(length, value.length));
  if (end > 0 && /[\uD800-\uDBFF]/u.test(value[end - 1]!)) end -= 1;
  return value.slice(0, end);
}

function safeSuffix(value: string, length: number): string {
  let start = Math.max(0, value.length - Math.max(0, length));
  if (start < value.length && /[\uDC00-\uDFFF]/u.test(value[start]!)) start += 1;
  return value.slice(start);
}

/** Bound the JSON representation, including escaping overhead for controls. */
function boundedJsonString(
  value: string,
  maxBytes: number,
  keep: "start" | "end" = "start",
): { value: string; truncated: boolean } {
  if (jsonBytes(value) <= maxBytes) return { value, truncated: false };
  const marker = keep === "end"
    ? `${ACP_FIELD_TRUNCATION_MARKER}\n`
    : `\n${ACP_FIELD_TRUNCATION_MARKER}`;
  if (jsonBytes(marker) > maxBytes) return { value: "", truncated: true };
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const retained = keep === "end" ? safeSuffix(value, middle) : safePrefix(value, middle);
    const candidate = keep === "end" ? `${marker}${retained}` : `${retained}${marker}`;
    if (jsonBytes(candidate) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  const retained = keep === "end" ? safeSuffix(value, low) : safePrefix(value, low);
  return {
    value: keep === "end" ? `${marker}${retained}` : `${retained}${marker}`,
    truncated: true,
  };
}

function boundedJsonValue(value: unknown, maxBytes: number): { value: unknown; truncated: boolean } {
  try {
    if (jsonBytes(value) <= maxBytes) return { value, truncated: false };
  } catch {
    // Fall through to an explicit textual preview for cyclic/vendor objects.
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  const preview = boundedJsonString(serialized, maxBytes);
  return { value: preview.value, truncated: true };
}

function cloneBlock(block: FfContentBlock): FfContentBlock {
  if (block.type !== "tool_call") return { ...block };
  return {
    ...block,
    locations: block.locations ? [...block.locations] : undefined,
  };
}

function insertTruncationMarker(blocks: FfContentBlock[]): void {
  const marker: FfContentBlock = { type: "error", message: ACP_TURN_TRUNCATION_MESSAGE };
  const finalText = blocks.findLastIndex((block) => block.type === "text" && block.text.length > 0);
  if (finalText < 0) blocks.push(marker);
  else blocks.splice(finalText, 0, marker);
}

function compactTerminalBlocks(source: readonly FfContentBlock[]): {
  blocks: FfContentBlock[];
  truncated: boolean;
} {
  const cloned = source.map(cloneBlock);
  if (jsonBytes(cloned) <= MAX_TERMINAL_BLOCK_JSON_BYTES) {
    return { blocks: cloned, truncated: false };
  }

  let textRemaining = MAX_COMPACTED_TEXT_JSON_BYTES;
  let thinkingRemaining = MAX_COMPACTED_THINKING_JSON_BYTES;
  const compacted = source.map((block): FfContentBlock => {
    if (block.type === "text" || block.type === "thinking") {
      // Filled newest-first below so the terminal answer wins over old prose.
      return { type: block.type, text: "" };
    }
    if (block.type === "error") {
      return { type: "error", message: boundedJsonString(block.message, 8 * 1024).value };
    }
    const name = boundedJsonString(block.name, 256).value || "tool";
    const title = block.title === undefined
      ? undefined
      : boundedJsonString(block.title, 512).value || undefined;
    const input = boundedJsonValue(block.input, 1_024).value;
    const output = block.output === undefined
      ? undefined
      : boundedJsonString(block.output, 2_048, "end").value;
    const locations = block.locations
      ?.slice(0, 4)
      .map((location) => boundedJsonString(location, 384).value)
      .filter(Boolean);
    return {
      type: "tool_call",
      // IDs that enter currentBlocks are JSON-byte-bounded at ingestion and
      // stay exact here so later updates and core reconciliation remain safe.
      id: block.id,
      name,
      title,
      input,
      status: block.status,
      output,
      locations: locations?.length ? locations : undefined,
    };
  });

  for (let index = source.length - 1; index >= 0; index -= 1) {
    const original = source[index]!;
    const target = compacted[index]!;
    if (original.type !== "text" && original.type !== "thinking") continue;
    if (target.type !== original.type) continue;
    const remaining = original.type === "text" ? textRemaining : thinkingRemaining;
    if (remaining <= 0) continue;
    const retained = boundedJsonString(original.text, remaining, "end").value;
    target.text = retained;
    const used = jsonBytes(retained);
    if (original.type === "text") textRemaining = Math.max(0, textRemaining - used);
    else thinkingRemaining = Math.max(0, thinkingRemaining - used);
  }

  let result = compacted.filter((block) =>
    (block.type !== "text" && block.type !== "thinking") || block.text.length > 0);
  insertTruncationMarker(result);

  if (jsonBytes(result) > MAX_TERMINAL_BLOCK_JSON_BYTES) {
    // Pathological maximum-tool turns get a second semantic pass. Exact IDs
    // and statuses still survive; expendable payloads and old reasoning do not.
    const newestTextIndex = result.findLastIndex((block) => block.type === "text" && block.text.length > 0);
    result = result.flatMap((block, index): FfContentBlock[] => {
      if (block.type === "thinking") return [];
      if (block.type === "text") {
        if (index !== newestTextIndex) return [];
        return [{ type: "text", text: boundedJsonString(block.text, 64 * 1024, "end").value }];
      }
      if (block.type === "error") {
        return [{ type: "error", message: boundedJsonString(block.message, 2_048).value }];
      }
      return [{
        type: "tool_call",
        id: block.id,
        name: boundedJsonString(block.name, 96).value || "tool",
        input: ACP_FIELD_TRUNCATION_MARKER,
        status: block.status,
        ...(block.output === undefined ? {} : { output: ACP_FIELD_TRUNCATION_MARKER }),
      }];
    });
    if (!result.some((block) => block.type === "error" && block.message === ACP_TURN_TRUNCATION_MESSAGE)) {
      insertTruncationMarker(result);
    }
  }

  return { blocks: result, truncated: true };
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && value! > 0 ? value! : fallback;
}

function stringify(value: unknown, maxChars: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return bounded(value, maxChars);
  try {
    return bounded(JSON.stringify(value, null, 2), maxChars);
  } catch {
    return bounded(String(value), maxChars);
  }
}

const ACP_AMBIENT_SECRET_NAME =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_?KEY|CLIENT_?SECRET|PAT|JWT|COOKIE)(?:$|_)/iu;

function isAmbientSecret(name: string, config: AcpProviderConfig): boolean {
  // Ambient provider credentials are opt-in per ACP configuration. The Grok
  // preset declares xai.api_key; a generic/custom executable must not inherit
  // that credential merely because it happens to run through this adapter.
  // Any secret can still be supplied deliberately via AcpProviderConfig.env.
  if (
    name === "XAI_API_KEY"
    && config.authMethodPreference?.includes("xai.api_key")
  ) return false;
  return ACP_AMBIENT_SECRET_NAME.test(name);
}

function mergedEnv(config: AcpProviderConfig): NodeJS.ProcessEnv {
  const ambient: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!isAmbientSecret(name, config)) ambient[name] = value;
  }
  return { ...ambient, ...(config.env ?? {}) };
}

function redactAcpSecrets(text: string, config: AcpProviderConfig): string {
  const explicitNames = new Set(Object.keys(config.env ?? {}));
  const secrets = [...new Set(
    Object.entries(mergedEnv(config))
      .filter(([name, value]) => Boolean(value) && (
        explicitNames.has(name)
        || name === "XAI_API_KEY"
        || ACP_AMBIENT_SECRET_NAME.test(name)
      ))
      .map(([, value]) => value as string),
  )].sort((left, right) => right.length - left.length);
  let redacted = text;
  for (const secret of secrets) redacted = redacted.split(secret).join("[REDACTED]");
  return redacted;
}

function permissionArgs(
  permissionCli: AcpPermissionCliConfig | undefined,
  mode: PermissionMode,
): string[] {
  if (!permissionCli) return [];
  switch (mode) {
    case "ask":
      return [...(permissionCli.ask ?? [])];
    case "accept_edits":
      return [...(permissionCli.acceptEdits ?? [])];
    case "auto":
      return [...(permissionCli.auto ?? [])];
    case "read_only":
      return [...(permissionCli.readOnly ?? [])];
  }
}

function reasoningEfforts(config: AcpProviderConfig, model: string): ReasoningEffort[] {
  const reasoning = config.reasoningCli;
  if (!reasoning) return ["default"];
  return [...(reasoning.modelEfforts?.[model] ?? reasoning.efforts)];
}

function reasoningArgs(config: AcpProviderConfig, opts: CreateSessionOptions): string[] {
  if (opts.reasoningEffort === "default") return [];
  if (!config.reasoningCli) {
    throw new TypeError(`ACP provider ${config.id} does not expose reasoning effort controls`);
  }
  const supported = reasoningEfforts(config, opts.model);
  if (!supported.includes(opts.reasoningEffort)) {
    throw new TypeError(`Reasoning effort ${opts.reasoningEffort} is not supported by ${opts.model}`);
  }
  return [config.reasoningCli.flag, opts.reasoningEffort];
}

function launchArgs(config: AcpProviderConfig, opts: CreateSessionOptions): string[] {
  if (!validModelId(opts.model)) {
    throw new TypeError(
      `ACP model id must be at most ${MAX_MODEL_ID_CHARS} characters and ${MAX_MODEL_ID_UTF8_BYTES} UTF-8 bytes`,
    );
  }
  let args = [...(config.args ?? [])];
  const modeArgs = permissionArgs(config.permissionCli, opts.permissionMode);
  if (modeArgs.length > 0) {
    const at = Math.max(
      0,
      Math.min(config.permissionCli?.insertAfterArgs ?? 0, args.length),
    );
    args = [...args.slice(0, at), ...modeArgs, ...args.slice(at)];
  }

  const effortArgs = reasoningArgs(config, opts);
  if (effortArgs.length > 0) {
    const at = Math.max(0, Math.min(config.reasoningCli?.insertAfterArgs ?? 0, args.length));
    args = [...args.slice(0, at), ...effortArgs, ...args.slice(at)];
  }

  const modelCli = config.modelCli;
  if (
    modelCli?.selectFlag &&
    opts.model &&
    opts.model !== ACP_DEFAULT_MODEL_ID
  ) {
    const selection = [modelCli.selectFlag, opts.model];
    args =
      modelCli.selectFlagPlacement === "after"
        ? [...args, ...selection]
        : [...selection, ...args];
  }
  return args;
}

interface ProcessWatch {
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  failed: Promise<never>;
  rootExited: () => boolean;
  closed: () => boolean;
  stderr: () => string;
}

function watchProcess(
  child: AcpChildProcess,
  redact: (text: string) => string = (text) => text,
): ProcessWatch {
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string | Buffer) => {
    stderr = bounded(stderr + String(chunk), DEFAULT_MAX_STDERR_CHARS);
  });

  let settleExit!: (value: {
    code: number | null;
    signal: NodeJS.Signals | null;
  }) => void;
  let rejectFailure!: (error: Error) => void;
  let rootExited = false;
  let closed = false;
  let failureSettled = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      settleExit = resolve;
    },
  );
  const failed = new Promise<never>((_, reject) => {
    rejectFailure = reject;
  });
  void failed.catch(() => undefined);

  child.once("error", (error) => {
    rootExited = true;
    if (!closed) {
      closed = true;
      settleExit({ code: null, signal: null });
    }
    if (!failureSettled) {
      failureSettled = true;
      rejectFailure(error);
    }
  });
  child.once("exit", () => {
    rootExited = true;
    // `close` is the ownership boundary: stdout/stderr can still deliver data
    // after `exit`, and the caller must not release resources before then.
  });
  child.once("close", (code, signal) => {
    rootExited = true;
    if (closed) return;
    closed = true;
    settleExit({ code, signal });
    const detail = redact(stderr.trim());
    if (!failureSettled) {
      failureSettled = true;
      rejectFailure(
        new Error(
          `ACP agent exited${code === null ? "" : ` with code ${code}`}${
            signal ? ` (${signal})` : ""
          }${detail ? `: ${detail}` : ""}`,
        ),
      );
    }
  });
  return {
    exited,
    failed,
    rootExited: () => rootExited,
    closed: () => closed,
    stderr: () => redact(stderr),
  };
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  processFailure?: Promise<never>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
  });
  try {
    return await Promise.race(
      processFailure ? [promise, processFailure, timeout] : [promise, timeout],
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function settlesWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const settled = promise.then(
    () => true,
    () => true,
  );
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([settled, expired]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A pre-signal POSIX scan can race with launcher exit or fail transiently. A
 * fresh empty inventory taken after transport close is stronger cleanup proof
 * than that old scan. This never authorizes a signal or clears an existing
 * ownership failure; Windows still requires its authoritative taskkill proof.
 * Exported from this module (not the package entry point) for deterministic QA.
 */
export async function verifyAcpCleanupPhase(
  phase: {
    platform: NodeJS.Platform;
    closed: boolean;
    descendantsGone: boolean;
    signalInventoryVerified: boolean;
  },
  isClosed: () => boolean,
  inspect: () => Promise<OwnedProcessInventory | undefined>,
): Promise<boolean> {
  if (!phase.closed || !isClosed()) return false;
  if (phase.descendantsGone && phase.signalInventoryVerified) return true;
  if (phase.platform === "win32") return false;
  try {
    const inventory = await inspect();
    return isClosed()
      && inventory !== undefined
      && inventory.markedPids.length === 0
      && inventory.groupPids.length === 0;
  } catch {
    return false;
  }
}

async function terminateWatchedProcess(
  child: AcpChildProcess,
  watch: ProcessWatch,
  graceMs: number,
): Promise<void> {
  if (!watch.closed()) child.stdin.end();
  if (watch.closed() && !child.ownedProcessToken && !child.ownedProcessGroupId) return;

  const termInventoryVerified = await signalOwnedProcessTree(child, watch, "SIGTERM", true);
  const [closedAfterTerm, descendantsGoneAfterTerm] = await Promise.all([
    settlesWithin(watch.exited, graceMs),
    waitForOwnedProcessesToExit(child, graceMs),
  ]);
  if (await verifyAcpCleanupPhase({
    platform: process.platform,
    closed: closedAfterTerm,
    descendantsGone: descendantsGoneAfterTerm,
    signalInventoryVerified: termInventoryVerified,
  }, watch.closed, () => ownedProcessInventory(child))) return;

  const killInventoryVerified = await signalOwnedProcessTree(
    child,
    watch,
    "SIGKILL",
    termInventoryVerified,
  );
  const [closedAfterKill, descendantsGoneAfterKill] = await Promise.all([
    settlesWithin(watch.exited, graceMs),
    waitForOwnedProcessesToExit(child, graceMs),
  ]);
  const finalInventoryVerified = process.platform === "win32"
    ? windowsEscalatedTreeCleanupVerified(termInventoryVerified, killInventoryVerified)
    : killInventoryVerified;
  if (await verifyAcpCleanupPhase({
    platform: process.platform,
    closed: closedAfterKill,
    descendantsGone: descendantsGoneAfterKill,
    signalInventoryVerified: finalInventoryVerified,
  }, watch.closed, () => ownedProcessInventory(child))) return;

  const reasons = [
    !closedAfterKill ? "transport pipes remained open" : undefined,
    !descendantsGoneAfterKill ? "owned process-group members or marked descendants remained alive" : undefined,
    !finalInventoryVerified
      ? process.platform === "win32"
        ? "taskkill /t did not verify the complete Windows process tree"
        : "owned-process inventory could not be verified"
      : undefined,
  ].filter((reason): reason is string => Boolean(reason));
  throw new AcpProcessOwnershipError(
    `the agent process tree did not close within ${graceMs}ms after SIGKILL (${reasons.join(", ")})`,
  );
}

async function signalOwnedProcessTree(
  child: AcpChildProcess,
  watch: ProcessWatch,
  signal: NodeJS.Signals,
  trustAlreadyExitedRoot: boolean,
): Promise<boolean> {
  if (process.platform === "win32") {
    if (!child.pid) {
      return windowsTreeSignalPolicy("root_unavailable").treeVerified;
    }
    if (watch.rootExited()) {
      return windowsTreeSignalPolicy(
        trustAlreadyExitedRoot ? "normal_exit" : "root_unavailable",
      ).treeVerified;
    }
    try {
      await execFileAsync("taskkill", [
        "/pid",
        String(child.pid),
        "/t",
        ...(signal === "SIGKILL" ? ["/f"] : []),
      ], { timeout: PROCESS_SCAN_TIMEOUT_MS, windowsHide: true });
      return windowsTreeSignalPolicy("taskkill_succeeded").treeVerified;
    } catch {
      const policy = windowsTreeSignalPolicy("taskkill_failed");
      if (policy.signalRootFallback) child.kill(signal);
      return policy.treeVerified;
    }
  }

  const {
    inventory,
    rootExitedBeforeInventory,
    rootExitedAfterInventory,
  } = await observeProcessInventory(watch.rootExited, () => ownedProcessInventory(child));
  if (!rootExitedBeforeInventory && !rootExitedAfterInventory) child.kill(signal);
  if (
    !inventory &&
    !rootExitedBeforeInventory &&
    !rootExitedAfterInventory &&
    validProcessGroupId(child.ownedProcessGroupId)
  ) {
    try {
      // The launcher was observed alive before inventory, so this numeric id
      // cannot yet be a recycled unrelated group. Clean it best-effort while
      // still returning false below so the provider fails closed.
      process.kill(-child.ownedProcessGroupId, signal);
    } catch {
      // Direct signalling above and the final ownership error remain in force.
    }
  }
  if (inventory) {
    const groupPolicy = posixProcessGroupPolicy(
      child.ownedProcessGroupId,
      inventory.groupPids,
      inventory.markedPids,
      rootExitedBeforeInventory,
      rootExitedAfterInventory,
    );
    if (
      groupPolicy.signalGroup &&
      child.ownedProcessGroupId !== undefined &&
      inventory.groupPids.length > 0
    ) {
      try {
        // Both root-liveness samples pin the numeric PGID to this launcher.
        // Once the root exits, only individually marked descendants are safe.
        process.kill(-child.ownedProcessGroupId, signal);
      } catch {
        // ESRCH is success. The post-signal inventory is authoritative.
      }
    }
    for (const pid of inventory.markedPids) {
      if (pid === process.pid) continue;
      try {
        process.kill(pid, signal);
      } catch {
        // ESRCH is success for cleanup; permissions or reuse are caught by the
        // next marker inventory and fail closed if the process remains.
      }
    }
    return groupPolicy.treeVerified;
  }
  return false;
}

interface OwnedProcessInventory {
  markedPids: number[];
  groupPids: number[];
}

function validProcessGroupId(pgid: number | undefined): pgid is number {
  return pgid !== undefined && Number.isSafeInteger(pgid) && pgid > 0;
}

async function ownedProcessInventory(
  child: AcpChildProcess,
): Promise<OwnedProcessInventory | undefined> {
  if (process.platform === "win32") return { markedPids: [], groupPids: [] };
  if (!child.ownedProcessToken && !validProcessGroupId(child.ownedProcessGroupId)) {
    return { markedPids: [], groupPids: [] };
  }
  try {
    const { stdout } = await execFileAsync(
      "/bin/ps",
      process.platform === "darwin"
        ? ["-Eww", "-A", "-o", "pid=,ppid=,pgid=,command="]
        : ["eww", "-A", "-o", "pid=,ppid=,pgid=,command="],
      {
        encoding: "utf8",
        timeout: PROCESS_SCAN_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    const marker = child.ownedProcessToken
      ? `${ACP_OWNER_TOKEN_ENV}=${child.ownedProcessToken}`
      : undefined;
    const markedPids: number[] = [];
    const groupPids: number[] = [];
    for (const line of String(stdout).split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s/u.exec(line);
      const pid = Number(match?.[1]);
      const pgid = Number(match?.[3]);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      if (marker && line.includes(marker)) markedPids.push(pid);
      if (validProcessGroupId(child.ownedProcessGroupId) && pgid === child.ownedProcessGroupId) {
        groupPids.push(pid);
      }
    }
    return {
      markedPids: [...new Set(markedPids)],
      groupPids: [...new Set(groupPids)],
    };
  } catch {
    return undefined;
  }
}

async function waitForOwnedProcessesToExit(
  child: AcpChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (process.platform === "win32") return true;
  if (!child.ownedProcessToken && !validProcessGroupId(child.ownedProcessGroupId)) return true;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const inventory = await ownedProcessInventory(child);
    if (inventory === undefined) return false;
    if (inventory.markedPids.length === 0 && inventory.groupPids.length === 0) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, Math.min(25, remaining));
    });
  }
}

async function runModelCommand(config: AcpProviderConfig): Promise<ModelInfo[]> {
  const modelCli = config.modelCli;
  if (!modelCli || modelCli.listArgs.length === 0) return [];
  const child = (config.spawn ?? defaultSpawn)(
    config.command,
    modelCli.listArgs,
    {
      cwd: config.discoveryCwd ?? config.cwd ?? process.cwd(),
      env: mergedEnv(config),
    },
  );
  const watch = watchProcess(child, (text) => redactAcpSecrets(text, config));
  child.stdin.end();
  const maxChars = Math.min(
    config.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
    MAX_MODEL_LIST_SCAN_CHARS,
  );
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string | Buffer) => {
    stdout = bounded(stdout + String(chunk), maxChars);
  });

  const timeoutMs = config.modelListTimeoutMs ?? DEFAULT_MODEL_LIST_TIMEOUT_MS;
  let result: { code: number | null; signal: NodeJS.Signals | null };
  try {
    result = await withTimeout(watch.exited, timeoutMs, "ACP model discovery");
  } catch (error) {
    try {
      await terminateWatchedProcess(
        child,
        watch,
        config.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
      );
    } catch (cleanupError) {
      recordProcessOwnershipFailure(config, cleanupError);
      throw cleanupError;
    }
    if (isMissingExecutable(error)) throw error;
    return [];
  }

  // A successful short-lived CLI can still leave a detached background child
  // after redirecting its stdio. Verify the ownership marker before accepting
  // the discovery result, just as we do after timeouts and transport failures.
  try {
    await terminateWatchedProcess(
      child,
      watch,
      config.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
    );
  } catch (cleanupError) {
    recordProcessOwnershipFailure(config, cleanupError);
    throw cleanupError;
  }
  if (result.code !== 0) return [];
  return parseModelList(stdout);
}

interface SessionConfigState {
  configOptions?: acp.SessionConfigOption[] | null;
}

type AcpSelectConfig = Extract<acp.SessionConfigOption, { type: "select" }>;

function isModelConfig(option: acp.SessionConfigOption): option is AcpSelectConfig {
  return (
    option.type === "select" &&
    validModelId(option.id) &&
    (option.category === "model" || option.id.toLowerCase() === "model")
  );
}

function findModelConfig(
  configOptions: readonly acp.SessionConfigOption[] | null | undefined,
): AcpSelectConfig | undefined {
  if (!configOptions) return undefined;
  const count = Math.min(configOptions.length, MAX_CONFIG_OPTIONS_TO_SCAN);
  for (let index = 0; index < count; index += 1) {
    const option = configOptions[index];
    if (option && isModelConfig(option)) return option;
  }
  return undefined;
}

function forEachBoundedSelectOption(
  options: acp.SessionConfigSelectOptions,
  visitor: (option: acp.SessionConfigSelectOption) => boolean,
): void {
  let scanned = 0;
  for (const entry of options) {
    scanned += 1;
    if (scanned > MAX_SELECT_OPTIONS_TO_SCAN) return;
    if ("group" in entry) {
      for (const option of entry.options) {
        scanned += 1;
        if (scanned > MAX_SELECT_OPTIONS_TO_SCAN) return;
        if (!visitor(option)) return;
      }
    } else {
      if (!visitor(entry)) return;
    }
  }
}

function modelsFromConfigOptions(
  configOptions: readonly acp.SessionConfigOption[] | null | undefined,
): ModelInfo[] {
  const model = findModelConfig(configOptions);
  if (!model) return [];
  const models: ModelInfo[] = [];
  const seen = new Set<string>();
  forEachBoundedSelectOption(model.options, (option) => {
    appendBoundedModel(models, seen, {
      id: option.value,
      name: option.name || option.value,
      isDefault: option.value === model.currentValue,
      ...modelMetadata(option._meta),
    });
    return models.length < MAX_DISCOVERED_MODELS;
  });
  return ensureOneDefault(
    models,
    validModelId(model.currentValue) ? model.currentValue : undefined,
  );
}

function modelMetadata(meta: Record<string, unknown> | null | undefined): {
  contextWindow?: number;
  maxOutput?: number;
} {
  if (!meta) return {};
  const rawContextWindow = meta.contextWindow;
  const rawMaxOutput = meta.maxOutput;
  const contextWindow =
    typeof rawContextWindow === "number"
      && Number.isSafeInteger(rawContextWindow)
      && rawContextWindow > 0
      ? rawContextWindow
      : undefined;
  const maxOutput =
    typeof rawMaxOutput === "number"
      && Number.isSafeInteger(rawMaxOutput)
      && rawMaxOutput > 0
      ? rawMaxOutput
      : undefined;
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutput !== undefined ? { maxOutput } : {}),
  };
}

async function probeNativeModels(config: AcpProviderConfig): Promise<ModelInfo[]> {
  const transport = await AcpTransport.open(config, {
    cwd: config.discoveryCwd ?? config.cwd ?? process.cwd(),
    args: [...(config.args ?? [])],
  });
  try {
    const result = await transport.request<acp.NewSessionResponse>(
      acp.methods.agent.session.new,
      {
        cwd: config.discoveryCwd ?? config.cwd ?? process.cwd(),
        mcpServers: [],
      } satisfies acp.NewSessionRequest,
      "ACP model discovery session",
    );
    transport.sessionId = validatedSessionId(result.sessionId, "ACP model discovery");
    transport.supportsClose =
      transport.initializeResult.agentCapabilities?.sessionCapabilities?.close != null;
    return ensureOneDefault(modelsFromConfigOptions(result.configOptions));
  } finally {
    await transport.dispose();
  }
}

interface TransportOpenOptions {
  cwd: string;
  args: string[];
}

function boundedNdjsonStream(
  source: Readable,
  maxLineBytes: number,
  onLimit: (error: Error) => void,
): Readable {
  let lineBytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (const byte of bytes) {
        if (byte === 0x0a) lineBytes = 0;
        else lineBytes += 1;
        if (lineBytes > maxLineBytes) {
          const error = new Error(`ACP transport frame exceeds ${maxLineBytes} bytes`);
          onLimit(error);
          callback(error);
          return;
        }
      }
      callback(null, bytes);
    },
  });
  source.pipe(limiter);
  return limiter;
}

class AcpTransport {
  readonly child: AcpChildProcess;
  readonly connection: acp.ClientConnection;
  readonly context: acp.ClientContext;
  readonly watch: ProcessWatch;
  readonly initializeResult: acp.InitializeResponse;
  sessionId: string | undefined;
  supportsClose = false;

  private disposed = false;
  private disposePromise: Promise<void> | undefined;
  private terminatePromise: Promise<void> | undefined;

  private constructor(
    private readonly config: AcpProviderConfig,
    child: AcpChildProcess,
    connection: acp.ClientConnection,
    watch: ProcessWatch,
    initializeResult: acp.InitializeResponse,
  ) {
    this.child = child;
    this.connection = connection;
    this.context = connection.agent;
    this.watch = watch;
    this.initializeResult = initializeResult;
  }

  static async open(
    config: AcpProviderConfig,
    options: TransportOpenOptions,
    handlers?: {
      permission: acp.ClientRequestHandler<
        acp.RequestPermissionRequest,
        acp.RequestPermissionResponse
      >;
      update: acp.ClientNotificationHandler<acp.SessionNotification>;
    },
  ): Promise<AcpTransport> {
    const child = (config.spawn ?? defaultSpawn)(config.command, options.args, {
      cwd: options.cwd,
      env: mergedEnv(config),
    });
    const watch = watchProcess(child, (text) => redactAcpSecrets(text, config));
    const stdout = boundedNdjsonStream(
      child.stdout,
      positiveLimit(config.maxTransportLineBytes, DEFAULT_MAX_TRANSPORT_LINE_BYTES),
      () => child.kill("SIGTERM"),
    );
    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(stdout) as ReadableStream<Uint8Array>,
    );
    const app = acp.client({ name: "ff" });
    if (handlers) {
      app
        .onRequest(acp.methods.client.session.requestPermission, handlers.permission)
        .onNotification(acp.methods.client.session.update, handlers.update);
    }
    const connection = app.connect(stream);

    let initializeResult: acp.InitializeResponse;
    try {
      initializeResult = await withTimeout(
        connection.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            session: { configOptions: { boolean: {} } },
          },
          clientInfo: { name: "ff", title: "ff", version: FF_VERSION },
        }),
        config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        "ACP initialize",
        watch.failed,
      );
      if (initializeResult.protocolVersion !== acp.PROTOCOL_VERSION) {
        throw new Error(
          `Unsupported ACP protocol version ${initializeResult.protocolVersion}; expected ${acp.PROTOCOL_VERSION}`,
        );
      }
      await authenticate(config, connection.agent, initializeResult, watch.failed);
    } catch (error) {
      connection.close(error);
      try {
        await terminateWatchedProcess(
          child,
          watch,
          config.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
        );
      } catch (cleanupError) {
        recordProcessOwnershipFailure(config, cleanupError);
        throw cleanupError;
      }
      throw error;
    }
    return new AcpTransport(config, child, connection, watch, initializeResult);
  }

  request<T>(method: string, params: unknown, label: string): Promise<T> {
    return withTimeout(
      this.context.request<T, unknown>(method, params),
      this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      label,
      this.watch.failed,
    );
  }

  notify(method: string, params: unknown): Promise<void> {
    return this.context.notify(method, params);
  }

  dispose(): Promise<void> {
    if (this.terminatePromise) return this.terminatePromise;
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = this.disposeInternal();
    return this.disposePromise;
  }

  /**
   * Hard ownership boundary for an agent that did not settle a cancelled turn.
   * This intentionally skips session/close: after the cancellation grace period
   * expires, another protocol request would only give the stale agent more time
   * to keep mutating the workspace.
   */
  terminate(reason: string): Promise<void> {
    if (this.terminatePromise) return this.terminatePromise;
    this.terminatePromise = this.terminateInternal(reason);
    return this.terminatePromise;
  }

  private async disposeInternal(): Promise<void> {
    if (this.disposed) return;
    if (this.sessionId && this.supportsClose && !this.connection.signal.aborted) {
      try {
        await withTimeout(
          this.context.request(acp.methods.agent.session.close, {
            sessionId: this.sessionId,
          }),
          Math.min(
            this.config.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
            this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
          ),
          "ACP session close",
          this.watch.failed,
        );
      } catch {
        // Closing the owned process below is the final cleanup boundary.
      }
    }
    await this.terminate("ACP transport disposed");
  }

  private async terminateInternal(reason: string): Promise<void> {
    this.disposed = true;
    this.connection.close(new Error(reason));
    // Process ownership is not released until stdio is closed and the OS has
    // reaped it. Core may safely unlock the workspace only afterwards.
    try {
      await terminateWatchedProcess(
        this.child,
        this.watch,
        this.config.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
      );
    } catch (error) {
      recordProcessOwnershipFailure(this.config, error);
      throw error;
    }
  }
}

async function authenticate(
  config: AcpProviderConfig,
  context: acp.ClientContext,
  initialized: acp.InitializeResponse,
  processFailure: Promise<never>,
): Promise<void> {
  const available = new Set(
    (initialized.authMethods ?? [])
      .filter(
        (method) => !("type" in method && method.type === "terminal"),
      )
      .map((method) => method.id),
  );
  const env = mergedEnv(config);
  const methodId = (config.authMethodPreference ?? []).find((candidate) => {
    if (!available.has(candidate)) return false;
    if (candidate === "xai.api_key") return !!env.XAI_API_KEY;
    return true;
  });
  if (!methodId) return;
  await withTimeout(
    context.request(acp.methods.agent.authenticate, {
      methodId,
      _meta: { headless: true },
    }),
    config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    `ACP authenticate (${methodId})`,
    processFailure,
  );
}

interface ToolState {
  block: ToolCallBlock;
  announced: boolean;
  rawInputChars: number;
  metadataChars: number;
}

interface PendingPermission {
  options: Map<PermissionDecision, string>;
  resolve(response: acp.RequestPermissionResponse): void;
  sink: EventSink;
  toolCallId: string;
}

class AcpSession implements ProviderSession {
  readonly sessionId: string;

  private currentSink: EventSink | undefined;
  private currentBlocks: FfContentBlock[] = [];
  private readonly tools = new Map<string, ToolState>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private permissionSequence = 0;
  private promptPending = false;
  private promptSettled: Promise<void> = Promise.resolve();
  private settlePrompt: (() => void) | undefined;
  private requestPromptCancellation: (() => void) | undefined;
  private cancelNotifyPromise: Promise<void> | undefined;
  private cancelled = false;
  private disposed = false;
  private unusableReason: string | undefined;
  private disposePromise: Promise<void> | undefined;
  private firstPrompt = true;
  private turnTextChars = 0;
  private rawInputChars = 0;
  private toolOutputChars = 0;
  private toolMetadataChars = 0;
  private limitError: string | undefined;
  private lastCumulativeUsage: Usage | undefined;

  private constructor(
    private readonly config: AcpProviderConfig,
    private readonly opts: CreateSessionOptions,
    private readonly transport: AcpTransport,
    sessionId: string,
    initialUsageCheckpoint?: Usage,
  ) {
    this.sessionId = sessionId;
    this.lastCumulativeUsage = initialUsageCheckpoint;
  }

  get usageCheckpoint(): Usage | undefined {
    return this.lastCumulativeUsage ? { ...this.lastCumulativeUsage } : undefined;
  }

  static async create(
    config: AcpProviderConfig,
    opts: CreateSessionOptions,
  ): Promise<AcpSession> {
    if (opts.workspaceAccess === "none") opts = { ...opts, permissionMode: "read_only" };
    let session!: AcpSession;
    const transport = await AcpTransport.open(
      config,
      // A provider-level cwd is useful for its normal launcher, but must never
      // override ff's private empty directory for an ordinary projectless chat.
      { cwd: opts.workspaceAccess === "none" ? opts.cwd : config.cwd ?? opts.cwd, args: launchArgs(config, opts) },
      {
        permission: (context) =>
          session
            ? session.handlePermission(context)
            : Promise.resolve({ outcome: { outcome: "cancelled" } }),
        update: (context) => {
          session?.handleUpdate(context.params);
        },
      },
    );

    const placeholder = new AcpSession(config, opts, transport, "");
    session = placeholder;
    try {
      const sessionOptions =
        config.capabilities?.resume === true
          ? opts
          : { ...opts, resumeSessionId: undefined };
      const { sessionId, state, resumed } = await openSession(transport, sessionOptions);
      transport.sessionId = sessionId;
      transport.supportsClose =
        transport.initializeResult.agentCapabilities?.sessionCapabilities?.close != null;
      if (!config.modelCli?.selectFlag) {
        await selectNativeModel(transport, state.configOptions, opts.model);
      }
      session = new AcpSession(
        config,
        resumed ? { ...opts, systemPromptAppend: undefined } : opts,
        transport,
        sessionId,
        resumed ? opts.resumeUsageBaseline : undefined,
      );
      return session;
    } catch (error) {
      await transport.dispose();
      throw error;
    }
  }

  async prompt(
    input: PromptInput,
    sink: EventSink,
    signal: AbortSignal,
  ): Promise<TurnResult> {
    if (this.disposed) {
      return this.errorResult(this.unusableReason ?? "ACP session is disposed", sink);
    }
    if (this.promptPending) {
      return this.errorResult("An ACP turn is already running", sink);
    }
    if (signal.aborted) return { stopReason: "cancelled", blocks: [] };

    if (this.opts.workspaceAccess === "none" && input.files?.length) {
      return this.errorResult("File attachments require a project folder", sink);
    }

    const invalidFile = input.files?.find((file) => !isAbsolute(file));
    if (invalidFile) {
      return this.errorResult(`ACP attachment path must be absolute: ${invalidFile}`, sink);
    }

    this.currentSink = sink;
    this.currentBlocks = [];
    this.tools.clear();
    this.cancelled = false;
    this.cancelNotifyPromise = undefined;
    this.turnTextChars = 0;
    this.rawInputChars = 0;
    this.toolOutputChars = 0;
    this.toolMetadataChars = 0;
    this.limitError = undefined;
    this.promptPending = true;
    this.promptSettled = new Promise<void>((resolve) => {
      this.settlePrompt = resolve;
    });

    const cancellationRequested = new Promise<void>((resolve) => {
      this.requestPromptCancellation = resolve;
    });
    const prompt = this.buildPrompt(input);
    // Do not pass AbortSignal to the SDK request itself. Its local cancellation
    // may reject before the remote agent has stopped; the raw request promise is
    // our protocol-level settlement signal.
    const request = this.transport.context.request(
      acp.methods.agent.session.prompt,
      { sessionId: this.sessionId, prompt },
    );
    void request.catch(() => undefined);

    const onAbort = () => {
      void this.cancel();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();

    try {
      const outcome = await this.awaitPrompt(request, cancellationRequested);
      if (outcome.type === "cancelled") {
        await this.finishInterruptedPrompt(request, "cancelled");
        this.finalizeUnfinishedTools("Cancelled before tool completion.");
        return { stopReason: "cancelled", blocks: this.snapshotBlocks() };
      }
      if (outcome.type === "timeout") {
        await this.finishInterruptedPrompt(request, "timed out");
        this.finalizeUnfinishedTools("ACP prompt timed out before tool completion.");
        return this.errorResult(
          `ACP prompt timed out after ${this.config.promptTimeoutMs}ms`,
          sink,
          this.snapshotBlocks(),
        );
      }
      const response = outcome.response;
      if (signal.aborted || this.cancelled) {
        this.finalizeUnfinishedTools("Cancelled before tool completion.");
        return { stopReason: "cancelled", blocks: this.snapshotBlocks() };
      }
      const usage = response.usage
        ? this.turnUsage(mapUsage(response.usage))
        : undefined;
      if (usage) sink({ type: "usage", usage });
      const stopReason = mapStopReason(response.stopReason);
      if (stopReason === "cancelled") {
        this.finalizeUnfinishedTools("Cancelled before tool completion.");
      } else if (stopReason !== "end_turn") {
        this.finalizeUnfinishedTools("ACP turn ended before tool completion.");
      }
      if (this.limitError) this.finalizeUnfinishedTools("ACP resource limit was exceeded.");
      let terminalBlocks = this.snapshotBlocks();
      if (this.limitError) {
        this.finalizeUnfinishedTools("ACP resource limit was exceeded.");
        terminalBlocks = this.snapshotBlocks();
        return this.errorResult(this.limitError, sink, terminalBlocks);
      }
      return {
        stopReason,
        blocks: terminalBlocks,
        ...(usage ? { usage } : {}),
      };
    } catch (error) {
      // A normal protocol cancellation is reported as cancelled. Failure to
      // reap a process that required hard termination is different: hiding it
      // would let core release the workspace while cleanup did not complete.
      if ((signal.aborted || this.cancelled) && !this.unusableReason) {
        this.finalizeUnfinishedTools("Cancelled before tool completion.");
        return { stopReason: "cancelled", blocks: this.snapshotBlocks() };
      }
      this.finalizeUnfinishedTools("ACP transport failed before tool completion.");
      return this.errorResult(errorText(error, this.config), sink, this.snapshotBlocks());
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.promptPending = false;
      this.settlePrompt?.();
      this.settlePrompt = undefined;
      this.requestPromptCancellation = undefined;
      this.cancelNotifyPromise = undefined;
      this.currentSink = undefined;
      this.cancelPendingPermissions();
      // The returned TurnResult owns its cloned/compacted snapshot. Do not
      // retain vendor payloads for the whole idle-session TTL (and multiply
      // them across the session cache) after the turn has settled.
      this.currentBlocks = [];
      this.tools.clear();
      this.turnTextChars = 0;
      this.rawInputChars = 0;
      this.toolOutputChars = 0;
      this.toolMetadataChars = 0;
      this.limitError = undefined;
    }
  }

  /** ACP reports totals across the session; core persists per-turn deltas. */
  private turnUsage(cumulative: Usage): Usage {
    const previous = this.lastCumulativeUsage;
    this.lastCumulativeUsage = cumulative;
    if (!previous) return cumulative;
    const delta = (current: number, prior: number | undefined): number =>
      prior === undefined || current < prior ? current : current - prior;
    return {
      inputTokens: delta(cumulative.inputTokens, previous.inputTokens),
      outputTokens: delta(cumulative.outputTokens, previous.outputTokens),
      ...(cumulative.cacheReadTokens === undefined
        ? {}
        : { cacheReadTokens: delta(cumulative.cacheReadTokens, previous.cacheReadTokens) }),
      ...(cumulative.cacheWriteTokens === undefined
        ? {}
        : { cacheWriteTokens: delta(cumulative.cacheWriteTokens, previous.cacheWriteTokens) }),
    };
  }

  respondPermission(requestId: string, decision: PermissionDecision): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return;
    this.pendingPermissions.delete(requestId);
    const optionId = pending.options.get(decision);
    if (!optionId) {
      // Never silently widen an allow-once decision to allow-always. A missing
      // mapping is resolved with the most restrictive offered rejection.
      const rejection =
        pending.options.get("deny_once") ?? pending.options.get("deny_always");
      if (!rejection) {
        pending.resolve({ outcome: { outcome: "cancelled" } });
        return;
      }
      this.markToolDenied(pending.toolCallId);
      pending.resolve({ outcome: { outcome: "selected", optionId: rejection } });
      pending.sink({
        type: "permission_resolved",
        requestId,
        decision: pending.options.has("deny_once") ? "deny_once" : "deny_always",
      });
      return;
    }
    if (decision === "deny_once" || decision === "deny_always") {
      this.markToolDenied(pending.toolCallId);
    }
    pending.resolve({ outcome: { outcome: "selected", optionId } });
    pending.sink({ type: "permission_resolved", requestId, decision });
  }

  async cancel(): Promise<void> {
    if (!this.promptPending) return;
    if (!this.cancelled) {
      this.cancelled = true;
      this.requestPromptCancellation?.();
      this.cancelPendingPermissions();
      this.cancelNotifyPromise = withTimeout(
        this.transport.notify(acp.methods.agent.session.cancel, {
          sessionId: this.sessionId,
        }),
        Math.min(
          this.config.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
          this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        ),
        "ACP cancel notification",
        this.transport.watch.failed,
      )
        .catch(() => undefined);
    }
    await this.cancelNotifyPromise;
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = this.disposeInternal();
    return this.disposePromise;
  }

  private async disposeInternal(): Promise<void> {
    void this.cancel();
    this.disposed = true;
    const grace = this.config.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    if (this.promptPending) {
      await Promise.race([
        this.promptSettled,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, grace);
          timer.unref?.();
        }),
      ]);
    }
    this.cancelPendingPermissions();
    await this.transport.dispose();
  }

  private async awaitPrompt(
    request: Promise<acp.PromptResponse>,
    cancellationRequested: Promise<void>,
  ): Promise<
    | { type: "response"; response: acp.PromptResponse }
    | { type: "cancelled" }
    | { type: "timeout" }
  > {
    const response = Promise.race([request, this.transport.watch.failed]).then(
      (value) => ({ type: "response", response: value }) as const,
    );
    const cancelled = cancellationRequested.then(
      () => ({ type: "cancelled" }) as const,
    );
    if (!this.config.promptTimeoutMs) {
      return await Promise.race([response, cancelled]);
    }

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ type: "timeout" }>((resolve) => {
      timer = setTimeout(
        () => resolve({ type: "timeout" }),
        this.config.promptTimeoutMs,
      );
      timer.unref?.();
    });
    try {
      return await Promise.race([response, cancelled, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async finishInterruptedPrompt(
    request: Promise<acp.PromptResponse>,
    cause: "cancelled" | "timed out",
  ): Promise<void> {
    // `cancel()` resolves the local cancellation trigger synchronously before
    // writing the notification, so this starts the protocol cancellation even
    // if the caller aborted through AbortSignal.
    void this.cancel();

    const grace = this.config.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    if (await settlesWithin(request, grace)) return;

    this.unusableReason =
      `ACP prompt ${cause} but the agent did not settle within ${grace}ms; ` +
      "the agent process was terminated";
    // Mark the ProviderSession unusable before terminating. A concurrent caller
    // can therefore never enter another prompt while the stale process is being
    // torn down.
    this.disposed = true;
    await this.transport.terminate(this.unusableReason);
  }

  private buildPrompt(input: PromptInput): acp.ContentBlock[] {
    const blocks: acp.ContentBlock[] = [];
    if (this.opts.workspaceAccess === "none") {
      blocks.push({ type: "text", text: "<system_instructions>This is an ordinary conversation without a project folder. Answer the user conversationally. Do not inspect files, run commands, or use coding tools. The process directory is private application storage, not a user project.</system_instructions>" });
    }
    if (this.firstPrompt && this.opts.systemPromptAppend?.trim()) {
      blocks.push({
        type: "text",
        text: `<system_instructions>\n${this.opts.systemPromptAppend.trim()}\n</system_instructions>`,
      });
    }
    this.firstPrompt = false;
    blocks.push({ type: "text", text: input.text });
    for (const file of input.files ?? []) {
      blocks.push({
        type: "resource_link",
        uri: pathToFileURL(file).href,
        name: basename(file),
        title: basename(file),
        description: `File attached from ${file}`,
      });
    }
    return blocks;
  }

  private handleUpdate(notification: acp.SessionNotification): void {
    if (notification.sessionId !== this.sessionId || !this.currentSink) return;
    const update = notification.update;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content.type === "text") {
          const text = this.appendText("text", update.content.text);
          if (text) this.currentSink({ type: "text_delta", text });
        }
        return;
      case "agent_thought_chunk":
        if (update.content.type === "text") {
          const text = this.appendText("thinking", update.content.text);
          if (text) this.currentSink({ type: "thinking_delta", text });
        }
        return;
      case "tool_call":
        this.applyToolCall(update, true);
        return;
      case "tool_call_update":
        this.applyToolCall(update, false);
        return;
      case "usage_update": {
        const cost = update.cost
          ? `; ${update.cost.amount} ${update.cost.currency}`
          : "";
        this.currentSink({
          type: "status",
          text: `Context ${update.used}/${update.size} tokens${cost}`,
        });
        return;
      }
      case "plan":
      case "plan_update":
      case "plan_removed":
      case "available_commands_update":
      case "current_mode_update":
      case "config_option_update":
      case "session_info_update":
      case "compaction_update":
      case "compaction_summary_chunk":
      case "user_message_chunk":
        return;
    }
  }

  private appendText(type: "text" | "thinking", text: string): string {
    const limit = positiveLimit(this.config.maxTurnTextChars, DEFAULT_MAX_TURN_TEXT_CHARS);
    const remaining = Math.max(0, limit - this.turnTextChars);
    const accepted = boundedExact(text, remaining);
    this.turnTextChars += accepted.length;
    if (accepted.length < text.length) {
      this.limitError ??= `ACP turn text exceeds ${limit} characters`;
    }
    if (!accepted) return "";
    const previous = this.currentBlocks.at(-1);
    if (previous?.type === type) previous.text += accepted;
    else this.currentBlocks.push({ type, text: accepted });
    return accepted;
  }

  private applyToolCall(
    update: acp.ToolCall | acp.ToolCallUpdate,
    announce: boolean,
  ): void {
    if (!this.currentSink) return;
    if (
      update.toolCallId.length > MAX_TOOL_ID_CHARS
      || jsonBytes(update.toolCallId) > MAX_TOOL_ID_JSON_BYTES
    ) {
      this.limitError ??=
        `ACP tool-call id exceeds ${MAX_TOOL_ID_CHARS} characters or ${MAX_TOOL_ID_JSON_BYTES} encoded bytes`;
      return;
    }
    const identity = toolIdentity(update);
    let state = this.tools.get(update.toolCallId);
    if (!state) {
      const toolLimit = positiveLimit(this.config.maxToolCalls, DEFAULT_MAX_TOOL_CALLS);
      if (this.tools.size >= toolLimit) {
        this.limitError ??= `ACP turn exceeds ${toolLimit} tool calls`;
        return;
      }
      const rawInput = this.boundRawInput(update.rawInput ?? {}, 0);
      const metadata = this.boundToolMetadata(
        identity.name,
        update.title ?? undefined,
        update.locations?.map((location) => location.path),
        0,
      );
      const block: ToolCallBlock = {
        type: "tool_call",
        id: update.toolCallId,
        name: metadata.name,
        title: metadata.title,
        input: rawInput.value,
        status: mapToolStatus(update.status),
        locations: metadata.locations,
      };
      state = {
        block,
        announced: false,
        rawInputChars: rawInput.length,
        metadataChars: metadata.length,
      };
      this.tools.set(update.toolCallId, state);
      this.currentBlocks.push(block);
    } else {
      const metadata = this.boundToolMetadata(
        update.name || identity.fromVendorMeta ? identity.name : state.block.name,
        update.title !== undefined && update.title !== null ? update.title : state.block.title,
        update.locations
          ? update.locations.map((location) => location.path)
          : state.block.locations,
        state.metadataChars,
      );
      state.block.name = metadata.name;
      state.block.title = metadata.title;
      state.block.locations = metadata.locations;
      state.metadataChars = metadata.length;
      if (update.rawInput !== undefined) {
        const rawInput = this.boundRawInput(update.rawInput, state.rawInputChars);
        state.block.input = rawInput.value;
        state.rawInputChars = rawInput.length;
      }
      if (update.status) state.block.status = mapToolStatus(update.status);
    }
    const output = extractToolOutput(
      update,
      positiveLimit(this.config.maxOutputChars, DEFAULT_MAX_OUTPUT_CHARS),
    );
    if (output !== undefined) {
      const aggregateLimit = positiveLimit(
        this.config.maxAggregateToolOutputChars,
        DEFAULT_MAX_AGGREGATE_TOOL_OUTPUT_CHARS,
      );
      const previousLength = state.block.output?.length ?? 0;
      const available = Math.max(0, aggregateLimit - this.toolOutputChars + previousLength);
      const accepted = boundedExact(output, available);
      this.toolOutputChars = this.toolOutputChars - previousLength + accepted.length;
      state.block.output = accepted;
      if (accepted.length < output.length) {
        this.limitError ??= `ACP tool output exceeds ${aggregateLimit} aggregate characters`;
      }
    }

    const firstAnnouncement = !state.announced;
    if (firstAnnouncement) {
      state.announced = true;
      this.currentSink({
        type: "tool_call",
        id: state.block.id,
        name: state.block.name,
        title: state.block.title,
        input: state.block.input,
        locations: state.block.locations,
      });
    }
    if (
      !announce ||
      !firstAnnouncement ||
      state.block.status !== "pending" ||
      state.block.output !== undefined
    ) {
      this.currentSink({
        type: "tool_call_update",
        id: state.block.id,
        status: state.block.status,
        output: state.block.output,
        locations: state.block.locations,
      });
    }
  }

  private boundRawInput(value: unknown, previousLength: number): { value: unknown; length: number } {
    const limit = positiveLimit(this.config.maxRawInputChars, DEFAULT_MAX_RAW_INPUT_CHARS);
    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch {
      serialized = String(value);
    }
    const remaining = Math.max(0, limit - this.rawInputChars + previousLength);
    if (serialized.length <= remaining) {
      this.rawInputChars = this.rawInputChars - previousLength + serialized.length;
      return { value, length: serialized.length };
    }
    const accepted = boundedExact(serialized, remaining);
    this.rawInputChars = this.rawInputChars - previousLength + accepted.length;
    this.limitError ??= `ACP raw tool input exceeds ${limit} aggregate characters`;
    return { value: accepted, length: accepted.length };
  }

  private boundToolMetadata(
    name: string,
    title: string | undefined,
    locations: string[] | undefined,
    previousLength: number,
  ): { name: string; title?: string; locations?: string[]; length: number } {
    let remaining = Math.max(
      0,
      MAX_AGGREGATE_TOOL_METADATA_CHARS - this.toolMetadataChars + previousLength,
    );
    let truncated = false;
    const take = (value: string, perValueLimit: number): string => {
      const accepted = boundedExact(value, Math.min(perValueLimit, remaining));
      remaining -= accepted.length;
      if (accepted.length < value.length) truncated = true;
      return accepted;
    };

    const boundedName = take(name, MAX_TOOL_NAME_CHARS);
    const boundedTitle = title === undefined
      ? undefined
      : take(title, MAX_TOOL_TITLE_CHARS) || undefined;
    const boundedLocations: string[] = [];
    if (locations) {
      if (locations.length > MAX_TOOL_LOCATIONS) truncated = true;
      for (const location of locations.slice(0, MAX_TOOL_LOCATIONS)) {
        if (remaining === 0) {
          if (location.length > 0) truncated = true;
          break;
        }
        const boundedLocation = take(location, MAX_TOOL_LOCATION_CHARS);
        if (boundedLocation) boundedLocations.push(boundedLocation);
      }
    }

    const length = boundedName.length
      + (boundedTitle?.length ?? 0)
      + boundedLocations.reduce((total, location) => total + location.length, 0);
    this.toolMetadataChars = this.toolMetadataChars - previousLength + length;
    if (truncated) {
      this.limitError ??=
        `ACP tool metadata exceeds its per-field or ${MAX_AGGREGATE_TOOL_METADATA_CHARS}-character aggregate limit`;
    }
    return {
      name: boundedName,
      title: boundedTitle,
      locations: boundedLocations.length > 0 ? boundedLocations : undefined,
      length,
    };
  }

  private finalizeUnfinishedTools(message: string): void {
    for (const state of this.tools.values()) {
      if (state.block.status !== "pending" && state.block.status !== "running") continue;
      state.block.status = "failed";
      const aggregateLimit = positiveLimit(
        this.config.maxAggregateToolOutputChars,
        DEFAULT_MAX_AGGREGATE_TOOL_OUTPUT_CHARS,
      );
      const previousLength = state.block.output?.length ?? 0;
      const available = Math.max(0, aggregateLimit - this.toolOutputChars + previousLength);
      const output = state.block.output ? `${state.block.output}\n${message}` : message;
      state.block.output = boundedExact(output, available);
      this.toolOutputChars = this.toolOutputChars - previousLength + state.block.output.length;
      this.currentSink?.({
        type: "tool_call_update",
        id: state.block.id,
        status: "failed",
        output: state.block.output,
        locations: state.block.locations,
      });
    }
  }

  private async handlePermission(
    context: acp.ClientRequestContext<acp.RequestPermissionRequest>,
  ): Promise<acp.RequestPermissionResponse> {
    if (
      this.disposed ||
      context.params.sessionId !== this.sessionId ||
      !this.currentSink
    ) {
      return { outcome: { outcome: "cancelled" } };
    }
    this.applyToolCall(context.params.toolCall, false);

    const requestId = `acp_permission_${++this.permissionSequence}`;
    const options = new Map<PermissionDecision, string>();
    for (const option of context.params.options) {
      options.set(mapPermissionKind(option.kind), option.optionId);
    }
    const tool = this.tools.get(context.params.toolCall.toolCallId)?.block;
    if (!tool) return { outcome: { outcome: "cancelled" } };

    const requestEvent: AgentEvent = {
      type: "permission_request",
      request: {
        requestId,
        threadId: this.opts.threadId,
        toolCall: {
          id: tool.id,
          name: tool.name,
          title: tool.title,
          input: tool.input,
          locations: tool.locations,
        },
        options: [...options.keys()],
      },
    };

    if (options.size === 0) {
      return { outcome: { outcome: "cancelled" } };
    }

    if (this.opts.workspaceAccess === "none" || this.opts.permissionMode === "read_only") {
      const denied = options.has("deny_once")
        ? "deny_once"
        : options.has("deny_always")
          ? "deny_always"
          : undefined;
      if (!denied) return { outcome: { outcome: "cancelled" } };
      this.currentSink(requestEvent);
      this.markToolDenied(tool.id);
      this.currentSink({
        type: "permission_resolved",
        requestId,
        decision: denied,
      });
      return {
        outcome: { outcome: "selected", optionId: options.get(denied)! },
      };
    }

    const automatic = automaticDecision(
      this.opts.permissionMode,
      toolIdentity(context.params.toolCall).kind,
      options,
    );
    if (automatic) {
      const optionId = options.get(automatic)!;
      // Full access must not surface a clickable deny dock. The resolved
      // event is enough for the transcript; asking the UI races with auto-allow.
      if (automatic === "deny_once" || automatic === "deny_always") {
        this.currentSink(requestEvent);
        this.markToolDenied(tool.id);
      }
      this.currentSink({
        type: "permission_resolved",
        requestId,
        decision: automatic,
      });
      return { outcome: { outcome: "selected", optionId } };
    }

    return await new Promise<acp.RequestPermissionResponse>((resolve) => {
      let settled = false;
      let cancel = () => undefined;
      const finish = (response: acp.RequestPermissionResponse) => {
        if (settled) return;
        settled = true;
        context.signal.removeEventListener("abort", cancel);
        resolve(response);
      };
      const pending: PendingPermission = {
        options,
        resolve: finish,
        sink: this.currentSink!,
        toolCallId: tool.id,
      };
      cancel = () => {
        if (this.pendingPermissions.delete(requestId)) {
          finish({ outcome: { outcome: "cancelled" } });
        }
      };
      this.pendingPermissions.set(requestId, pending);
      if (context.signal.aborted) cancel();
      else {
        context.signal.addEventListener("abort", cancel, { once: true });
        this.currentSink!(requestEvent);
      }
    });
  }

  private markToolDenied(toolCallId: string): void {
    const tool = this.tools.get(toolCallId)?.block;
    if (!tool) return;
    tool.status = "denied";
    this.currentSink?.({
      type: "tool_call_update",
      id: tool.id,
      status: "denied",
      output: tool.output,
      locations: tool.locations,
    });
  }

  private cancelPendingPermissions(): void {
    for (const pending of this.pendingPermissions.values()) {
      pending.resolve({ outcome: { outcome: "cancelled" } });
    }
    this.pendingPermissions.clear();
  }

  private snapshotBlocks(): FfContentBlock[] {
    const snapshot = compactTerminalBlocks(this.currentBlocks);
    if (snapshot.truncated) {
      this.limitError ??=
        `ACP terminal blocks exceed the ${MAX_TERMINAL_BLOCK_JSON_BYTES}-byte persistence budget`;
    }
    return snapshot.blocks;
  }

  private errorResult(
    message: string,
    sink: EventSink,
    blocks: FfContentBlock[] = [],
  ): TurnResult {
    sink({ type: "error", message });
    const terminal = compactTerminalBlocks([...blocks, { type: "error", message }]);
    return {
      stopReason: "error",
      blocks: terminal.blocks,
      errorMessage: message,
    };
  }
}

function sessionPermissionMeta(
  mode: PermissionMode,
): Record<string, unknown> | undefined {
  // Grok ACP still asks the client unless session/new sets yoloMode, even when
  // the process was launched with --always-approve. Fast "auto" = Full access.
  if (mode === "auto") return { yoloMode: true };
  return undefined;
}

function sessionSetupFields(opts: CreateSessionOptions): {
  cwd: string;
  mcpServers: [];
  _meta?: Record<string, unknown>;
} {
  const _meta = sessionPermissionMeta(opts.permissionMode);
  return {
    cwd: opts.cwd,
    mcpServers: [],
    ...(_meta ? { _meta } : {}),
  };
}

async function openSession(
  transport: AcpTransport,
  opts: CreateSessionOptions,
): Promise<{ sessionId: string; state: SessionConfigState; resumed: boolean }> {
  const createNew = async (): Promise<{ sessionId: string; state: SessionConfigState; resumed: boolean }> => {
    const state = await transport.request<acp.NewSessionResponse>(
      acp.methods.agent.session.new,
      sessionSetupFields(opts) satisfies acp.NewSessionRequest,
      "ACP session/new",
    );
    return { sessionId: validatedSessionId(state.sessionId, "ACP session/new"), state, resumed: false };
  };
  if (!opts.resumeSessionId) {
    return createNew();
  }

  const resumeSessionId = validatedSessionId(opts.resumeSessionId, "ACP resume input");

  const capabilities = transport.initializeResult.agentCapabilities;
  const setup = sessionSetupFields(opts);
  try {
    if (capabilities?.sessionCapabilities?.resume != null) {
      const state = await transport.request<acp.ResumeSessionResponse>(
        acp.methods.agent.session.resume,
        {
          sessionId: resumeSessionId,
          cwd: setup.cwd,
          mcpServers: setup.mcpServers,
          ...(setup._meta ? { _meta: setup._meta } : {}),
        } satisfies acp.ResumeSessionRequest,
        "ACP session/resume",
      );
      return { sessionId: resumeSessionId, state, resumed: true };
    }
    if (capabilities?.loadSession) {
      const state = await transport.request<acp.LoadSessionResponse>(
        acp.methods.agent.session.load,
        {
          sessionId: resumeSessionId,
          cwd: setup.cwd,
          mcpServers: setup.mcpServers,
          ...(setup._meta ? { _meta: setup._meta } : {}),
        } satisfies acp.LoadSessionRequest,
        "ACP session/load",
      );
      return { sessionId: resumeSessionId, state, resumed: true };
    }
  } catch {
    // A stale provider-native session should not permanently brick an ff thread.
    // Core includes the persisted transcript when this falls back to a new one.
  }
  return createNew();
}

async function selectNativeModel(
  transport: AcpTransport,
  configOptions: readonly acp.SessionConfigOption[] | null | undefined,
  requestedModel: string,
): Promise<void> {
  if (!requestedModel || requestedModel === ACP_DEFAULT_MODEL_ID) return;
  if (!validModelId(requestedModel)) {
    throw new Error(
      `ACP model id must be at most ${MAX_MODEL_ID_CHARS} characters and ${MAX_MODEL_ID_UTF8_BYTES} UTF-8 bytes`,
    );
  }
  const option = findModelConfig(configOptions);
  if (!option) return;
  const advertised = modelsFromConfigOptions([option]);
  if (!advertised.some((model) => model.id === requestedModel)) {
    throw new Error(`ACP agent does not advertise model ${JSON.stringify(requestedModel)}`);
  }
  if (option.currentValue === requestedModel) return;
  const sessionId = transport.sessionId;
  if (!sessionId) throw new Error("ACP session id is unavailable");
  await transport.request<acp.SetSessionConfigOptionResponse>(
    acp.methods.agent.session.setConfigOption,
    {
      sessionId,
      configId: option.id,
      value: requestedModel,
    } satisfies acp.SetSessionConfigOptionRequest,
    "ACP model selection",
  );
}

function mapStopReason(reason: acp.StopReason): StopReason {
  switch (reason) {
    case "end_turn":
      return "end_turn";
    case "cancelled":
      return "cancelled";
    case "refusal":
      return "refusal";
    case "max_tokens":
    case "max_turn_requests":
      return "max_turns";
  }
}

function mapUsage(usage: acp.Usage): Usage {
  return normalizeUsage({
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cachedReadTokens != null
      ? { cacheReadTokens: usage.cachedReadTokens }
      : {}),
    ...(usage.cachedWriteTokens != null
      ? { cacheWriteTokens: usage.cachedWriteTokens }
      : {}),
  }, "ACP usage");
}

function mapToolStatus(status: acp.ToolCallStatus | null | undefined): ToolCallStatus {
  switch (status) {
    case "pending":
      return "pending";
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    default:
      return "pending";
  }
}

const ACP_TOOL_KINDS = new Set<acp.ToolKind>([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

function toolIdentity(update: acp.ToolCall | acp.ToolCallUpdate): {
  name: string;
  kind: acp.ToolKind | undefined;
  fromVendorMeta: boolean;
} {
  const vendor = update._meta?.["x.ai/tool"];
  const vendorRecord =
    vendor && typeof vendor === "object" && !Array.isArray(vendor)
      ? (vendor as Record<string, unknown>)
      : undefined;
  const vendorName =
    typeof vendorRecord?.name === "string" && vendorRecord.name.trim()
      ? vendorRecord.name
      : undefined;
  const vendorKind =
    typeof vendorRecord?.kind === "string" &&
    ACP_TOOL_KINDS.has(vendorRecord.kind as acp.ToolKind)
      ? (vendorRecord.kind as acp.ToolKind)
      : undefined;
  const kind = update.kind ?? vendorKind;
  return {
    name: update.name ?? vendorName ?? kind ?? "tool",
    kind,
    fromVendorMeta: vendorName !== undefined,
  };
}

function mapPermissionKind(kind: acp.PermissionOptionKind): PermissionDecision {
  switch (kind) {
    case "allow_once":
      return "allow_once";
    case "allow_always":
      return "allow_always";
    case "reject_once":
      return "deny_once";
    case "reject_always":
      return "deny_always";
  }
}

function automaticDecision(
  mode: PermissionMode,
  kind: acp.ToolKind | null | undefined,
  options: ReadonlyMap<PermissionDecision, string>,
): PermissionDecision | undefined {
  const allow = options.has("allow_once")
    ? "allow_once"
    : options.has("allow_always")
      ? "allow_always"
      : undefined;
  const deny = options.has("deny_once")
    ? "deny_once"
    : options.has("deny_always")
      ? "deny_always"
      : undefined;
  switch (mode) {
    case "auto":
      return allow ?? deny;
    case "read_only":
      return deny;
    case "accept_edits":
      return kind === "edit" || kind === "delete" || kind === "move"
        ? allow ?? deny
        : undefined;
    case "ask":
      return undefined;
  }
}

function extractToolOutput(
  update: acp.ToolCall | acp.ToolCallUpdate,
  maxChars: number,
): string | undefined {
  const content = update.content
    ?.map((entry) => {
      if (entry.type === "content") {
        return entry.content.type === "text"
          ? entry.content.text
          : stringify(entry.content, maxChars);
      }
      return stringify(entry, maxChars);
    })
    .filter((value): value is string => !!value)
    .join("\n");
  return content || stringify(update.rawOutput, maxChars);
}

export class AcpProvider implements Provider {
  readonly descriptor: ProviderDescriptor;
  private readonly fallbackModels: ModelInfo[];
  private cachedModels: ModelInfo[] | undefined;
  private discoveryGate: Promise<void> = Promise.resolve();
  private healthFlight: Promise<ProviderHealth> | undefined;
  private modelFlight: Promise<ModelInfo[]> | undefined;

  constructor(private readonly config: AcpProviderConfig) {
    assertConfig(config);
    const configuredDefault = validModelId(config.defaultModel)
      ? config.defaultModel
      : ACP_DEFAULT_MODEL_ID;
    const configuredFallback = ensureOneDefault(config.models ?? [], configuredDefault);
    const generatedName = configuredDefault !== ACP_DEFAULT_MODEL_ID
      ? configuredDefault
      : `${config.name} default`;
    this.fallbackModels = configuredFallback.length > 0
      ? configuredFallback
      : ensureOneDefault([{
          id: configuredDefault,
          name: validModelName(generatedName) ? generatedName : configuredDefault,
          isDefault: true,
        }], configuredDefault);
    this.descriptor = {
      id: config.id,
      name: config.name,
      kind: "acp",
      capabilities: {
        // Resume/load are optional in ACP v1. Presets that know their agent
        // supports one of them opt in; a generic declaration must not promise it.
        resume: config.capabilities?.resume ?? false,
        thinking: config.capabilities?.thinking ?? true,
        permissions: config.capabilities?.permissions ?? true,
        usage: config.capabilities?.usage ?? true,
      },
    };
  }

  health(): Promise<ProviderHealth> {
    if (!this.healthFlight) {
      const flight = this.serializeDiscovery(() => this.probeHealth());
      this.healthFlight = flight;
      const clear = (): void => {
        if (this.healthFlight === flight) this.healthFlight = undefined;
      };
      void flight.then(clear, clear);
    }
    return this.healthFlight.then((health) => ({ ...health }));
  }

  private async probeHealth(): Promise<ProviderHealth> {
    try {
      const transport = await AcpTransport.open(this.config, {
        cwd: this.config.discoveryCwd ?? this.config.cwd ?? process.cwd(),
        args: [...(this.config.args ?? [])],
      });
      const info = transport.initializeResult.agentInfo;
      await transport.dispose();
      return {
        ok: true,
        detail: info
          ? `${info.title ?? info.name} ${info.version}`.trim()
          : `ACP v${transport.initializeResult.protocolVersion} ready`,
      };
    } catch (error) {
      if (error instanceof AcpProcessOwnershipError) throw error;
      return {
        ok: false,
        detail: isMissingExecutable(error)
          ? `${this.config.command} not found`
          : errorText(error, this.config),
      };
    }
  }

  listModels(): Promise<ModelInfo[]> {
    if (!this.modelFlight) {
      const flight = this.serializeDiscovery(() => this.discoverModels());
      this.modelFlight = flight;
      const clear = (): void => {
        if (this.modelFlight === flight) this.modelFlight = undefined;
      };
      void flight.then(clear, clear);
    }
    return this.modelFlight.then((models) => cloneModels(models));
  }

  private async discoverModels(): Promise<ModelInfo[]> {
    try {
      const discovered = this.config.modelCli
        ? await runModelCommand(this.config)
        : await probeNativeModels(this.config);
      if (discovered.length > 0) {
        const rank = new Map<string, number>();
        let primaryScanned = 0;
        for (const id of this.config.modelCli?.primaryModels ?? []) {
          primaryScanned += 1;
          if (
            primaryScanned > MAX_MODEL_CANDIDATES_TO_SCAN
            || rank.size >= MAX_DISCOVERED_MODELS
          ) break;
          if (validModelId(id) && !rank.has(id)) rank.set(id, rank.size);
        }
        this.cachedModels = ensureOneDefault(discovered).sort((a, b) => {
          const ar = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
          const br = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
          return ar - br;
        });
      }
    } catch (error) {
      if (error instanceof AcpProcessOwnershipError) throw error;
      // A status/model screen remains usable while a CLI is absent or signed
      // out; health() carries the actionable error.
    }
    return cloneModels(this.cachedModels ?? this.fallbackModels).map((model) => ({
      ...model,
      reasoningEfforts: reasoningEfforts(this.config, model.id),
      defaultReasoningEffort: this.config.reasoningCli?.defaultEffort ?? "default",
    }));
  }

  private serializeDiscovery<T>(operation: () => Promise<T>): Promise<T> {
    const predecessor = this.discoveryGate;
    let release!: () => void;
    this.discoveryGate = new Promise<void>((resolve) => { release = resolve; });
    return predecessor.then(async () => {
      try {
        // Re-check after acquiring the provider-level slot. A preceding probe
        // may have failed ownership cleanup while this caller was waiting.
        const ownershipFailure = processOwnershipFailures.get(this.config);
        if (ownershipFailure) throw ownershipFailure;
        return await operation();
      } finally {
        release();
      }
    });
  }

  createSession(opts: CreateSessionOptions): Promise<ProviderSession> {
    const ownershipFailure = processOwnershipFailures.get(this.config);
    if (ownershipFailure) return Promise.reject(ownershipFailure);
    return AcpSession.create(this.config, opts);
  }
}

export function createAcpProvider(config: AcpProviderConfig): Provider {
  return new AcpProvider(config);
}

export function createGrokBuildProvider(
  overrides: Partial<AcpProviderConfig> = {},
): Provider {
  const config: AcpProviderConfig = {
    ...GROK_BUILD_PRESET,
    ...overrides,
    args: overrides.args ?? [...GROK_BUILD_PRESET.args!],
    env: { ...(GROK_BUILD_PRESET.env ?? {}), ...(overrides.env ?? {}) },
    models: overrides.models ?? cloneModels(GROK_BUILD_PRESET.models ?? []),
    modelCli: {
      ...GROK_BUILD_PRESET.modelCli!,
      ...(overrides.modelCli ?? {}),
      listArgs:
        overrides.modelCli?.listArgs ?? [
          ...GROK_BUILD_PRESET.modelCli!.listArgs,
        ],
    },
    permissionCli: {
      ...GROK_BUILD_PRESET.permissionCli,
      ...(overrides.permissionCli ?? {}),
    },
    reasoningCli: overrides.reasoningCli === undefined
      ? {
          ...GROK_BUILD_PRESET.reasoningCli!,
          efforts: [...GROK_BUILD_PRESET.reasoningCli!.efforts],
          modelEfforts: Object.fromEntries(Object.entries(GROK_BUILD_PRESET.reasoningCli!.modelEfforts ?? {})
            .map(([model, efforts]) => [model, [...efforts]])),
        }
      : {
          ...GROK_BUILD_PRESET.reasoningCli!,
          ...overrides.reasoningCli,
          efforts: [...overrides.reasoningCli.efforts],
          modelEfforts: overrides.reasoningCli.modelEfforts
            ? Object.fromEntries(Object.entries(overrides.reasoningCli.modelEfforts)
                .map(([model, efforts]) => [model, [...efforts]]))
            : GROK_BUILD_PRESET.reasoningCli!.modelEfforts,
        },
    authMethodPreference:
      overrides.authMethodPreference ?? [
        ...(GROK_BUILD_PRESET.authMethodPreference ?? []),
      ],
  };
  return createAcpProvider(config);
}

export const acpProviderFactory: ProviderFactory = (raw) => {
  return createAcpProvider(raw as unknown as AcpProviderConfig);
};
