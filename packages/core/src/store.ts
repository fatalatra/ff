import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  API_LIMITS,
  isPermissionMode,
  nowIso,
  type NavigationAssignment,
  type NavigationSection,
  type NavigationStateResponse,
  type Environment,
  type Message,
  type PromptInput,
  type Project,
  type QueuedTurn,
  type Thread,
  type ThreadHistorySearchMatch,
  type ThreadTeamContextLineageIssue,
  type ThreadTeamContextResponse,
  type Usage,
} from "@ff/shared";

type DbRow = Record<string, unknown>;

export interface PendingTurnRecord {
  threadId: string;
  messageId: string;
  input: PromptInput;
  queuedTurnId?: string;
  createdAt: string;
}

export interface EditedTurnStart {
  message: Message;
  thread: Thread;
  /** The same edit was already accepted and has a terminal answer. */
  replayed: boolean;
}

export interface ThreadCreationRecord {
  thread: Thread;
  requestFingerprint?: string;
  initialPrompt?: string;
}

export interface ChildSpawnRecord {
  child: Thread;
  requestFingerprint?: string;
  initialTask?: string;
  queueTurnId?: string;
  deliveryClientMessageId?: string;
}

export type WorktreeIntentScope = "environment" | "thread" | "child";
export type WorktreeIntentState = "planned" | "environment_ready" | "claimed" | "compensated" | "blocked";

export interface WorktreeCreationIntent {
  scope: WorktreeIntentScope;
  scopeId: string;
  requestKey: string;
  clientRequestId?: string;
  requestFingerprint: string;
  environment: Environment;
  expectedHead: string;
  state: WorktreeIntentState;
  /** Durable lease held while exact Git compensation is in flight. */
  compensationStartedAt?: string;
  ownerId?: string;
  error?: string;
}

export interface WorktreeCreationIntentKey {
  scope: WorktreeIntentScope;
  scopeId: string;
  requestKey: string;
  requestFingerprint: string;
}

export interface WorktreeCreationIntentClaim {
  intent: WorktreeCreationIntent;
  created: boolean;
}

export interface WorktreeEnvironmentFinalization extends EnvironmentCreationRecord {
  intent: WorktreeCreationIntent;
  created: boolean;
}

export interface WorktreeThreadFinalization extends ThreadCreationRecord {
  intent: WorktreeCreationIntent;
  created: boolean;
}

export interface WorktreeChildFinalization extends ChildSpawnRecord {
  intent: WorktreeCreationIntent;
  created: boolean;
}

export type WorktreeCreationIntentConflictCode =
  | "worktree_intent_payload_mismatch"
  | "worktree_intent_state_conflict"
  | "worktree_intent_legacy_unverifiable";

/** A fail-closed durable-claim conflict that HTTP call sites can map to 409. */
export class WorktreeCreationIntentConflictError extends Error {
  readonly code: WorktreeCreationIntentConflictCode;

  constructor(code: WorktreeCreationIntentConflictCode, message: string) {
    super(message);
    this.name = "WorktreeCreationIntentConflictError";
    this.code = code;
  }
}

export interface EnvironmentCreationRecord {
  environment: Environment;
  requestFingerprint?: string;
}

export interface ForkCreationRecord {
  thread: Thread;
  requestFingerprint?: string;
}

export interface MessageRequestRecord {
  message: Message;
  requestFingerprint?: string;
}

export interface QueuedTurnRequestRecord {
  queuedTurn: QueuedTurn;
  requestFingerprint?: string;
}

export interface ThreadListKeyset {
  updatedAt: string;
  id: string;
}

export interface ThreadListPage {
  threads: Thread[];
  hasMore: boolean;
  nextCursor?: ThreadListKeyset;
}

export interface ThreadHistorySearchPage {
  matches: ThreadHistorySearchMatch[];
  hasMore: boolean;
  nextCursor?: ThreadListKeyset;
}

export interface ProjectListKeyset {
  updatedAt: string;
  id: string;
}

export interface ProjectListPage {
  projects: Project[];
  hasMore: boolean;
  nextCursor?: ProjectListKeyset;
}

export interface QueueAdmissionStats {
  count: number;
  wireBytes: number;
}

const NAVIGATION_SECTION_NAME_CHARS = 80;
const NAVIGATION_SECTION_ID_BYTES = 128;
const NAVIGATION_MAX_SECTIONS = 64;
const NAVIGATION_MAX_ASSIGNMENTS = 10_000;

export interface NavigationLayoutMutation {
  expectedRevision: number;
  sectionIds: string[];
  assignments: NavigationAssignment[];
}

/** A fail-closed compare-and-swap result for durable sidebar state. */
export class NavigationConflictError extends Error {
  constructor(readonly code: "navigation_revision_conflict" | "navigation_invalid_layout", message: string) {
    super(message);
    this.name = "NavigationConflictError";
  }
}

export class NavigationSectionNotFoundError extends Error {
  constructor(sectionId: string) {
    super(`Navigation section ${sectionId} not found`);
    this.name = "NavigationSectionNotFoundError";
  }
}

export interface StoredQueueSnapshot {
  queue: QueuedTurn[];
  total: number;
  complete: boolean;
}

export type QueuedTurnMutationFailure =
  { outcome: "not_found" | "delivered" | "version_conflict" | "lease_conflict" | "lease_expired" };

export type QueuedTurnLeaseResult =
  | { outcome: "ok"; queuedTurn: QueuedTurn }
  | QueuedTurnMutationFailure;

export type QueuedTurnDeleteResult =
  | { outcome: "ok" }
  | QueuedTurnMutationFailure;

export class QueuedTurnStartConflictError extends Error {
  constructor(
    message: string,
    readonly code: "queue_item_starting" | "queue_item_delivered" | "queue_version_conflict" | "queue_edit_lease_conflict",
  ) {
    super(message);
  }
}

const DAEMON_LOCK_TABLE = "__ff_daemon_lock";
const LEGACY_MARKER_MAX_BYTES = 1_024;
const LEGACY_PARTIAL_STALE_MS = 30_000;
const MAX_MESSAGE_BLOCKS_READ_BYTES = 3 * 1024 * 1024;
const MAX_MESSAGE_PAGE_READ_BYTES = 6 * 1024 * 1024;
const MAX_MESSAGE_SEQUENCE = Number.MAX_SAFE_INTEGER;
const MAX_QUEUE_VERSION = Number.MAX_SAFE_INTEGER;
const MAX_QUEUE_LEASE_ID_BYTES = API_LIMITS.idempotencyKeyChars * 4;
// API_LIMITS.messageChars counts Unicode code points. Four bytes is the
// maximum UTF-8 representation of one valid code point, so this also bounds
// hostile persisted rows before they are materialized in JavaScript.
const MAX_THREAD_CREATION_PROMPT_BYTES = API_LIMITS.messageChars * 4;
const MAX_CHILD_SPAWN_REQUEST_ID_BYTES = 8 * 1024;
const MAX_CHILD_SPAWN_TASK_BYTES = 32_000 * 4;
const MAX_REQUEST_FINGERPRINT_BYTES = 128;
const MAX_WORKTREE_INTENT_KEY_BYTES = 8 * 1024;
const MAX_WORKTREE_INTENT_SCOPE_ID_BYTES = 8 * 1024;
const MAX_WORKTREE_INTENT_ERROR_BYTES = 8 * 1024;
const MAX_WORKTREE_INTENT_RECOVERY_BATCH = 256;
const MAX_QUEUED_TEXT_BYTES = API_LIMITS.messageChars * 4;
const MAX_QUEUED_FILES_BYTES = API_LIMITS.attachmentCount * (API_LIMITS.pathChars * 4 + 16) + 64;
const MAX_QUEUED_ERROR_BYTES = 8 * 1024;
const QUEUE_COMPACT_TEXT_CHARS = 1_000;
const QUEUE_COMPACT_ERROR_CHARS = 500;
const QUEUE_ROW_OVERHEAD_BYTES = 512;
const QUEUE_QUARANTINED_ROW_BYTES = 4 * 1024;
const QUEUE_QUARANTINE_CODE = "queue_row_quarantined";
const QUEUE_QUARANTINE_MESSAGE = "Повреждённая устаревшая запись очереди изолирована и не будет запущена. Удалите её или полностью замените текст и вложения.";
const BOUNDED_MESSAGE_PROJECTION = `
  sequence AS message_sequence,
  id,
  thread_id,
  role,
  CASE
    WHEN length(CAST(blocks_json AS BLOB)) > ${MAX_MESSAGE_BLOCKS_READ_BYTES} THEN NULL
    ELSE blocks_json
  END AS blocks_json,
  CASE
    WHEN length(CAST(blocks_json AS BLOB)) > ${MAX_MESSAGE_BLOCKS_READ_BYTES} THEN 1
    ELSE 0
  END AS blocks_oversized,
  client_message_id,
  request_fingerprint,
  usage_json,
  created_at
`;

// These predicates run inside SQLite before any queue payload reaches JS.
// The CASE around JSON functions is intentional: malformed legacy JSON must
// never make a read path throw or allocate an attacker-controlled object.
const VALID_QUEUED_FILES_SQL = `(
  files_json IS NULL OR (
    typeof(files_json) = 'text'
    AND length(CAST(files_json AS BLOB)) <= ${MAX_QUEUED_FILES_BYTES}
    AND CASE WHEN json_valid(files_json)
      THEN json_type(files_json) = 'array'
        AND json_array_length(files_json) <= ${API_LIMITS.attachmentCount}
        AND NOT EXISTS (
          SELECT 1 FROM json_each(files_json)
          WHERE type != 'text'
            OR length(value) > ${API_LIMITS.pathChars}
            OR length(CAST(value AS BLOB)) > ${API_LIMITS.pathChars * 4}
        )
      ELSE 0
    END
  )
)`;

const VALID_QUEUED_ROW_SQL = `(
  typeof(text) = 'text'
  AND length(text) BETWEEN 1 AND ${API_LIMITS.messageChars}
  AND length(CAST(text AS BLOB)) <= ${MAX_QUEUED_TEXT_BYTES}
  AND ${VALID_QUEUED_FILES_SQL}
  AND (client_message_id IS NULL OR (
    typeof(client_message_id) = 'text'
    AND length(client_message_id) BETWEEN 1 AND ${API_LIMITS.idempotencyKeyChars}
  ))
  AND (request_fingerprint IS NULL OR (
    typeof(request_fingerprint) = 'text'
    AND length(CAST(request_fingerprint AS BLOB)) BETWEEN 1 AND ${MAX_REQUEST_FINGERPRINT_BYTES}
  ))
  AND typeof(revision) = 'integer' AND revision BETWEEN 1 AND ${MAX_QUEUE_VERSION}
  AND (
    (edit_lease_id IS NULL AND edit_lease_expires_at IS NULL)
    OR (
      status != 'delivered'
      AND typeof(edit_lease_id) = 'text'
      AND length(edit_lease_id) BETWEEN 1 AND ${API_LIMITS.idempotencyKeyChars}
      AND length(CAST(edit_lease_id AS BLOB)) <= ${MAX_QUEUE_LEASE_ID_BYTES}
      AND typeof(edit_lease_expires_at) = 'text'
      AND length(edit_lease_expires_at) BETWEEN 1 AND 128
      AND julianday(edit_lease_expires_at) IS NOT NULL
    )
  )
  AND status IN ('pending', 'failed', 'delivered')
  AND (error_code IS NULL OR (typeof(error_code) = 'text' AND length(CAST(error_code AS BLOB)) <= 512))
  AND (last_error IS NULL OR (typeof(last_error) = 'text' AND length(CAST(last_error AS BLOB)) <= ${MAX_QUEUED_ERROR_BYTES}))
  AND (delivered_message_id IS NULL OR (
    typeof(delivered_message_id) = 'text' AND length(CAST(delivered_message_id AS BLOB)) <= 512
  ))
)`;
const INVALID_QUEUED_ROW_SQL = `(COALESCE(${VALID_QUEUED_ROW_SQL}, 0) = 0)`;
const QUARANTINED_QUEUED_ROW_SQL = `(error_code = '${QUEUE_QUARANTINE_CODE}')`;
const UNSAFE_QUEUED_ROW_SQL = `(${INVALID_QUEUED_ROW_SQL} OR ${QUARANTINED_QUEUED_ROW_SQL})`;

// Conservative JSON-wire cost. json_quote accounts for escaping, while the
// fixed allowance covers property names, punctuation and future small fields.
const QUEUED_ROW_WIRE_BYTES_SQL = `(
  CASE WHEN ${QUARANTINED_QUEUED_ROW_SQL} THEN ${QUEUE_QUARANTINED_ROW_BYTES}
  WHEN NOT ${INVALID_QUEUED_ROW_SQL} THEN
    length(CAST(json_quote(text) AS BLOB))
    + CASE WHEN files_json IS NULL THEN 0 ELSE length(CAST(files_json AS BLOB)) END
    + length(CAST(json_quote(CAST(id AS TEXT)) AS BLOB))
    + length(CAST(json_quote(CAST(thread_id AS TEXT)) AS BLOB))
    + CASE WHEN client_message_id IS NULL THEN 0 ELSE length(CAST(json_quote(client_message_id) AS BLOB)) END
    + CASE WHEN request_fingerprint IS NULL THEN 0 ELSE length(CAST(json_quote(request_fingerprint) AS BLOB)) END
    + CASE WHEN edit_lease_expires_at IS NULL THEN 0 ELSE length(CAST(json_quote(edit_lease_expires_at) AS BLOB)) END
    + CASE WHEN error_code IS NULL THEN 0 ELSE length(CAST(json_quote(error_code) AS BLOB)) END
    + CASE WHEN last_error IS NULL THEN 0 ELSE length(CAST(json_quote(last_error) AS BLOB)) END
    + CASE WHEN delivered_message_id IS NULL THEN 0 ELSE length(CAST(json_quote(delivered_message_id) AS BLOB)) END
    + ${QUEUE_ROW_OVERHEAD_BYTES}
  ELSE ${QUEUE_QUARANTINED_ROW_BYTES} END
)`;

type ProcessStatus = {
  alive: boolean;
  identity?: string;
};

type LegacyMarkerSnapshot = {
  content: string;
  device: number;
  inode: number;
  modifiedAtMs: number;
  oversized: boolean;
};

function processIdentity(pid: number): string | undefined {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const commandEnd = stat.lastIndexOf(")");
      if (commandEnd < 0) return undefined;
      const fieldsAfterCommand = stat.slice(commandEnd + 1).trim().split(/\s+/u);
      // /proc/<pid>/stat field 22 is process start time in clock ticks. Field
      // 3 is the first value after the parenthesized command, hence index 19.
      const startTicks = fieldsAfterCommand[19];
      const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (!startTicks || !/^\d+$/u.test(startTicks) || !bootId) return undefined;
      return `linux:${bootId}:${startTicks}`;
    } catch {
      return undefined;
    }
  }

  if (process.platform !== "win32") {
    try {
      const started = execFileSync(
        "/bin/ps",
        ["-o", "lstart=", "-p", String(pid)],
        {
          encoding: "utf8",
          env: { ...process.env, LANG: "C", LC_ALL: "C", TZ: "UTC" },
          maxBuffer: 4_096,
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 1_000,
        },
      ).trim();
      return started ? `${process.platform}:ps:${started}` : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const CURRENT_PROCESS_IDENTITY = processIdentity(process.pid);

function processStatus(pid: number): ProcessStatus {
  // A takeover is safe only when the kernel positively says that the owner no
  // longer exists. EPERM (or any unfamiliar failure) can mean that the process
  // is alive but not signalable by this user, so fail closed in those cases.
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
    if (code === "ESRCH") return { alive: false };
  }
  const identity = processIdentity(pid);
  return { alive: true, ...(identity ? { identity } : {}) };
}

function isProcessIdentity(value: string): boolean {
  if (value.length > 256 || /[\r\n]/u.test(value)) return false;
  return /^linux:[0-9a-f-]{36}:\d+$/iu.test(value)
    || /^[a-z0-9]+:ps:.+$/iu.test(value);
}

/** @internal Exported from this module only so lease policy can be tested deterministically. */
export function leaseOwnerBlocksTakeover(
  pid: number,
  storedIdentity: string | undefined,
  inspect: (candidatePid: number) => ProcessStatus = processStatus,
): boolean {
  const status = inspect(pid);
  if (!status.alive) return false;
  return storedIdentity === undefined
    || !isProcessIdentity(storedIdentity)
    || status.identity === undefined
    || !isProcessIdentity(status.identity)
    || storedIdentity === status.identity;
}

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : "";
}

function readLegacyMarker(path: string): LegacyMarkerSnapshot | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(
      path,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile()) {
      throw new Error(`ff legacy data lock is not a regular file: ${path}`);
    }
    const buffer = Buffer.allocUnsafe(Math.min(info.size, LEGACY_MARKER_MAX_BYTES + 1));
    const bytesRead = buffer.length > 0
      ? readSync(descriptor, buffer, 0, buffer.length, 0)
      : 0;
    return {
      content: buffer.subarray(0, bytesRead).toString("utf8"),
      device: info.dev,
      inode: info.ino,
      modifiedAtMs: info.mtimeMs,
      oversized: info.size > LEGACY_MARKER_MAX_BYTES,
    };
  } finally {
    closeSync(descriptor);
  }
}

function unlinkLegacySnapshot(path: string, snapshot: LegacyMarkerSnapshot): boolean {
  let current;
  try {
    current = lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  if (current.dev !== snapshot.device || current.ino !== snapshot.inode) return false;
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

function parseJson(value: unknown, label: string): unknown {
  if (typeof value !== "string") throw new Error(`Invalid persisted ${label}: expected JSON text`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(`Invalid persisted ${label}: malformed JSON`);
  }
}

/**
 * Treat a user query as words, never as FTS syntax. unicode61 handles Cyrillic
 * case folding; quoted terms prevent punctuation from becoming an operator.
 */
function historySearchFtsQuery(query: string): string | undefined {
  const terms = query.match(/[\p{L}\p{N}]+/gu);
  return terms?.length ? terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" AND ") : undefined;
}

function boundedHistorySnippet(value: string): string {
  const characters = Array.from(value);
  const limit = API_LIMITS.threadHistorySearchSnippetChars;
  return characters.length <= limit ? value : `${characters.slice(0, Math.max(0, limit - 1)).join("")}…`;
}

function persistedEnum<const T extends readonly string[]>(value: unknown, allowed: T, label: string): T[number] {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`Invalid persisted ${label}: ${JSON.stringify(value)}`);
  }
  return value as T[number];
}

function usageFromJson(value: unknown, label: string): Usage {
  const parsed = parseJson(value, label);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid persisted ${label}: expected an object`);
  }
  const record = parsed as Record<string, unknown>;
  const required = ["inputTokens", "outputTokens"] as const;
  const optional = ["cacheReadTokens", "cacheWriteTokens", "costUsd"] as const;
  for (const key of required) {
    if (typeof record[key] !== "number" || !Number.isFinite(record[key]) || record[key] < 0) {
      throw new Error(`Invalid persisted ${label}.${key}: expected a non-negative number`);
    }
  }
  for (const key of optional) {
    if (record[key] !== undefined && (typeof record[key] !== "number" || !Number.isFinite(record[key]) || record[key] < 0)) {
      throw new Error(`Invalid persisted ${label}.${key}: expected a non-negative number`);
    }
  }
  return {
    inputTokens: record.inputTokens as number,
    outputTokens: record.outputTokens as number,
    ...(record.cacheReadTokens === undefined ? {} : { cacheReadTokens: record.cacheReadTokens as number }),
    ...(record.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: record.cacheWriteTokens as number }),
    ...(record.costUsd === undefined ? {} : { costUsd: record.costUsd as number }),
  };
}

function blocksFromJson(value: unknown): Message["blocks"] {
  const parsed = parseJson(value, "message.blocks_json");
  if (!Array.isArray(parsed)) throw new Error("Invalid persisted message.blocks_json: expected an array");
  for (const [index, block] of parsed.entries()) {
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      throw new Error(`Invalid persisted message.blocks_json[${index}]: expected an object`);
    }
    const record = block as Record<string, unknown>;
    const type = persistedEnum(record.type, ["text", "thinking", "tool_call", "error"] as const, `message.blocks_json[${index}].type`);
    if ((type === "text" || type === "thinking") && typeof record.text !== "string") {
      throw new Error(`Invalid persisted message.blocks_json[${index}].text: expected a string`);
    }
    if (type === "error" && typeof record.message !== "string") {
      throw new Error(`Invalid persisted message.blocks_json[${index}].message: expected a string`);
    }
    if (type === "tool_call") {
      if (typeof record.id !== "string" || typeof record.name !== "string") {
        throw new Error(`Invalid persisted message.blocks_json[${index}]: tool call id and name must be strings`);
      }
      persistedEnum(
        record.status,
        ["pending", "running", "completed", "failed", "denied"] as const,
        `message.blocks_json[${index}].status`,
      );
      if (record.title !== undefined && typeof record.title !== "string") {
        throw new Error(`Invalid persisted message.blocks_json[${index}].title: expected a string`);
      }
      if (record.output !== undefined && typeof record.output !== "string") {
        throw new Error(`Invalid persisted message.blocks_json[${index}].output: expected a string`);
      }
      if (record.locations !== undefined && (!Array.isArray(record.locations) || record.locations.some((entry) => typeof entry !== "string"))) {
        throw new Error(`Invalid persisted message.blocks_json[${index}].locations: expected string[]`);
      }
    }
  }
  // The exhaustive validation above establishes the discriminated union.
  return parsed as Message["blocks"];
}

function filesFromJson(value: unknown): string[] {
  // Legacy queued rows used NULL for an empty attachment list.
  if (value === undefined || value === null) return [];
  const parsed = parseJson(value, "queued_turn.files_json");
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
    throw new Error("Invalid persisted queued_turn.files_json: expected string[]");
  }
  return parsed;
}

function projectFromRow(row: DbRow): Project {
  return {
    id: String(row.id),
    name: String(row.name),
    path: String(row.path),
    defaultProviderId: row.default_provider_id ? String(row.default_provider_id) : undefined,
    defaultModel: row.default_model ? String(row.default_model) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function environmentFromRow(row: DbRow): Environment {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    kind: persistedEnum(row.kind, ["checkout", "worktree"] as const, "environment.kind"),
    path: String(row.path),
    branch: row.branch ? String(row.branch) : undefined,
    createdAt: String(row.created_at),
  };
}

function worktreeIntentFromRow(row: DbRow): WorktreeCreationIntent {
  const scope = persistedEnum(row.scope, ["environment", "thread", "child"] as const, "worktree_intent.scope");
  const state = persistedEnum(
    row.state,
    ["planned", "environment_ready", "claimed", "compensated", "blocked"] as const,
    "worktree_intent.state",
  );
  const requestFingerprint = String(row.request_fingerprint);
  assertRequestFingerprint(requestFingerprint, "Worktree intent");
  if (!/^[a-f0-9]{64}$/u.test(requestFingerprint)) {
    throw new Error("Invalid persisted worktree_intent.request_fingerprint");
  }
  const expectedHead = String(row.expected_head);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(expectedHead)) {
    throw new Error("Invalid persisted worktree_intent.expected_head");
  }
  const branch = String(row.branch);
  const environment: Environment = {
    id: String(row.environment_id),
    projectId: String(row.project_id),
    kind: "worktree",
    path: String(row.environment_path),
    branch,
    createdAt: String(row.created_at),
  };
  return {
    scope,
    scopeId: String(row.scope_id),
    requestKey: String(row.request_key),
    ...(row.client_request_id === null || row.client_request_id === undefined
      ? {}
      : { clientRequestId: String(row.client_request_id) }),
    requestFingerprint,
    environment,
    expectedHead,
    state,
    ...(row.compensation_started_at === null || row.compensation_started_at === undefined
      ? {}
      : { compensationStartedAt: String(row.compensation_started_at) }),
    ...(row.owner_id === null || row.owner_id === undefined ? {} : { ownerId: String(row.owner_id) }),
    ...(row.last_error === null || row.last_error === undefined ? {} : { error: String(row.last_error) }),
  };
}

function boundedPersistedString(value: string, maxEncodedBytes: number): string {
  if (Buffer.byteLength(JSON.stringify(value), "utf8") <= maxEncodedBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(value.slice(0, middle)), "utf8") <= maxEncodedBytes) low = middle;
    else high = middle - 1;
  }
  let end = low;
  if (end > 0 && /[\uD800-\uDBFF]/u.test(value[end - 1]!)) end -= 1;
  return value.slice(0, end);
}

function assertThreadCreationPrompt(prompt: string | undefined): void {
  if (prompt === undefined) return;
  if (Buffer.byteLength(prompt, "utf8") > MAX_THREAD_CREATION_PROMPT_BYTES) {
    throw new RangeError("Initial thread prompt exceeds its durable byte limit");
  }
  if (!prompt.trim() || Array.from(prompt).length > API_LIMITS.messageChars) {
    throw new RangeError("Initial thread prompt exceeds its durable character limit");
  }
}

function threadCreationPromptFromRow(row: DbRow): string | undefined {
  if (Number(row.creation_initial_prompt_invalid ?? 0) === 1) {
    throw new Error("Invalid persisted thread_creation.initial_prompt");
  }
  const prompt = row.creation_initial_prompt;
  if (prompt === undefined || prompt === null) return undefined;
  if (typeof prompt !== "string") {
    throw new Error("Invalid persisted thread_creation.initial_prompt type");
  }
  assertThreadCreationPrompt(prompt);
  return prompt;
}

function threadFromRow(row: DbRow): Thread {
  const mode = persistedEnum(row.mode, ["chat", "chief", "child"] as const, "thread.mode");
  if (!isPermissionMode(row.permission_mode)) {
    throw new Error(`Invalid persisted thread.permission_mode: ${JSON.stringify(row.permission_mode)}`);
  }
  const providerSessionId = row.provider_session_id
    && Buffer.byteLength(JSON.stringify(String(row.provider_session_id)), "utf8") <= 4 * 1024
    ? String(row.provider_session_id)
    : undefined;
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    environmentId: String(row.environment_id),
    parentId: row.parent_id ? String(row.parent_id) : undefined,
    mode,
    title: String(row.title),
    providerId: String(row.provider_id),
    model: String(row.model),
    permissionMode: row.permission_mode,
    reasoningEffort: persistedEnum(
      row.reasoning_effort ?? "default",
      ["default", "none", "low", "medium", "high", "xhigh"] as const,
      "thread.reasoning_effort",
    ),
    status: persistedEnum(row.status, ["idle", "running", "waiting_permission", "error", "archived"] as const, "thread.status"),
    providerSessionId,
    ...(providerSessionId && row.provider_session_usage_json
      ? {
          providerSessionUsage: usageFromJson(
            row.provider_session_usage_json,
            "thread.provider_session_usage_json",
          ),
        }
      : {}),
    usage: usageFromJson(row.usage_json, "thread.usage_json"),
    lastError: row.last_error ? boundedPersistedString(String(row.last_error), 8 * 1024) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function messageFromRow(row: DbRow): Message {
  const sequence = Number(row.message_sequence);
  if (!Number.isSafeInteger(sequence) || sequence <= 0) {
    throw new Error(`Invalid persisted message.sequence: ${JSON.stringify(row.message_sequence)}`);
  }
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    role: persistedEnum(row.role, ["user", "assistant", "system"] as const, "message.role"),
    blocks: Number(row.blocks_oversized ?? 0) === 1
      ? [{ type: "error", message: "Сообщение сохранено, но слишком велико для безопасной загрузки в интерфейс." }]
      : blocksFromJson(row.blocks_json),
    clientMessageId: row.client_message_id === undefined || row.client_message_id === null
      ? undefined
      : String(row.client_message_id),
    sequence,
    usage: row.usage_json ? usageFromJson(row.usage_json, "message.usage_json") : undefined,
    createdAt: String(row.created_at),
  };
}

function pendingTurnFromRow(row: DbRow): PendingTurnRecord {
  let input: unknown;
  try {
    input = JSON.parse(String(row.input_json));
  } catch {
    throw new Error("Invalid persisted pending_turn.input_json JSON");
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Invalid persisted pending_turn.input_json");
  }
  const text = (input as { text?: unknown }).text;
  const files = (input as { files?: unknown }).files;
  if (typeof text !== "string" || (files !== undefined && (!Array.isArray(files) || files.some((file) => typeof file !== "string")))) {
    throw new Error("Invalid persisted pending_turn input fields");
  }
  return {
    threadId: String(row.thread_id),
    messageId: String(row.message_id),
    input: { text, ...(files === undefined ? {} : { files: [...files] as string[] }) },
    queuedTurnId: row.queued_turn_id === null || row.queued_turn_id === undefined
      ? undefined
      : String(row.queued_turn_id),
    createdAt: String(row.created_at),
  };
}

function projectedMessageRowBytes(row: DbRow): number {
  let bytes = 128;
  for (const key of ["id", "thread_id", "role", "blocks_json", "client_message_id", "usage_json", "created_at"] as const) {
    const value = row[key];
    if (typeof value === "string") bytes += Buffer.byteLength(value, "utf8");
  }
  return bytes;
}

function queuedTurnProjection(compactSql = "0"): string {
  return `
    id,
    thread_id,
    queue_sequence,
    CASE WHEN typeof(revision) = 'integer' AND revision BETWEEN 1 AND ${MAX_QUEUE_VERSION}
      THEN revision ELSE 1 END AS revision,
    CASE
      WHEN ${UNSAFE_QUEUED_ROW_SQL} THEN '[Изолированная повреждённая запись очереди]'
      WHEN ${compactSql} THEN substr(text, 1, ${QUEUE_COMPACT_TEXT_CHARS})
      ELSE text
    END AS text,
    CASE
      WHEN ${UNSAFE_QUEUED_ROW_SQL} OR ${compactSql} THEN NULL
      ELSE files_json
    END AS files_json,
    CASE
      WHEN client_message_id IS NULL OR typeof(client_message_id) != 'text'
        OR length(client_message_id) NOT BETWEEN 1 AND ${API_LIMITS.idempotencyKeyChars}
        THEN NULL
      ELSE client_message_id
    END AS client_message_id,
    CASE WHEN typeof(request_fingerprint) = 'text'
      AND length(CAST(request_fingerprint AS BLOB)) <= ${MAX_REQUEST_FINGERPRINT_BYTES}
      THEN request_fingerprint ELSE NULL END AS request_fingerprint,
    CASE WHEN ${UNSAFE_QUEUED_ROW_SQL} THEN 'failed' ELSE status END AS status,
    CASE WHEN ${UNSAFE_QUEUED_ROW_SQL} THEN '${QUEUE_QUARANTINE_CODE}' ELSE error_code END AS error_code,
    CASE
      WHEN ${UNSAFE_QUEUED_ROW_SQL} THEN '${QUEUE_QUARANTINE_MESSAGE.replaceAll("'", "''")}'
      WHEN ${compactSql} AND last_error IS NOT NULL THEN substr(last_error, 1, ${QUEUE_COMPACT_ERROR_CHARS})
      ELSE last_error
    END AS last_error,
    CASE WHEN ${UNSAFE_QUEUED_ROW_SQL} THEN NULL ELSE delivered_message_id END AS delivered_message_id,
    CASE WHEN ${UNSAFE_QUEUED_ROW_SQL} THEN NULL ELSE edit_lease_expires_at END AS edit_lease_expires_at,
    created_at,
    updated_at,
    CASE WHEN ${UNSAFE_QUEUED_ROW_SQL} OR ${compactSql} THEN 1 ELSE 0 END AS wire_truncated,
    CASE WHEN ${compactSql} AND last_error IS NOT NULL
      AND length(last_error) > ${QUEUE_COMPACT_ERROR_CHARS} THEN 1 ELSE 0 END AS wire_error_truncated
  `;
}

function queuedTurnFromRow(row: DbRow): QueuedTurn {
  const files = filesFromJson(row.files_json);
  const sequence = Number(row.queue_sequence);
  const version = Number(row.revision);
  const rawLeaseExpiry = row.edit_lease_expires_at;
  const editLeaseExpiresAt = typeof rawLeaseExpiry === "string"
    && Number.isFinite(Date.parse(rawLeaseExpiry))
    && Date.parse(rawLeaseExpiry) > Date.now()
    ? rawLeaseExpiry
    : undefined;
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    ...(Number.isSafeInteger(sequence) && sequence > 0 ? { sequence } : {}),
    version,
    text: String(row.text),
    files: files.length > 0 ? files : undefined,
    clientMessageId: row.client_message_id === undefined || row.client_message_id === null
      ? undefined
      : String(row.client_message_id),
    status: persistedEnum(row.status, ["pending", "failed", "delivered"] as const, "queued_turn.status"),
    ...(row.error_code === undefined || row.error_code === null ? {} : { errorCode: String(row.error_code) }),
    ...(row.last_error === undefined || row.last_error === null ? {} : { error: String(row.last_error) }),
    ...(row.delivered_message_id === undefined || row.delivered_message_id === null
      ? {}
      : { deliveredMessageId: String(row.delivered_message_id) }),
    ...(editLeaseExpiresAt ? { editLeaseExpiresAt } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(Number(row.wire_truncated ?? 0) === 1 ? { wireTruncated: true } : {}),
    ...(Number(row.wire_error_truncated ?? 0) === 1 ? { wireErrorTruncated: true } : {}),
  };
}

function assertQueuedTurnPersistable(queuedTurn: QueuedTurn): void {
  if (!Number.isSafeInteger(queuedTurn.version) || queuedTurn.version < 1) {
    throw new Error("Queued turn version must be a positive safe integer");
  }
  if (queuedTurn.sequence !== undefined
    && (!Number.isSafeInteger(queuedTurn.sequence) || queuedTurn.sequence < 1)) {
    throw new Error("Queued turn sequence must be a positive safe integer");
  }
  if (typeof queuedTurn.text !== "string" || queuedTurn.text.length === 0
    || [...queuedTurn.text].length > API_LIMITS.messageChars
    || Buffer.byteLength(queuedTurn.text, "utf8") > MAX_QUEUED_TEXT_BYTES) {
    throw new Error("Queued turn text exceeds the durable queue limit");
  }
  if (queuedTurn.files !== undefined) {
    if (!Array.isArray(queuedTurn.files) || queuedTurn.files.length > API_LIMITS.attachmentCount
      || queuedTurn.files.some((file) => typeof file !== "string" || !file
        || [...file].length > API_LIMITS.pathChars
        || Buffer.byteLength(file, "utf8") > API_LIMITS.pathChars * 4)) {
      throw new Error("Queued turn attachments exceed the durable queue limit");
    }
  }
  if (queuedTurn.clientMessageId !== undefined
    && (!queuedTurn.clientMessageId || queuedTurn.clientMessageId.length > API_LIMITS.idempotencyKeyChars)) {
    throw new Error("Queued turn clientMessageId exceeds the durable queue limit");
  }
  if (queuedTurn.error !== undefined && Buffer.byteLength(queuedTurn.error, "utf8") > MAX_QUEUED_ERROR_BYTES) {
    throw new Error("Queued turn error exceeds the durable queue limit");
  }
}

function assertRequestFingerprint(value: string | undefined, label: string): void {
  if (value === undefined) return;
  if (!value || Buffer.byteLength(value, "utf8") > MAX_REQUEST_FINGERPRINT_BYTES) {
    throw new Error(`${label} request fingerprint is invalid`);
  }
}

function assertBoundedWorktreeIntentText(
  value: string,
  maxBytes: number,
  label: string,
): void {
  if (!value || Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new Error(`${label} exceeds the durable worktree intent limit`);
  }
}

function sameEnvironmentIdentity(left: Environment, right: Environment): boolean {
  return left.id === right.id
    && left.projectId === right.projectId
    && left.kind === right.kind
    && left.path === right.path
    && left.branch === right.branch
    && left.createdAt === right.createdAt;
}

function sameWorktreeIntentPlan(left: WorktreeCreationIntent, right: WorktreeCreationIntent): boolean {
  return left.scope === right.scope
    && left.scopeId === right.scopeId
    && left.requestKey === right.requestKey
    && left.clientRequestId === right.clientRequestId
    && left.requestFingerprint === right.requestFingerprint
    && sameEnvironmentIdentity(left.environment, right.environment)
    && left.expectedHead === right.expectedHead;
}

function assertWorktreeCreationIntent(intent: WorktreeCreationIntent, creating: boolean): void {
  if (!["environment", "thread", "child"].includes(intent.scope)) {
    throw new Error("Worktree intent scope is invalid");
  }
  assertBoundedWorktreeIntentText(
    intent.scopeId,
    MAX_WORKTREE_INTENT_SCOPE_ID_BYTES,
    "Worktree intent scopeId",
  );
  assertBoundedWorktreeIntentText(
    intent.requestKey,
    MAX_WORKTREE_INTENT_KEY_BYTES,
    "Worktree intent requestKey",
  );
  if (intent.clientRequestId !== undefined) {
    assertBoundedWorktreeIntentText(
      intent.clientRequestId,
      API_LIMITS.idempotencyKeyChars * 4,
      "Worktree intent clientRequestId",
    );
    if ([...intent.clientRequestId].length > API_LIMITS.idempotencyKeyChars) {
      throw new Error("Worktree intent clientRequestId exceeds the public limit");
    }
  }
  assertRequestFingerprint(intent.requestFingerprint, "Worktree intent");
  if (!/^[a-f0-9]{64}$/u.test(intent.requestFingerprint)) {
    throw new Error("Worktree intent request fingerprint is invalid");
  }
  if (intent.environment.kind !== "worktree") {
    throw new Error("Worktree intent environment must be a worktree");
  }
  assertBoundedWorktreeIntentText(
    intent.environment.id,
    API_LIMITS.idempotencyKeyChars * 4,
    "Worktree intent environment id",
  );
  assertBoundedWorktreeIntentText(
    intent.environment.projectId,
    API_LIMITS.idempotencyKeyChars * 4,
    "Worktree intent project id",
  );
  assertBoundedWorktreeIntentText(
    intent.environment.path,
    API_LIMITS.pathChars * 4,
    "Worktree intent environment path",
  );
  if ([...intent.environment.path].length > API_LIMITS.pathChars) {
    throw new Error("Worktree intent environment path exceeds the public limit");
  }
  assertBoundedWorktreeIntentText(
    intent.environment.branch ?? "",
    API_LIMITS.pathChars * 4,
    "Worktree intent branch",
  );
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(intent.expectedHead)) {
    throw new Error("Worktree intent expected HEAD is invalid");
  }
  if (!intent.environment.createdAt
    || intent.environment.createdAt.length > 128
    || !Number.isFinite(Date.parse(intent.environment.createdAt))) {
    throw new Error("Worktree intent createdAt is invalid");
  }
  if (!["planned", "environment_ready", "claimed", "compensated", "blocked"].includes(intent.state)) {
    throw new Error("Worktree intent state is invalid");
  }
  if (intent.compensationStartedAt !== undefined && (
    intent.compensationStartedAt.length > 128
    || !Number.isFinite(Date.parse(intent.compensationStartedAt))
  )) {
    throw new Error("Worktree intent compensationStartedAt is invalid");
  }
  if (intent.ownerId !== undefined) {
    assertBoundedWorktreeIntentText(intent.ownerId, MAX_WORKTREE_INTENT_SCOPE_ID_BYTES, "Worktree intent ownerId");
  }
  if (intent.error !== undefined && Buffer.byteLength(intent.error, "utf8") > MAX_WORKTREE_INTENT_ERROR_BYTES) {
    throw new Error("Worktree intent error exceeds the durable limit");
  }
  if (creating && (
    intent.state !== "planned"
    || intent.compensationStartedAt !== undefined
    || intent.ownerId !== undefined
    || intent.error !== undefined
  )) {
    throw new Error("A new worktree intent must begin in the planned state");
  }
}

function assertExactWorktreeIntentKey(
  intent: WorktreeCreationIntent,
  key: WorktreeCreationIntentKey,
): void {
  assertRequestFingerprint(key.requestFingerprint, "Worktree intent");
  if (!/^[a-f0-9]{64}$/u.test(key.requestFingerprint)) {
    throw new Error("Worktree intent request fingerprint is invalid");
  }
  if (intent.requestFingerprint !== key.requestFingerprint) {
    throw new WorktreeCreationIntentConflictError(
      "worktree_intent_payload_mismatch",
      "Worktree creation request key was reused with a different payload",
    );
  }
}

function assertChildSpawnClaim(
  parentThreadId: string,
  requestId: string,
  requestFingerprint: string,
  initialTask: string,
  child: Thread,
  queuedTurn: QueuedTurn,
): asserts queuedTurn is QueuedTurn & { clientMessageId: string } {
  if (!requestId || Buffer.byteLength(requestId, "utf8") > MAX_CHILD_SPAWN_REQUEST_ID_BYTES) {
    throw new Error("Child spawn requestId exceeds the durable limit");
  }
  if (!/^[a-f0-9]{64}$/u.test(requestFingerprint)) {
    throw new Error("Child spawn request fingerprint is invalid");
  }
  if (!initialTask || Buffer.byteLength(initialTask, "utf8") > MAX_CHILD_SPAWN_TASK_BYTES) {
    throw new Error("Child spawn task exceeds the durable limit");
  }
  if (child.parentId !== parentThreadId || child.mode !== "child") {
    throw new Error("Child spawn target must be a direct child thread");
  }
  if (queuedTurn.threadId !== child.id || queuedTurn.text !== initialTask || !queuedTurn.clientMessageId) {
    throw new Error("Child spawn queue claim does not match its target task");
  }
  // Public Store callers from pre-revision migrations may omit the field;
  // createQueuedTurn normalizes the first durable revision to 1.
  assertQueuedTurnPersistable({ ...queuedTurn, version: queuedTurn.version ?? 1 });
}

export class Store {
  readonly db: DatabaseSync;
  private readonly legacyLockPath: string;
  private readonly lockToken = randomUUID();
  private readonly legacyMarkerContent: string;
  private readonly ownerIdentity = CURRENT_PROCESS_IDENTITY;
  private lockHeld = false;
  private legacyMarkerHeld = false;
  private closed = false;

  constructor(path: string) {
    this.legacyLockPath = `${path}.lock`;
    this.legacyMarkerContent = this.ownerIdentity
      ? `${process.pid}:${this.lockToken}:${Buffer.from(this.ownerIdentity, "utf8").toString("base64url")}`
      : `${process.pid}:${this.lockToken}`;
    this.db = new DatabaseSync(path);
    try {
      // SQLite's built-in NOCASE/LOWER only fold ASCII. Normalize in the SQL
      // predicate so Russian titles match without materializing every thread.
      this.db.function("ff_title_contains", { deterministic: true }, (title, query) =>
        typeof title === "string" && typeof query === "string"
          && title.normalize("NFC").toLowerCase().includes(query) ? 1 : 0);
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
      this.acquireLock();
      this.db.exec("PRAGMA journal_mode=WAL;");
      this.migrate();
      this.recoverInterruptedThreads();
    } catch (error) {
      try {
        this.releaseLock();
      } catch {
        // Preserve the constructor failure. A committed lease contains this
        // process PID and remains recoverable after this process exits.
      }
      try {
        this.db.close();
      } catch {
        // Preserve the constructor failure.
      }
      throw error;
    }
  }

  private acquireLock(): void {
    let transactionOpen = false;
    try {
      // BEGIN IMMEDIATE serializes the read/replace decision with every other
      // contender. No process can delete or overwrite a successor lease after
      // observing a stale owner, which was possible with the old sidecar file.
      this.db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS ${DAEMON_LOCK_TABLE} (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          token TEXT NOT NULL,
          pid INTEGER NOT NULL CHECK(pid > 0),
          acquired_at TEXT NOT NULL,
          process_identity TEXT
        ) WITHOUT ROWID
      `);
      const lockColumns = this.db.prepare(`PRAGMA table_info(${DAEMON_LOCK_TABLE})`).all() as DbRow[];
      if (!lockColumns.some((column) => String(column.name) === "process_identity")) {
        this.db.exec(`ALTER TABLE ${DAEMON_LOCK_TABLE} ADD COLUMN process_identity TEXT`);
      }

      const owner = this.db.prepare(`
        SELECT token, pid, acquired_at, process_identity
        FROM ${DAEMON_LOCK_TABLE}
        WHERE singleton = 1
      `).get() as DbRow | undefined;
      if (owner) {
        const ownerPid = Number(owner.pid);
        if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
          throw new Error("ff data directory lock metadata is invalid; refusing unsafe takeover");
        }
        const storedIdentity = typeof owner.process_identity === "string" && owner.process_identity
          ? owner.process_identity
          : undefined;
        if (leaseOwnerBlocksTakeover(ownerPid, storedIdentity)) {
          throw new Error(`ff data directory is already in use by process ${ownerPid}`);
        }
      }

      this.publishLegacyMarker();
      this.db.prepare(`
        INSERT INTO ${DAEMON_LOCK_TABLE} (
          singleton, token, pid, acquired_at, process_identity
        ) VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET
          token = excluded.token,
          pid = excluded.pid,
          acquired_at = excluded.acquired_at,
          process_identity = excluded.process_identity
      `).run(
        this.lockToken,
        process.pid,
        new Date().toISOString(),
        this.ownerIdentity ?? null,
      );
      this.db.exec("COMMIT");
      transactionOpen = false;
      this.lockHeld = true;
    } catch (error) {
      if (transactionOpen) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Preserve the acquisition error; closing the connection below will
          // also roll back an unfinished transaction.
        }
      }
      throw error;
    }
  }

  private publishLegacyMarker(): void {
    const temporary = `${this.legacyLockPath}.${this.lockToken}.tmp`;
    let descriptor: number | undefined;
    let operationFailed = false;
    try {
      descriptor = openSync(
        temporary,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600,
      );
      fchmodSync(descriptor, 0o600);
      writeFileSync(descriptor, this.legacyMarkerContent, "utf8");
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // Hard-link publication is an atomic create-if-absent operation. An
          // old ff release can never observe the empty/partial temp inode.
          linkSync(temporary, this.legacyLockPath);
          this.legacyMarkerHeld = true;
          return;
        } catch (error) {
          if (errorCode(error) !== "EEXIST") throw error;
          const existing = readLegacyMarker(this.legacyLockPath);
          if (!existing) continue;
          this.reclaimLegacyMarker(existing);
        }
      }
      throw new Error(`Could not publish ff legacy data lock: ${this.legacyLockPath}`);
    } catch (error) {
      operationFailed = true;
      throw error;
    } finally {
      let cleanupError: unknown;
      if (descriptor !== undefined) {
        try { closeSync(descriptor); } catch (error) { cleanupError = error; }
      }
      try { unlinkSync(temporary); } catch (error) {
        if (errorCode(error) !== "ENOENT" && cleanupError === undefined) cleanupError = error;
      }
      if (!operationFailed && cleanupError !== undefined) throw cleanupError;
    }
  }

  private reclaimLegacyMarker(snapshot: LegacyMarkerSnapshot): void {
    if (snapshot.oversized) {
      throw new Error(`ff legacy data lock is invalid; refusing unsafe takeover: ${this.legacyLockPath}`);
    }
    const marker = /^([1-9]\d*):([^\s:]+)(?::([A-Za-z0-9_-]+))?$/u.exec(snapshot.content);
    if (marker?.[1]) {
      const ownerPid = Number(marker[1]);
      if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
        throw new Error(`ff legacy data lock is invalid; refusing unsafe takeover: ${this.legacyLockPath}`);
      }
      let markerIdentity: string | undefined;
      if (marker[3]) {
        try {
          const decoded = Buffer.from(marker[3], "base64url");
          if (decoded.toString("base64url") !== marker[3]) throw new Error("non-canonical identity");
          markerIdentity = decoded.toString("utf8") || undefined;
        } catch {
          throw new Error(`ff legacy data lock is invalid; refusing unsafe takeover: ${this.legacyLockPath}`);
        }
      }
      if (leaseOwnerBlocksTakeover(ownerPid, markerIdentity)) {
        throw new Error(`ff data directory is already in use by process ${ownerPid}`);
      }
    } else if (Date.now() - snapshot.modifiedAtMs < LEGACY_PARTIAL_STALE_MS) {
      // The previous release opened its sidecar before writing the PID/token.
      // A fresh partial marker can therefore be a live initialization window.
      throw new Error("ff data directory lock is being initialized by another process; retry shortly");
    }

    if (!unlinkLegacySnapshot(this.legacyLockPath, snapshot)) {
      throw new Error("ff data directory lock changed during stale takeover; retry shortly");
    }
  }

  private removeOwnedLegacyMarker(): void {
    if (!this.legacyMarkerHeld) return;
    const marker = readLegacyMarker(this.legacyLockPath);
    if (marker && !marker.oversized && marker.content === this.legacyMarkerContent) {
      unlinkLegacySnapshot(this.legacyLockPath, marker);
    }
    this.legacyMarkerHeld = false;
  }

  private releaseLock(): void {
    if (this.lockHeld) {
      // Release the SQLite side first. While the compatibility marker exists,
      // both old and new releases still reject a successor. The token
      // predicate can never remove another Store's lease.
      this.db.prepare(`
        DELETE FROM ${DAEMON_LOCK_TABLE}
        WHERE singleton = 1 AND token = ?
      `).run(this.lockToken);
      this.lockHeld = false;
    }
    this.removeOwnedLegacyMarker();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        default_provider_id TEXT,
        default_model TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS projects_updated_id_idx
      ON projects(updated_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS environments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('checkout', 'worktree')),
        path TEXT NOT NULL UNIQUE,
        branch TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        environment_id TEXT NOT NULL REFERENCES environments(id),
        parent_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
        mode TEXT NOT NULL CHECK(mode IN ('chat', 'chief', 'child')),
        title TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        reasoning_effort TEXT NOT NULL DEFAULT 'default',
        status TEXT NOT NULL,
        provider_session_id TEXT,
        provider_session_usage_json TEXT,
        usage_json TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS threads_project_idx ON threads(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS threads_project_updated_id_idx
      ON threads(project_id, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS threads_project_parent_updated_id_idx
      ON threads(project_id, parent_id, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS threads_updated_id_idx
      ON threads(updated_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND ${MAX_MESSAGE_SEQUENCE}),
        role TEXT NOT NULL,
        blocks_json TEXT NOT NULL,
        client_message_id TEXT,
        request_fingerprint TEXT,
        usage_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS message_edit_receipts (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        client_message_id TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, message_id, client_message_id)
      );
      CREATE TABLE IF NOT EXISTS invalidated_message_receipts (
        thread_id TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        request_fingerprint TEXT,
        invalidated_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, client_message_id)
      );
      -- Sequence values are cursors exposed to clients. Never reuse a deleted
      -- tail value when a conversation is edited and regenerated.
      CREATE TABLE IF NOT EXISTS thread_message_sequences (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        next_sequence INTEGER NOT NULL CHECK(next_sequence BETWEEN 1 AND ${MAX_MESSAGE_SEQUENCE})
      );
      -- Search intentionally indexes only user/assistant text blocks. Tool inputs,
      -- outputs, reasoning and diagnostics are never copied here, so a history
      -- query cannot turn a command log or an error payload into a search result.
      CREATE TABLE IF NOT EXISTS message_search_records (
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        message_sequence INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        content TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS message_search_records_project_thread_idx
      ON message_search_records(project_id, thread_id, message_sequence DESC);
      CREATE TABLE IF NOT EXISTS message_search_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS message_search_fts USING fts5(
        content,
        content='message_search_records',
        content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TRIGGER IF NOT EXISTS message_search_records_ai
      AFTER INSERT ON message_search_records BEGIN
        INSERT INTO message_search_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS message_search_records_ad
      AFTER DELETE ON message_search_records BEGIN
        INSERT INTO message_search_fts(message_search_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS message_search_records_au
      AFTER UPDATE OF content ON message_search_records BEGIN
        INSERT INTO message_search_fts(message_search_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
        INSERT INTO message_search_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
      CREATE TABLE IF NOT EXISTS pending_turns (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
        input_json TEXT NOT NULL,
        queued_turn_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS send_now_intents (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        client_message_id TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, client_message_id)
      );
      CREATE TABLE IF NOT EXISTS queued_turns (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND ${MAX_QUEUE_VERSION}),
        text TEXT NOT NULL,
        files_json TEXT,
        client_message_id TEXT,
        request_fingerprint TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'failed', 'delivered')),
        error_code TEXT,
        last_error TEXT,
        delivered_message_id TEXT,
        edit_lease_id TEXT,
        edit_lease_expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS queued_turns_thread_idx
      ON queued_turns(thread_id);
      CREATE UNIQUE INDEX IF NOT EXISTS queued_turns_thread_client_id_idx
      ON queued_turns(thread_id, client_message_id)
      WHERE client_message_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS thread_forks (
        source_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        client_request_id TEXT NOT NULL,
        target_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        request_fingerprint TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (source_thread_id, client_request_id)
      );
      CREATE TABLE IF NOT EXISTS thread_creations (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        client_request_id TEXT NOT NULL,
        target_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        request_fingerprint TEXT,
        initial_prompt TEXT CHECK(
          initial_prompt IS NULL OR (
            typeof(initial_prompt) = 'text'
            AND length(CAST(initial_prompt AS BLOB)) BETWEEN 1 AND ${MAX_THREAD_CREATION_PROMPT_BYTES}
          )
        ),
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, client_request_id)
      );
      CREATE INDEX IF NOT EXISTS thread_creations_target_idx
      ON thread_creations(target_thread_id);
      CREATE TABLE IF NOT EXISTS child_spawns (
        parent_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL CHECK(
          typeof(request_id) = 'text'
          AND length(CAST(request_id AS BLOB)) BETWEEN 1 AND ${MAX_CHILD_SPAWN_REQUEST_ID_BYTES}
        ),
        target_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        request_fingerprint TEXT,
        initial_task TEXT CHECK(
          initial_task IS NULL OR (
            typeof(initial_task) = 'text'
            AND length(CAST(initial_task AS BLOB)) BETWEEN 1 AND ${MAX_CHILD_SPAWN_TASK_BYTES}
          )
        ),
        queue_turn_id TEXT REFERENCES queued_turns(id) ON DELETE SET NULL,
        delivery_client_message_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (parent_thread_id, request_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS child_spawns_target_idx
      ON child_spawns(target_thread_id);
      CREATE TABLE IF NOT EXISTS environment_creations (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        client_request_id TEXT NOT NULL,
        target_environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
        request_fingerprint TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, client_request_id)
      );
      CREATE TABLE IF NOT EXISTS worktree_creation_intents (
        scope TEXT NOT NULL CHECK(scope IN ('environment', 'thread', 'child')),
        scope_id TEXT NOT NULL CHECK(
          typeof(scope_id) = 'text'
          AND length(CAST(scope_id AS BLOB)) BETWEEN 1 AND ${MAX_WORKTREE_INTENT_SCOPE_ID_BYTES}
        ),
        request_key TEXT NOT NULL CHECK(
          typeof(request_key) = 'text'
          AND length(CAST(request_key AS BLOB)) BETWEEN 1 AND ${MAX_WORKTREE_INTENT_KEY_BYTES}
        ),
        client_request_id TEXT CHECK(
          client_request_id IS NULL OR (
            typeof(client_request_id) = 'text'
            AND length(client_request_id) BETWEEN 1 AND ${API_LIMITS.idempotencyKeyChars}
          )
        ),
        request_fingerprint TEXT NOT NULL CHECK(
          typeof(request_fingerprint) = 'text'
          AND length(CAST(request_fingerprint AS BLOB)) = 64
        ),
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        environment_id TEXT NOT NULL UNIQUE CHECK(
          typeof(environment_id) = 'text'
          AND length(CAST(environment_id AS BLOB)) BETWEEN 1 AND ${API_LIMITS.idempotencyKeyChars * 4}
        ),
        environment_path TEXT NOT NULL UNIQUE CHECK(
          typeof(environment_path) = 'text'
          AND length(CAST(environment_path AS BLOB)) BETWEEN 1 AND ${API_LIMITS.pathChars * 4}
        ),
        branch TEXT NOT NULL CHECK(
          typeof(branch) = 'text'
          AND length(CAST(branch AS BLOB)) BETWEEN 1 AND ${API_LIMITS.pathChars * 4}
        ),
        expected_head TEXT NOT NULL CHECK(
          typeof(expected_head) = 'text'
          AND length(CAST(expected_head AS BLOB)) IN (40, 64)
        ),
        created_at TEXT NOT NULL CHECK(
          typeof(created_at) = 'text'
          AND length(CAST(created_at AS BLOB)) BETWEEN 1 AND 128
        ),
        state TEXT NOT NULL CHECK(state IN ('planned', 'environment_ready', 'claimed', 'compensated', 'blocked')),
        compensation_started_at TEXT,
        owner_id TEXT CHECK(
          owner_id IS NULL OR (
            typeof(owner_id) = 'text'
            AND length(CAST(owner_id AS BLOB)) BETWEEN 1 AND ${MAX_WORKTREE_INTENT_SCOPE_ID_BYTES}
          )
        ),
        last_error TEXT CHECK(
          last_error IS NULL OR (
            typeof(last_error) = 'text'
            AND length(CAST(last_error AS BLOB)) <= ${MAX_WORKTREE_INTENT_ERROR_BYTES}
          )
        ),
        PRIMARY KEY (scope, scope_id, request_key)
      );
      CREATE INDEX IF NOT EXISTS worktree_creation_intents_recovery_idx
      ON worktree_creation_intents(state, created_at, environment_id);
      CREATE TABLE IF NOT EXISTS navigation_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991)
      );
      CREATE TABLE IF NOT EXISTS navigation_sections (
        id TEXT PRIMARY KEY CHECK(
          typeof(id) = 'text'
          AND length(CAST(id AS BLOB)) BETWEEN 1 AND ${NAVIGATION_SECTION_ID_BYTES}
        ),
        name TEXT NOT NULL CHECK(
          typeof(name) = 'text'
          AND length(trim(name)) BETWEEN 1 AND ${NAVIGATION_SECTION_NAME_CHARS}
        ),
        position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 9007199254740991),
        UNIQUE(position)
      );
      CREATE TABLE IF NOT EXISTS navigation_assignments (
        item_kind TEXT NOT NULL CHECK(item_kind IN ('project', 'thread')),
        item_id TEXT NOT NULL CHECK(
          typeof(item_id) = 'text'
          AND length(CAST(item_id AS BLOB)) BETWEEN 1 AND ${API_LIMITS.idempotencyKeyChars * 4}
        ),
        section_id TEXT NOT NULL REFERENCES navigation_sections(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 9007199254740991),
        PRIMARY KEY(item_kind, item_id),
        UNIQUE(section_id, position)
      );
      CREATE INDEX IF NOT EXISTS navigation_assignments_section_position_idx
      ON navigation_assignments(section_id, position, item_kind, item_id);
      CREATE TRIGGER IF NOT EXISTS navigation_project_delete_cleanup
      AFTER DELETE ON projects
      BEGIN
        DELETE FROM navigation_assignments WHERE item_kind = 'project' AND item_id = OLD.id;
        UPDATE navigation_state SET revision = revision + 1 WHERE singleton = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS navigation_thread_delete_cleanup
      AFTER DELETE ON threads
      BEGIN
        DELETE FROM navigation_assignments WHERE item_kind = 'thread' AND item_id = OLD.id;
        UPDATE navigation_state SET revision = revision + 1 WHERE singleton = 1;
      END;
    `);
    this.db.prepare("INSERT OR IGNORE INTO navigation_state (singleton, revision) VALUES (1, 1)").run();
    const worktreeIntentColumns = this.db.prepare(
      "PRAGMA table_info(worktree_creation_intents)",
    ).all() as DbRow[];
    if (!worktreeIntentColumns.some((column) => String(column.name) === "compensation_started_at")) {
      this.db.exec("ALTER TABLE worktree_creation_intents ADD COLUMN compensation_started_at TEXT");
    }
    const threadColumns = this.db.prepare("PRAGMA table_info(threads)").all() as DbRow[];
    if (!threadColumns.some((column) => String(column.name) === "mode")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN mode TEXT");
    }
    if (!threadColumns.some((column) => String(column.name) === "reasoning_effort")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN reasoning_effort TEXT DEFAULT 'default'");
    }
    if (!threadColumns.some((column) => String(column.name) === "provider_session_usage_json")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN provider_session_usage_json TEXT");
    }
    const threadCreationColumns = this.db.prepare("PRAGMA table_info(thread_creations)").all() as DbRow[];
    if (!threadCreationColumns.some((column) => String(column.name) === "request_fingerprint")) {
      this.db.exec("ALTER TABLE thread_creations ADD COLUMN request_fingerprint TEXT");
    }
    if (!threadCreationColumns.some((column) => String(column.name) === "initial_prompt")) {
      this.db.exec(`
        ALTER TABLE thread_creations ADD COLUMN initial_prompt TEXT CHECK(
          initial_prompt IS NULL OR (
            typeof(initial_prompt) = 'text'
            AND length(CAST(initial_prompt AS BLOB)) BETWEEN 1 AND ${MAX_THREAD_CREATION_PROMPT_BYTES}
          )
        )
      `);
    }
    const childSpawnColumns = this.db.prepare("PRAGMA table_info(child_spawns)").all() as DbRow[];
    if (!childSpawnColumns.some((column) => String(column.name) === "request_fingerprint")) {
      this.db.exec("ALTER TABLE child_spawns ADD COLUMN request_fingerprint TEXT");
    }
    if (!childSpawnColumns.some((column) => String(column.name) === "initial_task")) {
      this.db.exec(`
        ALTER TABLE child_spawns ADD COLUMN initial_task TEXT CHECK(
          initial_task IS NULL OR (
            typeof(initial_task) = 'text'
            AND length(CAST(initial_task AS BLOB)) BETWEEN 1 AND ${MAX_CHILD_SPAWN_TASK_BYTES}
          )
        )
      `);
    }
    if (!childSpawnColumns.some((column) => String(column.name) === "queue_turn_id")) {
      this.db.exec("ALTER TABLE child_spawns ADD COLUMN queue_turn_id TEXT REFERENCES queued_turns(id) ON DELETE SET NULL");
    }
    if (!childSpawnColumns.some((column) => String(column.name) === "delivery_client_message_id")) {
      this.db.exec("ALTER TABLE child_spawns ADD COLUMN delivery_client_message_id TEXT");
    }
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS child_spawns_target_idx ON child_spawns(target_thread_id)");
    this.db.exec(`
      UPDATE threads SET reasoning_effort = 'default'
      WHERE reasoning_effort IS NULL
        OR reasoning_effort NOT IN ('default', 'none', 'low', 'medium', 'high', 'xhigh');
    `);
    // Before explicit chat existed, every root was presented as a Chief and
    // every parented thread was a child. Preserve that product behavior. The
    // unconditional repair also completes an interrupted nullable migration.
    this.db.exec(`
      UPDATE threads
      SET mode = CASE WHEN parent_id IS NULL THEN 'chief' ELSE 'child' END
      WHERE mode IS NULL OR mode NOT IN ('chat', 'chief', 'child');
    `);
    // Keep the transcript cursor independent from SQLite's implicit rowid.
    // Legacy databases are backfilled exactly once from rowid; the transaction
    // makes an interrupted ALTER/backfill/index installation fully retryable.
    this.db.exec("BEGIN IMMEDIATE");
    let messageMigrationOpen = true;
    try {
      const messageColumns = this.db.prepare("PRAGMA table_info(messages)").all() as DbRow[];
      if (!messageColumns.some((column) => String(column.name) === "client_message_id")) {
        this.db.exec("ALTER TABLE messages ADD COLUMN client_message_id TEXT");
      }
      if (!messageColumns.some((column) => String(column.name) === "request_fingerprint")) {
        this.db.exec("ALTER TABLE messages ADD COLUMN request_fingerprint TEXT");
      }
      if (!messageColumns.some((column) => String(column.name) === "sequence")) {
        this.db.exec("ALTER TABLE messages ADD COLUMN sequence INTEGER");
      }
      const messageIndexes = this.db.prepare("PRAGMA index_list(messages)").all() as DbRow[];
      const hasSequenceIndex = messageIndexes.some(
        (index) => String(index.name) === "messages_thread_sequence_idx",
      );
      this.db.exec(hasSequenceIndex
        ? "UPDATE messages SET sequence = rowid WHERE sequence IS NULL"
        : "UPDATE messages SET sequence = rowid");
      const invalidSequence = this.db.prepare(`
        SELECT COUNT(*) AS count FROM messages
        WHERE typeof(sequence) != 'integer'
          OR sequence < 1
          OR sequence > ${MAX_MESSAGE_SEQUENCE}
      `).get() as { count: number };
      if (Number(invalidSequence.count) > 0) {
        throw new Error("Invalid persisted message.sequence values; refusing unsafe transcript migration");
      }
      this.db.exec(`
        DROP INDEX IF EXISTS messages_thread_idx;
        CREATE UNIQUE INDEX IF NOT EXISTS messages_thread_sequence_idx
        ON messages(thread_id, sequence);
        CREATE INDEX IF NOT EXISTS messages_thread_role_sequence_idx
        ON messages(thread_id, role, sequence DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS messages_thread_client_id_idx
        ON messages(thread_id, client_message_id)
        WHERE client_message_id IS NOT NULL;
        CREATE TRIGGER IF NOT EXISTS messages_sequence_insert_guard
        BEFORE INSERT ON messages
        WHEN typeof(NEW.sequence) != 'integer'
          OR NEW.sequence < 1
          OR NEW.sequence > ${MAX_MESSAGE_SEQUENCE}
        BEGIN
          SELECT RAISE(ABORT, 'invalid message sequence');
        END;
        CREATE TRIGGER IF NOT EXISTS messages_sequence_update_guard
        BEFORE UPDATE OF sequence ON messages
        WHEN typeof(NEW.sequence) != 'integer'
          OR NEW.sequence < 1
          OR NEW.sequence > ${MAX_MESSAGE_SEQUENCE}
        BEGIN
          SELECT RAISE(ABORT, 'invalid message sequence');
        END;
      `);
      this.db.exec("COMMIT");
      messageMigrationOpen = false;
    } catch (error) {
      if (messageMigrationOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the migration failure */ }
      }
      throw error;
    }
    this.db.exec(`
      INSERT OR IGNORE INTO thread_message_sequences (thread_id, next_sequence)
      SELECT thread_id, MIN(${MAX_MESSAGE_SEQUENCE}, COALESCE(MAX(sequence), 0) + 1)
      FROM messages GROUP BY thread_id
    `);
    // Install after legacy `sequence` migration: old databases may predate that
    // column, while every search record needs its stable message position.
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS messages_history_search_ai
      AFTER INSERT ON messages
      WHEN new.role IN ('user', 'assistant') AND json_valid(new.blocks_json)
      BEGIN
        INSERT OR IGNORE INTO message_search_records (
          message_id, thread_id, project_id, message_sequence, role, content
        )
        SELECT new.id, new.thread_id, threads.project_id, new.sequence, new.role,
          (SELECT group_concat(json_extract(value, '$.text'), ' ')
            FROM json_each(new.blocks_json)
            WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.type') END = 'text'
              AND typeof(CASE WHEN type = 'object' THEN json_extract(value, '$.text') END) = 'text')
        FROM threads
        WHERE threads.id = new.thread_id
          AND length(COALESCE((SELECT group_concat(json_extract(value, '$.text'), ' ')
            FROM json_each(new.blocks_json)
            WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.type') END = 'text'
              AND typeof(CASE WHEN type = 'object' THEN json_extract(value, '$.text') END) = 'text'), '')) > 0;
      END;
      CREATE TRIGGER IF NOT EXISTS messages_history_search_ad
      AFTER DELETE ON messages BEGIN
        DELETE FROM message_search_records WHERE message_id = old.id;
      END;
    `);
    const searchIndexReady = this.db.prepare(
      "SELECT value FROM message_search_state WHERE key = 'v1'",
    ).get() as DbRow | undefined;
    if (searchIndexReady?.value !== "ready") {
      // Backfill within SQLite rather than materialising an arbitrary transcript
      // in JavaScript. `json_valid` leaves malformed legacy payloads out of the
      // index; they remain readable through the existing fail-closed transcript
      // path and cannot poison every startup/search request. The ready marker is
      // committed only after the FTS rebuild, so an interrupted first migration
      // retries safely on the next Store open instead of silently missing rows.
      this.db.exec("BEGIN IMMEDIATE");
      let searchMigrationOpen = true;
      try {
        this.db.exec(`
          INSERT OR IGNORE INTO message_search_records (
            message_id, thread_id, project_id, message_sequence, role, content
          )
          SELECT messages.id, messages.thread_id, threads.project_id, messages.sequence,
            messages.role,
            (SELECT group_concat(json_extract(value, '$.text'), ' ')
              FROM json_each(messages.blocks_json)
              WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.type') END = 'text'
                AND typeof(CASE WHEN type = 'object' THEN json_extract(value, '$.text') END) = 'text')
          FROM messages
          JOIN threads ON threads.id = messages.thread_id
          WHERE messages.role IN ('user', 'assistant')
            AND json_valid(messages.blocks_json)
            AND length(COALESCE((SELECT group_concat(json_extract(value, '$.text'), ' ')
              FROM json_each(messages.blocks_json)
              WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.type') END = 'text'
                AND typeof(CASE WHEN type = 'object' THEN json_extract(value, '$.text') END) = 'text'), '')) > 0;
        `);
        this.db.exec("INSERT INTO message_search_fts(message_search_fts) VALUES ('rebuild')");
        this.db.prepare("INSERT OR REPLACE INTO message_search_state (key, value) VALUES ('v1', 'ready')").run();
        this.db.exec("COMMIT");
        searchMigrationOpen = false;
      } catch (error) {
        if (searchMigrationOpen) {
          try { this.db.exec("ROLLBACK"); } catch { /* preserve the migration failure */ }
        }
        throw error;
      }
    }
    const queuedTurnColumns = this.db.prepare("PRAGMA table_info(queued_turns)").all() as DbRow[];
    if (!queuedTurnColumns.some((column) => String(column.name) === "status")) {
      this.db.exec("ALTER TABLE queued_turns ADD COLUMN status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'failed', 'delivered'))");
    }
    if (!queuedTurnColumns.some((column) => String(column.name) === "error_code")) {
      this.db.exec("ALTER TABLE queued_turns ADD COLUMN error_code TEXT");
    }
    if (!queuedTurnColumns.some((column) => String(column.name) === "last_error")) {
      this.db.exec("ALTER TABLE queued_turns ADD COLUMN last_error TEXT");
    }
    if (!queuedTurnColumns.some((column) => String(column.name) === "delivered_message_id")) {
      this.db.exec("ALTER TABLE queued_turns ADD COLUMN delivered_message_id TEXT");
    }
    if (!queuedTurnColumns.some((column) => String(column.name) === "request_fingerprint")) {
      this.db.exec("ALTER TABLE queued_turns ADD COLUMN request_fingerprint TEXT");
    }
    if (!queuedTurnColumns.some((column) => String(column.name) === "revision")) {
      this.db.exec("ALTER TABLE queued_turns ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 9007199254740991)");
    }
    if (!queuedTurnColumns.some((column) => String(column.name) === "edit_lease_id")) {
      this.db.exec("ALTER TABLE queued_turns ADD COLUMN edit_lease_id TEXT");
    }
    if (!queuedTurnColumns.some((column) => String(column.name) === "edit_lease_expires_at")) {
      this.db.exec("ALTER TABLE queued_turns ADD COLUMN edit_lease_expires_at TEXT");
    }
    const queuedTurnThreadIndexColumns = this.db.prepare(
      "PRAGMA index_info(queued_turns_thread_idx)",
    ).all() as DbRow[];
    if (queuedTurnThreadIndexColumns.length !== 1
      || String(queuedTurnThreadIndexColumns[0]?.name) !== "thread_id") {
      // Older releases used the same index name for (thread_id, created_at).
      // IF NOT EXISTS above cannot repair that shape, and ORDER BY rowid then
      // spills FIFO reads into a temporary B-tree. Rebuilding only the index
      // preserves every queued row and restores rowid-ordered range scans.
      this.db.exec(`
        DROP INDEX IF EXISTS queued_turns_thread_idx;
        CREATE INDEX queued_turns_thread_idx ON queued_turns(thread_id);
      `);
    }
    const forkColumns = this.db.prepare("PRAGMA table_info(thread_forks)").all() as DbRow[];
    if (!forkColumns.some((column) => String(column.name) === "request_fingerprint")) {
      this.db.exec("ALTER TABLE thread_forks ADD COLUMN request_fingerprint TEXT");
    }
    const environmentCreationColumns = this.db.prepare("PRAGMA table_info(environment_creations)").all() as DbRow[];
    if (!environmentCreationColumns.some((column) => String(column.name) === "request_fingerprint")) {
      this.db.exec("ALTER TABLE environment_creations ADD COLUMN request_fingerprint TEXT");
    }
    this.db.exec(`
      UPDATE queued_turns
      SET status = 'failed', error_code = '${QUEUE_QUARANTINE_CODE}',
          last_error = '${QUEUE_QUARANTINE_MESSAGE.replaceAll("'", "''")}',
          delivered_message_id = NULL, edit_lease_id = NULL, edit_lease_expires_at = NULL,
          revision = CASE WHEN typeof(revision) = 'integer' AND revision BETWEEN 1 AND ${MAX_QUEUE_VERSION - 1}
            THEN revision + 1 ELSE 1 END,
          updated_at = COALESCE(updated_at, created_at)
      WHERE status IS NULL OR status NOT IN ('pending', 'failed', 'delivered');
      UPDATE queued_turns SET client_message_id = 'queue:' || id
      WHERE client_message_id IS NULL;
      UPDATE queued_turns
      SET status = 'failed', error_code = '${QUEUE_QUARANTINE_CODE}',
          last_error = '${QUEUE_QUARANTINE_MESSAGE.replaceAll("'", "''")}',
          delivered_message_id = NULL, edit_lease_id = NULL, edit_lease_expires_at = NULL,
          revision = CASE WHEN typeof(revision) = 'integer' AND revision BETWEEN 1 AND ${MAX_QUEUE_VERSION - 1}
            THEN revision + 1 ELSE 1 END,
          updated_at = COALESCE(updated_at, created_at)
      WHERE error_code IS NOT '${QUEUE_QUARANTINE_CODE}'
        AND ${INVALID_QUEUED_ROW_SQL};
    `);
  }

  private recoverInterruptedThreads(): void {
    this.db.prepare(`
      UPDATE threads
      SET status = 'error', last_error = 'Запуск прерван перезапуском ff', updated_at = ?
      WHERE status IN ('running', 'waiting_permission')
    `).run(new Date().toISOString());
  }

  close(): void {
    if (this.closed) return;
    // Release through the still-open connection. If release fails, leave the
    // database open so callers can retry instead of stranding a live-PID row.
    this.releaseLock();
    this.db.close();
    this.closed = true;
  }

  createProject(project: Project): Project {
    this.db.prepare(`
      INSERT INTO projects (id, name, path, default_provider_id, default_model, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      project.id,
      project.name,
      project.path,
      project.defaultProviderId ?? null,
      project.defaultModel ?? null,
      project.createdAt,
      project.updatedAt,
    );
    return project;
  }

  updateProject(project: Project): Project {
    this.db.prepare(`
      UPDATE projects SET name = ?, path = ?, default_provider_id = ?, default_model = ?, updated_at = ?
      WHERE id = ?
    `).run(
      project.name,
      project.path,
      project.defaultProviderId ?? null,
      project.defaultModel ?? null,
      project.updatedAt,
      project.id,
    );
    return project;
  }

  getProject(id: string): Project | undefined {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as DbRow | undefined;
    return row ? projectFromRow(row) : undefined;
  }

  listProjects(): Project[] {
    return (this.db.prepare("SELECT * FROM projects ORDER BY updated_at DESC").all() as DbRow[]).map(projectFromRow);
  }

  /**
   * Per-ff-instance visual organization. It deliberately stores only placement
   * metadata: project ownership and the canonical thread parent tree are never
   * rewritten by sidebar operations.
   */
  getNavigationState(): NavigationStateResponse {
    const row = this.db.prepare("SELECT revision FROM navigation_state WHERE singleton = 1").get() as DbRow | undefined;
    const revision = Number(row?.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new Error("Invalid persisted navigation revision");
    }
    const sections = (this.db.prepare(
      "SELECT id, name, position FROM navigation_sections ORDER BY position, id",
    ).all() as DbRow[]).map((section): NavigationSection => ({
      id: String(section.id),
      name: String(section.name),
      position: Number(section.position),
    }));
    const assignments = (this.db.prepare(`
      SELECT item_kind, item_id, section_id, position
      FROM navigation_assignments
      ORDER BY section_id, position, item_kind, item_id
    `).all() as DbRow[]).map((assignment): NavigationAssignment => ({
      itemKind: assignment.item_kind === "project" ? "project" : "thread",
      itemId: String(assignment.item_id),
      sectionId: String(assignment.section_id),
      position: Number(assignment.position),
    }));
    return { revision, sections, assignments };
  }

  createNavigationSection(expectedRevision: number, name: string): NavigationStateResponse {
    const normalizedName = this.navigationSectionName(name);
    return this.withNavigationMutation(expectedRevision, () => {
      const position = Number((this.db.prepare(
        "SELECT COALESCE(MAX(position), -1) + 1 AS position FROM navigation_sections",
      ).get() as DbRow).position);
      if (!Number.isSafeInteger(position) || position < 0) throw new Error("Navigation section position overflow");
      const count = Number((this.db.prepare("SELECT COUNT(*) AS count FROM navigation_sections").get() as DbRow).count);
      if (!Number.isSafeInteger(count) || count >= NAVIGATION_MAX_SECTIONS) {
        throw new NavigationConflictError("navigation_invalid_layout", `At most ${NAVIGATION_MAX_SECTIONS} custom sections are allowed`);
      }
      // UUID is generated by the daemon; callers cannot choose an identifier
      // that might collide with an internal/default section.
      this.db.prepare("INSERT INTO navigation_sections (id, name, position) VALUES (?, ?, ?)").run(
        `navsec_${randomUUID()}`,
        normalizedName,
        position,
      );
    });
  }

  renameNavigationSection(expectedRevision: number, sectionId: string, name: string): NavigationStateResponse {
    this.assertNavigationSectionId(sectionId);
    const normalizedName = this.navigationSectionName(name);
    return this.withNavigationMutation(expectedRevision, () => {
      const changed = Number(this.db.prepare("UPDATE navigation_sections SET name = ? WHERE id = ?").run(
        normalizedName,
        sectionId,
      ).changes);
      if (changed !== 1) throw new NavigationSectionNotFoundError(sectionId);
    });
  }

  /** Deleting a custom section cascades only visual placements back to default. */
  deleteNavigationSection(expectedRevision: number, sectionId: string): NavigationStateResponse {
    this.assertNavigationSectionId(sectionId);
    return this.withNavigationMutation(expectedRevision, () => {
      const changed = Number(this.db.prepare("DELETE FROM navigation_sections WHERE id = ?").run(sectionId).changes);
      if (changed !== 1) throw new NavigationSectionNotFoundError(sectionId);
      this.renumberNavigationSections();
    });
  }

  /** Atomically replaces ordering and placements after validating the full snapshot. */
  updateNavigationLayout(mutation: NavigationLayoutMutation): NavigationStateResponse {
    this.assertNavigationLayoutMutation(mutation);
    return this.withNavigationMutation(mutation.expectedRevision, () => {
      const actualSections = (this.db.prepare("SELECT id FROM navigation_sections ORDER BY position, id").all() as DbRow[])
        .map((row) => String(row.id));
      const expectedIds = new Set(actualSections);
      if (mutation.sectionIds.length !== actualSections.length
        || mutation.sectionIds.some((id) => !expectedIds.delete(id))) {
        throw new NavigationConflictError(
          "navigation_invalid_layout",
          "sectionIds must contain every existing custom section exactly once",
        );
      }

      const sectionIds = new Set(mutation.sectionIds);
      const assignedProjects = new Set<string>();
      const assignedThreadProjects = new Map<string, string>();
      for (const assignment of mutation.assignments) {
        if (!sectionIds.has(assignment.sectionId)) {
          throw new NavigationConflictError("navigation_invalid_layout", "A placement references an unknown custom section");
        }
        if (assignment.itemKind === "project") {
          const project = this.db.prepare("SELECT id FROM projects WHERE id = ?").get(assignment.itemId) as DbRow | undefined;
          if (!project) throw new NavigationConflictError("navigation_invalid_layout", "A placement references a missing project");
          assignedProjects.add(assignment.itemId);
          continue;
        }
        const thread = this.db.prepare(
          "SELECT id, project_id, parent_id FROM threads WHERE id = ?",
        ).get(assignment.itemId) as DbRow | undefined;
        if (!thread) throw new NavigationConflictError("navigation_invalid_layout", "A placement references a missing thread");
        if (thread.parent_id !== null && thread.parent_id !== undefined) {
          throw new NavigationConflictError(
            "navigation_invalid_layout",
            "Child threads inherit their root thread placement and cannot be moved independently",
          );
        }
        assignedThreadProjects.set(assignment.itemId, String(thread.project_id));
      }
      for (const projectId of assignedThreadProjects.values()) {
        if (assignedProjects.has(projectId)) {
          throw new NavigationConflictError(
            "navigation_invalid_layout",
            "A project and one of its root threads cannot both have custom placement",
          );
        }
      }

      this.db.prepare("DELETE FROM navigation_assignments").run();
      this.makeNavigationSectionPositionsTemporary();
      const updateSection = this.db.prepare("UPDATE navigation_sections SET position = ? WHERE id = ?");
      mutation.sectionIds.forEach((id, position) => updateSection.run(position, id));
      const insertAssignment = this.db.prepare(`
        INSERT INTO navigation_assignments (item_kind, item_id, section_id, position)
        VALUES (?, ?, ?, ?)
      `);
      for (const assignment of mutation.assignments) {
        insertAssignment.run(assignment.itemKind, assignment.itemId, assignment.sectionId, assignment.position);
      }
    });
  }

  private withNavigationMutation(expectedRevision: number, mutation: () => void): NavigationStateResponse {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new NavigationConflictError("navigation_invalid_layout", "expectedRevision must be a positive safe integer");
    }
    let transactionOpen = false;
    this.db.exec("BEGIN IMMEDIATE");
    transactionOpen = true;
    try {
      const current = Number((this.db.prepare(
        "SELECT revision FROM navigation_state WHERE singleton = 1",
      ).get() as DbRow | undefined)?.revision);
      if (!Number.isSafeInteger(current) || current < 1) throw new Error("Invalid persisted navigation revision");
      if (current !== expectedRevision) {
        throw new NavigationConflictError(
          "navigation_revision_conflict",
          "Sidebar organization changed in another window; refresh before trying again",
        );
      }
      mutation();
      if (current >= Number.MAX_SAFE_INTEGER) throw new Error("Navigation revision overflow");
      const changed = Number(this.db.prepare(
        "UPDATE navigation_state SET revision = ? WHERE singleton = 1 AND revision = ?",
      ).run(current + 1, current).changes);
      if (changed !== 1) throw new NavigationConflictError("navigation_revision_conflict", "Sidebar organization changed concurrently");
      this.db.exec("COMMIT");
      transactionOpen = false;
      return this.getNavigationState();
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  private navigationSectionName(value: unknown): string {
    if (typeof value !== "string") {
      throw new NavigationConflictError("navigation_invalid_layout", "Section name must be a string");
    }
    const name = value.trim();
    if (!name || Array.from(name).length > NAVIGATION_SECTION_NAME_CHARS) {
      throw new NavigationConflictError(
        "navigation_invalid_layout",
        `Section name must contain 1-${NAVIGATION_SECTION_NAME_CHARS} characters`,
      );
    }
    return name;
  }

  private assertNavigationSectionId(value: unknown): asserts value is string {
    if (typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > NAVIGATION_SECTION_ID_BYTES) {
      throw new NavigationConflictError("navigation_invalid_layout", "Section id is invalid");
    }
  }

  private assertNavigationLayoutMutation(value: NavigationLayoutMutation): void {
    if (!value || typeof value !== "object" || !Array.isArray(value.sectionIds) || !Array.isArray(value.assignments)) {
      throw new NavigationConflictError("navigation_invalid_layout", "Navigation layout must contain sectionIds and assignments arrays");
    }
    if (value.sectionIds.length > NAVIGATION_MAX_SECTIONS || value.assignments.length > NAVIGATION_MAX_ASSIGNMENTS) {
      throw new NavigationConflictError("navigation_invalid_layout", "Navigation layout exceeds its safe size limit");
    }
    const sectionIds = new Set<string>();
    for (const id of value.sectionIds) {
      this.assertNavigationSectionId(id);
      if (sectionIds.has(id)) throw new NavigationConflictError("navigation_invalid_layout", "Section ids must be unique");
      sectionIds.add(id);
    }
    const assigned = new Set<string>();
    const positions = new Map<string, Set<number>>();
    for (const assignment of value.assignments) {
      if (!assignment || typeof assignment !== "object"
        || (assignment.itemKind !== "project" && assignment.itemKind !== "thread")) {
        throw new NavigationConflictError("navigation_invalid_layout", "Navigation assignment kind is invalid");
      }
      if (typeof assignment.itemId !== "string" || !assignment.itemId
        || Buffer.byteLength(assignment.itemId, "utf8") > API_LIMITS.idempotencyKeyChars * 4) {
        throw new NavigationConflictError("navigation_invalid_layout", "Navigation assignment item id is invalid");
      }
      this.assertNavigationSectionId(assignment.sectionId);
      if (!Number.isSafeInteger(assignment.position) || assignment.position < 0) {
        throw new NavigationConflictError("navigation_invalid_layout", "Navigation assignment position is invalid");
      }
      const key = `${assignment.itemKind}\0${assignment.itemId}`;
      if (assigned.has(key)) throw new NavigationConflictError("navigation_invalid_layout", "An item may have one custom placement");
      assigned.add(key);
      const group = positions.get(assignment.sectionId) ?? new Set<number>();
      if (group.has(assignment.position)) {
        throw new NavigationConflictError("navigation_invalid_layout", "Items in a section must have unique positions");
      }
      group.add(assignment.position);
      positions.set(assignment.sectionId, group);
    }
    for (const group of positions.values()) {
      for (let index = 0; index < group.size; index += 1) {
        if (!group.has(index)) {
          throw new NavigationConflictError("navigation_invalid_layout", "Item positions must be contiguous from zero");
        }
      }
    }
  }

  private renumberNavigationSections(): void {
    const sections = this.db.prepare("SELECT id FROM navigation_sections ORDER BY position, id").all() as DbRow[];
    this.makeNavigationSectionPositionsTemporary();
    const update = this.db.prepare("UPDATE navigation_sections SET position = ? WHERE id = ?");
    sections.forEach((section, position) => update.run(position, String(section.id)));
  }

  private makeNavigationSectionPositionsTemporary(): void {
    const max = Number((this.db.prepare(
      "SELECT COALESCE(MAX(position), -1) AS position FROM navigation_sections",
    ).get() as DbRow).position);
    if (!Number.isSafeInteger(max) || max < -1 || max > Math.floor((Number.MAX_SAFE_INTEGER - 1) / 2)) {
      throw new Error("Navigation section position overflow");
    }
    this.db.prepare("UPDATE navigation_sections SET position = position + ?").run(max + 1);
  }

  /** Bounded descending keyset page used by the public project list route. */
  listProjectsPage(options: {
    limit: number;
    cursor?: ProjectListKeyset;
  }): ProjectListPage {
    const { limit, cursor } = options;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > API_LIMITS.projectListPageMax) {
      throw new RangeError(`Project page limit must be between 1 and ${API_LIMITS.projectListPageMax}`);
    }
    if (cursor && (
      !cursor.updatedAt
      || cursor.updatedAt.length > 128
      || !cursor.id
      || cursor.id.length > API_LIMITS.idempotencyKeyChars
    )) {
      throw new TypeError("Project page cursor is invalid");
    }
    const fetchLimit = limit + 1;
    const rows = cursor
      ? this.db.prepare(`
          SELECT * FROM projects
          WHERE updated_at < ? OR (updated_at = ? AND id < ?)
          ORDER BY updated_at DESC, id DESC
          LIMIT ?
        `).all(cursor.updatedAt, cursor.updatedAt, cursor.id, fetchLimit) as DbRow[]
      : this.db.prepare(`
          SELECT * FROM projects
          ORDER BY updated_at DESC, id DESC
          LIMIT ?
        `).all(fetchLimit) as DbRow[];
    const hasMore = rows.length > limit;
    const projects = rows.slice(0, limit).map(projectFromRow);
    const last = hasMore ? projects.at(-1) : undefined;
    return {
      projects,
      hasMore,
      ...(last ? { nextCursor: { updatedAt: last.updatedAt, id: last.id } } : {}),
    };
  }

  deleteProject(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM projects WHERE id = ?").run(id).changes) > 0;
  }

  /** A project must retain every Git recovery marker until cleanup is complete. */
  hasUnretiredWorktreeCreationIntent(projectId: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS active
      FROM worktree_creation_intents
      WHERE project_id = ? AND state <> 'compensated'
      LIMIT 1
    `).get(projectId) as { active: number } | undefined;
    return row?.active === 1;
  }

  createEnvironment(environment: Environment): Environment {
    this.db.prepare(`
      INSERT INTO environments (id, project_id, kind, path, branch, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      environment.id,
      environment.projectId,
      environment.kind,
      environment.path,
      environment.branch ?? null,
      environment.createdAt,
    );
    return environment;
  }

  getEnvironment(id: string): Environment | undefined {
    const row = this.db.prepare("SELECT * FROM environments WHERE id = ?").get(id) as DbRow | undefined;
    return row ? environmentFromRow(row) : undefined;
  }

  listEnvironments(projectId?: string): Environment[] {
    const rows = projectId
      ? this.db.prepare("SELECT * FROM environments WHERE project_id = ? ORDER BY created_at").all(projectId)
      : this.db.prepare("SELECT * FROM environments ORDER BY created_at").all();
    return (rows as DbRow[]).map(environmentFromRow);
  }

  deleteEnvironment(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM environments WHERE id = ?").run(id).changes) > 0;
  }

  /**
   * Atomically retire the durable creation marker when an operator removes an
   * already claimed worktree. Git removal happens before this commit.
   */
  deleteEnvironmentAndRetireWorktreeIntent(id: string): boolean {
    let transactionOpen = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      const environment = this.getEnvironment(id);
      if (!environment) {
        this.db.exec("COMMIT");
        transactionOpen = false;
        return false;
      }
      const intent = this.getWorktreeCreationIntentByEnvironment(id);
      if (intent && intent.state !== "claimed" && intent.state !== "compensated") {
        throw new WorktreeCreationIntentConflictError(
          "worktree_intent_state_conflict",
          `Worktree environment ${id} cannot be deleted while its intent is ${intent.state}`,
        );
      }
      if (this.findThreadByEnvironmentId(id)) {
        throw new WorktreeCreationIntentConflictError(
          "worktree_intent_state_conflict",
          `Worktree environment ${id} still has a thread owner`,
        );
      }
      if (intent?.state === "claimed") {
        this.updateWorktreeCreationIntentState(
          {
            scope: intent.scope,
            scopeId: intent.scopeId,
            requestKey: intent.requestKey,
            requestFingerprint: intent.requestFingerprint,
          },
          ["claimed"],
          "compensated",
          undefined,
          "Worktree removed explicitly",
        );
      }
      const deleted = Number(this.db.prepare("DELETE FROM environments WHERE id = ?").run(id).changes) > 0;
      this.db.exec("COMMIT");
      transactionOpen = false;
      return deleted;
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  getWorktreeCreationIntent(
    scope: WorktreeIntentScope,
    scopeId: string,
    requestKey: string,
  ): WorktreeCreationIntent | undefined {
    const row = this.db.prepare(`
      SELECT * FROM worktree_creation_intents
      WHERE scope = ? AND scope_id = ? AND request_key = ?
    `).get(scope, scopeId, requestKey) as DbRow | undefined;
    return row ? worktreeIntentFromRow(row) : undefined;
  }

  getWorktreeCreationIntentByEnvironment(environmentId: string): WorktreeCreationIntent | undefined {
    const row = this.db.prepare(`
      SELECT * FROM worktree_creation_intents WHERE environment_id = ?
    `).get(environmentId) as DbRow | undefined;
    return row ? worktreeIntentFromRow(row) : undefined;
  }

  /**
   * Persist the complete plan before Git mutation. The identity tuple is the
   * idempotency key; a replay only succeeds when every immutable field is
   * byte-for-byte identical.
   */
  createOrGetWorktreeCreationIntent(
    candidate: WorktreeCreationIntent,
  ): WorktreeCreationIntentClaim {
    assertWorktreeCreationIntent(candidate, true);
    let transactionOpen = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      const replay = this.getWorktreeCreationIntent(
        candidate.scope,
        candidate.scopeId,
        candidate.requestKey,
      );
      if (replay) {
        if (!sameWorktreeIntentPlan(replay, candidate)) {
          throw new WorktreeCreationIntentConflictError(
            "worktree_intent_payload_mismatch",
            "Worktree creation request key was reused with a different plan or payload",
          );
        }
        this.db.exec("COMMIT");
        transactionOpen = false;
        return { intent: replay, created: false };
      }
      this.db.prepare(`
        INSERT INTO worktree_creation_intents (
          scope, scope_id, request_key, client_request_id, request_fingerprint,
          project_id, environment_id, environment_path, branch, expected_head,
          created_at, state, owner_id, last_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', NULL, NULL)
      `).run(
        candidate.scope,
        candidate.scopeId,
        candidate.requestKey,
        candidate.clientRequestId ?? null,
        candidate.requestFingerprint,
        candidate.environment.projectId,
        candidate.environment.id,
        candidate.environment.path,
        candidate.environment.branch!,
        candidate.expectedHead,
        candidate.environment.createdAt,
      );
      this.db.exec("COMMIT");
      transactionOpen = false;
      return { intent: candidate, created: true };
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  private requireExactWorktreeCreationIntent(
    key: WorktreeCreationIntentKey,
  ): WorktreeCreationIntent {
    const intent = this.getWorktreeCreationIntent(key.scope, key.scopeId, key.requestKey);
    if (!intent) {
      throw new WorktreeCreationIntentConflictError(
        "worktree_intent_state_conflict",
        "Worktree creation intent does not exist",
      );
    }
    assertExactWorktreeIntentKey(intent, key);
    return intent;
  }

  private updateWorktreeCreationIntentState(
    key: WorktreeCreationIntentKey,
    expectedStates: readonly WorktreeIntentState[],
    state: WorktreeIntentState,
    ownerId?: string,
    error?: string,
  ): WorktreeCreationIntent {
    const current = this.requireExactWorktreeCreationIntent(key);
    if (current.state === state
      && current.ownerId === ownerId
      && (state !== "blocked" || current.error === error)) {
      return current;
    }
    if (!expectedStates.includes(current.state)) {
      throw new WorktreeCreationIntentConflictError(
        "worktree_intent_state_conflict",
        `Worktree creation intent cannot transition from ${current.state} to ${state}`,
      );
    }
    if (state === "claimed" && current.compensationStartedAt) {
      throw new WorktreeCreationIntentConflictError(
        "worktree_intent_state_conflict",
        "Worktree creation intent is being compensated and cannot accept an owner",
      );
    }
    const placeholders = expectedStates.map(() => "?").join(", ");
    const result = this.db.prepare(`
      UPDATE worktree_creation_intents
      SET state = ?, owner_id = ?, last_error = ?,
          compensation_started_at = CASE
            WHEN ? = 'environment_ready' THEN compensation_started_at
            ELSE NULL
          END
      WHERE scope = ? AND scope_id = ? AND request_key = ?
        AND request_fingerprint = ? AND state IN (${placeholders})
        AND (? <> 'claimed' OR compensation_started_at IS NULL)
    `).run(
      state,
      ownerId ?? null,
      error ?? null,
      state,
      key.scope,
      key.scopeId,
      key.requestKey,
      key.requestFingerprint,
      ...expectedStates,
      state,
    );
    if (Number(result.changes) !== 1) {
      throw new WorktreeCreationIntentConflictError(
        "worktree_intent_state_conflict",
        "Worktree creation intent changed concurrently",
      );
    }
    return this.requireExactWorktreeCreationIntent(key);
  }

  markWorktreeCreationIntentEnvironmentReady(
    key: WorktreeCreationIntentKey,
  ): WorktreeCreationIntent {
    const intent = this.requireExactWorktreeCreationIntent(key);
    const environment = this.getEnvironment(intent.environment.id);
    if (!environment || !sameEnvironmentIdentity(environment, intent.environment)) {
      throw new WorktreeCreationIntentConflictError(
        "worktree_intent_state_conflict",
        "The exact planned environment has not been persisted",
      );
    }
    if (intent.compensationStartedAt) {
      throw new WorktreeCreationIntentConflictError(
        "worktree_intent_state_conflict",
        "Worktree creation intent is being compensated",
      );
    }
    if (intent.state === "claimed") return intent;
    return this.updateWorktreeCreationIntentState(
      key,
      ["planned", "environment_ready"],
      "environment_ready",
    );
  }

  /**
   * Atomically close owner admission before any asynchronous Git removal.
   * Re-entry after a crash is allowed only for the exact same durable plan.
   */
  beginWorktreeCompensation(
    key: WorktreeCreationIntentKey,
    startedAt = new Date().toISOString(),
  ): WorktreeCreationIntent {
    let transactionOpen = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      const intent = this.requireExactWorktreeCreationIntent(key);
      if (intent.state !== "planned" && intent.state !== "environment_ready") {
        throw new WorktreeCreationIntentConflictError(
          "worktree_intent_state_conflict",
          `Worktree creation intent cannot be compensated from ${intent.state}`,
        );
      }
      if (this.findThreadByEnvironmentId(intent.environment.id)) {
        throw new WorktreeCreationIntentConflictError(
          "worktree_intent_state_conflict",
          `Worktree environment ${intent.environment.id} already has a thread owner`,
        );
      }
      if (!intent.compensationStartedAt) {
        if (!startedAt || startedAt.length > 128 || !Number.isFinite(Date.parse(startedAt))) {
          throw new TypeError("Worktree compensation timestamp is invalid");
        }
        const result = this.db.prepare(`
          UPDATE worktree_creation_intents
          SET compensation_started_at = ?
          WHERE scope = ? AND scope_id = ? AND request_key = ?
            AND request_fingerprint = ?
            AND state IN ('planned', 'environment_ready')
            AND compensation_started_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM threads
              WHERE threads.environment_id = worktree_creation_intents.environment_id
            )
        `).run(startedAt, key.scope, key.scopeId, key.requestKey, key.requestFingerprint);
        if (Number(result.changes) !== 1) {
          throw new WorktreeCreationIntentConflictError(
            "worktree_intent_state_conflict",
            "Worktree compensation could not acquire its durable owner barrier",
          );
        }
      }
      this.db.exec("COMMIT");
      transactionOpen = false;
      return this.requireExactWorktreeCreationIntent(key);
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  /** Retry is permitted only after safe compensation; blocked plans stay closed. */
  resumeCompensatedWorktreeCreationIntent(
    key: WorktreeCreationIntentKey,
  ): WorktreeCreationIntent {
    return this.updateWorktreeCreationIntentState(key, ["compensated"], "planned");
  }

  blockWorktreeCreationIntent(
    key: WorktreeCreationIntentKey,
    error: string,
  ): WorktreeCreationIntent {
    const boundedError = boundedPersistedString(error || "Worktree recovery failed closed", MAX_WORKTREE_INTENT_ERROR_BYTES);
    const current = this.requireExactWorktreeCreationIntent(key);
    if (current.state === "blocked") return current;
    return this.updateWorktreeCreationIntentState(
      key,
      ["planned", "environment_ready"],
      "blocked",
      undefined,
      boundedError,
    );
  }

  compensateWorktreeCreationIntent(
    key: WorktreeCreationIntentKey,
    error?: string,
  ): WorktreeCreationIntent {
    const boundedError = error === undefined
      ? undefined
      : boundedPersistedString(error, MAX_WORKTREE_INTENT_ERROR_BYTES);
    const current = this.requireExactWorktreeCreationIntent(key);
    if (current.state === "compensated") return current;
    return this.updateWorktreeCreationIntentState(
      key,
      ["planned", "environment_ready"],
      "compensated",
      undefined,
      boundedError,
    );
  }

  listRecoverableWorktreeCreationIntents(limit = 100): WorktreeCreationIntent[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_WORKTREE_INTENT_RECOVERY_BATCH) {
      throw new RangeError(`Worktree recovery batch must be between 1 and ${MAX_WORKTREE_INTENT_RECOVERY_BATCH}`);
    }
    return (this.db.prepare(`
      SELECT * FROM worktree_creation_intents
      WHERE state IN ('planned', 'environment_ready')
      ORDER BY created_at, environment_id
      LIMIT ?
    `).all(limit) as DbRow[]).map(worktreeIntentFromRow);
  }

  findThreadByEnvironmentId(environmentId: string): Thread | undefined {
    const row = this.db.prepare(`
      SELECT * FROM threads WHERE environment_id = ? ORDER BY created_at, id LIMIT 1
    `).get(environmentId) as DbRow | undefined;
    return row ? threadFromRow(row) : undefined;
  }

  getCreatedEnvironment(projectId: string, clientRequestId: string): Environment | undefined {
    return this.getCreatedEnvironmentRequest(projectId, clientRequestId)?.environment;
  }

  getCreatedEnvironmentRequest(projectId: string, clientRequestId: string): EnvironmentCreationRecord | undefined {
    const row = this.db.prepare(`
      SELECT environments.*,
        environment_creations.request_fingerprint AS creation_request_fingerprint
      FROM environment_creations
      JOIN environments ON environments.id = environment_creations.target_environment_id
      WHERE environment_creations.project_id = ? AND environment_creations.client_request_id = ?
    `).get(projectId, clientRequestId) as DbRow | undefined;
    if (!row) return undefined;
    const requestFingerprint = row.creation_request_fingerprint;
    return {
      environment: environmentFromRow(row),
      ...(typeof requestFingerprint === "string" && requestFingerprint
        ? { requestFingerprint }
        : {}),
    };
  }

  /**
   * Atomically claims an already-persisted candidate for a project-scoped
   * environment request. External Git work happens before this transaction;
   * callers must remove an unclaimed candidate when `claimed` is false.
   */
  claimEnvironmentRequest(
    projectId: string,
    clientRequestId: string,
    candidateEnvironmentId: string,
    createdAt: string,
    requestFingerprint?: string,
  ): { environment: Environment; claimed: boolean; requestFingerprint?: string } {
    assertRequestFingerprint(requestFingerprint, "Environment creation");
    let transactionOpen = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      const replay = this.getCreatedEnvironmentRequest(projectId, clientRequestId);
      if (replay) {
        this.db.exec("COMMIT");
        transactionOpen = false;
        return { ...replay, claimed: false };
      }
      const candidate = this.getEnvironment(candidateEnvironmentId);
      if (!candidate || candidate.projectId !== projectId) {
        throw new Error(`Environment ${candidateEnvironmentId} does not belong to project ${projectId}`);
      }
      this.db.prepare(`
        INSERT INTO environment_creations (
          project_id, client_request_id, target_environment_id, request_fingerprint, created_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(projectId, clientRequestId, candidate.id, requestFingerprint ?? null, createdAt);
      this.db.exec("COMMIT");
      transactionOpen = false;
      return {
        environment: candidate,
        claimed: true,
        ...(requestFingerprint ? { requestFingerprint } : {}),
      };
    } catch (error) {
      if (transactionOpen) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Preserve the claim failure; rollback diagnostics must not replace it.
        }
      }
      throw error;
    }
  }

  /**
   * Atomically bind an already materialized worktree to its public environment
   * idempotency record and close the durable intent.
   */
  finalizeEnvironmentWorktreeIntent(
    key: WorktreeCreationIntentKey,
    clientRequestId?: string,
  ): WorktreeEnvironmentFinalization {
    let transactionOpen = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      const intent = this.requireExactWorktreeCreationIntent(key);
      if (intent.scope !== "environment" || intent.clientRequestId !== clientRequestId) {
        throw new WorktreeCreationIntentConflictError(
          "worktree_intent_payload_mismatch",
          "Environment worktree finalization does not match its durable intent",
        );
      }
      const environment = this.getEnvironment(intent.environment.id);
      if (!environment || !sameEnvironmentIdentity(environment, intent.environment)) {
        throw new WorktreeCreationIntentConflictError(
          "worktree_intent_state_conflict",
          "The exact planned environment has not been persisted",
        );
      }

      let created = false;
      if (clientRequestId) {
        const replay = this.getCreatedEnvironmentRequest(environment.projectId, clientRequestId);
        if (replay) {
          if (!replay.requestFingerprint) {
            throw new WorktreeCreationIntentConflictError(
              "worktree_intent_legacy_unverifiable",
              "Legacy environment idempotency claim has no verifiable request fingerprint",
            );
          }
          if (replay.requestFingerprint !== key.requestFingerprint
            || replay.environment.id !== environment.id) {
            throw new WorktreeCreationIntentConflictError(
              "worktree_intent_payload_mismatch",
              "Environment idempotency key was already used with a different payload",
            );
          }
        } else {
          this.db.prepare(`
            INSERT INTO environment_creations (
              project_id, client_request_id, target_environment_id, request_fingerprint, created_at
            ) VALUES (?, ?, ?, ?, ?)
          `).run(
            environment.projectId,
            clientRequestId,
            environment.id,
            key.requestFingerprint,
            environment.createdAt,
          );
          created = true;
        }
      } else {
        created = intent.state !== "claimed";
      }

      const finalized = intent.state === "claimed"
        ? (() => {
            if (intent.ownerId !== environment.id) {
              throw new WorktreeCreationIntentConflictError(
                "worktree_intent_state_conflict",
                "Environment worktree intent is claimed by a different owner",
              );
            }
            return intent;
          })()
        : this.updateWorktreeCreationIntentState(
            key,
            ["planned", "environment_ready"],
            "claimed",
            environment.id,
          );
      this.db.exec("COMMIT");
      transactionOpen = false;
      return {
        environment,
        requestFingerprint: key.requestFingerprint,
        intent: finalized,
        created,
      };
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  /**
   * Persist an isolated thread, its optional public idempotency claim, and the
   * intent owner in one SQLite transaction after materialization succeeds.
   */
  finalizeThreadWorktreeIntent(
    key: WorktreeCreationIntentKey,
    candidate: Thread,
    options: { clientRequestId?: string; initialPrompt?: string } = {},
  ): WorktreeThreadFinalization {
    assertRequestFingerprint(key.requestFingerprint, "Thread creation");
    assertThreadCreationPrompt(options.initialPrompt);
    let transactionOpen = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      const intent = this.requireExactWorktreeCreationIntent(key);
      if ((intent.scope !== "thread" && intent.scope !== "child")
        || intent.clientRequestId !== options.clientRequestId
        || candidate.projectId !== intent.environment.projectId
        || candidate.environmentId !== intent.environment.id) {
        throw new WorktreeCreationIntentConflictError(
          "worktree_intent_payload_mismatch",
          "Thread worktree finalization does not match its durable intent",
        );
      }
      const environment = this.getEnvironment(intent.environment.id);
      if (!environment || !sameEnvironmentIdentity(environment, intent.environment)) {
        throw new WorktreeCreationIntentConflictError(
          "worktree_intent_state_conflict",
          "The exact planned environment has not been persisted",
        );
      }

      const replay = options.clientRequestId
        ? this.getCreatedThreadRequest(candidate.projectId, options.clientRequestId)
        : undefined;
      let thread: Thread;
      let created = false;
      let finalized: WorktreeCreationIntent | undefined;
      let initialPrompt = options.initialPrompt;
      if (replay) {
        if (!replay.requestFingerprint) {
          throw new WorktreeCreationIntentConflictError(
            "worktree_intent_legacy_unverifiable",
            "Legacy thread idempotency claim has no verifiable request fingerprint",
          );
        }
        if (replay.requestFingerprint !== key.requestFingerprint
          || replay.thread.environmentId !== environment.id) {
          throw new WorktreeCreationIntentConflictError(
            "worktree_intent_payload_mismatch",
            "Thread idempotency key was already used with a different payload",
          );
        }
        thread = replay.thread;
        initialPrompt = replay.initialPrompt;
      } else if (intent.state === "claimed") {
        if (!intent.ownerId) {
          throw new WorktreeCreationIntentConflictError(
            "worktree_intent_state_conflict",
            "Claimed thread worktree intent has no owner",
          );
        }
        const owner = this.getThread(intent.ownerId);
        if (!owner || owner.environmentId !== environment.id || options.clientRequestId) {
          throw new WorktreeCreationIntentConflictError(
            "worktree_intent_state_conflict",
            "Thread worktree intent owner cannot be verified",
          );
        }
        thread = owner;
      } else {
        if (this.getThread(candidate.id)) {
          throw new WorktreeCreationIntentConflictError(
            "worktree_intent_payload_mismatch",
            `Thread ${candidate.id} already exists outside this worktree intent`,
          );
        }
        // Claim before INSERT so generic thread admission stays closed during
        // materialization/compensation, while this exact owner is admitted in
        // the same SQLite transaction. Any later failure rolls both back.
        finalized = this.updateWorktreeCreationIntentState(
          key,
          ["planned", "environment_ready"],
          "claimed",
          candidate.id,
        );
        thread = this.createThread(candidate);
        if (options.clientRequestId) {
          this.db.prepare(`
            INSERT INTO thread_creations (
              project_id, client_request_id, target_thread_id, request_fingerprint, initial_prompt, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)
          `).run(
            thread.projectId,
            options.clientRequestId,
            thread.id,
            key.requestFingerprint,
            options.initialPrompt ?? null,
            thread.createdAt,
          );
        }
        created = true;
      }

      finalized ??= intent.state === "claimed"
        ? (() => {
            if (intent.ownerId !== thread.id) {
              throw new WorktreeCreationIntentConflictError(
                "worktree_intent_state_conflict",
                "Thread worktree intent is claimed by a different owner",
              );
            }
            return intent;
          })()
        : this.updateWorktreeCreationIntentState(
            key,
            ["planned", "environment_ready"],
            "claimed",
            thread.id,
          );
      this.db.exec("COMMIT");
      transactionOpen = false;
      return {
        thread,
        requestFingerprint: key.requestFingerprint,
        ...(initialPrompt === undefined ? {} : { initialPrompt }),
        intent: finalized,
        created,
      };
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  /**
   * Close the isolated-child crash boundary in one commit: child identity,
   * executable first queue row, provider tool-call claim, and worktree owner.
   */
  finalizeChildWorktreeIntent(
    key: WorktreeCreationIntentKey,
    parentThreadId: string,
    requestId: string,
    initialTask: string,
    candidate: Thread,
    queuedTurn: QueuedTurn,
  ): WorktreeChildFinalization {
    assertChildSpawnClaim(
      parentThreadId,
      requestId,
      key.requestFingerprint,
      initialTask,
      candidate,
      queuedTurn,
    );
    let transactionOpen = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      const intent = this.requireExactWorktreeCreationIntent(key);
      if (intent.scope !== "child"
        || intent.scopeId !== parentThreadId
        || intent.requestKey !== requestId
        || candidate.projectId !== intent.environment.projectId
        || candidate.environmentId !== intent.environment.id) {
        throw new WorktreeCreationIntentConflictError(
          "worktree_intent_payload_mismatch",
          "Child worktree finalization does not match its durable intent",
        );
      }
      const environment = this.getEnvironment(intent.environment.id);
      if (!environment || !sameEnvironmentIdentity(environment, intent.environment)) {
        throw new WorktreeCreationIntentConflictError(
          "worktree_intent_state_conflict",
          "The exact planned child environment has not been persisted",
        );
      }

      const replay = this.getChildSpawnRequest(parentThreadId, requestId);
      let child: Thread;
      let queueTurnId: string | undefined;
      let deliveryClientMessageId: string;
      let created = false;
      let finalized: WorktreeCreationIntent | undefined;
      if (replay) {
        if (!replay.requestFingerprint || !replay.initialTask
          || !replay.deliveryClientMessageId) {
          throw new WorktreeCreationIntentConflictError(
            "worktree_intent_legacy_unverifiable",
            "Legacy child spawn claim has no complete durable replay proof",
          );
        }
        const replayQueue = replay.queueTurnId
          ? this.getQueuedTurn(replay.child.id, replay.queueTurnId)
          : undefined;
        if (replay.requestFingerprint !== key.requestFingerprint
          || replay.initialTask !== initialTask
          || replay.child.environmentId !== environment.id
          || (replay.queueTurnId && (!replayQueue
            || replayQueue.text !== initialTask
            || replayQueue.clientMessageId !== replay.deliveryClientMessageId))) {
          throw new WorktreeCreationIntentConflictError(
            "worktree_intent_payload_mismatch",
            "Child spawn request key was already used with a different task or worktree",
          );
        }
        child = replay.child;
        queueTurnId = replay.queueTurnId;
        deliveryClientMessageId = replay.deliveryClientMessageId;
      } else {
        if (intent.state === "claimed" || this.getThread(candidate.id)) {
          throw new WorktreeCreationIntentConflictError(
            "worktree_intent_state_conflict",
            "Child worktree intent ownership cannot be verified",
          );
        }
        const parent = this.getThread(parentThreadId);
        if (!parent || parent.parentId || parent.mode !== "chief") {
          throw new Error(`Chief-of-staff thread ${parentThreadId} not found`);
        }
        finalized = this.updateWorktreeCreationIntentState(
          key,
          ["planned", "environment_ready"],
          "claimed",
          candidate.id,
        );
        child = this.createThread(candidate);
        this.createQueuedTurn(queuedTurn, key.requestFingerprint);
        this.db.prepare(`
          INSERT INTO child_spawns (
            parent_thread_id, request_id, target_thread_id, request_fingerprint,
            initial_task, queue_turn_id, delivery_client_message_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          parentThreadId,
          requestId,
          child.id,
          key.requestFingerprint,
          initialTask,
          queuedTurn.id,
          queuedTurn.clientMessageId,
          child.createdAt,
        );
        queueTurnId = queuedTurn.id;
        deliveryClientMessageId = queuedTurn.clientMessageId!;
        created = true;
      }

      finalized ??= intent.state === "claimed"
        ? (() => {
            if (intent.ownerId !== child.id) {
              throw new WorktreeCreationIntentConflictError(
                "worktree_intent_state_conflict",
                "Child worktree intent is claimed by a different owner",
              );
            }
            return intent;
          })()
        : this.updateWorktreeCreationIntentState(
            key,
            ["planned", "environment_ready"],
            "claimed",
            child.id,
          );
      this.db.exec("COMMIT");
      transactionOpen = false;
      return {
        child,
        requestFingerprint: key.requestFingerprint,
        initialTask,
        ...(queueTurnId ? { queueTurnId } : {}),
        deliveryClientMessageId,
        intent: finalized,
        created,
      };
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  createThread(thread: Thread): Thread {
    const creationIntent = this.getWorktreeCreationIntentByEnvironment(thread.environmentId);
    if (creationIntent && creationIntent.state !== "claimed") {
      throw new WorktreeCreationIntentConflictError(
        "worktree_intent_state_conflict",
        `Worktree environment ${thread.environmentId} cannot accept a thread while its creation intent is ${creationIntent.state}`,
      );
    }
    this.db.prepare(`
      INSERT INTO threads (
        id, project_id, environment_id, parent_id, mode, title, provider_id, model,
        permission_mode, reasoning_effort, status, provider_session_id, provider_session_usage_json,
        usage_json, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      thread.id,
      thread.projectId,
      thread.environmentId,
      thread.parentId ?? null,
      thread.mode,
      thread.title,
      thread.providerId,
      thread.model,
      thread.permissionMode,
      thread.reasoningEffort ?? "default",
      thread.status,
      thread.providerSessionId ?? null,
      thread.providerSessionId && thread.providerSessionUsage
        ? JSON.stringify(thread.providerSessionUsage)
        : null,
      JSON.stringify(thread.usage),
      thread.lastError ?? null,
      thread.createdAt,
      thread.updatedAt,
    );
    return thread;
  }

  updateThread(thread: Thread): Thread {
    this.db.prepare(`
      UPDATE threads SET
        project_id = ?, environment_id = ?, parent_id = ?, mode = ?, title = ?, provider_id = ?, model = ?,
        permission_mode = ?, reasoning_effort = ?, status = ?, provider_session_id = ?,
        provider_session_usage_json = ?, usage_json = ?, last_error = ?, created_at = ?, updated_at = ?
      WHERE id = ?
    `).run(
      thread.projectId,
      thread.environmentId,
      thread.parentId ?? null,
      thread.mode,
      thread.title,
      thread.providerId,
      thread.model,
      thread.permissionMode,
      thread.reasoningEffort ?? "default",
      thread.status,
      thread.providerSessionId ?? null,
      thread.providerSessionId && thread.providerSessionUsage
        ? JSON.stringify(thread.providerSessionUsage)
        : null,
      JSON.stringify(thread.usage),
      thread.lastError ?? null,
      thread.createdAt,
      thread.updatedAt,
      thread.id,
    );
    return thread;
  }

  getThread(id: string): Thread | undefined {
    const row = this.db.prepare("SELECT * FROM threads WHERE id = ?").get(id) as DbRow | undefined;
    return row ? threadFromRow(row) : undefined;
  }

  /**
   * Return a selected thread's mandatory lineage plus a bounded slice of its
   * resolved team subtree. A recursive CTE is capped at `limit + 1`; `UNION`
   * deduplicates corrupt cycles while the parent index bounds child lookup.
   */
  getThreadTeamContext(threadId: string, requestedLimit: number): ThreadTeamContextResponse | undefined {
    if (!Number.isSafeInteger(requestedLimit)
      || requestedLimit < 1
      || requestedLimit > API_LIMITS.teamContextThreadsMax) {
      throw new RangeError(
        `Team context limit must be between 1 and ${API_LIMITS.teamContextThreadsMax}`,
      );
    }
    const selected = this.getThread(threadId);
    if (!selected) return undefined;

    const nearestAncestors: Thread[] = [];
    const seen = new Set([selected.id]);
    let current = selected;
    let chiefId: string | undefined = selected.mode === "chief" ? selected.id : undefined;
    let lineageIssue: ThreadTeamContextLineageIssue | undefined;

    if (selected.mode === "child") {
      while (!chiefId) {
        if (!current.parentId) {
          lineageIssue = "missing_parent";
          break;
        }
        if (seen.has(current.parentId)) {
          lineageIssue = "cycle";
          break;
        }
        if (nearestAncestors.length >= API_LIMITS.teamContextAncestorMax) {
          lineageIssue = "ancestor_limit";
          break;
        }
        const parent = this.getThread(current.parentId);
        if (!parent || parent.projectId !== selected.projectId) {
          lineageIssue = "missing_parent";
          break;
        }
        nearestAncestors.push(parent);
        seen.add(parent.id);
        current = parent;
        if (parent.mode === "chief") chiefId = parent.id;
      }
    }

    const ancestors = nearestAncestors.reverse();
    const mandatory = [...ancestors, selected];
    // A caller may ask for one row, but the response contract never sacrifices
    // selected/ancestor identity. The separate ancestor cap keeps this bounded.
    const limit = Math.max(requestedLimit, mandatory.length);
    const root = ancestors[0] ?? selected;
    const fetchLimit = limit + 1;
    const subtreeRows = this.db.prepare(`
      WITH RECURSIVE team(id) AS (
        SELECT id
        FROM threads
        WHERE id = ? AND project_id = ?
        UNION
        SELECT child.id
        FROM threads AS child
        JOIN team AS parent ON child.parent_id = parent.id
        WHERE child.project_id = ?
        ORDER BY 1 DESC
        LIMIT ?
      )
      SELECT threads.*
      FROM team
      JOIN threads ON threads.id = team.id
      ORDER BY threads.updated_at DESC, threads.id DESC
    `).all(root.id, selected.projectId, selected.projectId, fetchLimit) as DbRow[];
    const subtree = subtreeRows.map(threadFromRow);
    const subtreeHasMore = subtree.length > limit;
    const hasMore = subtreeHasMore || lineageIssue === "ancestor_limit";

    const included = new Map<string, Thread>();
    for (const thread of mandatory) included.set(thread.id, thread);
    for (const thread of subtree) {
      if (included.size >= limit) break;
      included.set(thread.id, thread);
    }

    return {
      selected,
      ancestors,
      threads: [...included.values()],
      ...(chiefId ? { chiefId } : {}),
      limit,
      complete: lineageIssue === undefined && !subtreeHasMore,
      hasMore,
      ...(lineageIssue ? { lineageIssue } : {}),
    };
  }

  listThreads(projectId?: string): Thread[] {
    const rows = projectId
      ? this.db.prepare("SELECT * FROM threads WHERE project_id = ? ORDER BY updated_at DESC").all(projectId)
      : this.db.prepare("SELECT * FROM threads ORDER BY updated_at DESC").all();
    return (rows as DbRow[]).map(threadFromRow);
  }

  /** Search every title in one project, returning at most `limit` parsed rows. */
  searchThreads(projectId: string, query: string, limit: number): Pick<ThreadListPage, "threads" | "hasMore"> {
    if (!projectId || projectId.length > API_LIMITS.idempotencyKeyChars) {
      throw new TypeError("Thread search projectId is invalid");
    }
    if (!query.trim() || Array.from(query.trim()).length > API_LIMITS.threadSearchQueryChars) {
      throw new TypeError("Thread search query is invalid");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > API_LIMITS.threadSearchMax) {
      throw new RangeError(`Thread search limit must be between 1 and ${API_LIMITS.threadSearchMax}`);
    }
    const needle = query.trim().normalize("NFC").toLowerCase();
    const rows = this.db.prepare(`
      SELECT * FROM threads
      WHERE project_id = ? AND ff_title_contains(title, ?) = 1
      ORDER BY updated_at DESC, id DESC
      LIMIT ?
    `).all(projectId, needle, limit + 1) as DbRow[];
    return { threads: rows.slice(0, limit).map(threadFromRow), hasMore: rows.length > limit };
  }

  /**
   * Search durable conversation text without decoding every historical block in
   * the application process. The FTS index is populated only from text blocks
   * owned by user/assistant messages; tool and reasoning payloads are excluded
   * at write time and therefore cannot leak through this endpoint.
   */
  searchThreadHistory(options: {
    projectId: string;
    query: string;
    limit: number;
    cursor?: ThreadListKeyset;
  }): ThreadHistorySearchPage {
    const { projectId, query, limit, cursor } = options;
    if (!projectId || projectId.length > API_LIMITS.idempotencyKeyChars) {
      throw new TypeError("Thread history search projectId is invalid");
    }
    if (!query.trim() || Array.from(query.trim()).length > API_LIMITS.threadSearchQueryChars) {
      throw new TypeError("Thread history search query is invalid");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > API_LIMITS.threadHistorySearchMax) {
      throw new RangeError(`Thread history search limit must be between 1 and ${API_LIMITS.threadHistorySearchMax}`);
    }
    if (cursor && (!cursor.updatedAt || cursor.updatedAt.length > 128 || !cursor.id || cursor.id.length > API_LIMITS.idempotencyKeyChars)) {
      throw new TypeError("Thread history search cursor is invalid");
    }
    const normalized = query.trim().normalize("NFC").toLowerCase();
    const ftsQuery = historySearchFtsQuery(normalized);
    const contentJoin = ftsQuery
      ? `
        LEFT JOIN (
          SELECT records.thread_id, records.message_id, records.message_sequence,
            records.role, snippet(message_search_fts, 0, '', '', '…', 40) AS history_snippet
          FROM message_search_fts
          JOIN message_search_records AS records ON records.rowid = message_search_fts.rowid
          JOIN (
            SELECT records.thread_id, MAX(records.message_sequence) AS message_sequence
            FROM message_search_fts
            JOIN message_search_records AS records ON records.rowid = message_search_fts.rowid
            WHERE message_search_fts MATCH ? AND records.project_id = ?
            GROUP BY records.thread_id
          ) AS latest ON latest.thread_id = records.thread_id
            AND latest.message_sequence = records.message_sequence
          WHERE message_search_fts MATCH ? AND records.project_id = ?
        ) AS history ON history.thread_id = threads.id
      `
      : "LEFT JOIN (SELECT NULL AS thread_id, NULL AS message_id, NULL AS message_sequence, NULL AS role, NULL AS history_snippet WHERE 0) AS history ON 1 = 0";
    // Placeholder order follows SELECT (title), optional JOIN (FTS twice),
    // then the project/title predicate and optional exclusive keyset.
    const parameters: SQLInputValue[] = [normalized];
    if (ftsQuery) parameters.push(ftsQuery, projectId, ftsQuery, projectId);
    parameters.push(projectId, normalized);
    const keyset = cursor
      ? "AND (threads.updated_at < ? OR (threads.updated_at = ? AND threads.id < ?))"
      : "";
    if (cursor) parameters.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
    parameters.push(limit + 1);
    const rows = this.db.prepare(`
      SELECT threads.*, history.message_id AS history_message_id,
        history.message_sequence AS history_message_sequence,
        history.role AS history_role, history.history_snippet,
        CASE WHEN ff_title_contains(threads.title, ?) = 1 THEN 1 ELSE 0 END AS title_match
      FROM threads
      ${contentJoin}
      WHERE threads.project_id = ?
        AND (ff_title_contains(threads.title, ?) = 1 OR history.thread_id IS NOT NULL)
        ${keyset}
      ORDER BY threads.updated_at DESC, threads.id DESC
      LIMIT ?
    `).all(...parameters) as DbRow[];
    const visible = rows.slice(0, limit);
    const matches = visible.map((row): ThreadHistorySearchMatch => {
      const thread = threadFromRow(row);
      if (Number(row.title_match) === 1) {
        return { thread, source: "title", snippet: thread.title };
      }
      const snippet = typeof row.history_snippet === "string" ? row.history_snippet : "";
      const messageId = typeof row.history_message_id === "string" ? row.history_message_id : undefined;
      const messageSequence = Number(row.history_message_sequence);
      const role = row.history_role === "user" || row.history_role === "assistant" ? row.history_role : undefined;
      if (!messageId || !Number.isSafeInteger(messageSequence) || messageSequence < 1 || !role) {
        throw new Error("Invalid durable history search record");
      }
      return {
        thread,
        source: "message",
        messageId,
        messageSequence,
        role,
        snippet: boundedHistorySnippet(snippet),
      };
    });
    const tail = visible.at(-1);
    return {
      matches,
      hasMore: rows.length > limit,
      ...(rows.length > limit && tail ? { nextCursor: { updatedAt: String(tail.updated_at), id: String(tail.id) } } : {}),
    };
  }

  /**
   * Bounded descending keyset page for public list responses. SQL fetches only
   * `limit + 1` rows, so older thread payloads are neither materialized nor
   * parsed merely to determine whether another page exists.
   */
  listThreadsPage(options: {
    projectId?: string;
    limit: number;
    cursor?: ThreadListKeyset;
  }): ThreadListPage {
    const { projectId, limit, cursor } = options;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > API_LIMITS.threadListPageMax) {
      throw new RangeError(`Thread page limit must be between 1 and ${API_LIMITS.threadListPageMax}`);
    }
    if (projectId !== undefined && (!projectId || projectId.length > API_LIMITS.idempotencyKeyChars)) {
      throw new TypeError("Thread page projectId is invalid");
    }
    if (cursor && (
      !cursor.updatedAt
      || cursor.updatedAt.length > 128
      || !cursor.id
      || cursor.id.length > API_LIMITS.idempotencyKeyChars
    )) {
      throw new TypeError("Thread page cursor is invalid");
    }

    const fetchLimit = limit + 1;
    let rows: DbRow[];
    if (projectId && cursor) {
      rows = this.db.prepare(`
        SELECT * FROM threads
        WHERE project_id = ?
          AND (updated_at < ? OR (updated_at = ? AND id < ?))
        ORDER BY updated_at DESC, id DESC
        LIMIT ?
      `).all(projectId, cursor.updatedAt, cursor.updatedAt, cursor.id, fetchLimit) as DbRow[];
    } else if (projectId) {
      rows = this.db.prepare(`
        SELECT * FROM threads
        WHERE project_id = ?
        ORDER BY updated_at DESC, id DESC
        LIMIT ?
      `).all(projectId, fetchLimit) as DbRow[];
    } else if (cursor) {
      rows = this.db.prepare(`
        SELECT * FROM threads
        WHERE updated_at < ? OR (updated_at = ? AND id < ?)
        ORDER BY updated_at DESC, id DESC
        LIMIT ?
      `).all(cursor.updatedAt, cursor.updatedAt, cursor.id, fetchLimit) as DbRow[];
    } else {
      rows = this.db.prepare(`
        SELECT * FROM threads
        ORDER BY updated_at DESC, id DESC
        LIMIT ?
      `).all(fetchLimit) as DbRow[];
    }

    const hasMore = rows.length > limit;
    const threads = rows.slice(0, limit).map(threadFromRow);
    const last = hasMore ? threads.at(-1) : undefined;
    return {
      threads,
      hasMore,
      ...(last ? { nextCursor: { updatedAt: last.updatedAt, id: last.id } } : {}),
    };
  }

  deleteThread(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM threads WHERE id = ?").run(id).changes) > 0;
  }

  getCreatedThread(projectId: string, clientRequestId: string): Thread | undefined {
    return this.getCreatedThreadRequest(projectId, clientRequestId)?.thread;
  }

  getCreatedThreadRequest(projectId: string, clientRequestId: string): ThreadCreationRecord | undefined {
    const row = this.db.prepare(`
      SELECT
        threads.*,
        thread_creations.request_fingerprint AS creation_request_fingerprint,
        CASE
          WHEN thread_creations.initial_prompt IS NULL THEN NULL
          WHEN typeof(thread_creations.initial_prompt) = 'text'
            AND length(CAST(thread_creations.initial_prompt AS BLOB))
              BETWEEN 1 AND ${MAX_THREAD_CREATION_PROMPT_BYTES}
            THEN thread_creations.initial_prompt
          ELSE NULL
        END AS creation_initial_prompt,
        CASE
          WHEN thread_creations.initial_prompt IS NOT NULL AND (
            typeof(thread_creations.initial_prompt) != 'text'
            OR length(CAST(thread_creations.initial_prompt AS BLOB)) NOT BETWEEN 1 AND ${MAX_THREAD_CREATION_PROMPT_BYTES}
          ) THEN 1
          ELSE 0
        END AS creation_initial_prompt_invalid
      FROM thread_creations
      JOIN threads ON threads.id = thread_creations.target_thread_id
      WHERE thread_creations.project_id = ? AND thread_creations.client_request_id = ?
    `).get(projectId, clientRequestId) as DbRow | undefined;
    if (!row) return undefined;
    const fingerprint = row.creation_request_fingerprint;
    const initialPrompt = threadCreationPromptFromRow(row);
    return {
      thread: threadFromRow(row),
      ...(typeof fingerprint === "string" && fingerprint ? { requestFingerprint: fingerprint } : {}),
      ...(initialPrompt === undefined ? {} : { initialPrompt }),
    };
  }

  /**
   * True only during the crash boundary between a prompt-bearing creation
   * claim and RunManager's atomic stable-message acceptance.
   */
  hasPendingInitialThreadPrompt(threadId: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS pending
      FROM thread_creations
      WHERE target_thread_id = ?
        AND initial_prompt IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM messages
          WHERE messages.thread_id = thread_creations.target_thread_id
            AND messages.role = 'user'
            AND messages.client_message_id = 'thread-create:' || thread_creations.client_request_id
        )
      LIMIT 1
    `).get(threadId) as { pending: number } | undefined;
    return row?.pending === 1;
  }

  /** Fail-closed precondition before replaying a prompt from an old claim. */
  isThreadPristineForCreationRecovery(threadId: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS pristine
      FROM threads
      WHERE id = ?
        AND status = 'idle'
        AND updated_at = created_at
        AND provider_session_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.thread_id = threads.id)
        AND NOT EXISTS (SELECT 1 FROM pending_turns WHERE pending_turns.thread_id = threads.id)
        AND NOT EXISTS (SELECT 1 FROM queued_turns WHERE queued_turns.thread_id = threads.id)
      LIMIT 1
    `).get(threadId) as { pristine: number } | undefined;
    return row?.pristine === 1;
  }

  /** Atomically reserve a project-scoped create request and persist its thread. */
  createThreadForRequest(
    thread: Thread,
    clientRequestId: string,
    requestFingerprint?: string,
    initialPrompt?: string,
  ): ThreadCreationRecord & { created: boolean } {
    assertRequestFingerprint(requestFingerprint, "Thread creation");
    assertThreadCreationPrompt(initialPrompt);
    this.db.exec("BEGIN IMMEDIATE");
    let transactionOpen = true;
    try {
      const replay = this.getCreatedThreadRequest(thread.projectId, clientRequestId);
      if (replay) {
        this.db.exec("COMMIT");
        transactionOpen = false;
        return { ...replay, created: false };
      }
      this.createThread(thread);
      this.db.prepare(`
        INSERT INTO thread_creations (
          project_id, client_request_id, target_thread_id, request_fingerprint, initial_prompt, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        thread.projectId,
        clientRequestId,
        thread.id,
        requestFingerprint ?? null,
        initialPrompt ?? null,
        thread.createdAt,
      );
      this.db.exec("COMMIT");
      transactionOpen = false;
      return {
        thread,
        ...(requestFingerprint ? { requestFingerprint } : {}),
        ...(initialPrompt === undefined ? {} : { initialPrompt }),
        created: true,
      };
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  getChildSpawnRequest(parentThreadId: string, requestId: string): ChildSpawnRecord | undefined {
    const row = this.db.prepare(`
      SELECT
        threads.*,
        child_spawns.request_fingerprint AS spawn_request_fingerprint,
        CASE
          WHEN child_spawns.initial_task IS NULL THEN NULL
          WHEN typeof(child_spawns.initial_task) = 'text'
            AND length(CAST(child_spawns.initial_task AS BLOB))
              BETWEEN 1 AND ${MAX_CHILD_SPAWN_TASK_BYTES}
            THEN child_spawns.initial_task
          ELSE NULL
        END AS spawn_initial_task,
        child_spawns.queue_turn_id AS spawn_queue_turn_id,
        CASE
          WHEN typeof(child_spawns.delivery_client_message_id) = 'text'
            AND length(child_spawns.delivery_client_message_id)
              BETWEEN 1 AND ${API_LIMITS.idempotencyKeyChars}
            THEN child_spawns.delivery_client_message_id
          ELSE NULL
        END AS spawn_delivery_client_message_id
      FROM child_spawns
      JOIN threads ON threads.id = child_spawns.target_thread_id
      WHERE child_spawns.parent_thread_id = ? AND child_spawns.request_id = ?
    `).get(parentThreadId, requestId) as DbRow | undefined;
    if (!row) return undefined;
    const fingerprint = row.spawn_request_fingerprint;
    const initialTask = row.spawn_initial_task;
    const queueTurnId = row.spawn_queue_turn_id;
    const deliveryClientMessageId = row.spawn_delivery_client_message_id;
    return {
      child: threadFromRow(row),
      ...(typeof fingerprint === "string" && fingerprint ? { requestFingerprint: fingerprint } : {}),
      ...(typeof initialTask === "string" && initialTask ? { initialTask } : {}),
      ...(typeof queueTurnId === "string" && queueTurnId ? { queueTurnId } : {}),
      ...(typeof deliveryClientMessageId === "string" && deliveryClientMessageId
        ? { deliveryClientMessageId }
        : {}),
    };
  }

  /**
   * Persist child identity, replay claim and its first executable turn in one
   * commit. Startup queue recovery can therefore finish a crash immediately
   * after this method without relying on the Chief/provider to replay.
   */
  createChildForRequest(
    parentThreadId: string,
    requestId: string,
    requestFingerprint: string,
    initialTask: string,
    child: Thread,
    queuedTurn: QueuedTurn,
  ): ChildSpawnRecord & { created: boolean } {
    assertChildSpawnClaim(
      parentThreadId,
      requestId,
      requestFingerprint,
      initialTask,
      child,
      queuedTurn,
    );
    this.db.exec("BEGIN IMMEDIATE");
    let transactionOpen = true;
    try {
      const replay = this.getChildSpawnRequest(parentThreadId, requestId);
      if (replay) {
        this.db.exec("COMMIT");
        transactionOpen = false;
        return { ...replay, created: false };
      }
      const parent = this.getThread(parentThreadId);
      if (!parent || parent.parentId || parent.mode !== "chief") {
        throw new Error(`Chief-of-staff thread ${parentThreadId} not found`);
      }
      this.createThread(child);
      this.createQueuedTurn(queuedTurn);
      this.db.prepare(`
        INSERT INTO child_spawns (
          parent_thread_id, request_id, target_thread_id, request_fingerprint,
          initial_task, queue_turn_id, delivery_client_message_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        parentThreadId,
        requestId,
        child.id,
        requestFingerprint,
        initialTask,
        queuedTurn.id,
        queuedTurn.clientMessageId,
        child.createdAt,
      );
      this.db.exec("COMMIT");
      transactionOpen = false;
      return {
        child,
        requestFingerprint,
        initialTask,
        queueTurnId: queuedTurn.id,
        deliveryClientMessageId: queuedTurn.clientMessageId,
        created: true,
      };
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  getForkedThread(sourceThreadId: string, clientRequestId: string): Thread | undefined {
    return this.getForkedThreadRequest(sourceThreadId, clientRequestId)?.thread;
  }

  getForkedThreadRequest(sourceThreadId: string, clientRequestId: string): ForkCreationRecord | undefined {
    const row = this.db.prepare(`
      SELECT threads.*, thread_forks.request_fingerprint AS fork_request_fingerprint
      FROM thread_forks
      JOIN threads ON threads.id = thread_forks.target_thread_id
      WHERE thread_forks.source_thread_id = ? AND thread_forks.client_request_id = ?
    `).get(sourceThreadId, clientRequestId) as DbRow | undefined;
    if (!row) return undefined;
    const requestFingerprint = row.fork_request_fingerprint;
    return {
      thread: threadFromRow(row),
      ...(typeof requestFingerprint === "string" && requestFingerprint
        ? { requestFingerprint }
        : {}),
    };
  }

  /**
   * Atomically create a fresh thread and clone the source's durable transcript.
   * Provider sessions, queue rows, live state and message idempotency keys are
   * intentionally outside this transaction and therefore never copied.
   */
  forkThread(
    sourceThreadId: string,
    thread: Thread,
    clientRequestId?: string,
    requestFingerprint?: string,
  ): { thread: Thread; created: boolean; requestFingerprint?: string } {
    assertRequestFingerprint(requestFingerprint, "Thread fork");
    this.db.exec("BEGIN IMMEDIATE");
    let transactionOpen = true;
    try {
      if (clientRequestId) {
        const replay = this.getForkedThreadRequest(sourceThreadId, clientRequestId);
        if (replay) {
          this.db.exec("COMMIT");
          transactionOpen = false;
          return { ...replay, created: false };
        }
      }
      if (!this.getThread(sourceThreadId)) throw new Error(`Source thread ${sourceThreadId} not found`);
      this.createThread(thread);
      // Copy the durable transcript inside SQLite. This deliberately avoids
      // parsing legacy/vendor JSON in JavaScript: one hostile historical row
      // must not allocate an unbounded JS string/object graph merely because a
      // user creates a branch. ORDER BY keeps the source transcript order;
      // client idempotency keys and provider-native state are never copied.
      this.db.prepare(`
        INSERT INTO messages (
          id, thread_id, sequence, role, blocks_json, client_message_id, usage_json, created_at
        )
        SELECT
          'msg_' || lower(hex(randomblob(16))), ?, sequence, role, blocks_json, NULL, usage_json, created_at
        FROM messages
        WHERE thread_id = ?
        ORDER BY sequence
      `).run(thread.id, sourceThreadId);
      if (clientRequestId) {
        this.db.prepare(`
          INSERT INTO thread_forks (
            source_thread_id, client_request_id, target_thread_id, request_fingerprint, created_at
          ) VALUES (?, ?, ?, ?, ?)
        `).run(sourceThreadId, clientRequestId, thread.id, requestFingerprint ?? null, thread.createdAt);
      }
      this.db.exec("COMMIT");
      transactionOpen = false;
      return {
        thread,
        created: true,
        ...(requestFingerprint ? { requestFingerprint } : {}),
      };
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  getSendNowIntent(threadId: string, clientMessageId: string): string | undefined {
    const row = this.db.prepare(`SELECT request_fingerprint FROM send_now_intents
      WHERE thread_id = ? AND client_message_id = ?`).get(threadId, clientMessageId) as DbRow | undefined;
    return row ? String(row.request_fingerprint) : undefined;
  }

  listUnfinishedSendNowThreadIds(): string[] {
    return (this.db.prepare(`SELECT DISTINCT intent.thread_id FROM send_now_intents AS intent
      LEFT JOIN messages AS message ON message.thread_id = intent.thread_id
        AND message.client_message_id = intent.client_message_id
      WHERE message.id IS NULL`).all() as DbRow[]).map((row) => String(row.thread_id));
  }

  /** Persist before interruption. An unfinished receipt is never auto-replayed. */
  claimSendNowIntent(threadId: string, clientMessageId: string, requestFingerprint: string): boolean {
    assertRequestFingerprint(requestFingerprint, "Immediate message");
    return Number(this.db.prepare(`INSERT OR IGNORE INTO send_now_intents
      (thread_id, client_message_id, request_fingerprint, created_at) VALUES (?, ?, ?, ?)`)
      .run(threadId, clientMessageId, requestFingerprint, nowIso()).changes) === 1;
  }

  createMessage(message: Message, requestFingerprint?: string): Message {
    assertRequestFingerprint(requestFingerprint, "Message");
    this.db.prepare(`INSERT OR IGNORE INTO thread_message_sequences (thread_id, next_sequence)
      SELECT ?, MIN(${MAX_MESSAGE_SEQUENCE}, COALESCE(MAX(sequence), 0) + 1)
      FROM messages WHERE thread_id = ?`).run(message.threadId, message.threadId);
    const allocated = this.db.prepare(`UPDATE thread_message_sequences
      SET next_sequence = next_sequence + 1
      WHERE thread_id = ? AND next_sequence < ${MAX_MESSAGE_SEQUENCE}
      RETURNING next_sequence - 1 AS message_sequence`).get(message.threadId) as DbRow | undefined;
    const allocatedSequence = Number(allocated?.message_sequence);
    if (!Number.isSafeInteger(allocatedSequence) || allocatedSequence <= 0) {
      throw new Error(`Message sequence limit reached for ${message.threadId}`);
    }
    const stored = this.db.prepare(`
      INSERT INTO messages (
        id, thread_id, sequence, role, blocks_json, client_message_id, request_fingerprint, usage_json, created_at
      )
      VALUES (
        ?, ?,
        ?,
        ?, ?, ?, ?, ?, ?
      )
      RETURNING sequence AS message_sequence
    `).get(
      message.id,
      message.threadId,
      allocatedSequence,
      message.role,
      JSON.stringify(message.blocks),
      message.clientMessageId ?? null,
      requestFingerprint ?? null,
      message.usage ? JSON.stringify(message.usage) : null,
      message.createdAt,
    ) as DbRow | undefined;
    const sequence = Number(stored?.message_sequence);
    if (!Number.isSafeInteger(sequence) || sequence <= 0) {
      throw new Error(`Failed to allocate a durable sequence for message ${message.id}`);
    }
    return { ...message, sequence };
  }

  /**
   * Accept a user turn and mark its thread running in one crash-consistent
   * transaction. Startup recovery can therefore never observe an accepted
   * idempotency key on an idle thread and silently skip provider execution.
   */
  startTurn(
    message: Message,
    thread: Thread,
    input: PromptInput,
    queuedTurnId?: string,
    requestFingerprint?: string,
    queuedTurnVersion?: number,
  ): { message: Message; thread: Thread } {
    this.db.exec("BEGIN IMMEDIATE");
    let transactionOpen = true;
    try {
      let queueRevision: number | undefined;
      if (queuedTurnId) {
        const row = this.db.prepare(`
          SELECT rowid AS queue_sequence, status, revision, text, files_json, client_message_id,
                 edit_lease_id, edit_lease_expires_at
          FROM queued_turns WHERE thread_id = ? AND id = ?
        `).get(thread.id, queuedTurnId) as DbRow | undefined;
        if (!row) {
          throw new QueuedTurnStartConflictError("Queued turn authority is no longer valid", "queue_item_starting");
        }
        if (row.status === "delivered") {
          throw new QueuedTurnStartConflictError(`Queued turn ${queuedTurnId} was already delivered`, "queue_item_delivered");
        }
        queueRevision = Number(row.revision);
        if (row.status !== "pending") {
          throw new QueuedTurnStartConflictError("Queued turn authority is no longer valid", "queue_item_starting");
        }
        const oldest = this.db.prepare(`
          SELECT rowid AS queue_sequence FROM queued_turns
          WHERE thread_id = ? AND status = 'pending'
          ORDER BY rowid LIMIT 1
        `).get(thread.id) as DbRow | undefined;
        if (!oldest || Number(oldest.queue_sequence) !== Number(row.queue_sequence)
          || row.text !== input.text
          || JSON.stringify(filesFromJson(row.files_json)) !== JSON.stringify(input.files ?? [])
          || row.client_message_id !== (message.clientMessageId ?? `queue:${queuedTurnId}`)) {
          throw new QueuedTurnStartConflictError("Queued turn authority is no longer valid", "queue_item_starting");
        }
        if (queuedTurnVersion !== undefined && queueRevision !== queuedTurnVersion) {
          throw new QueuedTurnStartConflictError("Queued turn changed before delivery", "queue_version_conflict");
        }
        if (typeof row.edit_lease_id === "string"
          && typeof row.edit_lease_expires_at === "string"
          && Date.parse(row.edit_lease_expires_at) > Date.parse(message.createdAt)) {
          throw new QueuedTurnStartConflictError("Queued turn is being edited", "queue_edit_lease_conflict");
        }
      }
      const storedMessage = this.createMessage(message, requestFingerprint);
      const storedThread = this.updateThread(thread);
      if (queuedTurnId && queueRevision !== undefined) {
        const changed = Number(this.db.prepare(`
          UPDATE queued_turns
          SET status = 'delivered', error_code = NULL, last_error = NULL,
              delivered_message_id = ?, edit_lease_id = NULL, edit_lease_expires_at = NULL,
              revision = revision + 1, updated_at = ?
          WHERE thread_id = ? AND id = ? AND status = 'pending' AND revision = ?
            AND revision < ${MAX_QUEUE_VERSION}
            AND (edit_lease_id IS NULL OR julianday(edit_lease_expires_at) <= julianday(?))
        `).run(
          storedMessage.id,
          message.createdAt,
          thread.id,
          queuedTurnId,
          queueRevision,
          message.createdAt,
        ).changes);
        if (changed !== 1) {
          throw new QueuedTurnStartConflictError("Queued turn changed before delivery", "queue_item_starting");
        }
      }
      this.db.prepare(`
        INSERT INTO pending_turns (thread_id, message_id, input_json, queued_turn_id, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        thread.id,
        storedMessage.id,
        JSON.stringify(input),
        queuedTurnId ?? null,
        message.createdAt,
      );
      this.db.exec("COMMIT");
      transactionOpen = false;
      return { message: storedMessage, thread: storedThread };
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  /**
   * Rewrite one user prompt and establish its replacement turn in the same
   * transaction. Nothing after the edited prompt can survive a crash between
   * the edit and provider admission.
   */
  editMessageAndRestartTurn(
    thread: Thread,
    messageId: string,
    input: PromptInput,
    expectedSequence: number,
    clientMessageId: string,
  ): EditedTurnStart {
    this.db.exec("BEGIN IMMEDIATE");
    let transactionOpen = true;
    try {
      const row = this.db.prepare(`SELECT sequence AS message_sequence, * FROM messages
        WHERE thread_id = ? AND id = ?`).get(thread.id, messageId) as DbRow | undefined;
      if (!row) throw new Error("Message not found");
      const message = messageFromRow(row);
      if (message.role !== "user") throw new Error("Only user messages can be edited");
      if (!message.sequence) throw new Error("Editable message has no sequence");
      const messageSequence = message.sequence;
      const currentTail = Number(this.db.prepare("SELECT COALESCE(MAX(sequence), 0) AS sequence FROM messages WHERE thread_id = ?")
        .get(thread.id)?.sequence ?? 0);
      if (currentTail !== expectedSequence) throw new Error("Conversation changed before edit");

      const receipt = this.db.prepare(`SELECT text FROM message_edit_receipts
        WHERE thread_id = ? AND message_id = ? AND client_message_id = ?`)
        .get(thread.id, messageId, clientMessageId) as DbRow | undefined;
      if (receipt && receipt.text !== input.text) throw new Error("Edit idempotency key was reused with different text");
      const later = Number(this.db.prepare("SELECT COUNT(*) AS count FROM messages WHERE thread_id = ? AND sequence > ?")
        .get(thread.id, messageSequence)?.count ?? 0);
      if (receipt && thread.status === "idle" && later > 0) {
        this.db.exec("COMMIT");
        transactionOpen = false;
        return { message, thread, replayed: true };
      }

      const textIndex = message.blocks.findIndex((block) => block.type === "text");
      if (textIndex < 0) throw new Error("User message has no editable text");
      const blocks = message.blocks.map((block, index) => index === textIndex
        ? { type: "text" as const, text: input.text }
        : block);
      // The original send key and direct-send receipt would otherwise let an
      // old browser retry resurrect a prompt the user explicitly replaced.
      this.db.prepare(`INSERT OR REPLACE INTO invalidated_message_receipts
        (thread_id, client_message_id, request_fingerprint, invalidated_at)
        SELECT thread_id, client_message_id, request_fingerprint, ? FROM messages
        WHERE thread_id = ? AND sequence > ? AND client_message_id IS NOT NULL`).run(nowIso(), thread.id, messageSequence);
      this.db.prepare(`UPDATE messages SET blocks_json = ?
        WHERE thread_id = ? AND id = ? AND sequence = ?`).run(JSON.stringify(blocks), thread.id, messageId, messageSequence);
      this.db.prepare("DELETE FROM messages WHERE thread_id = ? AND sequence > ?").run(thread.id, messageSequence);
      this.db.prepare(`INSERT INTO message_edit_receipts (thread_id, message_id, client_message_id, text, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(thread_id, message_id, client_message_id) DO UPDATE SET text = excluded.text, created_at = excluded.created_at`)
        .run(thread.id, messageId, clientMessageId, input.text, nowIso());
      // The message search record is intentionally a separate denormalized
      // table. Refresh it explicitly because this is an UPDATE, not INSERT.
      this.db.prepare("DELETE FROM message_search_records WHERE message_id = ?").run(messageId);
      this.db.prepare(`INSERT INTO message_search_records (message_id, thread_id, project_id, message_sequence, role, content)
        SELECT messages.id, messages.thread_id, threads.project_id, messages.sequence, messages.role,
          (SELECT group_concat(json_extract(value, '$.text'), ' ') FROM json_each(messages.blocks_json)
            WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.type') END = 'text'
              AND typeof(CASE WHEN type = 'object' THEN json_extract(value, '$.text') END) = 'text')
        FROM messages JOIN threads ON threads.id = messages.thread_id
        WHERE messages.id = ?`).run(messageId);
      const runningThread: Thread = {
        ...thread,
        status: "running",
        providerSessionId: undefined,
        providerSessionUsage: undefined,
        lastError: undefined,
        updatedAt: nowIso(),
      };
      const storedThread = this.updateThread(runningThread);
      this.db.prepare(`INSERT INTO pending_turns (thread_id, message_id, input_json, queued_turn_id, created_at)
        VALUES (?, ?, ?, NULL, ?)`)
        .run(thread.id, messageId, JSON.stringify(input), nowIso());
      this.db.exec("COMMIT");
      transactionOpen = false;
      return { message: { ...message, blocks }, thread: storedThread, replayed: false };
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  getPendingTurn(threadId: string): PendingTurnRecord | undefined {
    const row = this.db.prepare("SELECT * FROM pending_turns WHERE thread_id = ?").get(threadId) as DbRow | undefined;
    return row ? pendingTurnFromRow(row) : undefined;
  }

  listPendingTurns(): PendingTurnRecord[] {
    return (this.db.prepare("SELECT * FROM pending_turns ORDER BY created_at, thread_id").all() as DbRow[])
      .map(pendingTurnFromRow);
  }

  /**
   * Resolve an interrupted mutating turn without replaying side effects. The
   * terminal assistant diagnostic, thread state, outbox deletion, and queued
   * recovery state share one commit.
   */
  terminalizeInterruptedTurn(
    pendingTurn: PendingTurnRecord,
    message: Message,
    thread: Thread,
    queueError: string,
  ): { message: Message; thread: Thread } {
    this.db.exec("BEGIN IMMEDIATE");
    let transactionOpen = true;
    try {
      const current = this.db.prepare(
        "SELECT message_id FROM pending_turns WHERE thread_id = ?",
      ).get(pendingTurn.threadId) as { message_id: string } | undefined;
      if (!current || current.message_id !== pendingTurn.messageId) {
        throw new Error(`Interrupted turn ${pendingTurn.threadId} changed before recovery`);
      }
      const storedMessage = this.createMessage(message);
      const storedThread = this.updateThread(thread);
      if (pendingTurn.queuedTurnId) {
        this.db.prepare(`
          UPDATE queued_turns
          SET status = 'failed', error_code = 'interrupted_turn_not_replayed',
              last_error = ?, delivered_message_id = NULL,
              edit_lease_id = NULL, edit_lease_expires_at = NULL,
              revision = revision + 1, updated_at = ?
          WHERE thread_id = ? AND id = ? AND revision < ${MAX_QUEUE_VERSION}
        `).run(queueError, thread.updatedAt, thread.id, pendingTurn.queuedTurnId);
      }
      this.db.prepare("DELETE FROM pending_turns WHERE thread_id = ?").run(thread.id);
      this.db.exec("COMMIT");
      transactionOpen = false;
      return { message: storedMessage, thread: storedThread };
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  /** Persist the terminal assistant message and thread state as one recovery boundary. */
  finishTurn(message: Message, thread: Thread): { message: Message; thread: Thread } {
    this.db.exec("BEGIN IMMEDIATE");
    let transactionOpen = true;
    try {
      const storedMessage = this.createMessage(message);
      const storedThread = this.updateThread(thread);
      this.db.prepare("DELETE FROM pending_turns WHERE thread_id = ?").run(thread.id);
      this.db.exec("COMMIT");
      transactionOpen = false;
      return { message: storedMessage, thread: storedThread };
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
  }

  getMessageByClientMessageId(threadId: string, clientMessageId: string): Message | undefined {
    return this.getMessageRequestByClientMessageId(threadId, clientMessageId)?.message;
  }

  getMessageRequestByClientMessageId(
    threadId: string,
    clientMessageId: string,
  ): MessageRequestRecord | undefined {
    const row = this.db.prepare(`
      SELECT sequence AS message_sequence, * FROM messages
      WHERE thread_id = ? AND client_message_id = ? AND role = 'user'
      LIMIT 1
    `).get(threadId, clientMessageId) as DbRow | undefined;
    if (!row) return undefined;
    const requestFingerprint = row.request_fingerprint;
    return {
      message: messageFromRow(row),
      ...(typeof requestFingerprint === "string" && requestFingerprint
        && Buffer.byteLength(requestFingerprint, "utf8") <= MAX_REQUEST_FINGERPRINT_BYTES
        ? { requestFingerprint }
        : {}),
    };
  }

  getMessage(threadId: string, messageId: string): Message | undefined {
    const row = this.db.prepare("SELECT sequence AS message_sequence, * FROM messages WHERE thread_id = ? AND id = ?")
      .get(threadId, messageId) as DbRow | undefined;
    return row ? messageFromRow(row) : undefined;
  }

  getEditReceipt(threadId: string, messageId: string, clientMessageId: string): string | undefined {
    const row = this.db.prepare(`SELECT text FROM message_edit_receipts
      WHERE thread_id = ? AND message_id = ? AND client_message_id = ?`)
      .get(threadId, messageId, clientMessageId) as DbRow | undefined;
    return typeof row?.text === "string" ? row.text : undefined;
  }

  getInvalidatedMessageRequest(threadId: string, clientMessageId: string): { requestFingerprint?: string } | undefined {
    const row = this.db.prepare(`SELECT request_fingerprint FROM invalidated_message_receipts
      WHERE thread_id = ? AND client_message_id = ?`).get(threadId, clientMessageId) as DbRow | undefined;
    if (!row) return undefined;
    return typeof row.request_fingerprint === "string" && row.request_fingerprint
      ? { requestFingerprint: row.request_fingerprint } : {};
  }

  listMessages(threadId: string): Message[] {
    return (this.db.prepare(
      "SELECT sequence AS message_sequence, * FROM messages WHERE thread_id = ? ORDER BY sequence",
    ).all(threadId) as DbRow[])
      .map(messageFromRow);
  }

  /** Read only the newest rows needed for provider continuity; bound in SQL before JSON parsing. */
  listRecentMessages(threadId: string, limit: number): Message[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) return [];
    const rows = this.db.prepare(`
      SELECT ${BOUNDED_MESSAGE_PROJECTION} FROM messages
      WHERE thread_id = ? ORDER BY sequence DESC LIMIT ?
    `).iterate(threadId, limit) as Iterable<DbRow>;
    const newestFirst: Message[] = [];
    let bytes = 0;
    for (const row of rows) {
      const rowBytes = projectedMessageRowBytes(row);
      if (newestFirst.length > 0 && bytes + rowBytes > MAX_MESSAGE_PAGE_READ_BYTES) break;
      newestFirst.push(messageFromRow(row));
      bytes += rowBytes;
    }
    return newestFirst.reverse();
  }

  /** Fetch one assistant result without materializing the thread's full transcript. */
  latestAssistantMessage(threadId: string): Message | undefined {
    const row = this.db.prepare(`
      SELECT ${BOUNDED_MESSAGE_PROJECTION} FROM messages
      WHERE thread_id = ? AND role = 'assistant'
      ORDER BY sequence DESC LIMIT 1
    `).get(threadId) as DbRow | undefined;
    return row ? messageFromRow(row) : undefined;
  }

  /** Fetch the newest bounded transcript page and return it in chronological order. */
  listMessagesPage(
    threadId: string,
    options: { limit: number; beforeSequence?: number },
  ): { messages: Message[]; hasMore: boolean; nextBeforeSequence?: number } {
    const rowLimit = options.limit + 1;
    const rows = options.beforeSequence === undefined
      ? this.db.prepare(`
          SELECT ${BOUNDED_MESSAGE_PROJECTION} FROM messages
          WHERE thread_id = ? ORDER BY sequence DESC LIMIT ?
        `).iterate(threadId, rowLimit)
      : this.db.prepare(`
          SELECT ${BOUNDED_MESSAGE_PROJECTION} FROM messages
          WHERE thread_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?
        `).iterate(threadId, options.beforeSequence, rowLimit);
    const newestFirst: Message[] = [];
    let bytes = 0;
    let hasMore = false;
    for (const row of rows as Iterable<DbRow>) {
      const rowBytes = projectedMessageRowBytes(row);
      if (newestFirst.length >= options.limit
        || (newestFirst.length > 0 && bytes + rowBytes > MAX_MESSAGE_PAGE_READ_BYTES)) {
        hasMore = true;
        break;
      }
      newestFirst.push(messageFromRow(row));
      bytes += rowBytes;
    }
    const messages = newestFirst.reverse();
    return {
      messages,
      hasMore,
      ...(hasMore && messages[0]?.sequence !== undefined
        ? { nextBeforeSequence: messages[0].sequence }
        : {}),
    };
  }

  createQueuedTurn(
    queuedTurn: QueuedTurn,
    requestFingerprint?: string,
  ): QueuedTurn {
    const persisted: QueuedTurn = {
      ...queuedTurn,
      version: queuedTurn.version ?? 1,
      sequence: undefined,
      editLeaseExpiresAt: undefined,
      clientMessageId: queuedTurn.clientMessageId ?? `queue:${queuedTurn.id}`,
      status: queuedTurn.status ?? "pending",
    };
    assertQueuedTurnPersistable(persisted);
    assertRequestFingerprint(requestFingerprint, "Queued turn");
    this.db.prepare(`
      INSERT INTO queued_turns (
        id, thread_id, revision, text, files_json, client_message_id, request_fingerprint,
        status, error_code, last_error,
        delivered_message_id, edit_lease_id, edit_lease_expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    `).run(
      persisted.id,
      persisted.threadId,
      persisted.version,
      persisted.text,
      persisted.files?.length ? JSON.stringify(persisted.files) : null,
      persisted.clientMessageId ?? null,
      requestFingerprint ?? null,
      persisted.status,
      persisted.errorCode ?? null,
      persisted.error ?? null,
      persisted.deliveredMessageId ?? null,
      persisted.createdAt,
      persisted.updatedAt,
    );
    const stored = this.getQueuedTurn(persisted.threadId, persisted.id);
    if (!stored) throw new Error(`Queued turn ${persisted.id} was not persisted`);
    return stored;
  }

  getQueuedTurn(threadId: string, id: string): QueuedTurn | undefined {
    this.quarantineInvalidQueuedTurns(threadId);
    const row = this.db.prepare(`
      WITH queue_row AS (
        SELECT *, rowid AS queue_sequence, CASE WHEN ${QUEUED_ROW_WIRE_BYTES_SQL} > ${API_LIMITS.queueSnapshotBytes - 1_024}
          THEN 1 ELSE 0 END AS compact_row
        FROM queued_turns WHERE thread_id = ? AND id = ?
      )
      SELECT ${queuedTurnProjection("compact_row = 1")} FROM queue_row
    `).get(threadId, id) as DbRow | undefined;
    return row ? queuedTurnFromRow(row) : undefined;
  }

  getQueuedTurnByClientMessageId(threadId: string, clientMessageId: string): QueuedTurn | undefined {
    return this.getQueuedTurnRequestByClientMessageId(threadId, clientMessageId)?.queuedTurn;
  }

  getQueuedTurnRequestByClientMessageId(
    threadId: string,
    clientMessageId: string,
  ): QueuedTurnRequestRecord | undefined {
    this.quarantineInvalidQueuedTurns(threadId);
    const row = this.db.prepare(`
      WITH queue_row AS (
        SELECT *, rowid AS queue_sequence, CASE WHEN ${QUEUED_ROW_WIRE_BYTES_SQL} > ${API_LIMITS.queueSnapshotBytes - 1_024}
          THEN 1 ELSE 0 END AS compact_row
        FROM queued_turns
        WHERE thread_id = ? AND client_message_id = ?
        LIMIT 1
      )
      SELECT ${queuedTurnProjection("compact_row = 1")} FROM queue_row
    `).get(threadId, clientMessageId) as DbRow | undefined;
    if (!row) return undefined;
    const requestFingerprint = row.request_fingerprint;
    return {
      queuedTurn: queuedTurnFromRow(row),
      ...(typeof requestFingerprint === "string" && requestFingerprint
        ? { requestFingerprint }
        : {}),
    };
  }

  /**
   * Quarantine malformed or currently unrepresentable legacy payloads before
   * they can become provider input. Raw columns stay in SQLite for forensic
   * recovery, while every public projection is a small, deletable tombstone.
   */
  private quarantineInvalidQueuedTurns(threadId?: string): void {
    const whereThread = threadId === undefined ? "" : "AND thread_id = ?";
    this.db.prepare(`
      UPDATE queued_turns
      SET status = 'failed', error_code = '${QUEUE_QUARANTINE_CODE}',
          last_error = '${QUEUE_QUARANTINE_MESSAGE.replaceAll("'", "''")}',
          delivered_message_id = NULL, edit_lease_id = NULL, edit_lease_expires_at = NULL,
          revision = CASE WHEN typeof(revision) = 'integer' AND revision BETWEEN 1 AND ${MAX_QUEUE_VERSION - 1}
            THEN revision + 1 ELSE 1 END,
          updated_at = COALESCE(updated_at, created_at)
      WHERE status != 'delivered'
        ${whereThread}
        AND error_code IS NOT '${QUEUE_QUARANTINE_CODE}'
        AND (
          ${INVALID_QUEUED_ROW_SQL}
          OR ${QUEUED_ROW_WIRE_BYTES_SQL} > ${API_LIMITS.queueSnapshotBytes - 1_024}
        )
    `).run(...(threadId === undefined ? [] : [threadId]));
  }

  /** Count and conservatively size visible rows without materializing them. */
  queueAdmissionStats(threadId: string, replacingId?: string): QueueAdmissionStats {
    this.quarantineInvalidQueuedTurns(threadId);
    const replacementClause = replacingId === undefined ? "" : "AND id != ?";
    const row = this.db.prepare(`
      SELECT COUNT(*) AS queue_count,
        MIN(COALESCE(SUM(${QUEUED_ROW_WIRE_BYTES_SQL}), 0), ${Number.MAX_SAFE_INTEGER}) AS wire_bytes
      FROM queued_turns
      WHERE thread_id = ? AND status != 'delivered' ${replacementClause}
    `).get(threadId, ...(replacingId === undefined ? [] : [replacingId])) as DbRow;
    return {
      count: Number(row.queue_count),
      wireBytes: Number(row.wire_bytes),
    };
  }

  /** COUNT + LIMIT snapshot; legacy overflow is compacted in SQL, not JS. */
  queueSnapshot(threadId: string, limit = API_LIMITS.queueItemsMax): StoredQueueSnapshot {
    const boundedLimit = Math.max(0, Math.min(API_LIMITS.queueItemsMax, Math.trunc(limit)));
    this.quarantineInvalidQueuedTurns(threadId);
    const stats = this.db.prepare(`
      SELECT COUNT(*) AS queue_count,
        MIN(COALESCE(SUM(${QUEUED_ROW_WIRE_BYTES_SQL}), 0), ${Number.MAX_SAFE_INTEGER}) AS wire_bytes
      FROM queued_turns WHERE thread_id = ? AND status != 'delivered'
    `).get(threadId) as DbRow;
    const total = Number(stats.queue_count);
    const compact = Number(stats.wire_bytes) > API_LIMITS.queueSnapshotBytes - 1_024;
    const rows = this.db.prepare(`
      WITH queue_rows AS (
        SELECT *, rowid AS queue_sequence, ? AS compact_row
        FROM queued_turns
        WHERE thread_id = ? AND status != 'delivered'
        ORDER BY rowid
        LIMIT ?
      )
      SELECT ${queuedTurnProjection("compact_row = 1")} FROM queue_rows
      ORDER BY queue_sequence
    `).all(compact ? 1 : 0, threadId, boundedLimit) as DbRow[];
    return {
      queue: rows.map(queuedTurnFromRow),
      total,
      complete: rows.length === total,
    };
  }

  /** At most one provider-bearing payload is materialized. */
  getOldestPendingQueuedTurn(threadId: string): QueuedTurn | undefined {
    this.quarantineInvalidQueuedTurns(threadId);
    const row = this.db.prepare(`
      WITH queue_row AS (
        SELECT *, rowid AS queue_sequence, 0 AS compact_row
        FROM queued_turns
        WHERE thread_id = ? AND status = 'pending'
        ORDER BY rowid
        LIMIT 1
      )
      SELECT ${queuedTurnProjection("compact_row = 1")} FROM queue_row
    `).get(threadId) as DbRow | undefined;
    return row ? queuedTurnFromRow(row) : undefined;
  }

  hasVisibleQueuedTurns(threadId: string): boolean {
    this.quarantineInvalidQueuedTurns(threadId);
    const row = this.db.prepare(`
      SELECT 1 AS present FROM queued_turns
      WHERE thread_id = ? AND status != 'delivered' LIMIT 1
    `).get(threadId) as { present: number } | undefined;
    return row?.present === 1;
  }

  /** Count readiness blockers without materializing arbitrary queued payloads. */
  queuedTurnCounts(threadId: string): { pending: number; failed: number } {
    this.quarantineInvalidQueuedTurns(threadId);
    const row = this.db.prepare(`
      SELECT SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
             SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
      FROM queued_turns WHERE thread_id = ? AND status != 'delivered'
    `).get(threadId) as { pending: number | null; failed: number | null };
    return { pending: Number(row.pending ?? 0), failed: Number(row.failed ?? 0) };
  }

  listQueuedTurns(threadId: string): QueuedTurn[] {
    return this.queueSnapshot(threadId).queue;
  }

  updateQueuedTurn(queuedTurn: QueuedTurn, requestFingerprint?: string): QueuedTurn {
    const current = this.getQueuedTurn(queuedTurn.threadId, queuedTurn.id);
    if (!current) throw new Error(`Queued turn ${queuedTurn.id} not found`);
    const expectedVersion = queuedTurn.version ?? current.version;
    const persisted: QueuedTurn = {
      ...queuedTurn,
      sequence: current.sequence,
      version: expectedVersion,
      editLeaseExpiresAt: undefined,
      clientMessageId: queuedTurn.clientMessageId ?? `queue:${queuedTurn.id}`,
    };
    assertQueuedTurnPersistable(persisted);
    assertRequestFingerprint(requestFingerprint, "Queued turn");
    const changed = Number(this.db.prepare(`
      UPDATE queued_turns
      SET text = ?, files_json = ?, client_message_id = ?,
          request_fingerprint = COALESCE(?, request_fingerprint), status = ?, error_code = ?, last_error = ?,
          delivered_message_id = ?, edit_lease_id = NULL, edit_lease_expires_at = NULL,
          revision = revision + 1, created_at = ?, updated_at = ?
      WHERE thread_id = ? AND id = ? AND revision = ? AND revision < ${MAX_QUEUE_VERSION}
    `).run(
      persisted.text,
      persisted.files?.length ? JSON.stringify(persisted.files) : null,
      persisted.clientMessageId ?? null,
      requestFingerprint ?? null,
      persisted.status,
      persisted.errorCode ?? null,
      persisted.error ?? null,
      persisted.deliveredMessageId ?? null,
      persisted.createdAt,
      persisted.updatedAt,
      persisted.threadId,
      persisted.id,
      expectedVersion,
    ).changes);
    if (changed !== 1) throw new Error(`Queued turn ${persisted.id} changed during update`);
    const stored = this.getQueuedTurn(persisted.threadId, persisted.id);
    if (!stored || stored.version !== expectedVersion + 1) {
      throw new Error(`Queued turn ${persisted.id} changed during update`);
    }
    return stored;
  }

  /** Atomically acquire or renew a durable queue-edit pause without changing content revision. */
  acquireQueuedTurnEditLease(
    threadId: string,
    id: string,
    expectedVersion: number,
    leaseId: string,
    now: string,
    expiresAt: string,
  ): QueuedTurnLeaseResult {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new Error("Queued turn expectedVersion must be a positive safe integer");
    }
    if (!leaseId || [...leaseId].length > API_LIMITS.idempotencyKeyChars
      || Buffer.byteLength(leaseId, "utf8") > MAX_QUEUE_LEASE_ID_BYTES) {
      throw new Error("Queue edit lease id exceeds the durable limit");
    }
    const nowMs = Date.parse(now);
    const expiresAtMs = Date.parse(expiresAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      throw new Error("Queue edit lease expiry is invalid");
    }
    this.quarantineInvalidQueuedTurns(threadId);
    const changed = Number(this.db.prepare(`
      UPDATE queued_turns
      SET edit_lease_id = ?, edit_lease_expires_at = ?
      WHERE thread_id = ? AND id = ? AND status != 'delivered' AND revision = ?
        AND (edit_lease_id IS NULL OR julianday(edit_lease_expires_at) <= julianday(?) OR edit_lease_id = ?)
    `).run(leaseId, expiresAt, threadId, id, expectedVersion, now, leaseId).changes);
    if (changed === 1) {
      const queuedTurn = this.getQueuedTurn(threadId, id);
      if (!queuedTurn) throw new Error(`Queued turn ${id} disappeared after edit lease acquisition`);
      return { outcome: "ok", queuedTurn };
    }
    return this.queuedTurnLeaseFailure(threadId, id, expectedVersion, leaseId, now);
  }

  /** Release only the caller's lease; a stale editor can never unlock another editor. */
  releaseQueuedTurnEditLease(
    threadId: string,
    id: string,
    leaseId: string,
  ): QueuedTurnLeaseResult {
    if (!leaseId || [...leaseId].length > API_LIMITS.idempotencyKeyChars
      || Buffer.byteLength(leaseId, "utf8") > MAX_QUEUE_LEASE_ID_BYTES) {
      throw new Error("Queue edit lease id exceeds the durable limit");
    }
    this.quarantineInvalidQueuedTurns(threadId);
    const current = this.db.prepare(`
      SELECT status, revision, edit_lease_id, edit_lease_expires_at
      FROM queued_turns WHERE thread_id = ? AND id = ?
    `).get(threadId, id) as DbRow | undefined;
    if (!current) return { outcome: "not_found" };
    if (current.status === "delivered") return { outcome: "delivered" };
    if (current.edit_lease_id !== null && current.edit_lease_id !== undefined
      && current.edit_lease_id !== leaseId) {
      return { outcome: "lease_conflict" };
    }
    if (current.edit_lease_id === leaseId) {
      this.db.prepare(`
        UPDATE queued_turns SET edit_lease_id = NULL, edit_lease_expires_at = NULL
        WHERE thread_id = ? AND id = ? AND edit_lease_id = ?
      `).run(threadId, id, leaseId);
    }
    const queuedTurn = this.getQueuedTurn(threadId, id);
    if (!queuedTurn) return { outcome: "not_found" };
    return { outcome: "ok", queuedTurn };
  }

  /** Content/status compare-and-swap. A successful save also releases its exact edit lease. */
  updateQueuedTurnCas(
    queuedTurn: QueuedTurn,
    expectedVersion: number,
    editLeaseId: string | undefined,
    now: string,
  ): QueuedTurnLeaseResult {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new Error("Queued turn expectedVersion must be a positive safe integer");
    }
    if (editLeaseId !== undefined && (!editLeaseId
      || [...editLeaseId].length > API_LIMITS.idempotencyKeyChars
      || Buffer.byteLength(editLeaseId, "utf8") > MAX_QUEUE_LEASE_ID_BYTES)) {
      throw new Error("Queue edit lease id exceeds the durable limit");
    }
    if (!Number.isFinite(Date.parse(now))) throw new Error("Queue edit CAS timestamp is invalid");
    const persisted: QueuedTurn = {
      ...queuedTurn,
      version: expectedVersion,
      editLeaseExpiresAt: undefined,
      clientMessageId: queuedTurn.clientMessageId ?? `queue:${queuedTurn.id}`,
    };
    assertQueuedTurnPersistable(persisted);
    this.quarantineInvalidQueuedTurns(persisted.threadId);
    const leaseSql = editLeaseId === undefined
      ? "(edit_lease_id IS NULL OR julianday(edit_lease_expires_at) <= julianday(?))"
      : "edit_lease_id = ? AND julianday(edit_lease_expires_at) > julianday(?)";
    const leaseArgs = editLeaseId === undefined ? [now] : [editLeaseId, now];
    const changed = Number(this.db.prepare(`
      UPDATE queued_turns
      SET text = ?, files_json = ?, client_message_id = ?, status = ?, error_code = ?, last_error = ?,
          delivered_message_id = ?, edit_lease_id = NULL, edit_lease_expires_at = NULL,
          revision = revision + 1, updated_at = ?
      WHERE thread_id = ? AND id = ? AND status != 'delivered'
        AND revision = ? AND revision < ${MAX_QUEUE_VERSION} AND ${leaseSql}
    `).run(
      persisted.text,
      persisted.files?.length ? JSON.stringify(persisted.files) : null,
      persisted.clientMessageId ?? null,
      persisted.status,
      persisted.errorCode ?? null,
      persisted.error ?? null,
      persisted.deliveredMessageId ?? null,
      persisted.updatedAt,
      persisted.threadId,
      persisted.id,
      expectedVersion,
      ...leaseArgs,
    ).changes);
    if (changed === 1) {
      const stored = this.getQueuedTurn(persisted.threadId, persisted.id);
      if (!stored) throw new Error(`Queued turn ${persisted.id} disappeared after CAS`);
      return { outcome: "ok", queuedTurn: stored };
    }
    return this.queuedTurnLeaseFailure(
      persisted.threadId,
      persisted.id,
      expectedVersion,
      editLeaseId,
      now,
    );
  }

  private queuedTurnLeaseFailure(
    threadId: string,
    id: string,
    expectedVersion: number,
    leaseId: string | undefined,
    now: string,
  ): QueuedTurnMutationFailure {
    const row = this.db.prepare(`
      SELECT status, revision, edit_lease_id, edit_lease_expires_at
      FROM queued_turns WHERE thread_id = ? AND id = ?
    `).get(threadId, id) as DbRow | undefined;
    if (!row) return { outcome: "not_found" };
    if (row.status === "delivered") return { outcome: "delivered" };
    if (Number(row.revision) !== expectedVersion) return { outcome: "version_conflict" };
    const persistedLeaseId = typeof row.edit_lease_id === "string" ? row.edit_lease_id : undefined;
    const persistedExpiry = typeof row.edit_lease_expires_at === "string"
      ? row.edit_lease_expires_at
      : undefined;
    if (leaseId !== undefined && persistedLeaseId === leaseId && persistedExpiry !== undefined
      && Date.parse(persistedExpiry) <= Date.parse(now)) {
      return { outcome: "lease_expired" };
    }
    return { outcome: "lease_conflict" };
  }

  failPendingQueuedTurns(threadId: string, errorCode: string, error: string, updatedAt: string): number {
    const boundedError = Buffer.byteLength(error, "utf8") <= MAX_QUEUED_ERROR_BYTES
      ? error
      : Buffer.from(error, "utf8").subarray(0, MAX_QUEUED_ERROR_BYTES).toString("utf8");
    return Number(this.db.prepare(`
      UPDATE queued_turns
      SET status = 'failed', error_code = ?, last_error = ?, delivered_message_id = NULL,
          edit_lease_id = NULL, edit_lease_expires_at = NULL, revision = revision + 1, updated_at = ?
      WHERE thread_id = ? AND status = 'pending' AND revision < ${MAX_QUEUE_VERSION}
    `).run(errorCode.slice(0, 512), boundedError, updatedAt, threadId).changes);
  }

  /** Delete only the reviewed revision, without crossing an active editor lease. */
  deleteQueuedTurn(
    threadId: string,
    id: string,
    expectedVersion: number,
    editLeaseId: string | undefined,
    now: string,
  ): QueuedTurnDeleteResult {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new Error("Queued turn expectedVersion must be a positive safe integer");
    }
    if (editLeaseId !== undefined && (!editLeaseId
      || [...editLeaseId].length > API_LIMITS.idempotencyKeyChars
      || Buffer.byteLength(editLeaseId, "utf8") > MAX_QUEUE_LEASE_ID_BYTES)) {
      throw new Error("Queue edit lease id exceeds the durable limit");
    }
    if (!Number.isFinite(Date.parse(now))) throw new Error("Queue delete CAS timestamp is invalid");
    this.quarantineInvalidQueuedTurns(threadId);
    const leaseSql = editLeaseId === undefined
      ? "(edit_lease_id IS NULL OR julianday(edit_lease_expires_at) <= julianday(?))"
      : "edit_lease_id = ? AND julianday(edit_lease_expires_at) > julianday(?)";
    const leaseArgs = editLeaseId === undefined ? [now] : [editLeaseId, now];
    // The revision and lease predicates are part of the DELETE itself. A
    // concurrent save, delivery, or lease acquisition can therefore never be
    // separated from this decision by a read-then-delete TOCTOU window.
    const changed = Number(this.db.prepare(`
      DELETE FROM queued_turns
      WHERE thread_id = ? AND id = ? AND status != 'delivered'
        AND revision = ? AND ${leaseSql}
    `).run(threadId, id, expectedVersion, ...leaseArgs).changes);
    if (changed === 1) return { outcome: "ok" };
    return this.queuedTurnLeaseFailure(threadId, id, expectedVersion, editLeaseId, now);
  }

  counts(): { projects: number; threads: number; running: number } {
    const projects = Number((this.db.prepare("SELECT COUNT(*) value FROM projects").get() as DbRow).value);
    const threads = Number((this.db.prepare("SELECT COUNT(*) value FROM threads").get() as DbRow).value);
    const running = Number((this.db.prepare(
      "SELECT COUNT(*) value FROM threads WHERE status IN ('running', 'waiting_permission')",
    ).get() as DbRow).value);
    return { projects, threads, running };
  }
}
