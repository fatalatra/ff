import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  API_LIMITS,
  EMPTY_USAGE,
  FF_VERSION,
  isPermissionMode,
  newId,
  nowIso,
  PERMISSION_MODES,
  PROJECTLESS_PROJECT_ID,
  routes,
  THREAD_DIFF_SCOPES,
  type AcquireQueuedTurnEditLeaseBody,
  type CreateEnvironmentBody,
  type ForkThreadBody,
  type CreateProjectBody,
  type CreateThreadBody,
  type CreateThreadResponse,
  type DeleteQueuedTurnBody,
  type EditMessageBody,
  type Environment,
  type FfConfig,
  type Message,
  type CreateNavigationSectionBody,
  type DeleteNavigationSectionBody,
  type UpdateNavigationLayoutBody,
  type UpdateNavigationSectionBody,
  type ReasoningEffort,
  type ReleaseQueuedTurnEditLeaseBody,
  type PermissionResponseBody,
  type Project,
  type ProjectListPageMetadata,
  type ProjectListResponse,
  type PickDirectoryResponse,
  type PickFilesBody,
  type PickFilesResponse,
  type ProjectDetailResponse,
  type RevealPathBody,
  type ProviderInfo,
  type ProviderConnectionInfo,
  type ProviderConnectionsResponse,
  type SaveProviderConnectionBody,
  type SaveProviderConnectionResponse,
  type SendMessageBody,
  type ServerEvent,
  type StatusResponse,
  type Thread,
  type ThreadDetail,
  type ThreadDiffScope,
  type ThreadListPageMetadata,
  type ThreadListResponse,
  type ThreadHistorySearchResponse,
  type ThreadSearchResponse,
  type ThreadTeamContextResponse,
  type UpdateThreadBody,
  type UpdateQueuedTurnBody,
  type UpdateProjectBody,
} from "@ff/shared";
import type { Provider } from "@ff/shared";
import { createGlmProvider } from "@ff/provider-glm";
import { boundedJsonString, compactContentBlocks, jsonBytes, jsonBytesOrInfinity } from "./block-compaction.js";
import { EventHub } from "./events.js";
import {
  ConflictError,
  InvalidQueueUpdateError,
  InvalidModelError,
  InvalidPermissionModeError,
  InvalidReasoningEffortError,
  InvalidProviderError,
  InvalidThreadUpdateError,
  NotFoundError,
  ProviderUnavailableError,
  RunManager,
} from "./run-manager.js";
import {
  Store,
  NavigationConflictError,
  NavigationSectionNotFoundError,
  WorktreeCreationIntentConflictError,
  type ThreadCreationRecord,
  type WorktreeCreationIntent,
} from "./store.js";
import { createNativeSystemActions, SystemActionError, type SystemActions } from "./system-actions.js";
import {
  assertDirectory,
  checkoutEnvironment,
  gitDiff,
  gitReviewDiff,
  plannedWorktree,
  projectName,
  removeWorktree,
  WorkspaceInputError,
} from "./workspaces.js";
import { previewWorkspaceFile, WorkspaceFilePreviewError } from "./workspace-file-preview.js";
import {
  materializeWorktreeCreationIntent,
  reconcileWorktreeCreationIntents,
  worktreeCreationIntentKey,
} from "./worktree-intents.js";
import {
  CredentialStoreUnavailableError,
  SystemCredentialStore,
  type ProviderCredentialStore,
} from "./credential-store.js";
import { persistConnectionConfig } from "./config.js";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist");
const REASONING_EFFORTS = ["default", "none", "low", "medium", "high", "xhigh"] as const;
const THREAD_MODES = ["chat", "chief", "child"] as const;
const PERMISSION_DECISIONS = ["allow_once", "allow_always", "deny_once", "deny_always"] as const;
const DEFAULT_PROVIDER_INFO_TIMEOUT_MS = 3_000;
// A cold ACP model CLI can make a network request before returning its catalog.
// Keep health probes short, but do not cut model discovery off before the
// adapter's normal 10-second model-list budget. Raw operations remain tracked.
const DEFAULT_ACP_MODEL_INFO_TIMEOUT_MS = 10_000;
const THREAD_DETAIL_TARGET_BYTES = API_LIMITS.responseBodyBytes - 64 * 1024;
const THREAD_MESSAGE_WIRE_BYTES = 3 * 1024 * 1024;
const LIVE_BLOCKS_WIRE_BYTES = 3 * 1024 * 1024;
const PERMISSION_WIRE_BYTES = 12 * 1024;
const LAST_TURN_DIFF_PATHS_MAX = 256;
const PROJECTLESS_PROJECT_NAME = "Чаты без папки";
const PROJECTLESS_DIRECTORY = "projectless-chats";
const GLM_CODING_PLAN_BASE_URL = "https://api.z.ai/api/coding/paas/v4";
const PROVIDER_CONNECTION_TIMEOUT_MS = 20_000;

export type ProviderConnectionProbe = (connection: {
  baseUrl: string;
  model: string;
  apiKey: string;
}) => Promise<void>;

function isOfficialGlmCodingPlanEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "api.z.ai" && url.port === ""
      && url.username === "" && url.password === "" && url.pathname.startsWith("/api/coding/paas/");
  } catch {
    return false;
  }
}

function publicGlmBaseUrl(value: string | undefined): string | undefined {
  // Do not surface a legacy custom endpoint (it may contain a signed query or
  // userinfo) through a settings response. FF-created credentials always use
  // this exact official endpoint.
  return value && isOfficialGlmCodingPlanEndpoint(value) ? GLM_CODING_PLAN_BASE_URL : undefined;
}

/** A one-token request proves the typed key can reach the official Coding Plan API. */
export async function probeGlmCodingPlanConnection(connection: {
  baseUrl: string;
  model: string;
  apiKey: string;
}): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_CONNECTION_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(`${connection.baseUrl.replace(/\/+$/u, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${connection.apiKey}`,
      },
      body: JSON.stringify({
        model: connection.model,
        messages: [{ role: "user", content: "Reply with OK." }],
        max_tokens: 1,
        stream: false,
        thinking: { type: "disabled" },
      }),
      signal: controller.signal,
      redirect: "error",
    });
    const body = await boundedProbeResponse(response, 32 * 1024);
    if (!response.ok) throw new Error(`upstream rejected connection (${response.status})`);
    let payload: unknown;
    try { payload = JSON.parse(body); } catch { throw new Error("upstream returned an invalid verification response"); }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)
      || "error" in payload || !Array.isArray((payload as { choices?: unknown }).choices)) {
      throw new Error("upstream did not confirm a completion");
    }
  } finally {
    clearTimeout(timer);
  }
}

async function boundedProbeResponse(response: Response, maximumBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maximumBytes) throw new Error("upstream verification response was too large");
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(joined);
}

function projectlessEnvironmentId(requestId: string | undefined): string {
  const entropy = requestId ?? newId.environment();
  return `env_projectless_${createHash("sha256").update(entropy).digest("hex").slice(0, 24)}`;
}

function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value);
}

function isThreadMode(value: unknown): value is Thread["mode"] {
  return typeof value === "string" && (THREAD_MODES as readonly string[]).includes(value);
}

function isPermissionDecision(value: unknown): value is PermissionResponseBody["decision"] {
  return typeof value === "string" && (PERMISSION_DECISIONS as readonly string[]).includes(value);
}

function isThreadDiffScope(value: unknown): value is ThreadDiffScope {
  return typeof value === "string" && (THREAD_DIFF_SCOPES as readonly string[]).includes(value);
}

function lastTurnToolLocations(message: Message | undefined): string[] {
  if (!message) return [];
  const locations = new Set<string>();
  for (const block of message.blocks) {
    if (block.type !== "tool_call") continue;
    for (const location of block.locations ?? []) {
      if (locations.size >= LAST_TURN_DIFF_PATHS_MAX) return [...locations];
      locations.add(location);
    }
  }
  return [...locations];
}

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body, "utf8") > API_LIMITS.responseBodyBytes) {
    throw new HttpError(500, "Response exceeds the local API byte limit", "response_too_large");
  }
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function providerErrorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : undefined;
}

function isProviderOwnershipError(error: unknown): boolean {
  return providerErrorCode(error) === "ACP_PROCESS_OWNERSHIP_LOST"
    || providerErrorCode(error) === "GLM_SHELL_PROCESS_OWNERSHIP_LOST";
}

function jsonError(
  response: ServerResponse,
  status: number,
  message: string,
  code = "internal_error",
): void {
  if (response.writableEnded || response.destroyed) return;
  const safeMessage = boundedJsonString(message, 8 * 1024);
  const body = JSON.stringify({ error: safeMessage, code: boundedJsonString(code, 256) });
  try {
    if (!response.headersSent) {
      response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store",
      });
    }
    response.end(body);
  } catch {
    response.destroy();
  }
}

/**
 * Keep a corrupt/legacy oversized row from making its whole thread impossible
 * to open. The durable SQLite value is untouched; only its wire representation
 * is replaced with an explicit diagnostic.
 */
/** @internal Exported for byte-budget regression tests. */
export function wireSafeMessage(message: Message): Message {
  if (jsonBytes(message) <= THREAD_MESSAGE_WIRE_BYTES) return message;
  const diagnostic = "Сообщение сохранено полностью; интерфейс показывает сокращённую версию из-за лимита размера.";
  const compacted = { ...message, blocks: compactContentBlocks(message.blocks, THREAD_MESSAGE_WIRE_BYTES - 64 * 1024, diagnostic) };
  return jsonBytes(compacted) <= THREAD_MESSAGE_WIRE_BYTES
    ? compacted
    : { ...message, blocks: [{ type: "error", message: diagnostic }] };
}

function wireSafeLiveBlocks(blocks: Message["blocks"] | undefined): Message["blocks"] | undefined {
  if (!blocks || jsonBytesOrInfinity(blocks) <= LIVE_BLOCKS_WIRE_BYTES) return blocks;
  return compactContentBlocks(
    blocks,
    LIVE_BLOCKS_WIRE_BYTES - 32 * 1024,
    "Текущий вывод сокращён в снимке из-за лимита размера.",
  );
}

function wireSafePermission(
  permission: ThreadDetail["pendingPermission"],
): ThreadDetail["pendingPermission"] {
  if (!permission || jsonBytes(permission) <= PERMISSION_WIRE_BYTES) return permission;
  const safe: NonNullable<ThreadDetail["pendingPermission"]> = {
    ...permission,
    toolCall: {
      id: permission.toolCall.id.slice(0, 1_000),
      name: permission.toolCall.name.slice(0, 512),
      title: permission.toolCall.title?.slice(0, 256),
      input: "[Входные данные инструмента сокращены из-за размера]",
      locations: permission.toolCall.locations?.slice(0, 2).map((location) => location.slice(0, 256)),
    },
  };
  if (jsonBytes(safe) <= PERMISSION_WIRE_BYTES) return safe;
  return { ...safe, toolCall: { ...safe.toolCall, title: undefined, locations: undefined } };
}

/** Preserve the newest possible suffix and expose an exact cursor for omitted rows. */
function fitThreadDetail(detail: ThreadDetail): ThreadDetail {
  const pendingPermissions = detail.pendingPermissions?.map((permission) => wireSafePermission(permission)!);
  const safeDetail: ThreadDetail = {
    ...detail,
    pendingPermission: wireSafePermission(detail.pendingPermission),
    pendingPermissions,
    liveBlocks: wireSafeLiveBlocks(detail.liveBlocks),
  };
  const messages = detail.messages.map(wireSafeMessage);
  const candidate = (count: number): ThreadDetail => {
    const selected = count === 0 ? [] : messages.slice(messages.length - count);
    const omittedForBytes = selected.length < messages.length;
    const hasMore = Boolean(detail.messagePage?.hasMore) || omittedForBytes;
    const newestOmittedSequence = count === 0 ? messages.at(-1)?.sequence : undefined;
    const nextBeforeSequence = hasMore
      ? selected[0]?.sequence
        ?? (newestOmittedSequence === undefined
          ? detail.messagePage?.nextBeforeSequence
          : Math.min(Number.MAX_SAFE_INTEGER, newestOmittedSequence + 1))
      : undefined;
    return {
      ...safeDetail,
      messages: selected,
      messagePage: safeDetail.messagePage
        ? {
            ...safeDetail.messagePage,
            hasMore,
            ...(nextBeforeSequence === undefined ? {} : { nextBeforeSequence }),
          }
        : detail.messagePage,
    };
  };

  let low = 0;
  let high = messages.length;
  let best = 0;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    if (jsonBytes(candidate(count)) <= THREAD_DETAIL_TARGET_BYTES) {
      best = count;
      low = count + 1;
    } else {
      high = count - 1;
    }
  }
  return candidate(best);
}

function empty(response: ServerResponse, status = 204): void {
  response.writeHead(status);
  response.end();
}

async function body<T>(request: IncomingMessage): Promise<T> {
  const declaredLength = Number(request.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > API_LIMITS.requestBodyBytes) {
    throw new HttpError(413, "Request body is too large", "body_too_large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > API_LIMITS.requestBodyBytes) throw new HttpError(413, "Request body is too large", "body_too_large");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {} as T;
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(400, "Request body must be a JSON object", "invalid_request");
    }
    return parsed as T;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Request body must be a valid JSON object", "invalid_json");
  }
}

function characterLength(value: string): number {
  return Array.from(value).length;
}

function textRequired(value: unknown, name: string, maxChars?: number, code = "invalid_request"): string {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, `${name} is required`, "invalid_request");
  const text = value.trim();
  if (maxChars !== undefined && characterLength(text) > maxChars) {
    throw new HttpError(400, `${name} must not exceed ${maxChars} characters`, code);
  }
  return text;
}

function textOptional(value: unknown, name: string, maxChars?: number, code = "invalid_request"): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a string`, "invalid_request");
  const text = value.trim();
  if (!text) return undefined;
  if (maxChars !== undefined && characterLength(text) > maxChars) {
    throw new HttpError(400, `${name} must not exceed ${maxChars} characters`, code);
  }
  return text;
}

function messageRequired(value: unknown, name = "text"): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, `${name} is required`, "invalid_request");
  }
  if (characterLength(value) > API_LIMITS.messageChars) {
    throw new HttpError(400, `${name} must not exceed ${API_LIMITS.messageChars} characters`, "message_too_large");
  }
  return value;
}

function positiveSafeIntegerRequired(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new HttpError(400, `${name} must be a positive safe integer`, "invalid_request");
  }
  return value as number;
}

function messageOptional(value: unknown, name = "prompt"): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a string`, "invalid_request");
  if (!value.trim()) return undefined;
  if (characterLength(value) > API_LIMITS.messageChars) {
    throw new HttpError(400, `${name} must not exceed ${API_LIMITS.messageChars} characters`, "message_too_large");
  }
  return value;
}

function semanticRequestFingerprint(operation: string, payload: Record<string, unknown>): string {
  const canonical = JSON.stringify({ version: 1, operation, ...payload });
  return createHash("sha256").update(canonical).digest("hex");
}

interface ResolvedThreadCreationFingerprint {
  projectId: string;
  environment:
    | { kind: "ordinary_chat" }
    | { kind: "isolated_worktree" }
    | { kind: "existing"; id: string }
    | { kind: "project_checkout" };
  providerId: string;
  model: string;
  permissionMode: Thread["permissionMode"];
  reasoningEffort: ReasoningEffort;
  mode: Thread["mode"];
  title: string;
  parentId?: string;
  prompt?: string;
}

function createThreadRequestFingerprint(input: ResolvedThreadCreationFingerprint): string {
  return semanticRequestFingerprint("thread.create", {
    projectId: input.projectId,
    environment: input.environment,
    providerId: input.providerId,
    model: input.model,
    permissionMode: input.permissionMode,
    reasoningEffort: input.reasoningEffort,
    mode: input.mode,
    title: input.title,
    parentId: input.parentId ?? null,
    prompt: input.prompt ?? null,
  });
}

function createEnvironmentRequestFingerprint(
  projectId: string,
  kind: Environment["kind"],
  branch: string | undefined,
): string {
  return semanticRequestFingerprint("environment.create", {
    projectId,
    kind,
    branch: branch ?? null,
  });
}

function createForkRequestFingerprint(sourceThreadId: string, title: string | undefined): string {
  return semanticRequestFingerprint("thread.fork", {
    sourceThreadId,
    title: title ?? null,
  });
}

function createMessageRequestFingerprint(
  operation: "message.send" | "message.send_now" | "queue.enqueue",
  threadId: string,
  text: string,
  files: string[] | undefined,
): string {
  return semanticRequestFingerprint(operation, {
    threadId,
    text,
    files: files ?? null,
  });
}

function requireExactReplayFingerprint(
  persisted: string | undefined,
  requested: string,
  noun: string,
): void {
  if (!persisted) {
    throw new HttpError(
      409,
      `The existing ${noun} predates verifiable idempotency metadata`,
      "idempotency_recovery_unverifiable",
    );
  }
  if (persisted !== requested) {
    throw new HttpError(
      409,
      `The idempotency key was already used with a different ${noun} payload`,
      "idempotency_key_reused",
    );
  }
}

function isolatedThreadId(environmentId: string): string {
  return environmentId.startsWith("env_")
    ? `thr_${environmentId.slice(4)}`
    : `thr_${createHash("sha256").update(environmentId).digest("hex").slice(0, 24)}`;
}

function threadTitleOptional(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new HttpError(400, "title must be a string", "invalid_thread_title");
  }
  const title = value.trim();
  const length = Array.from(title).length;
  if (length < 1 || length > API_LIMITS.threadTitleChars) {
    throw new HttpError(400, `Thread title must contain 1-${API_LIMITS.threadTitleChars} characters`, "invalid_thread_title");
  }
  return title;
}

function forkedThreadTitle(sourceTitle: string): string {
  const suffix = " — ветка";
  const sourceLimit = API_LIMITS.threadTitleChars - Array.from(suffix).length;
  const base = Array.from(sourceTitle).slice(0, sourceLimit).join("").trimEnd() || "Новый чат";
  return `${base}${suffix}`;
}

function booleanOptional(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new HttpError(400, `${name} must be a boolean`, "invalid_request");
  return value;
}

function positiveIntegerQuery(
  value: string | null,
  name: string,
  options: { fallback?: number; max: number; code?: string },
): number | undefined {
  if (value === null) return options.fallback;
  const code = options.code ?? "invalid_cursor";
  if (!/^\d+$/.test(value)) throw new HttpError(400, `${name} must be a positive integer`, code);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > options.max) {
    throw new HttpError(400, `${name} must be between 1 and ${options.max}`, code);
  }
  return parsed;
}

interface KeysetCursorPayload {
  v: 1;
  resource: "projects" | "threads" | "thread_history_search";
  scope: string | null;
  updatedAt: string;
  id: string;
}

function invalidListCursor(resource: KeysetCursorPayload["resource"]): never {
  throw new HttpError(400, `cursor is not a valid ${resource}-page cursor`, "invalid_cursor");
}

function historySearchScope(projectId: string, query: string): string {
  // Bind a cursor to both project and normalized query. This prevents an old
  // search cursor from silently skipping or duplicating rows in a new query.
  return JSON.stringify([projectId, query.normalize("NFC").toLowerCase()]);
}

function decodeListCursor(
  value: string | null,
  resource: KeysetCursorPayload["resource"],
  scope: string | undefined,
  maxChars: number,
): {
  updatedAt: string;
  id: string;
} | undefined {
  if (value === null) return undefined;
  if (!value
    || value.length > maxChars
    || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    return invalidListCursor(resource);
  }
  let decoded: Buffer;
  let parsed: unknown;
  try {
    decoded = Buffer.from(value, "base64url");
    if (decoded.toString("base64url") !== value || decoded.byteLength > maxChars) {
      return invalidListCursor(resource);
    }
    parsed = JSON.parse(decoded.toString("utf8"));
  } catch {
    return invalidListCursor(resource);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return invalidListCursor(resource);
  const payload = parsed as Partial<KeysetCursorPayload> & Record<string, unknown>;
  if (Object.keys(payload).sort().join(",") !== "id,resource,scope,updatedAt,v"
    || payload.v !== 1
    || payload.resource !== resource
    || (payload.scope !== null && typeof payload.scope !== "string")
    || typeof payload.updatedAt !== "string"
    || !payload.updatedAt
    || payload.updatedAt.length > 128
    || typeof payload.id !== "string"
    || !payload.id
    || payload.id.length > API_LIMITS.idempotencyKeyChars
    || payload.scope !== (scope ?? null)) {
    return invalidListCursor(resource);
  }
  return { updatedAt: payload.updatedAt, id: payload.id };
}

function encodeListCursor(
  resource: KeysetCursorPayload["resource"],
  scope: string | undefined,
  cursor: { updatedAt: string; id: string },
): string {
  const payload: KeysetCursorPayload = {
    v: 1,
    resource,
    scope: scope ?? null,
    updatedAt: cursor.updatedAt,
    id: cursor.id,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function threadListPage(
  store: Store,
  url: URL,
  projectId?: string,
): { threads: Thread[]; page: ThreadListPageMetadata } {
  const limit = positiveIntegerQuery(url.searchParams.get("limit"), "limit", {
    fallback: API_LIMITS.threadListPageDefault,
    max: API_LIMITS.threadListPageMax,
  })!;
  const cursor = decodeListCursor(
    url.searchParams.get("cursor"),
    "threads",
    projectId,
    API_LIMITS.threadListCursorChars,
  );
  const result = store.listThreadsPage({ projectId, limit, cursor });
  return {
    threads: result.threads,
    page: {
      limit,
      hasMore: result.hasMore,
      ...(result.nextCursor
        ? { nextCursor: encodeListCursor("threads", projectId, result.nextCursor) }
        : {}),
    },
  };
}

function projectListPage(
  store: Store,
  url: URL,
): { projects: Project[]; page: ProjectListPageMetadata } {
  const limit = positiveIntegerQuery(url.searchParams.get("limit"), "limit", {
    fallback: API_LIMITS.projectListPageDefault,
    max: API_LIMITS.projectListPageMax,
  })!;
  const cursor = decodeListCursor(
    url.searchParams.get("cursor"),
    "projects",
    undefined,
    API_LIMITS.projectListCursorChars,
  );
  const result = store.listProjectsPage({ limit, cursor });
  return {
    projects: result.projects,
    page: {
      limit,
      hasMore: result.hasMore,
      ...(result.nextCursor
        ? { nextCursor: encodeListCursor("projects", undefined, result.nextCursor) }
        : {}),
    },
  };
}

function textArrayOptional(
  value: unknown,
  name: string,
  maxItems = Number.MAX_SAFE_INTEGER,
  maxItemChars = Number.MAX_SAFE_INTEGER,
  code = "invalid_request",
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new HttpError(400, `${name} must be an array of non-empty strings`, code);
  }
  if (value.length > maxItems) {
    throw new HttpError(400, `${name} must contain at most ${maxItems} items`, code);
  }
  const result = value.map((entry) => String(entry).trim());
  if (result.some((entry) => characterLength(entry) > maxItemChars)) {
    throw new HttpError(400, `${name} entries must not exceed ${maxItemChars} characters`, code);
  }
  return result;
}

function segments(pathname: string): string[] {
  try {
    return pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment));
  } catch {
    throw new HttpError(400, "URL path contains invalid percent encoding", "invalid_path");
  }
}

function inside(root: string, path: string): boolean {
  const candidate = relative(root, path);
  return candidate === "" || (
    candidate !== ".." &&
    !candidate.startsWith(`..${sep}`) &&
    !isAbsolute(candidate)
  );
}

function originAllowed(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (!origin) return true; // CLI and local scripts do not send browser Origin.
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function hostAllowed(request: IncomingMessage, configuredHost: string): boolean {
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(configuredHost)) return true;
  const raw = request.headers.host;
  if (!raw) return false;
  try {
    const hostname = new URL(`http://${raw}`).hostname;
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

function requestIsLoopback(request: IncomingMessage): boolean {
  const address = request.socket.remoteAddress;
  return address === "127.0.0.1"
    || address === "::1"
    || address === "::ffff:127.0.0.1";
}

function requestIsDirectLoopback(request: IncomingMessage): boolean {
  if (!requestIsLoopback(request)) return false;
  // Never trust a reverse proxy's assertion that the original peer was local
  // for an endpoint that receives a reusable provider secret.
  if (request.headers.forwarded || request.headers["x-forwarded-for"] || request.headers["x-real-ip"]) return false;
  const host = request.headers.host;
  if (!host) return false;
  try {
    const name = new URL(`http://${host}`).hostname;
    return name === "127.0.0.1" || name === "localhost" || name === "[::1]" || name === "::1";
  } catch {
    return false;
  }
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

export interface AppOptions {
  config: FfConfig;
  dataDir: string;
  store: Store;
  providers: Map<string, Provider>;
  /** Config location is absent only in isolated server fixtures. */
  configPath?: string;
  /** Injectable so tests never access a real OS keychain. */
  credentialStore?: ProviderCredentialStore;
  /** Injectable so tests never make an upstream provider request. */
  providerConnectionProbe?: ProviderConnectionProbe;
  /**
   * Trusted, test-only static web root. It is resolved before the server
   * starts; HTTP input never selects this path.
   */
  webRoot?: string;
  /** Injectable so automated tests never open native UI. */
  systemActions?: SystemActions;
  /** Per health/model probe deadline. Intended for deterministic tests too. */
  providerInfoTimeoutMs?: number;
}

type EnvironmentCreationOutcome =
  | { ok: true; environment: Environment }
  | { ok: false; error: unknown };

type ThreadCreationOutcome =
  | { ok: true; result: CreateThreadResponse }
  | { ok: false; error: unknown };

export class FfServer {
  readonly events = new EventHub();
  readonly runs: RunManager;
  readonly http: Server;
  private readonly startedAt = Date.now();
  private providerInfoCache: { value: ProviderInfo[]; expiresAt: number } | undefined;
  // Verification belongs to this exact in-memory credential, not a durable
  // claim that a subscription will remain valid after a restart.
  private readonly verifiedConnections = new WeakSet<Provider>();
  private providerInfoInFlight: Promise<ProviderInfo[]> | undefined;
  private readonly providerOperationTails = new Map<string, Promise<void>>();
  private readonly providerOperations = new Set<Promise<void>>();
  private readonly deletingProjects = new Set<string>();
  private readonly updatingProjects = new Set<string>();
  private readonly deletingEnvironments = new Set<string>();
  private readonly projectCreationReservations = new Map<string, number>();
  private readonly projectMutationReservations = new Map<string, number>();
  private readonly environmentCreationInFlight = new Map<string, Promise<EnvironmentCreationOutcome>>();
  private readonly threadCreationInFlight = new Map<string, Promise<ThreadCreationOutcome>>();
  private readonly systemActions: SystemActions;
  private readonly credentialStore: ProviderCredentialStore;
  private webRoot: string | undefined;
  private nativePickerActive = false;
  private startupRecovery: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;
  private closing = false;

  constructor(private readonly options: AppOptions) {
    if (!isPermissionMode(options.config.defaultPermissionMode)) {
      throw new Error(
        `Invalid defaultPermissionMode ${String(options.config.defaultPermissionMode)}; expected one of ${PERMISSION_MODES.join(", ")}`,
      );
    }
    this.systemActions = options.systemActions ?? createNativeSystemActions();
    this.credentialStore = options.credentialStore ?? new SystemCredentialStore();
    this.runs = new RunManager(options.store, this.events, options.providers, options.dataDir);
    this.http = createServer((request, response) => {
      // The loopback UI can trigger privileged local actions. Never allow it
      // to be embedded in a hostile page that could attempt clickjacking.
      response.setHeader("X-Frame-Options", "DENY");
      response.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
      void this.handle(request, response).catch((error: unknown) => {
        jsonError(response, 500, error instanceof Error ? error.message : String(error));
      });
    });
    this.http.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== routes.ws || !hostAllowed(request, this.options.config.host) || !originAllowed(request)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      this.events.handleUpgrade(request, socket, head);
    });
  }

  private publish(event: ServerEvent): void {
    this.events.publish(event);
  }

  /**
   * The backing records are internal implementation detail for ordinary chats.
   * Each chat gets a distinct, ff-owned empty directory so a no-folder chat
   * never inherits a user's checkout or contends with another such chat.
   */
  private async projectlessEnvironment(clientRequestId: string | undefined): Promise<Environment> {
    const root = resolve(this.options.dataDir, PROJECTLESS_DIRECTORY);
    await mkdir(root, { recursive: true, mode: 0o700 });
    let project = this.options.store.getProject(PROJECTLESS_PROJECT_ID);
    if (!project) {
      const timestamp = nowIso();
      const candidate: Project = {
        id: PROJECTLESS_PROJECT_ID,
        name: PROJECTLESS_PROJECT_NAME,
        path: root,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      try {
        project = this.options.store.createProject(candidate);
      } catch (error) {
        project = this.options.store.getProject(PROJECTLESS_PROJECT_ID);
        if (!project) throw error;
      }
    }
    if (project.path !== root) {
      throw new HttpError(409, "The internal ordinary-chat workspace is invalid", "projectless_unavailable");
    }
    const id = projectlessEnvironmentId(clientRequestId);
    const existing = this.options.store.getEnvironment(id);
    if (existing) {
      if (existing.projectId !== PROJECTLESS_PROJECT_ID) {
        throw new HttpError(409, "The internal ordinary-chat environment is invalid", "projectless_unavailable");
      }
      return existing;
    }
    const timestamp = nowIso();
    const environment: Environment = {
      id,
      projectId: PROJECTLESS_PROJECT_ID,
      kind: "checkout",
      path: resolve(root, id),
      createdAt: timestamp,
    };
    await mkdir(environment.path, { recursive: true, mode: 0o700 });
    try {
      return this.options.store.createEnvironment(environment);
    } catch (error) {
      const replay = this.options.store.getEnvironment(id);
      if (replay && replay.projectId === PROJECTLESS_PROJECT_ID) return replay;
      throw error;
    }
  }

  /**
   * Project deletion and resource creation are mutually exclusive. The check
   * and increment are synchronous, so no request can cross the reservation
   * boundary while another handler is suspended in provider/Git work work.
   */
  private reserveProjectCreation(projectId: string): void {
    if (this.deletingProjects.has(projectId)) {
      throw new HttpError(409, "Project is being deleted", "project_deleting");
    }
    this.projectCreationReservations.set(
      projectId,
      (this.projectCreationReservations.get(projectId) ?? 0) + 1,
    );
  }

  private releaseProjectCreation(projectId: string): void {
    const remaining = (this.projectCreationReservations.get(projectId) ?? 1) - 1;
    if (remaining > 0) this.projectCreationReservations.set(projectId, remaining);
    else this.projectCreationReservations.delete(projectId);
  }

  private reserveProjectMutation(projectId: string): void {
    if (this.deletingProjects.has(projectId)) {
      throw new HttpError(409, "Project is being deleted", "project_deleting");
    }
    this.projectMutationReservations.set(
      projectId,
      (this.projectMutationReservations.get(projectId) ?? 0) + 1,
    );
  }

  private releaseProjectMutation(projectId: string): void {
    const remaining = (this.projectMutationReservations.get(projectId) ?? 1) - 1;
    if (remaining > 0) this.projectMutationReservations.set(projectId, remaining);
    else this.projectMutationReservations.delete(projectId);
  }

  /**
   * Finish the only recoverable create-thread crash boundary. The creation
   * claim stores the original bounded prompt, while RunManager atomically
   * stores a stable user message before provider execution. Therefore a retry
   * may start work only when the request fingerprint is an exact match and the
   * stable message is still absent.
   */
  private async recoverThreadCreation(
    record: ThreadCreationRecord,
    requestFingerprint: string,
    requestPrompt: string | undefined,
    initialMessageId: string,
  ): Promise<{ thread: Thread; message?: Message }> {
    const messageRecord = this.options.store.getMessageRequestByClientMessageId(record.thread.id, initialMessageId);
    if (messageRecord) {
      requireExactReplayFingerprint(
        messageRecord.requestFingerprint,
        requestFingerprint,
        "initial thread message",
      );
    }
    let message = messageRecord?.message;
    const exactReplay = record.requestFingerprint === requestFingerprint;
    if (!message && record.requestFingerprint === undefined && requestPrompt !== undefined) {
      throw new HttpError(
        409,
        "The original thread creation predates recoverable prompt metadata",
        "thread_creation_recovery_unverifiable",
      );
    }
    if (!message && exactReplay) {
      if (record.initialPrompt !== undefined && record.initialPrompt !== requestPrompt) {
        // The SHA-256 fingerprint and the stored source payload disagree. Fail
        // closed rather than choosing either prompt for provider execution.
        throw new HttpError(
          409,
          "clientRequestId was already used with a different thread creation request",
          "idempotency_key_reused",
        );
      }
      const prompt = record.initialPrompt ?? requestPrompt;
      if (prompt !== undefined) {
        if (!this.options.store.isThreadPristineForCreationRecovery(record.thread.id)) {
          throw new HttpError(
            409,
            "The thread changed before its initial prompt could be recovered",
            "thread_creation_recovery_conflict",
          );
        }
        message = (await this.runs.send(
          record.thread.id,
          { text: prompt },
          { clientMessageId: initialMessageId, requestFingerprint },
        )).message;
      }
    }
    return {
      thread: this.options.store.getThread(record.thread.id) ?? record.thread,
      ...(message ? { message } : {}),
    };
  }

  /** Load an immutable plan on retry, or persist a fresh plan before Git mutation. */
  private async prepareWorktreeIntent(input: {
    scope: WorktreeCreationIntent["scope"];
    scopeId: string;
    requestKey: string;
    clientRequestId?: string;
    requestFingerprint: string;
    project: Project;
    branch?: string;
  }): Promise<WorktreeCreationIntent> {
    const replay = this.options.store.getWorktreeCreationIntent(
      input.scope,
      input.scopeId,
      input.requestKey,
    );
    if (replay) {
      requireExactReplayFingerprint(
        replay.requestFingerprint,
        input.requestFingerprint,
        `${input.scope} worktree creation`,
      );
      if (replay.clientRequestId !== input.clientRequestId) {
        throw new HttpError(409, "Worktree recovery metadata does not match the request", "idempotency_recovery_unverifiable");
      }
      if (replay.state === "blocked") {
        throw new HttpError(
          409,
          replay.error || "Worktree recovery is blocked by an identity conflict",
          "worktree_recovery_conflict",
        );
      }
      return replay.state === "compensated"
        ? this.options.store.resumeCompensatedWorktreeCreationIntent(worktreeCreationIntentKey(replay))
        : replay;
    }

    const id = newId.environment();
    const managedDataDir = await assertDirectory(this.options.dataDir);
    const plan = await plannedWorktree(input.project, this.options.dataDir, {
      id,
      branch: input.branch ?? `ff/${id.slice(-8)}`,
      path: resolve(managedDataDir, "worktrees", input.project.id, id),
      createdAt: nowIso(),
    });
    return this.options.store.createOrGetWorktreeCreationIntent({
      scope: input.scope,
      scopeId: input.scopeId,
      requestKey: input.requestKey,
      clientRequestId: input.clientRequestId,
      requestFingerprint: input.requestFingerprint,
      environment: plan.environment,
      expectedHead: plan.expectedHead,
      state: "planned",
    }).intent;
  }

  private async materializeWorktreeIntent(
    project: Project,
    intent: WorktreeCreationIntent,
  ): Promise<Environment> {
    const result = await materializeWorktreeCreationIntent(
      this.options.store,
      project,
      this.options.dataDir,
      intent,
    );
    return result.environment;
  }

  /**
   * macOS owns one foreground file chooser at a time. Keep directory and file
   * selection behind the same admission slot, and tie the chooser lifetime to
   * the HTTP client that requested it. The slot is held until the native
   * action actually settles, so an implementation that is slow to observe the
   * abort cannot overlap a second OS dialog.
   */
  private async withNativePicker<T>(
    request: IncomingMessage,
    response: ServerResponse,
    action: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.nativePickerActive) {
      throw new HttpError(409, "Системное окно выбора уже открыто", "system_picker_busy");
    }
    this.nativePickerActive = true;

    const controller = new AbortController();
    const abortDisconnectedRequest = (): void => {
      if (!controller.signal.aborted) controller.abort(new Error("HTTP-клиент отключился"));
    };
    const abortClosedResponse = (): void => {
      if (!response.writableEnded) abortDisconnectedRequest();
    };
    request.once("aborted", abortDisconnectedRequest);
    response.once("close", abortClosedResponse);
    // IncomingMessage.destroyed can become true after a completely consumed
    // request body while its response is still healthy; only `aborted` means
    // the client terminated the upload prematurely.
    if (request.aborted || response.destroyed) abortDisconnectedRequest();

    try {
      controller.signal.throwIfAborted();
      return await action(controller.signal);
    } finally {
      request.off("aborted", abortDisconnectedRequest);
      response.off("close", abortClosedResponse);
      this.nativePickerActive = false;
    }
  }

  private async providerInfo(): Promise<ProviderInfo[]> {
    if (this.providerInfoCache && this.providerInfoCache.expiresAt > Date.now()) return this.providerInfoCache.value;
    if (this.providerInfoInFlight) return this.providerInfoInFlight;
    this.providerInfoInFlight = Promise.all([...this.options.providers.values()].map(async (provider) => {
      const timeoutMs = this.options.providerInfoTimeoutMs ?? DEFAULT_PROVIDER_INFO_TIMEOUT_MS;
      if (provider.descriptor.kind === "acp") {
        let health: ProviderInfo["health"];
        try {
          health = await this.withProviderTimeout(provider, () => provider.health(), timeoutMs, "health");
        } catch (error) {
          this.recordProviderDiscoveryFailure(provider, error);
          health = { ok: false, detail: error instanceof Error ? error.message : String(error) };
        }
        let models: ProviderInfo["models"] = [{
          id: "default",
          name: `${provider.descriptor.name} default`,
          isDefault: true,
          reasoningEfforts: ["default"],
          defaultReasoningEffort: "default",
        }];
        // ACP probes are deliberately serial. If health timed out/failed, its
        // underlying tracked operation may still own a child; never overlap it
        // with model discovery.
        if (health.ok && !this.closing) {
          try {
            models = await this.withProviderTimeout(provider, () => provider.listModels(), this.providerModelTimeout(provider), "model discovery");
          } catch (error) {
            this.recordProviderDiscoveryFailure(provider, error);
          }
        }
        return { ...provider.descriptor, health, models };
      }
      const [health, models] = await Promise.all([
        this.withProviderTimeout(provider, () => provider.health(), timeoutMs, "health")
          .catch((error) => ({ ok: false, detail: error instanceof Error ? error.message : String(error) })),
        this.withProviderTimeout(provider, () => provider.listModels(), timeoutMs, "model discovery").catch(() => []),
      ]);
      return { ...provider.descriptor, health, models };
    }));
    try {
      const value = await this.providerInfoInFlight;
      const degraded = value.some((provider) => !provider.health.ok || provider.models.length === 0
        || (provider.kind === "acp" && provider.models.length === 1 && provider.models[0]?.id === "default"));
      this.providerInfoCache = { value, expiresAt: Date.now() + (degraded ? 1_000 : 15_000) };
      return value;
    } finally {
      this.providerInfoInFlight = undefined;
    }
  }

  private async providerConnections(): Promise<ProviderConnectionsResponse> {
    const providers = await this.providerInfo();
    const glm = providers.find((provider) => provider.id === "glm");
    const grok = providers.find((provider) => provider.id === "acp-grok");
    const vaultAvailable = this.credentialStore.available();
    const glmKeyInVault = vaultAvailable && Boolean(this.credentialStore.readGlmApiKey());
    const glmConfig = this.options.config.providers.glm;
    const connections: ProviderConnectionInfo[] = [
      {
        providerId: "glm",
        displayName: "GLM Coding Plan",
        authKind: "api_key",
        connected: Boolean(glm?.health.ok),
        credentialStorage: vaultAvailable ? "system_keychain" : "unavailable",
        credentialSource: glmKeyInVault ? "system keychain" : glm?.health.credentialSource,
        baseUrl: publicGlmBaseUrl(glmConfig?.baseUrl),
        defaultModel: glmConfig?.defaultModel,
        models: glm?.models,
        health: glm?.health.ok && this.options.providers.get("glm")
          && this.verifiedConnections.has(this.options.providers.get("glm")!)
          ? { ...glm.health, readiness: "verified", detail: "Ключ проверен запросом к GLM в этом запуске FF." }
          : glm?.health,
      },
      {
        providerId: "acp-grok",
        displayName: "Grok Build",
        authKind: "cli_oauth",
        connected: Boolean(grok?.health.ok),
        credentialStorage: vaultAvailable ? "system_keychain" : "unavailable",
        credentialSource: grok?.health.credentialSource,
        models: grok?.models,
        health: grok?.health,
      },
    ];
    return { connections };
  }

  private async saveGlmConnection(input: SaveProviderConnectionBody): Promise<SaveProviderConnectionResponse> {
    if (!this.options.configPath) {
      throw new HttpError(503, "Provider connection settings are unavailable in this server", "provider_settings_unavailable");
    }
    const apiKey = textRequired(input.apiKey, "apiKey", 16_384, "invalid_provider_key");
    const requestedBaseUrl = textOptional(input.baseUrl, "baseUrl", 1_024, "invalid_provider_endpoint");
    // Custom endpoints are intentionally not accepted in this first key flow:
    // otherwise a local UI key field becomes a generic credential-forwarding
    // SSRF primitive. The official Coding Plan endpoint is stable and explicit.
    if (requestedBaseUrl && !isOfficialGlmCodingPlanEndpoint(requestedBaseUrl)) {
      throw new HttpError(400, "Only the official GLM Coding Plan endpoint can be connected here", "unsupported_provider_endpoint");
    }
    const model = textOptional(input.defaultModel, "defaultModel", 160, "invalid_provider_model")
      ?? this.options.config.providers.glm?.defaultModel
      ?? "glm-5.3";
    const baseUrl = GLM_CODING_PLAN_BASE_URL;
    const candidateConfig = {
      ...this.options.config.providers.glm,
      enabled: true,
      apiKey,
      // Always overwrite any legacy custom URL, including after restart. A
      // key placed in FF's keychain is consequently never forwarded elsewhere.
      baseUrl,
      defaultModel: model,
    };
    if (!this.credentialStore.available()) {
      throw new HttpError(503, "The system credential store is unavailable; FF will not save a provider key in a file.", "credential_store_unavailable");
    }
    const candidate = createGlmProvider(candidateConfig);
    const probe = this.options.providerConnectionProbe ?? probeGlmCodingPlanConnection;
    await this.runs.replaceProvider("glm", candidate, async () => {
      try {
        await probe({ baseUrl, model, apiKey });
      } catch {
        throw new HttpError(422, "GLM did not accept the connection. Check the key and Coding Plan access.", "provider_connection_failed");
      }
      const previousKey = this.credentialStore.readGlmApiKey();
      const previousGlmConfig = this.options.config.providers.glm;
      try {
        this.credentialStore.saveGlmApiKey(apiKey);
        this.options.config.providers.glm = {
          ...candidateConfig,
          // The runtime has the key in memory; JSON config must never receive it.
          apiKey: undefined,
        };
        persistConnectionConfig(this.options.configPath!, this.options.config);
      } catch (error) {
        // Keep the active provider and persistent credential unchanged if its
        // replacement cannot be committed. Never report the underlying native
        // error: it may include platform-specific sensitive context.
        try {
          if (previousKey) this.credentialStore.saveGlmApiKey(previousKey);
          else this.credentialStore.deleteGlmApiKey();
        } catch { /* fail closed: do not substitute plaintext storage */ }
        this.options.config.providers.glm = previousGlmConfig;
        if (error instanceof CredentialStoreUnavailableError) throw error;
        throw new Error("Provider connection could not be saved");
      }
    }).catch((error: unknown) => {
      if (error instanceof ConflictError) throw new HttpError(409, error.message, error.code);
      if (error instanceof CredentialStoreUnavailableError) {
        throw new HttpError(503, "The system credential store is unavailable; FF will not save a provider key in a file.", "credential_store_unavailable");
      }
      throw error;
    });
    this.verifiedConnections.add(candidate);
    this.providerInfoCache = undefined;
    const connection = (await this.providerConnections()).connections.find((entry) => entry.providerId === "glm");
    if (!connection) throw new HttpError(500, "GLM connection could not be read after saving", "provider_connection_failed");
    return { connection };
  }

  private recordProviderDiscoveryFailure(provider: Provider, error: unknown): void {
    if (provider.descriptor.kind === "acp" && isProviderOwnershipError(error)) {
      this.runs.recordGlobalProviderCleanupFailure(provider.descriptor.id, error);
    }
  }

  private async withProviderTimeout<T>(
    provider: Provider,
    operation: () => Promise<T>,
    timeoutMs: number,
    label: string,
  ): Promise<T> {
    if (this.closing) throw new Error(`Provider ${label} was cancelled because ff is shutting down`);
    const predecessor = provider.descriptor.kind === "acp"
      ? this.providerOperationTails.get(provider.descriptor.id)
      : undefined;
    if (predecessor) {
      throw new Error(`Provider ${label} is waiting for an earlier ACP probe to finish`);
    }
    const raw = Promise.resolve().then(operation);
    if (provider.descriptor.kind === "acp") {
      let barrier!: Promise<void>;
      const release = (): void => {
        this.providerOperations.delete(barrier);
        if (this.providerOperationTails.get(provider.descriptor.id) === barrier) {
          this.providerOperationTails.delete(provider.descriptor.id);
        }
      };
      barrier = raw.then(
        () => {
          release();
        },
        (error) => {
          this.recordProviderDiscoveryFailure(provider, error);
          release();
        },
      );
      this.providerOperationTails.set(provider.descriptor.id, barrier);
      this.providerOperations.add(barrier);
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        raw,
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Provider ${label} timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private providerModelTimeout(provider: Provider): number {
    return this.options.providerInfoTimeoutMs ?? (provider.descriptor.kind === "acp"
      ? DEFAULT_ACP_MODEL_INFO_TIMEOUT_MS
      : DEFAULT_PROVIDER_INFO_TIMEOUT_MS);
  }

  private async providerModels(provider: Provider): Promise<Awaited<ReturnType<Provider["listModels"]>>> {
    try {
      return await this.withProviderTimeout(
        provider,
        () => provider.listModels(),
        this.providerModelTimeout(provider),
        "model discovery",
      );
    } catch (error) {
      throw new HttpError(504, error instanceof Error ? error.message : String(error), "provider_timeout");
    }
  }

  private attachmentInputs(value: unknown): string[] | undefined {
    return textArrayOptional(
      value,
      "files",
      API_LIMITS.attachmentCount,
      API_LIMITS.pathChars,
      "invalid_files",
    );
  }

  private async attachedFiles(thread: Thread, requestedFiles: string[] | undefined): Promise<string[] | undefined> {
    if (requestedFiles === undefined) return undefined;
    const environment = this.options.store.getEnvironment(thread.environmentId);
    if (!environment) throw new HttpError(404, `Environment ${thread.environmentId} not found`, "not_found");
    const workspace = await realpath(environment.path).catch(() => undefined);
    if (!workspace) {
      throw new HttpError(409, "The thread environment is no longer available", "environment_unavailable");
    }
    return Promise.all(requestedFiles.map(async (file) => {
      const candidate = await realpath(resolve(workspace, file)).catch(() => undefined);
      const info = candidate ? await stat(candidate).catch(() => undefined) : undefined;
      if (!candidate || !inside(workspace, candidate) || !info?.isFile()) {
        throw new HttpError(400, `Attached file is unavailable or outside the environment: ${file}`, "invalid_file");
      }
      return candidate;
    }));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (!hostAllowed(request, this.options.config.host)) throw new HttpError(403, "Host is not allowed", "host_denied");
      if (!originAllowed(request)) throw new HttpError(403, "Cross-origin access is not allowed", "origin_denied");
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          "Access-Control-Allow-Headers": "content-type",
          "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
        });
        response.end();
        return;
      }

      const url = new URL(request.url ?? "/", "http://localhost");
      if (!url.pathname.startsWith("/api/")) {
        await this.serveWeb(url.pathname, response);
        return;
      }

      const parts = segments(url.pathname);
      const method = request.method ?? "GET";

      if (method === "POST" && url.pathname === routes.pickDirectory) {
        if (!requestIsLoopback(request)) throw new HttpError(403, "Native system actions require a loopback connection", "loopback_required");
        const result = await this.withNativePicker(
          request,
          response,
          (signal) => this.systemActions.pickDirectory(signal),
        );
        json(response, 200, result satisfies PickDirectoryResponse);
        return;
      }
      if (method === "POST" && url.pathname === routes.pickFiles) {
        if (!requestIsLoopback(request)) throw new HttpError(403, "Native system actions require a loopback connection", "loopback_required");
        const input = await body<PickFilesBody>(request);
        const environmentId = textRequired(input.environmentId, "environmentId", API_LIMITS.idempotencyKeyChars);
        const environment = this.options.store.getEnvironment(environmentId);
        if (!environment) throw new HttpError(404, `Environment ${environmentId} not found`, "not_found");
        const result = await this.withNativePicker(
          request,
          response,
          (signal) => this.systemActions.pickFiles(signal),
        );
        if (result.status === "cancelled") {
          json(response, 200, result satisfies PickFilesResponse);
          return;
        }
        if (result.paths.length === 0 || result.paths.length > API_LIMITS.attachmentCount) {
          throw new HttpError(400, `Choose between 1 and ${API_LIMITS.attachmentCount} files`, "invalid_files");
        }
        const workspace = await realpath(environment.path).catch(() => undefined);
        if (!workspace) throw new HttpError(409, "The environment is no longer available", "environment_unavailable");
        const paths = await Promise.all(result.paths.map(async (path) => {
          const candidate = await realpath(path).catch(() => undefined);
          const info = candidate ? await stat(candidate).catch(() => undefined) : undefined;
          if (!candidate || !inside(workspace, candidate) || !info?.isFile()) {
            throw new HttpError(400, `Selected file is unavailable or outside the environment: ${path}`, "invalid_file");
          }
          return candidate;
        }));
        json(response, 200, { status: "selected", paths } satisfies PickFilesResponse);
        return;
      }
      if (method === "POST" && url.pathname === routes.revealPath) {
        if (!requestIsLoopback(request)) throw new HttpError(403, "Native system actions require a loopback connection", "loopback_required");
        const input = await body<RevealPathBody>(request);
        const requestedPath = textRequired(input.path, "path", API_LIMITS.pathChars, "invalid_path");
        let resolvedPath = requestedPath;
        let scopedRoot: string | undefined;
        if (input.environmentId !== undefined || !isAbsolute(requestedPath)) {
          const environmentId = textRequired(input.environmentId, "environmentId", API_LIMITS.idempotencyKeyChars, "invalid_environment");
          const environment = this.options.store.getEnvironment(environmentId);
          if (!environment) throw new HttpError(404, `Environment ${environmentId} not found`, "not_found");
          scopedRoot = await realpath(environment.path).catch(() => undefined);
          if (!scopedRoot) throw new HttpError(409, "The environment is no longer available", "environment_unavailable");
          if (!isAbsolute(requestedPath)) resolvedPath = resolve(scopedRoot, requestedPath);
        }
        const candidate = await realpath(resolvedPath).catch(() => undefined);
        if (!candidate) throw new HttpError(404, "Registered path no longer exists", "path_unavailable");
        const registered = [
          ...this.options.store.listProjects().map((project) => project.path),
          ...this.options.store.listEnvironments().map((environment) => environment.path),
        ];
        const registeredRealPaths = await Promise.all(registered.map((path) => realpath(path).catch(() => undefined)));
        const authorized = scopedRoot
          ? inside(scopedRoot, candidate)
          : registeredRealPaths.some((root) => root !== undefined && inside(root, candidate));
        if (!authorized) {
          throw new HttpError(403, "Only registered project and environment paths or their descendants can be revealed", "path_not_registered");
        }
        await this.systemActions.revealPath(candidate);
        json(response, 200, { ok: true });
        return;
      }

      // Durable sidebar organization is separate from project/thread lifecycle:
      // it changes visual placement only and never rewrites canonical ownership
      // or the parent-child thread tree.
      if (method === "GET" && url.pathname === routes.navigation) {
        json(response, 200, this.options.store.getNavigationState());
        return;
      }
      if (method === "POST" && url.pathname === routes.navigationSections) {
        const input = await body<CreateNavigationSectionBody>(request);
        json(response, 201, this.options.store.createNavigationSection(input.expectedRevision, input.name));
        return;
      }
      if (method === "PUT" && url.pathname === routes.navigationLayout) {
        const input = await body<UpdateNavigationLayoutBody>(request);
        json(response, 200, this.options.store.updateNavigationLayout({
          expectedRevision: input.expectedRevision,
          sectionIds: input.sectionIds,
          assignments: input.assignments,
        }));
        return;
      }
      if (parts.length === 4 && parts[1] === "navigation" && parts[2] === "sections") {
        const sectionId = parts[3]!;
        if (method === "PATCH") {
          const input = await body<UpdateNavigationSectionBody>(request);
          json(response, 200, this.options.store.renameNavigationSection(input.expectedRevision, sectionId, input.name));
          return;
        }
        if (method === "DELETE") {
          const input = await body<DeleteNavigationSectionBody>(request);
          json(response, 200, this.options.store.deleteNavigationSection(input.expectedRevision, sectionId));
          return;
        }
      }

      if (method === "GET" && url.pathname === routes.status) {
        const payload: StatusResponse = {
          version: FF_VERSION,
          dataDir: this.options.dataDir,
          uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
          providers: await this.providerInfo(),
          counts: this.options.store.counts(),
        };
        json(response, 200, payload);
        return;
      }
      if (method === "GET" && url.pathname === routes.providers) {
        json(response, 200, await this.providerInfo());
        return;
      }
      if (method === "GET" && url.pathname === routes.providerConnections) {
        json(response, 200, await this.providerConnections());
        return;
      }
      if (method === "POST" && url.pathname === routes.providerConnections) {
        // A provider key must never traverse a LAN/reverse-proxy HTTP hop.
        // The desktop app and local browser are the only supported callers.
        if (!requestIsDirectLoopback(request)) {
          throw new HttpError(403, "Provider keys can only be connected from this computer", "loopback_required");
        }
        const input = await body<SaveProviderConnectionBody>(request);
        if (input.providerId !== "glm") {
          throw new HttpError(400, "This provider uses its official CLI sign-in, not an API key", "provider_auth_unsupported");
        }
        json(response, 200, await this.saveGlmConnection(input));
        return;
      }
      if (method === "GET" && parts.length === 4 && parts[1] === "providers" && parts[3] === "models") {
        const provider = this.options.providers.get(parts[2]!);
        if (!provider) throw new HttpError(404, `Provider ${parts[2]} not found`, "not_found");
        try {
          json(response, 200, await this.providerModels(provider));
        } catch (error) {
          throw new HttpError(504, error instanceof Error ? error.message : String(error), "provider_timeout");
        }
        return;
      }

      if (method === "GET" && url.pathname === routes.projects) {
        const result = projectListPage(this.options.store, url);
        json(response, 200, {
          projects: result.projects,
          page: result.page,
        } satisfies ProjectListResponse);
        return;
      }
      if (method === "POST" && url.pathname === routes.projects) {
        const input = await body<CreateProjectBody>(request);
        const requestedPath = textRequired(input.path, "path", API_LIMITS.pathChars, "invalid_workspace");
        let path: string;
        try {
          path = await assertDirectory(requestedPath);
        } catch (error) {
          throw new HttpError(
            400,
            error instanceof Error ? error.message : `Invalid project directory: ${requestedPath}`,
            "invalid_workspace",
          );
        }
        const name = textOptional(input.name, "name", API_LIMITS.projectNameChars, "invalid_project_name");
        const existingProject = this.options.store.listProjects()
          .find((candidate) => candidate.path === path);
        if (existingProject) {
          if (this.deletingProjects.has(existingProject.id)) {
            throw new HttpError(409, "Project is being deleted", "project_deleting");
          }
          const environment = checkoutEnvironment(this.options.store, existingProject);
          json(response, 200, { project: existingProject, environment });
          return;
        }
        const derivedName = Array.from(projectName(path)).slice(0, API_LIMITS.projectNameChars).join("");
        const timestamp = nowIso();
        const project: Project = {
          id: newId.project(),
          name: name || derivedName,
          path,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        try {
          this.options.store.createProject(project);
        } catch (error) {
          if (String(error).includes("UNIQUE")) throw new HttpError(409, `Project already exists for ${path}`, "duplicate");
          throw error;
        }
        let environment: Environment;
        try {
          environment = checkoutEnvironment(this.options.store, project);
        } catch (error) {
          // Project + primary environment is one API lifecycle unit.
          this.options.store.deleteProject(project.id);
          throw error;
        }
        this.publish({ type: "project.created", project });
        this.publish({ type: "environment.created", environment });
        json(response, 201, { project, environment });
        return;
      }
      if (parts.length === 3 && parts[1] === "projects") {
        const project = this.options.store.getProject(parts[2]!);
        if (!project) throw new HttpError(404, `Project ${parts[2]} not found`, "not_found");
        if (method === "GET") {
          const threadResult = threadListPage(this.options.store, url, project.id);
          json(response, 200, {
            project,
            environments: this.options.store.listEnvironments(project.id),
            threads: threadResult.threads,
            threadPage: threadResult.page,
          } satisfies ProjectDetailResponse);
          return;
        }
        if (method === "PATCH") {
          const input = await body<UpdateProjectBody>(request);
          const currentProject = this.options.store.getProject(project.id);
          if (!currentProject) {
            throw new HttpError(404, `Project ${project.id} no longer exists`, "not_found");
          }
          if (this.updatingProjects.has(project.id)) {
            throw new HttpError(409, "Project is already being updated", "project_updating");
          }
          this.reserveProjectCreation(project.id);
          this.updatingProjects.add(project.id);
          try {
          const name = textOptional(input.name, "name", API_LIMITS.projectNameChars, "invalid_project_name");
          const defaultProviderId = textOptional(input.defaultProviderId, "defaultProviderId", 128);
          const defaultModel = textOptional(input.defaultModel, "defaultModel", 256);
          if (input.name !== undefined && name === undefined) {
            throw new HttpError(400, "name must not be empty", "invalid_project_name");
          }
          if (input.defaultProviderId !== undefined && defaultProviderId === undefined) {
            throw new HttpError(400, "defaultProviderId must not be empty", "invalid_provider");
          }
          if (input.defaultModel !== undefined && defaultModel === undefined) {
            throw new HttpError(400, "defaultModel must not be empty", "invalid_model");
          }
          if (name === undefined && defaultProviderId === undefined && defaultModel === undefined) {
            throw new HttpError(400, "At least one project field is required", "invalid_request");
          }
          let nextProviderId = defaultProviderId ?? currentProject.defaultProviderId;
          let nextModel = defaultModel ?? currentProject.defaultModel;
          if (defaultProviderId || defaultModel) {
            if (!nextProviderId) {
              throw new HttpError(400, "defaultModel requires a defaultProviderId", "invalid_provider");
            }
            const provider = this.options.providers.get(nextProviderId);
            if (!provider) throw new HttpError(400, `Provider ${nextProviderId} is not configured`, "invalid_provider");
            const models = await this.providerModels(provider);
            if (models.length === 0) throw new HttpError(400, `Provider ${nextProviderId} exposes no model`, "model_unavailable");
            if (defaultProviderId && !defaultModel && currentProject.defaultProviderId !== defaultProviderId) {
              nextModel = models.find((candidate) => candidate.isDefault)?.id ?? models[0]!.id;
            }
            if (!nextModel || !models.some((candidate) => candidate.id === nextModel)) {
              throw new HttpError(400, `Model ${nextModel ?? "(none)"} is not exposed by ${nextProviderId}`, "invalid_model");
            }
          }
          const updated: Project = {
            ...currentProject,
            name: name || currentProject.name,
            defaultProviderId: nextProviderId,
            defaultModel: nextModel,
            updatedAt: nowIso(),
          };
          this.options.store.updateProject(updated);
          this.publish({ type: "project.updated", project: updated });
          json(response, 200, updated);
          return;
          } finally {
            this.updatingProjects.delete(project.id);
            this.releaseProjectCreation(project.id);
          }
        }
        if (method === "DELETE") {
          if (this.deletingProjects.has(project.id)) throw new HttpError(409, "Project deletion is already in progress", "project_deleting");
          if ((this.projectCreationReservations.get(project.id) ?? 0) > 0) {
            throw new HttpError(409, "Project resource creation is still in progress", "project_creation_in_progress");
          }
          if ((this.projectMutationReservations.get(project.id) ?? 0) > 0) {
            throw new HttpError(409, "Project resources are still being changed", "project_mutation_in_progress");
          }
          const worktrees = this.options.store.listEnvironments(project.id).filter((environment) => environment.kind === "worktree");
          if (worktrees.length) {
            throw new HttpError(409, "Remove managed worktrees before deleting this project", "worktrees_exist");
          }
          if (this.options.store.hasUnretiredWorktreeCreationIntent(project.id)) {
            throw new HttpError(
              409,
              "Finish or repair managed worktree recovery before deleting this project",
              "worktree_recovery_incomplete",
            );
          }
          const projectThreads = this.options.store.listThreads(project.id);
          if (projectThreads.some((candidate) => this.runs.isRunning(candidate.id))) {
            throw new HttpError(409, "Cancel active project threads before deleting this project", "threads_running");
          }
          this.deletingProjects.add(project.id);
          const prepared: string[] = [];
          try {
            for (const candidate of projectThreads) {
              await this.runs.prepareThreadDeletion(candidate.id);
              prepared.push(candidate.id);
            }
            this.options.store.deleteProject(project.id);
            for (const id of prepared) this.runs.finishThreadDeletion(id);
            this.publish({ type: "project.deleted", projectId: project.id });
            empty(response);
            return;
          } catch (error) {
            for (const id of prepared) this.runs.abortThreadDeletion(id);
            throw error;
          } finally {
            this.deletingProjects.delete(project.id);
          }
        }
      }

      if (method === "GET" && url.pathname === routes.environments) {
        json(response, 200, this.options.store.listEnvironments(url.searchParams.get("projectId") ?? undefined));
        return;
      }
      if (method === "POST" && url.pathname === routes.environments) {
        const input = await body<CreateEnvironmentBody>(request);
        const project = this.options.store.getProject(textRequired(input.projectId, "projectId", API_LIMITS.idempotencyKeyChars));
        if (!project) throw new HttpError(404, `Project ${input.projectId} not found`, "not_found");
        const kind = textRequired(input.kind, "kind");
        if (kind !== "checkout" && kind !== "worktree") {
          throw new HttpError(400, `Invalid environment kind: ${kind}`, "invalid_environment_kind");
        }
        const branch = textOptional(input.branch, "branch", 255, "invalid_branch");
        if (kind === "checkout" && branch) {
          throw new HttpError(400, "branch is only valid for a worktree environment", "invalid_branch");
        }
        const clientRequestId = input.clientRequestId === undefined
          ? undefined
          : textRequired(input.clientRequestId, "clientRequestId", API_LIMITS.idempotencyKeyChars);
        const requestFingerprint = createEnvironmentRequestFingerprint(project.id, kind, branch);
        this.reserveProjectCreation(project.id);
        let creationKey: string | undefined;
        let ownsCreation = false;
        let settleCreation: ((outcome: EnvironmentCreationOutcome) => void) | undefined;
        try {
          const replay = clientRequestId
            ? this.options.store.getCreatedEnvironmentRequest(project.id, clientRequestId)
            : undefined;
          if (replay) {
            requireExactReplayFingerprint(
              replay.requestFingerprint,
              requestFingerprint,
              "environment creation",
            );
            json(response, 200, replay.environment);
            return;
          }
          if (clientRequestId) {
            creationKey = JSON.stringify([project.id, clientRequestId]);
            const pending = this.environmentCreationInFlight.get(creationKey);
            if (pending) {
              const outcome = await pending;
              if (!outcome.ok) throw outcome.error;
              const committed = this.options.store.getCreatedEnvironmentRequest(project.id, clientRequestId);
              if (!committed) {
                throw new HttpError(409, "Environment creation completed without its idempotency claim", "idempotency_recovery_unverifiable");
              }
              requireExactReplayFingerprint(
                committed.requestFingerprint,
                requestFingerprint,
                "environment creation",
              );
              json(response, 200, committed.environment);
              return;
            }
            const owned = new Promise<EnvironmentCreationOutcome>((resolvePromise) => {
              settleCreation = resolvePromise;
            });
            this.environmentCreationInFlight.set(creationKey, owned);
            ownsCreation = true;
          }
          let environment: Environment;
          let status: 200 | 201;
          let publishCreated: boolean;
          if (kind === "worktree") {
            const requestKey = clientRequestId ?? `anonymous:${newId.environment()}`;
            const intent = await this.prepareWorktreeIntent({
              scope: "environment",
              scopeId: project.id,
              requestKey,
              clientRequestId,
              requestFingerprint,
              project,
              branch,
            });
            environment = await this.materializeWorktreeIntent(project, intent);
            const finalized = this.options.store.finalizeEnvironmentWorktreeIntent(
              worktreeCreationIntentKey(intent),
              clientRequestId,
            );
            requireExactReplayFingerprint(
              finalized.requestFingerprint,
              requestFingerprint,
              "environment creation",
            );
            environment = finalized.environment;
            status = finalized.created ? 201 : 200;
            publishCreated = finalized.created;
          } else {
            const existingCheckout = this.options.store.listEnvironments(project.id)
              .find((candidate) => candidate.kind === "checkout");
            environment = checkoutEnvironment(this.options.store, project);
            status = existingCheckout ? 200 : 201;
            publishCreated = existingCheckout === undefined;
            if (clientRequestId) {
              const claim = this.options.store.claimEnvironmentRequest(
                project.id,
                clientRequestId,
                environment.id,
                environment.createdAt,
                requestFingerprint,
              );
              requireExactReplayFingerprint(
                claim.requestFingerprint,
                requestFingerprint,
                "environment creation",
              );
              environment = claim.environment;
              if (!claim.claimed) {
                status = 200;
                publishCreated = false;
              }
            }
          }
          if (publishCreated) this.publish({ type: "environment.created", environment });
          settleCreation?.({ ok: true, environment });
          json(response, status, environment);
          return;
        } catch (error) {
          settleCreation?.({ ok: false, error });
          throw error;
        } finally {
          if (ownsCreation && creationKey) this.environmentCreationInFlight.delete(creationKey);
          this.releaseProjectCreation(project.id);
        }
      }
      if (parts.length === 4 && parts[1] === "environments" && parts[3] === "file" && method === "GET") {
        // File content is deliberately local-only. This route is not a remote
        // workspace browser: the selected environment and the reader both
        // enforce containment before a bounded descriptor read.
        if (!requestIsLoopback(request)) throw new HttpError(403, "Local file previews require a loopback connection", "loopback_required");
        const environment = this.options.store.getEnvironment(parts[2]!);
        if (!environment) throw new HttpError(404, `Environment ${parts[2]} not found`, "not_found");
        const requestedPaths = url.searchParams.getAll("path");
        if (requestedPaths.length !== 1 || requestedPaths[0] === undefined) {
          throw new HttpError(400, "Exactly one file path is required", "invalid_preview_path");
        }
        const preview = await previewWorkspaceFile(environment.path, requestedPaths[0], API_LIMITS.filePreviewBytes);
        json(response, 200, preview);
        return;
      }
      if (parts.length === 3 && parts[1] === "environments" && method === "DELETE") {
        const environment = this.options.store.getEnvironment(parts[2]!);
        if (!environment) throw new HttpError(404, `Environment ${parts[2]} not found`, "not_found");
        const creationIntent = this.options.store.getWorktreeCreationIntentByEnvironment(environment.id);
        if (creationIntent?.state === "blocked") {
          throw new HttpError(
            409,
            creationIntent.error || "Worktree recovery is blocked by an identity conflict",
            "worktree_recovery_conflict",
          );
        }
        if (creationIntent?.state === "planned" || creationIntent?.state === "environment_ready") {
          throw new HttpError(
            409,
            "Worktree creation has not reached its atomic owner claim",
            "worktree_creation_in_progress",
          );
        }
        if ((this.projectCreationReservations.get(environment.projectId) ?? 0) > 0) {
          throw new HttpError(
            409,
            "Project resource creation is still in progress",
            "project_creation_in_progress",
          );
        }
        if (this.deletingEnvironments.has(environment.id)) throw new HttpError(409, "Environment deletion is already in progress", "environment_deleting");
        if (this.deletingProjects.has(environment.projectId)) throw new HttpError(409, "Project is being deleted", "project_deleting");
        this.deletingEnvironments.add(environment.id);
        try {
          const referencing = this.options.store.listThreads(environment.projectId).filter((thread) => thread.environmentId === environment.id);
          if (referencing.length > 0) {
            throw new HttpError(409, "Delete threads using this environment first", "environment_in_use");
          }
          if (environment.kind === "worktree") {
            const project = this.options.store.getProject(environment.projectId)!;
            await removeWorktree(project.path, environment.path);
          }
          if (environment.kind === "worktree") {
            this.options.store.deleteEnvironmentAndRetireWorktreeIntent(environment.id);
          } else {
            this.options.store.deleteEnvironment(environment.id);
          }
          this.publish({ type: "environment.deleted", environmentId: environment.id });
          empty(response);
          return;
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(
            409,
            `Git refused to remove this worktree (it may contain changes): ${error instanceof Error ? error.message : String(error)}`,
            "worktree_not_clean",
          );
        } finally {
          this.deletingEnvironments.delete(environment.id);
        }
      }

      if (method === "GET" && url.pathname === routes.threadHistorySearch) {
        const projectId = textRequired(
          url.searchParams.get("projectId") ?? "",
          "projectId",
          API_LIMITS.idempotencyKeyChars,
          "invalid_search",
        );
        const query = (url.searchParams.get("q") ?? "").trim();
        if (!query || characterLength(query) > API_LIMITS.threadSearchQueryChars) {
          throw new HttpError(400, `q must contain 1–${API_LIMITS.threadSearchQueryChars} characters`, "invalid_search");
        }
        const limit = positiveIntegerQuery(url.searchParams.get("limit"), "limit", {
          fallback: API_LIMITS.threadHistorySearchDefault,
          max: API_LIMITS.threadHistorySearchMax,
          code: "invalid_limit",
        })!;
        const scope = historySearchScope(projectId, query);
        const cursor = decodeListCursor(
          url.searchParams.get("cursor"),
          "thread_history_search",
          scope,
          API_LIMITS.threadListCursorChars,
        );
        const result = this.options.store.searchThreadHistory({ projectId, query, limit, cursor });
        json(response, 200, {
          matches: result.matches,
          page: {
            limit,
            hasMore: result.hasMore,
            ...(result.nextCursor
              ? { nextCursor: encodeListCursor("thread_history_search", scope, result.nextCursor) }
              : {}),
          },
        } satisfies ThreadHistorySearchResponse);
        return;
      }

      if (method === "GET" && url.pathname === routes.threads) {
        const rawProjectId = url.searchParams.get("projectId");
        const projectId = rawProjectId === null
          ? undefined
          : textRequired(rawProjectId, "projectId", API_LIMITS.idempotencyKeyChars);
        if (url.searchParams.has("q")) {
          if (!projectId) throw new HttpError(400, "Title search requires projectId", "invalid_search");
          if (url.searchParams.has("cursor")) {
            throw new HttpError(400, "Refine the title query instead of supplying a cursor", "invalid_search");
          }
          const query = url.searchParams.get("q")!.trim();
          if (!query || characterLength(query) > API_LIMITS.threadSearchQueryChars) {
            throw new HttpError(400, `q must contain 1–${API_LIMITS.threadSearchQueryChars} characters`, "invalid_search");
          }
          const limit = positiveIntegerQuery(url.searchParams.get("limit"), "limit", {
            fallback: API_LIMITS.threadSearchDefault,
            max: API_LIMITS.threadSearchMax,
            code: "invalid_limit",
          })!;
          const result = this.options.store.searchThreads(projectId, query, limit);
          json(response, 200, {
            threads: result.threads,
            page: { limit, hasMore: result.hasMore },
          } satisfies ThreadSearchResponse);
          return;
        }
        const result = threadListPage(this.options.store, url, projectId);
        json(response, 200, {
          threads: result.threads,
          page: result.page,
        } satisfies ThreadListResponse);
        return;
      }
      if (method === "POST" && url.pathname === routes.threads) {
        const input = await body<CreateThreadBody>(request);
        const projectless = input.projectId === PROJECTLESS_PROJECT_ID
          || input.projectId === undefined
          || input.projectId === null
          || (typeof input.projectId === "string" && !input.projectId.trim());
        const clientRequestId = input.clientRequestId === undefined
          ? undefined
          : textRequired(input.clientRequestId, "clientRequestId", API_LIMITS.idempotencyKeyChars);
        let ordinaryEnvironment: Environment | undefined;
        const project = projectless
          ? ((ordinaryEnvironment = await this.projectlessEnvironment(clientRequestId)), this.options.store.getProject(PROJECTLESS_PROJECT_ID)!)
          : this.options.store.getProject(
              textRequired(input.projectId, "projectId", API_LIMITS.idempotencyKeyChars),
            );
        if (!project) throw new HttpError(404, `Project ${input.projectId} not found`, "not_found");
        const prompt = messageOptional(input.prompt);
        const initialMessageId = clientRequestId ? `thread-create:${clientRequestId}` : undefined;
        this.reserveProjectCreation(project.id);
        let releaseChildCreation: (() => void) | undefined;
        let creationKey: string | undefined;
        let ownsCreation = false;
        let settleCreation: ((outcome: ThreadCreationOutcome) => void) | undefined;
        try {
        const requestedProviderId = textOptional(input.providerId, "providerId", 128);
        const requestedModel = textOptional(input.model, "model", 256);
        const parentId = textOptional(input.parentId, "parentId", API_LIMITS.idempotencyKeyChars);
        const rawMode = textOptional(input.mode, "mode");
        // Supplying an environment field is an explicit workspace choice. Do
        // not reinterpret an empty value as "use the checkout": that would
        // silently put a requested isolated/saved-worktree chat into the
        // project's primary workspace.
        const environmentId = input.environmentId === undefined
          ? undefined
          : textRequired(input.environmentId, "environmentId", API_LIMITS.idempotencyKeyChars);
        const title = textOptional(input.title, "title", API_LIMITS.threadTitleChars, "invalid_thread_title");
        const isolate = booleanOptional(input.isolate, "isolate") ?? false;
        if (projectless && (environmentId || isolate || parentId || rawMode === "chief" || rawMode === "child")) {
          throw new HttpError(
            400,
            "Ordinary chats without a project folder cannot use environments, worktrees, or child-agent roles",
            "projectless_workspace_forbidden",
          );
        }
        const providerId = requestedProviderId || project.defaultProviderId || this.options.config.defaultProviderId;
        const provider = this.options.providers.get(providerId);
        if (!provider) throw new HttpError(400, `Provider ${providerId} is not configured`, "invalid_provider");
        const models = await this.providerModels(provider);
        // Project model defaults belong to their configured provider. Never
        // carry one into an explicitly different provider; model IDs are not
        // globally meaningful. A stale project default also falls back safely.
        const projectModel = project.defaultProviderId === providerId
          && project.defaultModel
          && models.some((candidate) => candidate.id === project.defaultModel)
          ? project.defaultModel
          : undefined;
        const model = requestedModel || projectModel || models.find((candidate) => candidate.isDefault)?.id || models[0]?.id;
        if (!model) throw new HttpError(400, `Provider ${providerId} exposes no model`, "model_unavailable");
        if (requestedModel && !models.some((candidate) => candidate.id === requestedModel)) {
          throw new HttpError(400, `Model ${requestedModel} is not exposed by ${providerId}`, "invalid_model");
        }
        const modelInfo = models.find((candidate) => candidate.id === model)!;
        const rawReasoningEffort = textOptional(input.reasoningEffort, "reasoningEffort");
        if (rawReasoningEffort && !isReasoningEffort(rawReasoningEffort)) {
          throw new HttpError(400, `Invalid reasoning effort: ${rawReasoningEffort}`, "invalid_reasoning_effort");
        }
        const requestedReasoningEffort = isReasoningEffort(rawReasoningEffort) ? rawReasoningEffort : undefined;
        const supportedEfforts = modelInfo.reasoningEfforts?.length ? modelInfo.reasoningEfforts : ["default"];
        const reasoningEffort = requestedReasoningEffort
          ?? modelInfo.defaultReasoningEffort
          ?? "default";
        if (!supportedEfforts.includes(reasoningEffort)) {
          throw new HttpError(
            400,
            `Reasoning effort ${reasoningEffort} is not supported by ${providerId}/${model}`,
            "invalid_reasoning_effort",
          );
        }
        const parent = parentId ? this.options.store.getThread(parentId) : undefined;
        if (parentId && (!parent || parent.projectId !== project.id)) {
          throw new HttpError(400, `Parent thread ${parentId} is not in this project`, "invalid_parent");
        }
        if (parent && this.options.store.hasPendingInitialThreadPrompt(parent.id)) {
          throw new HttpError(
            409,
            "The parent thread is waiting for its initial prompt to be recovered",
            "thread_creation_pending",
          );
        }
        if (rawMode && !isThreadMode(rawMode)) {
          throw new HttpError(400, `Invalid thread mode: ${rawMode}`, "invalid_thread_mode");
        }
        const requestedMode = isThreadMode(rawMode) ? rawMode : undefined;
        let mode: Thread["mode"];
        if (parent) {
          if (parent.parentId || parent.mode !== "chief") {
            throw new HttpError(400, "Child threads can only be attached directly to a root Chief of Staff", "invalid_parent");
          }
          if (parent.status === "archived") {
            throw new HttpError(409, `Chief-of-staff thread ${parent.id} is archived`, "parent_archived");
          }
          if (requestedMode && requestedMode !== "child") {
            throw new HttpError(400, "A thread with parentId must use child mode", "invalid_thread_mode");
          }
          mode = "child";
        } else {
          if (requestedMode === "child") {
            throw new HttpError(400, "Child mode requires parentId", "invalid_thread_mode");
          }
          mode = requestedMode ?? "chat";
        }
        const rawPermissionMode = textOptional(input.permissionMode, "permissionMode");
        if (rawPermissionMode && !isPermissionMode(rawPermissionMode)) {
          throw new HttpError(400, `Invalid permission mode: ${rawPermissionMode}`, "invalid_permission_mode");
        }
        const requestedPermissionMode = isPermissionMode(rawPermissionMode) ? rawPermissionMode : undefined;
        const permissionMode = projectless
          ? "read_only"
          : requestedPermissionMode ?? (parent ? "read_only" : this.options.config.defaultPermissionMode);
        if (isolate && environmentId) {
          throw new HttpError(400, "Choose either isolate or environmentId, not both", "invalid_environment");
        }
        const promptHeadline = prompt?.split("\n")[0]?.trim();
        const promptTitle = promptHeadline ? Array.from(promptHeadline).slice(0, 72).join("") : undefined;
        const resolvedTitle = title || promptTitle || (
          mode === "chief" ? "Новая команда" : mode === "child" ? "Дочерняя задача" : "Новый чат"
        );
        const requestFingerprint = createThreadRequestFingerprint({
          projectId: project.id,
          environment: projectless
            ? { kind: "ordinary_chat" }
            : isolate
            ? { kind: "isolated_worktree" }
            : environmentId
              ? { kind: "existing", id: environmentId }
              : parent
                ? { kind: "existing", id: parent.environmentId }
                : { kind: "project_checkout" },
          providerId,
          model,
          permissionMode,
          reasoningEffort,
          mode,
          title: resolvedTitle,
          parentId,
          prompt,
        });

        const replayRecord = clientRequestId
          ? this.options.store.getCreatedThreadRequest(project.id, clientRequestId)
          : undefined;
        if (replayRecord) {
          requireExactReplayFingerprint(
            replayRecord.requestFingerprint,
            requestFingerprint,
            "thread creation",
          );
          const replayEnvironment = this.options.store.getEnvironment(replayRecord.thread.environmentId);
          if (!replayEnvironment) {
            throw new HttpError(409, "The idempotent thread exists without its environment", "environment_unavailable");
          }
          const recovered = await this.recoverThreadCreation(
            replayRecord,
            requestFingerprint,
            prompt,
            initialMessageId!,
          );
          json(response, 200, {
            thread: recovered.thread,
            environment: replayEnvironment,
            created: false,
            message: recovered.message,
          } satisfies CreateThreadResponse);
          return;
        }

        if (clientRequestId) {
          creationKey = JSON.stringify([project.id, clientRequestId]);
          const pending = this.threadCreationInFlight.get(creationKey);
          if (pending) {
            const outcome = await pending;
            if (!outcome.ok) throw outcome.error;
            const committed = this.options.store.getCreatedThreadRequest(project.id, clientRequestId);
            if (!committed) {
              throw new HttpError(409, "Thread creation completed without its idempotency claim", "idempotency_recovery_unverifiable");
            }
            requireExactReplayFingerprint(
              committed.requestFingerprint,
              requestFingerprint,
              "thread creation",
            );
            const committedEnvironment = this.options.store.getEnvironment(committed.thread.environmentId);
            if (!committedEnvironment) {
              throw new HttpError(409, "The idempotent thread exists without its environment", "environment_unavailable");
            }
            const recovered = await this.recoverThreadCreation(
              committed,
              requestFingerprint,
              prompt,
              initialMessageId!,
            );
            json(response, 200, {
              thread: recovered.thread,
              environment: committedEnvironment,
              created: false,
              message: recovered.message,
            } satisfies CreateThreadResponse);
            return;
          }
          const owned = new Promise<ThreadCreationOutcome>((resolvePromise) => {
            settleCreation = resolvePromise;
          });
          this.threadCreationInFlight.set(creationKey, owned);
          ownsCreation = true;
        }
        if (parent) {
          releaseChildCreation = this.runs.reserveChildCreation(parent.id).release;
        }

        let environment: Environment;
        let thread: Thread;
        try {
          let isolatedIntent: WorktreeCreationIntent | undefined;
          let publishEnvironment = false;
          if (isolate) {
            isolatedIntent = await this.prepareWorktreeIntent({
              scope: "thread",
              scopeId: project.id,
              requestKey: clientRequestId ?? `anonymous:${newId.thread()}`,
              clientRequestId,
              requestFingerprint,
              project,
            });
            publishEnvironment = this.options.store.getEnvironment(isolatedIntent.environment.id) === undefined;
            environment = await this.materializeWorktreeIntent(project, isolatedIntent);
          } else if (environmentId) {
            const selected = this.options.store.getEnvironment(environmentId);
            if (!selected || selected.projectId !== project.id) {
              throw new HttpError(400, "environmentId does not belong to the project", "invalid_environment");
            }
            environment = selected;
          } else if (parent) {
            const inherited = this.options.store.getEnvironment(parent.environmentId);
            if (!inherited || inherited.projectId !== project.id) {
              throw new HttpError(400, "Parent thread environment does not belong to the project", "invalid_environment");
            }
            environment = inherited;
          } else if (projectless) {
            environment = ordinaryEnvironment!;
          } else {
            environment = checkoutEnvironment(this.options.store, project);
          }
          if (this.deletingEnvironments.has(environment.id)) {
            throw new HttpError(409, "Environment is being deleted", "environment_deleting");
          }
          // No await exists between this admission check and the durable thread
          // claim below. If the prompt is accepted, RunManager repeats the same
          // workspace reservation synchronously before persisting its message.
          if (prompt) this.runs.assertCanStart(environment.id, permissionMode);

          const timestamp = isolatedIntent?.environment.createdAt ?? nowIso();
          const candidate: Thread = {
            id: isolatedIntent ? isolatedThreadId(isolatedIntent.environment.id) : newId.thread(),
            projectId: project.id,
            environmentId: environment.id,
            parentId,
            mode,
            title: resolvedTitle,
            providerId,
            model,
            permissionMode,
            reasoningEffort,
            status: "idle",
            usage: { ...EMPTY_USAGE },
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          const creation = isolatedIntent
            ? this.options.store.finalizeThreadWorktreeIntent(
                worktreeCreationIntentKey(isolatedIntent),
                candidate,
                { clientRequestId, initialPrompt: prompt },
              )
            : clientRequestId
              ? this.options.store.createThreadForRequest(candidate, clientRequestId, requestFingerprint, prompt)
              : { thread: this.options.store.createThread(candidate), created: true };
          if (!creation.created) {
            releaseChildCreation?.();
            releaseChildCreation = undefined;
            requireExactReplayFingerprint(
              creation.requestFingerprint,
              requestFingerprint,
              "thread creation",
            );
            const replayEnvironment = this.options.store.getEnvironment(creation.thread.environmentId);
            if (!replayEnvironment) {
              throw new HttpError(409, "The idempotent thread exists without its environment", "environment_unavailable");
            }
            const recovered = await this.recoverThreadCreation(
              creation,
              requestFingerprint,
              prompt,
              initialMessageId!,
            );
            const result: CreateThreadResponse = {
              thread: recovered.thread,
              environment: replayEnvironment,
              created: false,
              message: recovered.message,
            };
            settleCreation?.({ ok: true, result });
            json(response, 200, result);
            return;
          }
          thread = creation.thread;
          releaseChildCreation?.();
          releaseChildCreation = undefined;
          if (isolate && publishEnvironment) this.publish({ type: "environment.created", environment });
          this.publish({ type: "thread.created", thread });
          const firstMessage = prompt
            ? (await this.runs.send(
                thread.id,
                { text: prompt },
                {
                  clientMessageId: initialMessageId,
                  ...(clientRequestId ? { requestFingerprint } : {}),
                },
              )).message
            : undefined;
          const result: CreateThreadResponse = {
            thread: this.options.store.getThread(thread.id)!,
            environment,
            created: true,
            message: firstMessage,
          };
          settleCreation?.({ ok: true, result });
          json(response, 201, result);
          return;
        } catch (error) {
          // A durable intent/claim is the recovery anchor. Never delete it (or
          // its exact worktree) on an ambiguous failure after the commit.
          settleCreation?.({ ok: false, error });
          throw error;
        }
        } catch (error) {
          settleCreation?.({ ok: false, error });
          throw error;
        } finally {
          releaseChildCreation?.();
          if (ownsCreation && creationKey) this.threadCreationInFlight.delete(creationKey);
          this.releaseProjectCreation(project.id);
        }
      }

      if (parts.length >= 3 && parts[1] === "threads") {
        const threadId = parts[2]!;
        const thread = this.options.store.getThread(threadId);
        if (!thread) throw new HttpError(404, `Thread ${threadId} not found`, "not_found");
        const projectMutationReserved = method !== "GET";
        if (projectMutationReserved) this.reserveProjectMutation(thread.projectId);
        try {
        if (
          method !== "GET"
          && !(method === "DELETE" && parts.length === 3)
          && this.options.store.hasPendingInitialThreadPrompt(thread.id)
        ) {
          throw new HttpError(
            409,
            "The thread is waiting for its initial prompt to be recovered",
            "thread_creation_pending",
          );
        }

        if (parts.length === 3 && method === "GET") {
          const pendingPermissions = this.runs.pendingPermissions(thread.id);
          const limit = positiveIntegerQuery(url.searchParams.get("limit"), "limit", {
            fallback: API_LIMITS.transcriptPageDefault,
            max: API_LIMITS.transcriptPageMax,
          })!;
          const beforeSequence = positiveIntegerQuery(url.searchParams.get("before"), "before", {
            max: Number.MAX_SAFE_INTEGER,
          });
          const page = this.options.store.listMessagesPage(thread.id, { limit, beforeSequence });
          const queueSnapshot = this.runs.listQueueSnapshot(thread.id);
          const detail: ThreadDetail = {
            thread,
            messages: page.messages,
            snapshotRevision: this.events.snapshotRevision(thread.id),
            messagePage: {
              limit,
              hasMore: page.hasMore,
              nextBeforeSequence: page.nextBeforeSequence,
            },
            queue: queueSnapshot.queue,
            queueSnapshot: { total: queueSnapshot.total, complete: queueSnapshot.complete },
            pendingPermission: pendingPermissions[0],
            pendingPermissions,
            liveBlocks: this.runs.liveBlocks(thread.id),
          };
          json(response, 200, fitThreadDetail(detail));
          return;
        }
        if (parts.length === 4 && parts[3] === "team-context" && method === "GET") {
          const limit = positiveIntegerQuery(url.searchParams.get("limit"), "limit", {
            fallback: API_LIMITS.teamContextThreadsDefault,
            max: API_LIMITS.teamContextThreadsMax,
            code: "invalid_limit",
          })!;
          const context = this.options.store.getThreadTeamContext(thread.id, limit);
          if (!context) throw new HttpError(404, `Thread ${thread.id} not found`, "not_found");
          json(response, 200, context satisfies ThreadTeamContextResponse);
          return;
        }
        if (parts.length === 4 && parts[3] === "fork" && method === "POST") {
          const input = await body<ForkThreadBody>(request);
          const title = threadTitleOptional(input.title);
          const clientRequestId = input.clientRequestId === undefined
            ? undefined
            : textRequired(input.clientRequestId, "clientRequestId", API_LIMITS.idempotencyKeyChars);
          const requestFingerprint = createForkRequestFingerprint(thread.id, title);

          // Idempotent retry wins even if the source became active after the
          // first response was lost: no second transcript branch is created.
          const replay = clientRequestId
            ? this.options.store.getForkedThreadRequest(thread.id, clientRequestId)
            : undefined;
          if (replay) {
            requireExactReplayFingerprint(replay.requestFingerprint, requestFingerprint, "thread fork");
            json(response, 200, { thread: replay.thread, created: false });
            return;
          }

          const source = this.runs.assertCanFork(thread.id);
          if (this.deletingProjects.has(source.projectId)) {
            throw new HttpError(409, "Project is being deleted", "project_deleting");
          }
          if (this.deletingEnvironments.has(source.environmentId)) {
            throw new HttpError(409, "Environment is being deleted", "environment_deleting");
          }
          let releaseChildCreation: (() => void) | undefined;
          if (source.parentId) {
            const parent = this.options.store.getThread(source.parentId);
            if (!parent || parent.projectId !== source.projectId || parent.parentId || parent.mode !== "chief" || source.mode !== "child") {
              throw new HttpError(409, "Source child no longer has a valid Chief-of-Staff parent", "invalid_parent");
            }
            if (parent.status === "archived") {
              throw new HttpError(409, `Chief-of-staff thread ${parent.id} is archived`, "parent_archived");
            }
            // Forking a child creates another direct child under the same Chief.
            // Reserve that slot through the same synchronous admission gate as
            // REST/provider child creation so concurrent entry points cannot
            // collectively cross either child limit.
            releaseChildCreation = this.runs.reserveChildCreation(parent.id).release;
          } else if (source.mode === "child") {
            throw new HttpError(409, "Source child no longer has a parent", "invalid_parent");
          }

          try {
            const timestamp = nowIso();
            const candidate: Thread = {
              id: newId.thread(),
              projectId: source.projectId,
              environmentId: source.environmentId,
              parentId: source.parentId,
              mode: source.mode,
              title: title ?? forkedThreadTitle(source.title),
              providerId: source.providerId,
              model: source.model,
              permissionMode: source.permissionMode,
              reasoningEffort: source.reasoningEffort ?? "default",
              status: "idle",
              usage: { ...source.usage },
              createdAt: timestamp,
              updatedAt: timestamp,
            };
            const result = this.options.store.forkThread(
              source.id,
              candidate,
              clientRequestId,
              clientRequestId ? requestFingerprint : undefined,
            );
            if (!result.created) {
              requireExactReplayFingerprint(result.requestFingerprint, requestFingerprint, "thread fork");
            }
            if (result.created) this.publish({ type: "thread.created", thread: result.thread });
            json(response, result.created ? 201 : 200, result);
            return;
          } finally {
            releaseChildCreation?.();
          }
        }
        if (parts.length === 3 && method === "PATCH") {
          const input = await body<UpdateThreadBody>(request);
          const title = threadTitleOptional(input.title);
          const archived = booleanOptional(input.archived, "archived");
          const providerId = textOptional(input.providerId, "providerId", 128);
          const model = textOptional(input.model, "model", 256);
          const rawPermissionMode = textOptional(input.permissionMode, "permissionMode");
          const rawReasoningEffort = textOptional(input.reasoningEffort, "reasoningEffort");
          if (rawPermissionMode && !isPermissionMode(rawPermissionMode)) {
            throw new HttpError(400, `Invalid permission mode: ${rawPermissionMode}`, "invalid_permission_mode");
          }
          if (rawReasoningEffort && !isReasoningEffort(rawReasoningEffort)) {
            throw new HttpError(400, `Invalid reasoning effort: ${rawReasoningEffort}`, "invalid_reasoning_effort");
          }
          const permissionMode = isPermissionMode(rawPermissionMode) ? rawPermissionMode : undefined;
          const reasoningEffort = isReasoningEffort(rawReasoningEffort) ? rawReasoningEffort : undefined;
          if (
            title === undefined
            && archived === undefined
            && providerId === undefined
            && model === undefined
            && rawPermissionMode === undefined
            && rawReasoningEffort === undefined
          ) {
            throw new HttpError(
              400,
              "At least one of title, archived, providerId, model, permissionMode or reasoningEffort is required",
              "invalid_request",
            );
          }
          json(response, 200, await this.runs.reconfigureThread(thread.id, {
            title,
            archived,
            providerId,
            model,
            permissionMode,
            reasoningEffort,
          }));
          return;
        }
        if (parts.length === 3 && method === "DELETE") {
          if (this.runs.isRunning(thread.id)) throw new HttpError(409, "Cancel the active turn before deleting", "thread_running");
          const hasDirectChildren = (): boolean => this.options.store.listThreads(thread.projectId)
            .some((candidate) => candidate.parentId === thread.id);
          if (hasDirectChildren()) {
            throw new HttpError(409, "Delete this thread's child agents first", "children_exist");
          }
          await this.runs.prepareThreadDeletion(thread.id);
          try {
            // Session disposal is asynchronous. Recheck after it so a concurrent
            // child creation cannot be orphaned by ON DELETE SET NULL.
            if (hasDirectChildren()) {
              throw new HttpError(409, "Delete this thread's child agents first", "children_exist");
            }
            this.options.store.deleteThread(thread.id);
            this.runs.finishThreadDeletion(thread.id);
            this.publish({ type: "thread.deleted", threadId: thread.id });
            empty(response);
            return;
          } catch (error) {
            this.runs.abortThreadDeletion(thread.id);
            throw error;
          }
        }
        if (parts[3] === "messages" && method === "POST"
          && (parts.length === 4 || (parts.length === 5 && parts[4] === "now"))) {
          const immediate = parts.length === 5;
          const input = await body<SendMessageBody>(request);
          const text = messageRequired(input.text);
          const clientMessageId = input.clientMessageId === undefined && !immediate
            ? undefined
            : textRequired(input.clientMessageId, "clientMessageId", API_LIMITS.idempotencyKeyChars);
          const requestedFiles = this.attachmentInputs(input.files);
          const requestFingerprint = createMessageRequestFingerprint(
            immediate ? "message.send_now" : "message.send",
            thread.id,
            text,
            requestedFiles,
          );
          // Replay before resolving attachments: an accepted request stays
          // retryable even if an attached path later moves or disappears.
          if (immediate && clientMessageId) {
            const immediateReplay = this.runs.immediateMessageReplay(thread.id, clientMessageId, requestFingerprint);
            if (immediateReplay) {
              json(response, 202, await immediateReplay);
              return;
            }
          }
          const replay = clientMessageId
            ? this.runs.messageForClientId(thread.id, clientMessageId, requestFingerprint)
            : undefined;
          if (replay) {
            json(response, 202, { message: replay, started: false });
            return;
          }
          const files = await this.attachedFiles(thread, requestedFiles);
          const result = await this.runs[immediate ? "sendNow" : "send"](thread.id, { text, files }, {
            clientMessageId,
            ...(clientMessageId ? { requestFingerprint } : {}),
          });
          json(response, 202, result);
          return;
        }
        if (parts.length === 6 && parts[3] === "messages" && parts[5] === "edit" && method === "POST") {
          const input = await body<EditMessageBody>(request);
          const text = messageRequired(input.text);
          const clientMessageId = textRequired(input.clientMessageId, "clientMessageId", API_LIMITS.idempotencyKeyChars);
          const expectedSequence = positiveSafeIntegerRequired(input.expectedSequence, "expectedSequence");
          const result = await this.runs.editSentMessage(thread.id, parts[4]!, { text }, {
            clientMessageId,
            expectedSequence,
          });
          json(response, 202, result);
          return;
        }
        if (parts.length === 4 && parts[3] === "queue" && method === "GET") {
          json(response, 200, this.runs.listQueueSnapshot(thread.id));
          return;
        }
        if (parts.length === 4 && parts[3] === "queue" && method === "POST") {
          const input = await body<SendMessageBody>(request);
          const text = messageRequired(input.text);
          const clientMessageId = input.clientMessageId === undefined
            ? undefined
            : textRequired(input.clientMessageId, "clientMessageId", API_LIMITS.idempotencyKeyChars);
          const requestedFiles = this.attachmentInputs(input.files);
          const requestFingerprint = createMessageRequestFingerprint(
            "queue.enqueue",
            thread.id,
            text.trim(),
            requestedFiles,
          );
          // As with direct sends, an idempotent replay remains valid when an
          // attachment later moves. Queue mutability is still checked first.
          const replay = clientMessageId
            ? this.runs.queuedTurnForClientId(thread.id, clientMessageId, requestFingerprint)
            : undefined;
          if (replay) {
            json(response, 200, replay);
            return;
          }
          const files = await this.attachedFiles(thread, requestedFiles);
          const queuedTurn = this.runs.enqueue(thread.id, { text, files }, {
            clientMessageId,
            ...(clientMessageId ? { requestFingerprint } : {}),
          });
          json(response, 201, queuedTurn);
          return;
        }
        if (parts.length === 5 && parts[3] === "queue" && method === "PATCH") {
          const input = await body<UpdateQueuedTurnBody>(request);
          const expectedVersion = positiveSafeIntegerRequired(input.expectedVersion, "expectedVersion");
          const editLeaseId = input.editLeaseId === undefined
            ? undefined
            : textRequired(input.editLeaseId, "editLeaseId", API_LIMITS.idempotencyKeyChars);
          const text = input.text === undefined ? undefined : messageRequired(input.text);
          const files = input.files === undefined
            ? undefined
            : await this.attachedFiles(thread, this.attachmentInputs(input.files));
          json(response, 200, this.runs.updateQueuedTurn(thread.id, parts[4]!, {
            expectedVersion,
            editLeaseId,
            text,
            files,
          }));
          return;
        }
        if (parts.length === 6 && parts[3] === "queue" && parts[5] === "edit-lease" && method === "POST") {
          const input = await body<AcquireQueuedTurnEditLeaseBody>(request);
          const expectedVersion = positiveSafeIntegerRequired(input.expectedVersion, "expectedVersion");
          const leaseId = textRequired(input.leaseId, "leaseId", API_LIMITS.idempotencyKeyChars);
          json(response, 200, this.runs.acquireQueuedTurnEditLease(
            thread.id,
            parts[4]!,
            expectedVersion,
            leaseId,
          ));
          return;
        }
        if (parts.length === 6 && parts[3] === "queue" && parts[5] === "edit-lease" && method === "DELETE") {
          const input = await body<ReleaseQueuedTurnEditLeaseBody>(request);
          const leaseId = textRequired(input.leaseId, "leaseId", API_LIMITS.idempotencyKeyChars);
          json(response, 200, this.runs.releaseQueuedTurnEditLease(thread.id, parts[4]!, leaseId));
          return;
        }
        if (parts.length === 5 && parts[3] === "queue" && method === "DELETE") {
          const input = await body<DeleteQueuedTurnBody>(request);
          const expectedVersion = positiveSafeIntegerRequired(input.expectedVersion, "expectedVersion");
          const editLeaseId = input.editLeaseId === undefined
            ? undefined
            : textRequired(input.editLeaseId, "editLeaseId", API_LIMITS.idempotencyKeyChars);
          this.runs.deleteQueuedTurn(thread.id, parts[4]!, { expectedVersion, editLeaseId });
          // Return the same authoritative bounded snapshot used by REST detail
          // and realtime. A client without WebSocket delivery can immediately
          // reveal the next legacy row after deleting from a partial prefix.
          json(response, 200, this.runs.listQueueSnapshot(thread.id));
          return;
        }
        if (parts.length === 4 && parts[3] === "cancel" && method === "POST") {
          await this.runs.cancel(thread.id);
          json(response, 202, { ok: true });
          return;
        }
        if (parts.length === 4 && parts[3] === "permission" && method === "POST") {
          const input = await body<PermissionResponseBody>(request);
          const requestId = textRequired(input.requestId, "requestId", API_LIMITS.idempotencyKeyChars);
          const decision = textRequired(input.decision, "decision");
          if (!isPermissionDecision(decision)) {
            throw new HttpError(400, `Invalid permission decision: ${decision}`, "invalid_permission_decision");
          }
          const pending = this.runs.permission(thread.id, requestId);
          if (!pending?.options.includes(decision)) {
            throw new HttpError(400, `Decision ${decision} is not offered for this request`, "permission_not_offered");
          }
          this.runs.respondPermission(
            thread.id,
            requestId,
            decision,
          );
          json(response, 200, { ok: true });
          return;
        }
        if (parts.length === 4 && parts[3] === "diff" && method === "GET") {
          const environment = this.options.store.getEnvironment(thread.environmentId)!;
          const scopeValues = url.searchParams.getAll("scope");
          if (scopeValues.length === 0) {
            // Do not add scoped metadata here: existing web/CLI clients depend
            // on the original combined HEAD + staged + unstaged + untracked view.
            json(response, 200, { ...(await gitDiff(environment.path)), path: environment.path });
            return;
          }
          const scope = scopeValues[0];
          if (scopeValues.length !== 1 || !isThreadDiffScope(scope)) {
            throw new HttpError(400, `Invalid diff scope: ${scope ?? ""}`, "invalid_diff_scope");
          }
          const creationIntent = scope === "branch"
            ? this.options.store.getWorktreeCreationIntentByEnvironment(environment.id)
            : undefined;
          const result = await gitReviewDiff(environment.path, {
            scope,
            ...(scope === "last_turn"
              ? { paths: lastTurnToolLocations(this.options.store.latestAssistantMessage(thread.id)) }
              : {}),
            ...(creationIntent ? { branchBaseRevision: creationIntent.expectedHead } : {}),
          });
          json(response, 200, { ...result, path: environment.path, scope });
          return;
        }
        } finally {
          if (projectMutationReserved) this.releaseProjectMutation(thread.projectId);
        }
      }

      throw new HttpError(404, `Route ${method} ${url.pathname} not found`, "not_found");
    } catch (error) {
      const normalized = error instanceof HttpError
        ? error
        : error instanceof WorktreeCreationIntentConflictError
          ? new HttpError(
              409,
              error.message,
              error.code === "worktree_intent_payload_mismatch"
                ? "idempotency_key_reused"
                : error.code === "worktree_intent_legacy_unverifiable"
                  ? "idempotency_recovery_unverifiable"
                  : "worktree_recovery_conflict",
            )
        : error instanceof NavigationSectionNotFoundError
          ? new HttpError(404, error.message, "navigation_section_not_found")
        : error instanceof NavigationConflictError
          ? new HttpError(
              error.code === "navigation_revision_conflict" ? 409 : 400,
              error.message,
              error.code,
            )
        : error instanceof WorkspaceInputError
          ? new HttpError(400, error.message, "invalid_workspace")
        : error instanceof WorkspaceFilePreviewError
          ? new HttpError(
              error.code === "environment_unavailable" || error.code === "file_changed" ? 409
                : error.code === "file_unavailable" ? 404
                  : error.code === "file_outside_environment" ? 403
                    : error.code === "file_too_large" ? 413
                      : error.code === "file_binary" || error.code === "file_not_regular" ? 415
                        : 400,
              error.message,
              error.code,
            )
        : error instanceof InvalidModelError
          ? new HttpError(400, error.message, "invalid_model")
        : error instanceof InvalidProviderError
          ? new HttpError(400, error.message, "invalid_provider")
        : error instanceof ProviderUnavailableError
          ? new HttpError(503, error.message, "provider_unavailable")
        : error instanceof InvalidPermissionModeError
          ? new HttpError(400, error.message, "invalid_permission_mode")
        : error instanceof InvalidReasoningEffortError
          ? new HttpError(400, error.message, "invalid_reasoning_effort")
        : error instanceof SystemActionError
          ? new HttpError(error.code === "platform_unsupported" ? 501 : 503, error.message, error.code)
        : error instanceof InvalidThreadUpdateError
          ? new HttpError(400, error.message, "invalid_request")
        : error instanceof InvalidQueueUpdateError
          ? new HttpError(400, error.message, error.code)
        : error instanceof NotFoundError
          ? new HttpError(404, error.message, "not_found")
          : error instanceof ConflictError
            ? new HttpError(error.code === "send_now_recovery_required" ? 503 : 409, error.message, error.code)
            : new HttpError(500, error instanceof Error ? error.message : String(error), "internal_error");
      jsonError(response, normalized.status, normalized.message, normalized.code);
    }
  }

  private async serveWeb(pathname: string, response: ServerResponse): Promise<void> {
    const webRoot = this.webRoot ?? WEB_ROOT;
    const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    let candidate = resolve(webRoot, relativePath);
    if (!inside(webRoot, candidate)) throw new HttpError(404, "Not found");
    let info = await stat(candidate).catch(() => undefined);
    if (!info?.isFile()) {
      candidate = resolve(webRoot, "index.html");
      info = await stat(candidate).catch(() => undefined);
    }
    if (!info?.isFile()) {
      json(response, 503, {
        error: "Web app is not built yet. Run `pnpm --filter @ff/web build` or use `pnpm dev:web`.",
        code: "web_not_built",
      });
      return;
    }
    const resolvedCandidate = await realpath(candidate).catch(() => undefined);
    if (!resolvedCandidate || !inside(webRoot, resolvedCandidate)) throw new HttpError(404, "Not found");
    const content = await readFile(resolvedCandidate);
    response.writeHead(200, {
      "Content-Type": CONTENT_TYPES[extname(resolvedCandidate)] || "application/octet-stream",
      "Content-Length": content.length,
      "Cache-Control": resolvedCandidate.endsWith("index.html") ? "no-cache" : "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(content);
  }

  async listen(): Promise<{ host: string; port: number }> {
    if (this.options.webRoot) {
      const webRoot = await realpath(this.options.webRoot).catch(() => undefined);
      const info = webRoot ? await stat(webRoot).catch(() => undefined) : undefined;
      if (!webRoot || !info?.isDirectory()) {
        throw new Error(`Configured webRoot is not a readable directory: ${this.options.webRoot}`);
      }
      this.webRoot = webRoot;
    }
    // Recover or safely compensate every pre-claim worktree before admitting
    // HTTP work. RunManager's eager queue wake-up cannot overtake this state:
    // recoverable intents contain no runnable queue row, while child creation
    // commits its queue and claimed intent in one SQLite transaction.
    this.startupRecovery ??= reconcileWorktreeCreationIntents(
      this.options.store,
      this.options.dataDir,
      { limit: 256 },
    ).then(() => undefined);
    await this.startupRecovery;
    const { host, port } = this.options.config;
    await new Promise<void>((resolvePromise, reject) => {
      this.http.once("error", reject);
      this.http.listen(port, host, () => {
        this.http.off("error", reject);
        resolvePromise();
      });
    });
    const address = this.http.address();
    return { host, port: typeof address === "object" && address ? address.port : port };
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    // Stop admission immediately, then wait for every ACP discovery operation
    // before evaluating the shared cleanup ledger. A timed-out probe may still
    // own a child process, so releasing HTTP/SQLite first would be unsafe.
    this.closing = true;
    this.runs.beginShutdown();
    this.closePromise = this.closeWithProviderBarriers();
    return this.closePromise;
  }

  private async closeWithProviderBarriers(): Promise<void> {
    while (this.providerOperations.size > 0) {
      await Promise.all([...this.providerOperations]);
    }
    await this.runs.dispose();
    await this.closeAfterRunCleanup();
  }

  private async closeAfterRunCleanup(): Promise<void> {
    // Keep diagnostics reachable and retain the Store lease if provider
    // ownership proof fails; this continuation is never entered in that case.
    this.events.close();
    await new Promise<void>((resolvePromise, reject) => {
      this.http.close((error) => error ? reject(error) : resolvePromise());
    });
    this.options.store.close();
  }
}
