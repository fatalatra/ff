import type {
  Environment,
  EnvironmentKind,
  ISODate,
  Message,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  QueuedTurn,
  ReasoningEffort,
  Project,
  Thread,
  Usage,
} from "./domain.js";
import type { AgentEvent, ModelInfo, ProviderDescriptor, ProviderHealth } from "./provider.js";

/**
 * Wire protocol between the ff daemon and clients (CLI, web UI).
 *
 * Commands: REST over HTTP (JSON).  Live updates: WebSocket at /ws (server -> client only,
 * except a "subscribe" message).
 */

/** Dedicated ff port; intentionally distinct from other local development services. */
export const DEFAULT_PORT = 45991;

/** Public request limits. Keep clients and the daemon on the same contract. */
export const API_LIMITS = {
  requestBodyBytes: 2 * 1024 * 1024,
  responseBodyBytes: 8 * 1024 * 1024,
  /** Maximum UTF-8 source file snapshot exposed by the local read-only preview. */
  filePreviewBytes: 512 * 1024,
  threadTitleChars: 120,
  projectNameChars: 120,
  messageChars: 256_000,
  attachmentCount: 10,
  pathChars: 4_096,
  idempotencyKeyChars: 128,
  transcriptPageDefault: 50,
  transcriptPageMax: 200,
  threadListPageDefault: 100,
  threadListPageMax: 200,
  threadListCursorChars: 512,
  threadSearchQueryChars: 120,
  threadSearchDefault: 50,
  threadSearchMax: 200,
  /** Full-history search stays intentionally smaller than title-only search. */
  threadHistorySearchDefault: 30,
  threadHistorySearchMax: 100,
  /** Plain-text previews are bounded independently of the source message. */
  threadHistorySearchSnippetChars: 320,
  /** Bounded team context; a mandatory selected-to-Chief lineage may raise a smaller requested limit. */
  teamContextThreadsDefault: 100,
  teamContextThreadsMax: 200,
  teamContextAncestorMax: 64,
  projectListPageDefault: 100,
  projectListPageMax: 200,
  projectListCursorChars: 512,
  /** Queue snapshots are sent whole over REST and WebSocket in v0.1. */
  queueItemsMax: 128,
  queueSnapshotBytes: 768 * 1024,
  websocketSubscriptionThreads: 256,
  websocketInboundBytes: 64 * 1024,
  websocketBufferedBytes: 1024 * 1024,
} as const;
export const API_PREFIX = "/api";
/** Clients should renew an active queue editor before this durable lease expires. */
export const QUEUE_EDIT_LEASE_TTL_MS = 30_000;

// ---------------------------------------------------------------------------
// REST request/response bodies
// ---------------------------------------------------------------------------

export interface CreateProjectBody {
  name?: string;
  path: string;
}

export interface UpdateProjectBody {
  name?: string;
  defaultProviderId?: string;
  defaultModel?: string;
}

export interface CreateEnvironmentBody {
  projectId: string;
  kind: EnvironmentKind;
  /** Branch name for worktrees; defaults to "ff/<threadId or random>". */
  branch?: string;
  /**
   * Optional idempotency key (1-128 characters), scoped to the project. Reusing
   * it returns the environment claimed by the first accepted request.
   */
  clientRequestId?: string;
}

export interface CreateThreadBody {
  /**
   * Omit (or send an empty value) for an ordinary chat with no project folder.
   * Such threads run in a private ff-owned empty directory and never inherit a
   * previously selected project.
   */
  projectId?: string;
  /** Existing environment, or omit + set `isolate: true` to create a fresh worktree. */
  environmentId?: string;
  isolate?: boolean;
  providerId?: string;
  model?: string;
  permissionMode?: PermissionMode;
  reasoningEffort?: ReasoningEffort;
  /** Root default is chat. With parentId, mode is derived as child. */
  mode?: Thread["mode"];
  title?: string;
  /** Parent thread. Its environment is inherited when environmentId/isolate are omitted. */
  parentId?: string;
  /** Optional first message to send immediately. */
  prompt?: string;
  /**
   * Optional idempotency key (1-128 characters), scoped to the project. Reusing
   * it with the same payload returns the first accepted result. Reusing it with
   * another payload is rejected with `409 idempotency_key_reused`.
   */
  clientRequestId?: string;
}

export interface CreateThreadResponse {
  thread: Thread;
  environment: Environment;
  /** False when an idempotent retry returned an existing thread. */
  created: boolean;
  /** Present when the original request included a prompt accepted by the daemon, including on replay. */
  message?: Message;
}

/** Reconfigure an existing thread without replacing its durable conversation. */
export interface UpdateThreadBody {
  /** Trimmed display title. Must contain 1-120 Unicode characters. */
  title?: string;
  /** Archive or restore the thread without deleting its durable state. */
  archived?: boolean;
  /**
   * Switch providers atomically with model when both are supplied. On a real
   * provider change without model, core selects the target provider's default.
   */
  providerId?: string;
  model?: string;
  permissionMode?: PermissionMode;
  reasoningEffort?: ReasoningEffort;
}

/** Create an independent conversation branch from a durable thread transcript. */
export interface ForkThreadBody {
  /** Optional branch title. When omitted, core derives one from the source title. */
  title?: string;
  /** Optional idempotency key (1-128 characters), scoped to the source thread. */
  clientRequestId?: string;
}

export interface ForkThreadResponse {
  thread: Thread;
  /** False when an idempotent retry returned the branch created earlier. */
  created: boolean;
}

export type PickDirectoryResponse =
  | { status: "selected"; path: string }
  | { status: "cancelled" };

export interface PickFilesBody {
  environmentId: string;
}

export type PickFilesResponse =
  | { status: "selected"; paths: string[] }
  | { status: "cancelled" };

export interface RevealPathBody {
  /** Must be a registered project/environment path or a real descendant of one. */
  path: string;
  /** Required when `path` is relative; it becomes the resolution base. */
  environmentId?: string;
}

export interface RevealPathResponse {
  ok: true;
}

// ---------------------------------------------------------------------------
// Durable sidebar organization
// ---------------------------------------------------------------------------

/** A custom sidebar section. The implicit default section is never persisted. */
export interface NavigationSection {
  id: string;
  name: string;
  position: number;
}

/**
 * Visual placement only. It never changes project ownership or a thread's
 * parent relationship. Only root threads may be assigned; children render
 * under that root in their canonical hierarchy.
 */
export interface NavigationAssignment {
  itemKind: "project" | "thread";
  itemId: string;
  sectionId: string;
  position: number;
}

export interface NavigationStateResponse {
  /** Monotonic optimistic-concurrency revision for all organization writes. */
  revision: number;
  sections: NavigationSection[];
  assignments: NavigationAssignment[];
}

export interface CreateNavigationSectionBody {
  expectedRevision: number;
  name: string;
}

export interface UpdateNavigationSectionBody {
  expectedRevision: number;
  name: string;
}

/** Replaces just layout/order, never project or thread records. */
export interface UpdateNavigationLayoutBody {
  expectedRevision: number;
  /** Every existing custom section exactly once, in desired order. */
  sectionIds: string[];
  /** Complete desired set of custom placements; omitted items return to default. */
  assignments: NavigationAssignment[];
}

export interface DeleteNavigationSectionBody {
  expectedRevision: number;
}

/** A bounded, read-only UTF-8 snapshot of a file inside a registered environment. */
export interface EnvironmentFilePreviewResponse {
  /** The validated relative path requested by the client. */
  path: string;
  /** File content, only when it is regular UTF-8 text and within filePreviewBytes. */
  content: string;
  /** UTF-8 byte count of this snapshot. */
  byteLength: number;
}

export interface SendMessageBody {
  text: string;
  files?: string[];
  /**
   * Optional client-generated idempotency key (1-128 characters), scoped to
   * this thread. Reusing it returns the originally accepted user message and
   * never starts another provider turn.
   */
  clientMessageId?: string;
}

/** Replace an already-sent user prompt and regenerate this point in the conversation. */
export interface EditMessageBody {
  text: string;
  /** A stable key makes a lost HTTP response safe to retry. */
  clientMessageId: string;
  /** Durable transcript tail sequence the editor rendered; stale edits are refused. */
  expectedSequence: number;
}

/** Result of accepting or replaying a user message send. */
export interface SendMessageResponse {
  message: Message;
  /** True only when this request created the message and started a new turn. */
  started: boolean;
}

/** Editable fields on a queued follow-up. At least one field is required; PATCH retries a failed item. */
export interface UpdateQueuedTurnBody {
  /** Revision returned with the queue item; stale revisions are rejected with HTTP 409. */
  expectedVersion: number;
  /** Required when this client currently owns the item's durable edit lease. */
  editLeaseId?: string;
  text?: string;
  /** An empty array removes all attachments. */
  files?: string[];
}

/** Delete exactly the queued-turn revision the client reviewed. */
export interface DeleteQueuedTurnBody {
  /** Revision returned with the queue item; stale snapshots are rejected with HTTP 409. */
  expectedVersion: number;
  /** Required when this client currently owns the item's durable edit lease. */
  editLeaseId?: string;
}

/** Acquire or renew a durable pause before exposing a queued item in an editor. */
export interface AcquireQueuedTurnEditLeaseBody {
  expectedVersion: number;
  /** Stable per editor/reconnect attempt; 1-128 characters. */
  leaseId: string;
}

/** Release an edit pause without changing queue content. */
export interface ReleaseQueuedTurnEditLeaseBody {
  leaseId: string;
}

export interface QueuedTurnEditLeaseResponse {
  queuedTurn: QueuedTurn;
  leaseId: string;
  expiresAt: ISODate;
}

export interface PermissionResponseBody {
  requestId: string;
  decision: PermissionDecision;
}

export interface ProviderInfo extends ProviderDescriptor {
  health: ProviderHealth;
  models: ModelInfo[];
}

/**
 * A safe-to-render summary of a locally configured provider connection.
 * Credential material is deliberately not representable in this response.
 */
export interface ProviderConnectionInfo {
  providerId: "glm" | "acp-grok";
  displayName: string;
  authKind: "api_key" | "cli_oauth";
  connected: boolean;
  /** New API-key connections are only accepted when this is available. */
  credentialStorage: "system_keychain" | "unavailable";
  /** A descriptive source such as "macOS Keychain", never a key or prefix. */
  credentialSource?: string;
  baseUrl?: string;
  defaultModel?: string;
  models?: ModelInfo[];
  health?: ProviderHealth;
}

export interface ProviderConnectionsResponse {
  connections: ProviderConnectionInfo[];
}

/**
 * Connect a provider only after FF has made a deliberately tiny upstream
 * verification request. The key is input-only and is never returned or
 * persisted in FF's JSON configuration/database.
 */
export interface SaveProviderConnectionBody {
  providerId: "glm";
  apiKey: string;
  /** Defaults to the official Z.AI Coding Plan endpoint. */
  baseUrl?: string;
  defaultModel?: string;
}

export interface SaveProviderConnectionResponse {
  connection: ProviderConnectionInfo;
}

export interface StatusResponse {
  version: string;
  dataDir: string;
  uptimeSec: number;
  providers: ProviderInfo[];
  counts: { projects: number; threads: number; running: number };
}

/** Metadata accompanying a bounded, FIFO queue wire snapshot. */
export interface QueueSnapshotMetadata {
  /** Total durable non-delivered rows, including entries omitted from this page. */
  total: number;
  /** True only when `queue` contains every currently visible durable row. */
  complete: boolean;
}

export interface QueueSnapshotResponse extends QueueSnapshotMetadata {
  queue: QueuedTurn[];
}

/** Read-only Git review scopes accepted by the thread diff route. */
export const THREAD_DIFF_SCOPES = ["last_turn", "unstaged", "staged", "branch"] as const;
export type ThreadDiffScope = typeof THREAD_DIFF_SCOPES[number];

/**
 * Whether a requested scope is exact, inferred from provider tool metadata,
 * or cannot be resolved from the local repository/thread state.
 */
export type ThreadDiffAvailability = "available" | "best_effort" | "unavailable";

/** Bounded working-tree or scoped review diff returned by the thread inspector route. */
export interface ThreadDiffResponse {
  diff: string;
  path: string;
  /** True when the daemon omitted the tail to stay inside the REST response budget. */
  truncated: boolean;
  /** Omitted by the legacy unscoped route for backward compatibility. */
  scope?: ThreadDiffScope;
  /** Present for scoped requests; Last turn is metadata-derived best effort. */
  availability?: ThreadDiffAvailability;
  /** Exact merge base used for a Branch comparison, when one is available. */
  baseRevision?: string;
}

/** Metadata for a descending `(updatedAt, id)` keyset page. */
export interface KeysetPageMetadata {
  /** Effective server-enforced page size. */
  limit: number;
  /** True when at least one older row exists after this page. */
  hasMore: boolean;
  /** Opaque exclusive cursor to pass as `cursor` for the next older page. */
  nextCursor?: string;
}

export type ThreadListPageMetadata = KeysetPageMetadata;
export type ProjectListPageMetadata = KeysetPageMetadata;

/** Bounded response from `GET /api/projects`. */
export interface ProjectListResponse {
  projects: Project[];
  page: ProjectListPageMetadata;
}

/** Bounded response from `GET /api/threads`. */
export interface ThreadListResponse {
  threads: Thread[];
  page: ThreadListPageMetadata;
}

/** Project-scoped literal title search; hasMore asks the client to refine its query. */
export interface ThreadSearchResponse {
  threads: Thread[];
  page: { limit: number; hasMore: boolean };
}

/** One safe, text-only hit in a project conversation history. */
export interface ThreadHistorySearchMatch {
  thread: Thread;
  /** `title` means the conversation title matched; otherwise this anchors a text message. */
  source: "title" | "message";
  /** Present only for a matched durable text message. */
  messageId?: string;
  /** Durable position inside the conversation when source is `message`. */
  messageSequence?: number;
  /** User or assistant only; tool/reasoning/error payloads never enter this index. */
  role?: "user" | "assistant";
  /** Bounded plain text for rendering as ordinary escaped React text. */
  snippet: string;
}

/** Project-scoped, bounded full-history search. The next cursor is exclusive. */
export interface ThreadHistorySearchResponse {
  matches: ThreadHistorySearchMatch[];
  page: { limit: number; hasMore: boolean; nextCursor?: string };
}

/** Why the selected-to-Chief lineage could not be proven complete. */
export type ThreadTeamContextLineageIssue = "missing_parent" | "cycle" | "ancestor_limit";

/**
 * Bounded hierarchy context for one selected thread.
 *
 * `threads` always contains `selected` and every returned ancestor. Consumers
 * must treat the hierarchy as complete only when `complete` is true; `hasMore`
 * distinguishes a known row-limit truncation from corrupt/missing lineage.
 */
export interface ThreadTeamContextResponse {
  selected: Thread;
  /** Chief/root to direct parent, excluding `selected`. */
  ancestors: Thread[];
  /** Mandatory lineage followed by a bounded selection of the resolved root subtree. */
  threads: Thread[];
  /** Present only when a Chief was reached through the available lineage. */
  chiefId?: string;
  /** Effective row limit; may exceed a smaller request so mandatory lineage is never dropped. */
  limit: number;
  /** True only when the full lineage and resolved team subtree are both present. */
  complete: boolean;
  /** True when known hierarchy rows were omitted by a configured bound. */
  hasMore: boolean;
  lineageIssue?: ThreadTeamContextLineageIssue;
}

/** Project detail with a bounded first or subsequent thread page. */
export interface ProjectDetailResponse {
  project: Project;
  environments: Environment[];
  threads: Thread[];
  threadPage: ThreadListPageMetadata;
}

export interface ThreadDetail {
  thread: Thread;
  messages: Message[];
  /**
   * Authoritative thread-event watermark captured with this snapshot. Clients
   * must apply only live events whose `revision` is greater than this value.
   */
  snapshotRevision?: number;
  /** Cursor metadata for the newest transcript page (messages remain chronological). */
  messagePage?: {
    limit: number;
    hasMore: boolean;
    /** Pass as `before` to fetch the next older page. */
    nextBeforeSequence?: number;
  };
  /** Pending and terminal-failed follow-ups in FIFO order; delivered tombstones are hidden. */
  queue: QueuedTurn[];
  /** Explicit completeness contract for the bounded queue wire snapshot. */
  queueSnapshot?: QueueSnapshotMetadata;
  pendingPermission?: PermissionRequest;
  /** All pending requests; pendingPermission mirrors the first for v0.1 clients. */
  pendingPermissions?: PermissionRequest[];
  /** Partial assistant blocks of the in-flight turn, if running. */
  liveBlocks?: Message["blocks"];
}

export interface ApiError {
  error: string;
  code?: string;
}

// ---------------------------------------------------------------------------
// WebSocket events (server -> client)
// ---------------------------------------------------------------------------

export type ServerEvent = (
  | { type: "hello"; version: string; streamId?: string }
  | { type: "subscribed"; threadIds: string[] }
  | { type: "project.created"; project: Project }
  | { type: "project.updated"; project: Project }
  | { type: "project.deleted"; projectId: string }
  | { type: "environment.created"; environment: Environment }
  | { type: "environment.deleted"; environmentId: string }
  | { type: "thread.created"; thread: Thread }
  | { type: "thread.updated"; thread: Thread }
  | { type: "thread.deleted"; threadId: string }
  | { type: "message.created"; message: Message }
  /** The transcript was rewritten from an edited user message; reload that thread. */
  | { type: "thread.transcript_replaced"; threadId: string; message: Message }
  /** Streaming provider event for an in-flight turn. */
  | { type: "thread.event"; threadId: string; event: AgentEvent }
  | { type: "thread.turn_started"; threadId: string }
  | { type: "thread.turn_ended"; threadId: string; usage?: Usage; error?: string }
  | { type: "thread.queue_updated"; threadId: string; queue: QueuedTurn[]; queueSnapshot?: QueueSnapshotMetadata }
) & {
  /** Monotonic per-connection sequence. Gaps therefore indicate a lost frame. */
  eventSequence?: number;
  /**
   * Monotonic per-thread state revision. Present on every thread-scoped event;
   * compare it with ThreadDetail.snapshotRevision during HTTP/WS reconciliation.
   */
  revision?: number;
};

/**
 * Client -> server over WS. A new socket receives only lightweight global
 * lifecycle events; subscribe opts into heavy message/tool/queue payloads for
 * the selected thread IDs.
 */
export type ClientEvent = { type: "subscribe"; threadIds: string[] } | { type: "ping" };

// ---------------------------------------------------------------------------
// REST routes (documentation + shared constants for CLI/web clients)
// ---------------------------------------------------------------------------

export const routes = {
  status: `${API_PREFIX}/status`,
  providers: `${API_PREFIX}/providers`,
  providerConnections: `${API_PREFIX}/provider-connections`,
  providerModels: (id: string) => `${API_PREFIX}/providers/${id}/models`,
  pickDirectory: `${API_PREFIX}/system/pick-directory`,
  pickFiles: `${API_PREFIX}/system/pick-files`,
  revealPath: `${API_PREFIX}/system/reveal-path`,
  navigation: `${API_PREFIX}/navigation`,
  navigationSections: `${API_PREFIX}/navigation/sections`,
  navigationSection: (id: string) => `${API_PREFIX}/navigation/sections/${id}`,
  navigationLayout: `${API_PREFIX}/navigation/layout`,
  projects: `${API_PREFIX}/projects`,
  project: (id: string) => `${API_PREFIX}/projects/${id}`,
  environments: `${API_PREFIX}/environments`,
  environment: (id: string) => `${API_PREFIX}/environments/${id}`,
  environmentFilePreview: (id: string, path: string) =>
    `${API_PREFIX}/environments/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
  threads: `${API_PREFIX}/threads`,
  threadHistorySearch: `${API_PREFIX}/thread-history-search`,
  thread: (id: string) => `${API_PREFIX}/threads/${id}`,
  threadTeamContext: (id: string) => `${API_PREFIX}/threads/${id}/team-context`,
  threadFork: (id: string) => `${API_PREFIX}/threads/${id}/fork`,
  threadMessages: (id: string) => `${API_PREFIX}/threads/${id}/messages`,
  threadQueue: (id: string) => `${API_PREFIX}/threads/${id}/queue`,
  queuedTurn: (threadId: string, id: string) => `${API_PREFIX}/threads/${threadId}/queue/${id}`,
  queuedTurnEditLease: (threadId: string, id: string) => `${API_PREFIX}/threads/${threadId}/queue/${id}/edit-lease`,
  threadCancel: (id: string) => `${API_PREFIX}/threads/${id}/cancel`,
  threadPermission: (id: string) => `${API_PREFIX}/threads/${id}/permission`,
  threadDiff: (id: string, scope?: ThreadDiffScope) =>
    `${API_PREFIX}/threads/${id}/diff${scope ? `?scope=${encodeURIComponent(scope)}` : ""}`,
  ws: "/ws",
} as const;
