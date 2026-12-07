import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowRight,
  Bot,
  Braces,
  Check,
  ChevronRight,
  CirclePlus,
  Clock3,
  Command,
  CornerDownLeft,
  Copy,
  FileCode2,
  Ellipsis,
  FolderOpen,
  FolderGit2,
  Gauge,
  GitBranch,
  GitFork,
  LockKeyhole,
  LoaderCircle,
  Maximize2,
  Menu,
  MessageSquarePlus,
  MessagesSquare,
  Orbit,
  Palette,
  PanelRight,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Square,
  Trash2,
  UserRound,
  UsersRound,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  CSSProperties,
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
} from "react";
import type {
  ClientEvent,
  CreateThreadBody,
  Environment,
  EnvironmentFilePreviewResponse,
  CreateThreadResponse,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  Project,
  ProjectListPageMetadata,
  ProviderInfo,
  ProviderConnectionInfo,
  QueueSnapshotMetadata,
  QueuedTurn,
  QueuedTurnEditLeaseResponse,
  ReasoningEffort,
  ServerEvent,
  StatusResponse,
  Thread,
  ThreadDetail,
  ThreadDiffAvailability,
  ThreadDiffScope,
  ThreadListPageMetadata,
  ThreadTeamContextResponse,
  TextBlock,
} from "@ff/shared";
import { API_LIMITS, PROJECTLESS_PROJECT_ID, QUEUE_EDIT_LEASE_TTL_MS } from "@ff/shared";
import { api, ApiError, subscribeApiConnection } from "./api.js";
import { AgentActivityTray } from "./agent-activity-tray.js";
import { RunStatusLine } from "./run-status-line.js";
import { AgentReplyRejectedError, sendAgentReply } from "./agent-delivery.js";
import type { AgentReplyDelivery, AgentReplyResult } from "./agent-delivery.js";
import { agentDeliveryCapabilities } from "./agent-delivery-capabilities.js";
import { hasPendingChildReply, loadChildReply, removeChildReply, subscribeChildReplyChanges } from "./child-reply-state.js";
import { refreshBackgroundAgentStatus } from "./agent-status-refresh.js";
import { createProviderStatusRefresh } from "./provider-status-refresh.js";
import { ExpandedTextEditor } from "./expanded-text-editor.js";
import { FilePreview } from "./file-preview.js";
import { filePreviewSourceKey } from "./file-preview-state.js";
import { ConversationWelcome } from "./conversation-welcome.js";
import { DraftChat, DraftChatStorageRecovery, type DraftChatCreateOptions } from "./draft-chat.js";
import { activateDraftChat, deactivateDraftChat, draftChatStorageRecovery, listDraftChatStates, loadDraftChatState, resetDraftChatStorage, startDraftChat } from "./draft-chat-state.js";
import type { StartDraftChatOptions } from "./draft-chat-state.js";
import { useSidebarProjects } from "./sidebar-projects.js";
import { appendComposerSuggestion } from "./composer-suggestions.js";
import { scheduleGlobalThreadSearch, type GlobalThreadSearchResult } from "./palette-search.js";
import { AppearanceDialog } from "./appearance.js";
import { ProviderConnections } from "./provider-connections.js";
import { applyOptimisticSendStatus, applyThreadRealtimeEvent, deleteCollectionKeys, deleteThreadDisabledReason, deriveComposerDispatchState, firstEnabledIndex, foreignQueuedTurnEditLeaseExpiry, INITIAL_TRANSCRIPT_WINDOW, mergeMessages, moveEnabledIndex, nextForeignQueuedTurnEditLeaseExpiry, omitRecordKeys, reconcileQueuedTurnResponse, releaseQueuedTurnEditLeaseAfterRenewal, replayThreadRealtimeEvents, setPendingFlag, settlePendingOperation, shouldClearSubmittedDraft, shouldClearSubmittedFiles, threadEventsAfterSnapshot, threadRealtimeEventId, threadSnapshotWasSuperseded, TRANSCRIPT_WINDOW_STEP, visibleTranscriptMessages } from "./app-state.js";
import type { ComposerSubmittedIntent, ThreadRealtimeEvent } from "./app-state.js";
import { realtimeReconnectDelay } from "./app-state.js";
import {
  absoluteTime,
  BrandMark,
  ContentBlocks,
  MessageCopyAction,
  EmptyState,
  errorText,
  FileGlyph,
  InlineError,
  LoadingRows,
  Modal,
  providerLabel,
  relativeTime,
  StatusMark,
  statusLabel,
  tokenCount,
  useConfirmationDialog,
} from "./components.js";
import type { ConnectionState } from "./components.js";
import { diffTotals, parseUnifiedDiff } from "./diff.js";
import {
  REVIEW_COMMENT_LIMIT,
  reviewRefreshStatus,
  sameReviewTarget,
  upsertReviewComment,
} from "./review-state.js";
import type { ReviewComment, ReviewCommentTarget, ReviewThreadState } from "./review-state.js";
import { loadStoredReviewState, updateStoredReviewState, removeStoredReviewStates, removeStoredProjectReviewStates, REVIEW_SOURCE_CHARS, REVIEW_TEXT_CHARS } from "./review-storage.js";
import type { LoadedReviewState } from "./review-storage.js";
import {
  loadStoredComposerDraft,
  persistStoredComposerDraft,
  removeStoredDrafts,
  removeStoredProjectDrafts,
} from "./draft-storage.js";
import { createBrowserOperationIntentRegistry } from "./operation-intents.js";
import type { OperationIntentLease, OperationIntentRegistry } from "./operation-intents.js";
import { hasActiveOverlay, isTopmostOverlay, registerOverlay } from "./overlay-stack.js";
import { syncAfterRestMutation } from "./rest-mutation-sync.js";
import { SelectMenu } from "./select-menu.js";
import type { SelectMenuOption } from "./select-menu.js";
import { safeLocalStorage, safeSessionStorage } from "./safe-storage.js";
import { removeNavigationPins, removeProjectNavigationPins } from "./navigation-pins.js";
import { isQueueableSendConflict, sameComposerSnapshot } from "./send-reroute.js";
import { advanceRealtimeContinuity, appendByteBoundedEvent, closeRealtimeContinuity, jsonEncodedBytes, parseServerEventEnvelope } from "./realtime-continuity.js";
import type { ByteBoundedEventBuffer, RealtimeContinuityState } from "./realtime-continuity.js";
import {
  nextAttentionThreadId,
  parsePersistedSidebarOpen,
  parsePersistedSidebarWidth,
  serializeSidebarOpen,
  serializeSidebarWidth,
} from "./navigation-state.js";
import { WorkspaceNavigator } from "./workspace-navigator.js";
import type { NavigatorThreadAction } from "./workspace-navigator.js";
import {
  createBrowserThreadCreateIntentRegistry,
  settleThreadCreateFailure,
  withThreadCreateClientRequestId,
} from "./thread-create-intents.js";
import type { ThreadCreateIntentLease, ThreadCreateIntentRegistry } from "./thread-create-intents.js";

type InspectorTab = "changes" | "run" | "context";
type DialogName = "project" | "thread" | "settings" | "connections" | "appearance" | "rename" | undefined;
interface Notice { kind: "success" | "error"; message: string }
interface SendIntent { projectId: string; text: string; files: string[]; clientMessageId: string; lease: OperationIntentLease; draftRevision: number; attachmentRevision: number; delivery?: "send" | "send_now" }
interface Acknowledgement { acknowledged: Promise<void>; acknowledge: () => void }
interface QueueSendIntent extends SendIntent, Acknowledgement {}
interface QueueMutationIntent extends Acknowledgement {
  operationId: string;
  threadId: string;
  itemId: string;
  kind: "update" | "delete";
  text?: string;
  files?: string[];
  previousText?: string;
  previousFiles?: string[];
  previousStatus?: QueuedTurn["status"];
  previousUpdatedAt?: string;
  previousVersion?: number;
}
type QueueMutationKind = QueueMutationIntent["kind"];
type QueueUpdateResult =
  | { outcome: "saved" }
  | { outcome: "conflict" | "failed"; message: string };
interface QueueEditorLease {
  threadId: string;
  itemId: string;
  leaseId: string;
  expectedVersion: number;
  expiresAt: string;
}
interface QueueEditRecovery {
  itemId: string;
  text: string;
  message: string;
}
interface QueueEditorNotice {
  tone: "warning" | "error" | "success";
  message: string;
}

const PROJECT_STORAGE_KEY = "ff.selectedProject";
const THREAD_STORAGE_KEY = "ff.selectedThread";
const SIDEBAR_OPEN_STORAGE_KEY = "ff.sidebar.open";
const SIDEBAR_WIDTH_STORAGE_KEY = "ff.sidebar.width";
const DIFF_PARSE_LIMIT = 750_000;
const DIFF_LINE_RENDER_LIMIT = 2_000;
const DIFF_FILE_RENDER_LIMIT = 300;
const TOOL_INPUT_PREVIEW_LIMIT = 6_000;
const SEND_ACK_TTL_MS = 30_000;
const QUEUE_EDIT_LEASE_RENEW_MS = Math.floor(QUEUE_EDIT_LEASE_TTL_MS * 0.4);
const QUEUE_EDIT_LEASE_EXPIRY_GUARD_MS = 400;
// Large enough for a full streamed answer while still bounding a stalled
// initial-detail request. The buffer is discarded after every reconciliation.
const THREAD_EVENT_BUFFER_LIMIT = 1_000;
const THREAD_EVENT_BUFFER_BYTES = 4 * 1024 * 1024;
const TRANSCRIPT_PAGE_SIZE = 100;
const REST_PROBE_ONLINE_MS = 15_000;
const REST_PROBE_RETRY_MS = 1_800;
const NEW_WORKTREE_ENVIRONMENT_VALUE = "__new_worktree__";

/**
 * A local draft is independent of the selected saved conversation. Only
 * project-specific actions preselect a folder; the global action leaves it open.
 */
interface ChatCreateTarget {
  draftId?: string;
  recoveryRaw?: string;
  recoveryTarget?: StartDraftChatOptions;
}
const EMPTY_REVIEW_STATE: ReviewThreadState = { comments: [], commentDraft: "" };

function characterCount(value: string): number {
  return Array.from(value).length;
}

function withinLimit(value: string, limit: number): boolean {
  return characterCount(value) <= limit;
}

/** Retain one code point past the public limit so the UI can explain the
 * validation error, while bounding hostile paste/input without relying on
 * HTML maxLength's incompatible UTF-16 code-unit semantics. */
export function boundedInputForValidation(value: string, limit: number): string {
  const boundedUnits = value.slice(0, limit * 2 + 2);
  return Array.from(boundedUnits).slice(0, limit + 1).join("");
}

export function mergeAttachmentPaths(
  current: readonly string[],
  incoming: readonly string[],
  limit = API_LIMITS.attachmentCount,
): { files: string[]; omitted: number } {
  const unique = [...new Set([...current, ...incoming])];
  return { files: unique.slice(0, limit), omitted: Math.max(0, unique.length - limit) };
}

function subscribeToThread(socket: WebSocket | undefined, threadId: string | undefined): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({
    type: "subscribe",
    threadIds: threadId ? [threadId] : [],
  } satisfies ClientEvent));
}

function permissionQueue(detail: ThreadDetail | undefined): PermissionRequest[] {
  if (detail?.pendingPermissions?.length) return detail.pendingPermissions;
  return detail?.pendingPermission ? [detail.pendingPermission] : [];
}

function upsertProject(projects: Project[], incoming: Project, preferIncomingOnEqual = true): Project[] {
  const existing = projects.find((project) => project.id === incoming.id);
  const freshest = !existing || incoming.updatedAt > existing.updatedAt
    || (preferIncomingOnEqual && incoming.updatedAt === existing.updatedAt)
    ? incoming
    : existing;
  return existing
    ? projects.map((project) => project.id === incoming.id ? freshest : project)
    : [...projects, incoming];
}

function upsertEnvironment(environments: Environment[], incoming: Environment): Environment[] {
  return environments.some((environment) => environment.id === incoming.id)
    ? environments.map((environment) => environment.id === incoming.id ? incoming : environment)
    : [...environments, incoming];
}

/** Insert or replace a thread whose freshness has already been established by
 * a request token or monotonic websocket revision. Wall-clock timestamps are
 * presentation data and must not override that ordering decision. */
function upsertAuthoritativeThread(threads: Thread[], incoming: Thread): Thread[] {
  return threads.some((thread) => thread.id === incoming.id)
    ? threads.map((thread) => thread.id === incoming.id ? incoming : thread)
    : [incoming, ...threads];
}

function healthyProvider(providers: ProviderInfo[], preferred?: string): ProviderInfo | undefined {
  const usable = (provider: ProviderInfo): boolean => provider.health.ok && provider.models.length > 0;
  return providers.find((provider) => provider.id === preferred && usable(provider))
    ?? providers.find(usable)
    ?? providers.find((provider) => provider.models.length > 0)
    ?? providers[0];
}

function quickChatDisabledReason(project: Project | undefined, providers: ProviderInfo[], offline: boolean, creating: boolean): string | undefined {
  if (!project) return "Сначала добавьте проект";
  if (offline) return "API ядра недоступен";
  if (creating) return "Другой чат уже создаётся";
  const provider = healthyProvider(providers, project.defaultProviderId);
  const model = provider?.models.find((candidate) => candidate.id === project.defaultModel)
    ?? provider?.models.find((candidate) => candidate.isDefault)
    ?? provider?.models[0];
  return !provider?.health.ok || !model ? "Нет доступного провайдера и модели" : undefined;
}

function modelChoiceValue(providerId: string, model: string): string {
  return JSON.stringify([providerId, model]);
}

function parseModelChoice(value: string): { providerId: string; model: string } | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") return undefined;
    return { providerId: parsed[0], model: parsed[1] };
  } catch {
    return undefined;
  }
}

function threadMode(thread: Thread): "chat" | "chief" | "child" {
  return (thread as Thread & { mode?: "chat" | "chief" | "child" }).mode ?? (thread.parentId ? "child" : "chief");
}

function threadTitle(thread: Thread): string {
  if (thread.title === "New chat") return "Новый чат";
  if (thread.title !== "New thread") return thread.title;
  return threadMode(thread) === "chief"
    ? "Новая команда"
    : threadMode(thread) === "child"
      ? "Дочерняя задача"
      : "Новый чат";
}

function archiveSuccessMessage(thread: Thread, archived: boolean): string {
  const mode = threadMode(thread);
  if (archived) {
    if (mode === "chief") return "Команда перемещена в архив; уже запущенные дочерние агенты продолжат работу";
    if (mode === "child") return "Дочерний агент перемещён в архив";
    return "Чат перемещён в архив";
  }
  if (mode === "chief") return "Команда восстановлена из архива";
  if (mode === "child") return "Дочерний агент восстановлен из архива";
  return "Чат восстановлен из архива";
}

function archiveMenuDescription(thread: Thread): string {
  const mode = threadMode(thread);
  if (thread.status === "archived") {
    if (mode === "chief") return "Вернуть команду в рабочий список";
    if (mode === "child") return "Вернуть дочернего агента в рабочий список";
    return "Вернуть чат в рабочий список";
  }
  if (mode === "chief") return "Скрыть команду; запущенные дочерние агенты продолжат работу";
  if (mode === "child") return "Скрыть дочернего агента без потери истории";
  return "Скрыть чат без потери истории";
}

function providerHealthDetail(detail: string): string {
  if (detail === "Credential found from OpenCode Z.AI Coding Plan; API access has not been probed yet") return "Данные входа найдены в OpenCode Z.AI Coding Plan; доступ к API ещё не проверен";
  if (detail === "Credentials loaded from OpenCode Z.AI Coding Plan") return "Данные входа загружены из OpenCode Z.AI Coding Plan";
  if (detail === "ACP v1 ready") return "ACP v1 готов";
  if (/not found/iu.test(detail)) return detail.replace(/not found/giu, "не найден");
  if (/unavailable/iu.test(detail)) return detail.replace(/unavailable/giu, "недоступен");
  return detail;
}

function credentialSourceLabel(source: string | undefined): string {
  if (source === "provider configuration") return "конфигурация ff";
  if (source === "OpenCode Z.AI Coding Plan") return "OpenCode Z.AI Coding Plan";
  if (source === "Claude Z.AI settings") return "настройки Claude Z.AI";
  return source ?? "локальная конфигурация";
}

function providerConnectionSummary(provider: ProviderInfo): string {
  if (!provider.health.ok) return providerHealthDetail(provider.health.detail);
  if (provider.health.readiness === "configured") return `${credentialSourceLabel(provider.health.credentialSource)} · данные входа найдены, API не проверен`;
  if (provider.health.readiness === "verified") return providerHealthDetail(provider.health.detail);
  if (provider.kind === "acp") return "ACP-процесс отвечает";
  return providerHealthDetail(provider.health.detail);
}

function providerHealthTone(provider: ProviderInfo): "is-ok" | "is-configured" | "is-down" {
  if (!provider.health.ok) return "is-down";
  return provider.health.readiness === "configured" ? "is-configured" : "is-ok";
}

function providerHealthLabel(provider: ProviderInfo): string {
  if (!provider.health.ok || provider.models.length === 0) return "Недоступен";
  return provider.health.readiness === "configured" ? "Настроен" : "Готов";
}

function formatUnknown(value: unknown): string {
  if (typeof value === "string") return value.length > TOOL_INPUT_PREVIEW_LIMIT ? `${value.slice(0, TOOL_INPUT_PREVIEW_LIMIT)}… [предпросмотр сокращён]` : value;
  try {
    const text = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "string" && item.length > 2_000) return `${item.slice(0, 2_000)}… [сокращено]`;
      if (Array.isArray(item) && item.length > 60) return [...item.slice(0, 60), `… ещё ${item.length - 60}`];
      return item;
    }, 2);
    const printable = text ?? String(value);
    return printable.length > TOOL_INPUT_PREVIEW_LIMIT ? `${printable.slice(0, TOOL_INPUT_PREVIEW_LIMIT)}\n… [предпросмотр сокращён]` : printable;
  } catch { return String(value).slice(0, TOOL_INPUT_PREVIEW_LIMIT); }
}

export function createClientMessageId(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  if (typeof crypto?.getRandomValues === "function") {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return `message-${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  }
  // This identifier provides retry uniqueness, not authorization. Keep queue
  // editing usable in restricted webviews which expose no WebCrypto.
  return `message-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function createQueueEditLeaseId(): string {
  return `queue-edit-${createClientMessageId()}`;
}

function createAcknowledgement(): Acknowledgement {
  let acknowledge = (): void => undefined;
  const acknowledged = new Promise<void>((resolve) => { acknowledge = resolve; });
  return { acknowledged, acknowledge };
}

function setQueueMutation(current: Record<string, QueueMutationKind | undefined>, itemId: string, kind?: QueueMutationKind): Record<string, QueueMutationKind | undefined> {
  if (kind) return current[itemId] === kind ? current : { ...current, [itemId]: kind };
  if (!current[itemId]) return current;
  const next = { ...current };
  delete next[itemId];
  return next;
}

function sameFiles(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((file, index) => file === b[index]);
}

function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function useMountedRef(): { current: boolean } {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}

export function App(): ReactNode {
  const mounted = useMountedRef();
  const { requestConfirmation, confirmationDialog } = useConfirmationDialog();
  const [projects, setProjects] = useState<Project[]>([]);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [status, setStatus] = useState<StatusResponse>();
  const [threads, setThreads] = useState<Thread[]>([]);
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [detail, setDetail] = useState<ThreadDetail>();
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(() => safeLocalStorage.getItem(PROJECT_STORAGE_KEY) ?? undefined);
  const [selectedThreadId, setSelectedThreadId] = useState<string | undefined>(() => safeLocalStorage.getItem(THREAD_STORAGE_KEY) ?? undefined);
  const [restConnection, setRestConnection] = useState<ConnectionState>("connecting");
  const [streamConnection, setStreamConnection] = useState<ConnectionState>("connecting");
  const [shellLoading, setShellLoading] = useState(true);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [sidebarRefreshVersion, setSidebarRefreshVersion] = useState(0);
  const pickingProjectRef = useRef(false);
  const [projectsPage, setProjectsPage] = useState<ProjectListPageMetadata>();
  const [threadsPage, setThreadsPage] = useState<ThreadListPageMetadata>();
  const [teamContext, setTeamContext] = useState<ThreadTeamContextResponse>();
  const [teamContextLoading, setTeamContextLoading] = useState(false);
  const [teamContextError, setTeamContextError] = useState<string>();
  const [loadingMoreProjects, setLoadingMoreProjects] = useState(false);
  const [loadingMoreThreads, setLoadingMoreThreads] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [shellError, setShellError] = useState<string>();
  const [threadsError, setThreadsError] = useState<string>();
  const [detailError, setDetailError] = useState<string>();
  // A history-search result is deliberately a separate, bounded transcript
  // window.  Do not merge an old page into the live/latest snapshot: doing so
  // would create an invisible gap and make `nextBeforeSequence` skip messages.
  const [historyWindow, setHistoryWindow] = useState<{ threadId: string; detail: ThreadDetail; sequence: number }>();
  const [transcriptFocus, setTranscriptFocus] = useState<{ threadId: string; messageId: string; token: number }>();
  const [rawDiff, setRawDiff] = useState("");
  const [diffRoot, setDiffRoot] = useState("");
  const [diffThreadId, setDiffThreadId] = useState<string>();
  const [diffLoadedScope, setDiffLoadedScope] = useState<ThreadDiffScope>();
  const [diffScope, setDiffScope] = useState<ThreadDiffScope>("unstaged");
  const [diffAvailability, setDiffAvailability] = useState<ThreadDiffAvailability>();
  const [diffBaseRevision, setDiffBaseRevision] = useState<string>();
  const [diffTruncated, setDiffTruncated] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string>();
  const [reviewStates, setReviewStates] = useState<Record<string, LoadedReviewState>>(() => selectedThreadId
    ? { [selectedThreadId]: loadStoredReviewState(safeLocalStorage, selectedThreadId) }
    : {});
  const reviewStatesRef = useRef(reviewStates);
  const [drafts, setDrafts] = useState<Record<string, string>>(() => selectedThreadId
    ? { [selectedThreadId]: loadStoredComposerDraft(safeLocalStorage, selectedThreadId).text }
    : {});
  const [attachments, setAttachments] = useState<Record<string, string[]>>(() => selectedThreadId
    ? { [selectedThreadId]: loadStoredComposerDraft(safeLocalStorage, selectedThreadId).files }
    : {});
  const [pickingFilesThreads, setPickingFilesThreads] = useState<Record<string, boolean>>({});
  const [sendingThreads, setSendingThreads] = useState<Record<string, boolean>>({});
  const [editingMessageIds, setEditingMessageIds] = useState<Record<string, boolean>>({});
  const [queueingThreads, setQueueingThreads] = useState<Record<string, boolean>>({});
  const [mutatingQueuedTurns, setMutatingQueuedTurns] = useState<Record<string, QueueMutationKind | undefined>>({});
  const [stoppingThreads, setStoppingThreads] = useState<Record<string, boolean>>({});
  const [changingModelThreads, setChangingModelThreads] = useState<Record<string, boolean>>({});
  const [creatingChatProjects, setCreatingChatProjects] = useState<Record<string, boolean>>({});
  const [forkingThreads, setForkingThreads] = useState<Record<string, boolean>>({});
  const [deletingThreads, setDeletingThreads] = useState<Record<string, boolean>>({});
  const [resolvingPermissions, setResolvingPermissions] = useState<Record<string, { requestId: string; decision: PermissionDecision }>>({});
  const [dialog, setDialog] = useState<DialogName>();
  const [chatCreateTarget, setChatCreateTarget] = useState<ChatCreateTarget | undefined>(() => {
    const restored = loadDraftChatState(safeSessionStorage);
    return restored ? { draftId: restored.id } : undefined;
  });
  const chatCreateTargetRef = useRef<ChatCreateTarget | undefined>(chatCreateTarget);
  const [threadParentId, setThreadParentId] = useState<string>();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("changes");
  const [navigatorOpen, setNavigatorOpen] = useState(false);
  const [navigatorCollapsed, setNavigatorCollapsed] = useState(() => !parsePersistedSidebarOpen(
    safeLocalStorage.getItem(SIDEBAR_OPEN_STORAGE_KEY),
    true,
  ));
  const [navigatorWidth, setNavigatorWidth] = useState(() => parsePersistedSidebarWidth(
    safeLocalStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY),
  ));
  const [pendingNavigatorAction, setPendingNavigatorAction] = useState<{
    threadId: string;
    action: NavigatorThreadAction;
  }>();
  const [revealingCurrentPath, setRevealingCurrentPath] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [unreadThreadIds, setUnreadThreadIds] = useState<Set<string>>(() => new Set());
  const [, setChildReplyRevision] = useState(0);
  const [replyFocusRequest, setReplyFocusRequest] = useState<{ threadId: string; sequence: number }>();
  const childRepliesInFlight = useRef(new Set<string>());
  const noticeTimer = useRef<number | undefined>(undefined);

  const selectedProjectRef = useRef(selectedProjectId);
  const selectedThreadRef = useRef(selectedThreadId);
  const diffScopeRef = useRef(diffScope);
  const projectsRef = useRef(projects);
  const draftsRef = useRef(drafts);
  const attachmentsRef = useRef(attachments);
  const providersRef = useRef(providers);
  const providerStatusRefreshRef = useRef<ReturnType<typeof createProviderStatusRefresh> | null>(null);
  if (!providerStatusRefreshRef.current) {
    providerStatusRefreshRef.current = createProviderStatusRefresh(api.status, (next) => {
      if (!mounted.current) return;
      providersRef.current = next.providers;
      setProviders(next.providers);
      setStatus(next);
    });
  }
  const refreshProviderStatus = providerStatusRefreshRef.current;
  const threadsRef = useRef(threads);
  const shellRequest = useRef(0);
  const projectRequest = useRef(0);
  const projectPageRequest = useRef(0);
  const threadPageRequest = useRef(0);
  const teamContextRequest = useRef(0);
  const projectPageLoadInFlight = useRef(false);
  const threadPageLoadInFlight = useRef(false);
  const detailRequest = useRef(0);
  const historyRequest = useRef(0);
  const historyFocusRequest = useRef(0);
  const transcriptFocusToken = useRef(0);
  const diffRequest = useRef(0);
  const serverThreadRevision = useRef(new Map<string, number>());
  const liveRevision = useRef(new Map<string, number>());
  const localThreadMutationEpoch = useRef(new Map<string, number>());
  const queueRevision = useRef(new Map<string, number>());
  const latestQueueSnapshot = useRef(new Map<string, QueuedTurn[]>());
  const latestQueueMetadata = useRef(new Map<string, QueueSnapshotMetadata>());
  const threadListRevision = useRef(new Map<string, number>());
  const projectRevision = useRef(new Map<string, number>());
  const projectListRevision = useRef(0);
  const projectsPageRef = useRef<ProjectListPageMetadata | undefined>(undefined);
  const threadsPageRef = useRef<ThreadListPageMetadata | undefined>(undefined);
  const threadEventBuffer = useRef(new Map<string, ByteBoundedEventBuffer<{ localRevision: number; event: ThreadRealtimeEvent }>>());
  const draftRevision = useRef(new Map<string, number>());
  const attachmentRevision = useRef(new Map<string, number>());
  const sendIntents = useRef(new Map<string, SendIntent>());
  const sendOperationIds = useRef<Record<string, string>>({});
  const queueIntents = useRef(new Map<string, QueueSendIntent>());
  const queueMutationIntents = useRef(new Map<string, QueueMutationIntent>());
  const forkIntents = useRef(new Map<string, OperationIntentLease>());
  const queueOperationsInFlight = useRef(new Set<string>());
  const filePickersInFlight = useRef(new Set<string>());
  const forkOperationsInFlight = useRef(new Set<string>());
  const createThreadIntentsRef = useRef<ThreadCreateIntentRegistry | null>(null);
  if (!createThreadIntentsRef.current) createThreadIntentsRef.current = createBrowserThreadCreateIntentRegistry();
  const createThreadIntents = createThreadIntentsRef.current;
  const operationIntentsRef = useRef<OperationIntentRegistry | null>(null);
  if (!operationIntentsRef.current) operationIntentsRef.current = createBrowserOperationIntentRegistry();
  const operationIntents = operationIntentsRef.current;
  const acceptedSendIds = useRef(new Set<string>());
  const sendFailureTimers = useRef(new Map<string, number>());
  const creatingChatProjectsRef = useRef(new Set<string>());
  const eventHandlerRef = useRef<(event: ServerEvent) => void>(() => undefined);
  const resyncThreadRef = useRef<(threadId: string) => void>(() => undefined);
  const realtimeContinuityRef = useRef<RealtimeContinuityState>({});
  const streamConnectionRef = useRef<ConnectionState>(streamConnection);
  const streamSocketRef = useRef<WebSocket | undefined>(undefined);

  useEffect(() => subscribeChildReplyChanges(() => setChildReplyRevision((value) => value + 1)), []);

  useEffect(() => { selectedProjectRef.current = selectedProjectId; }, [selectedProjectId]);
  useEffect(() => { diffScopeRef.current = diffScope; }, [diffScope]);
  useEffect(() => {
    selectedThreadRef.current = selectedThreadId;
    if (selectedThreadId) {
      setUnreadThreadIds((current) => {
        if (!current.has(selectedThreadId)) return current;
        const next = new Set(current);
        next.delete(selectedThreadId);
        return next;
      });
    }
    for (const threadId of latestQueueSnapshot.current.keys()) {
      if (threadId !== selectedThreadId) latestQueueSnapshot.current.delete(threadId);
    }
    for (const threadId of latestQueueMetadata.current.keys()) {
      if (threadId !== selectedThreadId) latestQueueMetadata.current.delete(threadId);
    }
    subscribeToThread(streamSocketRef.current, selectedThreadId);
  }, [selectedThreadId]);
  useEffect(() => { projectsRef.current = projects; }, [projects]);
  useEffect(() => { draftsRef.current = drafts; }, [drafts]);
  useEffect(() => { attachmentsRef.current = attachments; }, [attachments]);
  useEffect(() => { providersRef.current = providers; }, [providers]);
  useEffect(() => { threadsRef.current = threads; }, [threads]);
  useEffect(() => { projectsPageRef.current = projectsPage; }, [projectsPage]);
  useEffect(() => { threadsPageRef.current = threadsPage; }, [threadsPage]);
  useEffect(() => { streamConnectionRef.current = streamConnection; }, [streamConnection]);
  useEffect(() => () => {
    for (const timer of sendFailureTimers.current.values()) window.clearTimeout(timer);
    sendFailureTimers.current.clear();
    if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current);
  }, []);

  function markThreadRevision(threadId: string): number {
    const localRevision = (liveRevision.current.get(threadId) ?? 0) + 1;
    liveRevision.current.set(threadId, localRevision);
    return localRevision;
  }

  function markLocalThreadMutation(threadId: string): number {
    const epoch = (localThreadMutationEpoch.current.get(threadId) ?? 0) + 1;
    localThreadMutationEpoch.current.set(threadId, epoch);
    markThreadRevision(threadId);
    return epoch;
  }

  function acceptThreadEvent(threadId: string, revision: number | undefined): number | undefined {
    if (revision === undefined) {
      // Once a watermark or revision establishes the authoritative protocol,
      // an unversioned same-thread frame is malformed and must not be replayed.
      if (serverThreadRevision.current.has(threadId)) return undefined;
    } else {
      const currentServerRevision = serverThreadRevision.current.get(threadId) ?? 0;
      if (revision <= currentServerRevision) return undefined;
      serverThreadRevision.current.set(threadId, revision);
    }
    return markThreadRevision(threadId);
  }

  function bufferThreadEvent(event: ThreadRealtimeEvent, localRevision: number): void {
    const threadId = threadRealtimeEventId(event);
    if (threadId !== selectedThreadRef.current) return;
    const current = threadEventBuffer.current.get(threadId) ?? { events: [], encodedBytes: 0 };
    const appended = appendByteBoundedEvent(
      current,
      { localRevision, event },
      THREAD_EVENT_BUFFER_LIMIT,
      THREAD_EVENT_BUFFER_BYTES,
    );
    threadEventBuffer.current.set(threadId, {
      events: appended.events,
      encodedBytes: appended.encodedBytes,
    });
    if (appended.overflowed) {
      // Silent truncation would create an unrecoverable hole between the REST
      // watermark and buffered events. Keep the triggering event and supersede
      // the in-flight snapshot with a fresh authoritative reconciliation.
      resyncThreadRef.current(threadId);
    }
  }

  function markQueueRevision(threadId: string): void {
    queueRevision.current.set(threadId, (queueRevision.current.get(threadId) ?? 0) + 1);
  }

  function queueSnapshot(threadId: string): QueuedTurn[] {
    const cached = latestQueueSnapshot.current.get(threadId);
    if (cached) return cached;
    return detail?.thread.id === threadId ? detail.queue ?? [] : [];
  }

  function applyQueueSnapshot(
    threadId: string,
    queue: QueuedTurn[],
    queueMetadata?: QueueSnapshotMetadata,
  ): void {
    if (threadId !== selectedThreadRef.current) return;
    latestQueueSnapshot.current.set(threadId, queue);
    latestQueueMetadata.current.set(
      threadId,
      queueMetadata ?? latestQueueMetadata.current.get(threadId) ?? { total: queue.length, complete: true },
    );
    markQueueRevision(threadId);
    setDetail((current) => current?.thread.id === threadId
      ? {
          ...current,
          queue,
          queueSnapshot: queueMetadata ?? current.queueSnapshot ?? { total: queue.length, complete: true },
        }
      : current);
  }

  function markThreadListRevision(projectId: string): void {
    threadListRevision.current.set(projectId, (threadListRevision.current.get(projectId) ?? 0) + 1);
    setSidebarRefreshVersion((version) => version + 1);
  }

  function markProjectRevision(projectId: string): void {
    projectRevision.current.set(projectId, (projectRevision.current.get(projectId) ?? 0) + 1);
    projectListRevision.current += 1;
  }

  function updateThreads(updater: (current: Thread[]) => Thread[]): void {
    const next = updater(threadsRef.current);
    threadsRef.current = next;
    setThreads(next);
  }

  function replaceThreads(next: Thread[]): void {
    threadsRef.current = next;
    setThreads(next);
  }

  function updateDraftRecords(updater: (current: Record<string, string>) => Record<string, string>): void {
    const next = updater(draftsRef.current);
    draftsRef.current = next;
    setDrafts(next);
  }

  function updateAttachmentRecords(updater: (current: Record<string, string[]>) => Record<string, string[]>): void {
    const next = updater(attachmentsRef.current);
    attachmentsRef.current = next;
    setAttachments(next);
  }

  function updateProjects(updater: (current: Project[]) => Project[]): void {
    const next = updater(projectsRef.current);
    projectsRef.current = next;
    setProjects(next);
  }

  function replaceProjects(next: Project[]): void {
    projectsRef.current = next;
    setProjects(next);
  }

  function replaceProjectsPage(next: ProjectListPageMetadata | undefined): void {
    projectsPageRef.current = next;
    setProjectsPage(next);
  }

  function replaceThreadsPage(next: ThreadListPageMetadata | undefined): void {
    threadsPageRef.current = next;
    setThreadsPage(next);
  }

  const toast = useCallback((message: string, kind: Notice["kind"] = "error"): void => {
    const next = { message, kind } satisfies Notice;
    if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current);
    setNotice(next);
    noticeTimer.current = window.setTimeout(() => {
      noticeTimer.current = undefined;
      setNotice(undefined);
    }, 3_600);
  }, []);

  const dismissNotice = useCallback((): void => {
    if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = undefined;
    setNotice(undefined);
  }, []);

  function updateReviewState(threadId: string, projectId: string, updater: (current: ReviewThreadState) => ReviewThreadState): boolean {
    const previous = reviewStatesRef.current[threadId] ?? loadStoredReviewState(safeLocalStorage, threadId);
    const next = updateStoredReviewState(safeLocalStorage, threadId, projectId, previous, updater);
    if (next === previous) return true;
    reviewStatesRef.current = { ...reviewStatesRef.current, [threadId]: next };
    setReviewStates(reviewStatesRef.current);
    return next.durable;
  }

  function clearThreadTransientState(threadIds: Iterable<string>, projectId?: string): boolean {
    const ids = new Set(threadIds);
    if (!ids.size) return true;
    let durableCleanup = removeStoredDrafts(safeLocalStorage, ids);
    durableCleanup = removeStoredReviewStates(safeLocalStorage, ids) && durableCleanup;
    const pinProjectIds = new Set([
      projectId,
      selectedProjectRef.current,
      ...projectsRef.current.map((project) => project.id),
      ...threadsRef.current.filter((thread) => ids.has(thread.id)).map((thread) => thread.projectId),
    ].filter((id): id is string => Boolean(id)));
    for (const pinProjectId of pinProjectIds) {
      durableCleanup = removeNavigationPins(safeLocalStorage, pinProjectId, ids) && durableCleanup;
      for (const id of ids) durableCleanup = removeChildReply(safeLocalStorage, pinProjectId, id) && durableCleanup;
    }

    for (const threadId of ids) {
      durableCleanup = operationIntents.forgetThread(threadId) && durableCleanup;
      const directIds = [sendIntents.current.get(threadId)?.clientMessageId, sendOperationIds.current[threadId]];
      for (const clientMessageId of directIds) {
        if (!clientMessageId) continue;
        const timer = sendFailureTimers.current.get(clientMessageId);
        if (timer !== undefined) window.clearTimeout(timer);
        sendFailureTimers.current.delete(clientMessageId);
        acceptedSendIds.current.delete(clientMessageId);
      }
      queueIntents.current.get(threadId)?.acknowledge();
    }
    const queueMutationIds = new Set<string>();
    for (const [itemId, mutation] of queueMutationIntents.current) {
      if (!ids.has(mutation.threadId)) continue;
      mutation.acknowledge();
      queueMutationIntents.current.delete(itemId);
      queueMutationIds.add(itemId);
    }

    deleteCollectionKeys(ids, [
      draftRevision.current,
      attachmentRevision.current,
      sendIntents.current,
      queueIntents.current,
      forkIntents.current,
      queueOperationsInFlight.current,
      filePickersInFlight.current,
      forkOperationsInFlight.current,
      latestQueueSnapshot.current,
      latestQueueMetadata.current,
      threadEventBuffer.current,
      serverThreadRevision.current,
      liveRevision.current,
      localThreadMutationEpoch.current,
      queueRevision.current,
    ]);
    sendOperationIds.current = omitRecordKeys(sendOperationIds.current, ids);
    updateDraftRecords((current) => omitRecordKeys(current, ids));
    updateAttachmentRecords((current) => omitRecordKeys(current, ids));
    setPickingFilesThreads((current) => omitRecordKeys(current, ids));
    setSendingThreads((current) => omitRecordKeys(current, ids));
    setQueueingThreads((current) => omitRecordKeys(current, ids));
    setStoppingThreads((current) => omitRecordKeys(current, ids));
    setChangingModelThreads((current) => omitRecordKeys(current, ids));
    setForkingThreads((current) => omitRecordKeys(current, ids));
    setDeletingThreads((current) => omitRecordKeys(current, ids));
    setResolvingPermissions((current) => omitRecordKeys(current, ids));
    reviewStatesRef.current = omitRecordKeys(reviewStatesRef.current, ids);
    setReviewStates(reviewStatesRef.current);
    setMutatingQueuedTurns((current) => omitRecordKeys(current, queueMutationIds));
    setUnreadThreadIds((current) => {
      if (![...ids].some((id) => current.has(id))) return current;
      const next = new Set(current);
      for (const id of ids) next.delete(id);
      return next;
    });
    return durableCleanup;
  }

  function clearProjectTransientState(projectId: string, projectThreads: readonly Thread[]): boolean {
    const stored = removeStoredProjectDrafts(safeLocalStorage, projectId);
    const threadIds = new Set([
      ...stored.threadIds,
      ...projectThreads.filter((thread) => thread.projectId === projectId).map((thread) => thread.id),
    ]);
    let durableCleanup = clearThreadTransientState(threadIds, projectId) && stored.durable;
    durableCleanup = removeProjectNavigationPins(safeLocalStorage, projectId) && durableCleanup;
    durableCleanup = removeStoredProjectReviewStates(safeLocalStorage, projectId) && durableCleanup;
    createThreadIntents.forgetProject(projectId);
    durableCleanup = operationIntents.forgetProject(projectId) && durableCleanup;
    threadListRevision.current.delete(projectId);
    creatingChatProjectsRef.current.delete(projectId);
    setCreatingChatProjects((current) => omitRecordKeys(current, new Set([projectId])));
    return durableCleanup;
  }

  async function refreshAgentStatus(threadId: string, projectId: string): Promise<boolean> {
    if (selectedProjectRef.current !== projectId) return false;
    if (selectedThreadRef.current === threadId) return loadDetail(threadId);
    const refreshed = await refreshBackgroundAgentStatus(threadId, projectId, () => ({
      projectId: selectedProjectRef.current,
      thread: threadsRef.current.find((candidate) => candidate.id === threadId),
      liveRevision: liveRevision.current.get(threadId) ?? 0,
      mutationEpoch: localThreadMutationEpoch.current.get(threadId) ?? 0,
    }), async () => (await api.thread(threadId, { limit: 1 })).thread,
    (snapshot) => updateThreads((current) => upsertAuthoritativeThread(current, snapshot)));
    if (selectedThreadRef.current === threadId) return loadDetail(threadId);
    return refreshed;
  }

  async function syncSuccessfulRestMutation(threadId: string, forceThreadRefresh = false): Promise<void> {
    const projectId = threadsRef.current.find((thread) => thread.id === threadId)?.projectId
      ?? (selectedThreadRef.current === threadId ? selectedProjectRef.current : undefined);
    if (forceThreadRefresh && streamConnectionRef.current === "online" && projectId) {
      await refreshAgentStatus(threadId, projectId).catch(() => false);
    }
    await syncAfterRestMutation({
      liveOnline: streamConnectionRef.current === "online",
      refreshThread: () => projectId ? refreshAgentStatus(threadId, projectId) : Promise.resolve(false),
      ...(projectId ? { refreshProject: () => loadProjectData(projectId) } : {}),
      refreshStatus: async () => { await refreshProviderStatus(); },
    });
  }

  /**
   * Commit acknowledgement cleanup in crash-safe order: persist the next
   * composer snapshot, forget the idempotency identity, then update the UI.
   * If either browser store fails, the exact submitted body remains visible
   * and the submitted identity remains available for a safe retry.
   */
  function settleAcknowledgedComposer(threadId: string, intent: SendIntent): boolean {
    const currentText = draftsRef.current[threadId] ?? "";
    const currentFiles = attachmentsRef.current[threadId] ?? [];
    const nextText = shouldClearSubmittedDraft(
      currentText,
      draftRevision.current.get(threadId),
      intent.text,
      intent.draftRevision,
    ) ? "" : currentText;
    const nextFiles = shouldClearSubmittedFiles(
      currentFiles,
      attachmentRevision.current.get(threadId),
      intent.files,
      intent.attachmentRevision,
    ) ? [] : currentFiles;

    if (!persistStoredComposerDraft(
      safeLocalStorage,
      threadId,
      { text: nextText, files: nextFiles },
      intent.projectId,
    )) {
      toast("Сервер принял сообщение, но браузер не смог надёжно очистить черновик и вложения. Они оставлены для безопасного повтора после перезагрузки.");
      return false;
    }
    if (!operationIntents.forget(intent.lease)) {
      // Restore the submitted snapshot when sessionStorage could not forget
      // its identity. Keeping both halves is safer than enabling a new body
      // with an old idempotency key after a reload.
      persistStoredComposerDraft(
        safeLocalStorage,
        threadId,
        { text: currentText, files: currentFiles },
        intent.projectId,
      );
      toast("Сервер принял сообщение, но браузер не смог завершить безопасный retry. Черновик и вложения оставлены; перезагрузите страницу перед новой отправкой.");
      return false;
    }

    if (nextText !== currentText) {
      updateDraftRecords((current) => ({ ...current, [threadId]: nextText }));
    }
    if (!sameFiles(nextFiles, currentFiles)) {
      updateAttachmentRecords((current) => ({ ...current, [threadId]: [...nextFiles] }));
    }
    return true;
  }

  function acceptQueueSendIntent(threadId: string, sendIntent: QueueSendIntent, message = "Сообщение добавлено следующим в очередь"): void {
    if (queueIntents.current.get(threadId)?.clientMessageId !== sendIntent.clientMessageId) return;
    sendIntent.acknowledge();
    setQueueingThreads((current) => setPendingFlag(current, threadId, false));
    if (!settleAcknowledgedComposer(threadId, sendIntent)) return;
    queueIntents.current.delete(threadId);
    toast(message, "success");
  }

  function finishDirectSendOperation(threadId: string, clientMessageId: string): boolean {
    const current = sendOperationIds.current;
    const next = settlePendingOperation(current, threadId, clientMessageId);
    if (next === current) return false;
    sendOperationIds.current = next;
    setSendingThreads((pending) => setPendingFlag(pending, threadId, false));
    return true;
  }

  function acknowledgeDirectSend(threadId: string, clientMessageId: string): void {
    const failureTimer = sendFailureTimers.current.get(clientMessageId);
    if (failureTimer !== undefined) {
      window.clearTimeout(failureTimer);
      sendFailureTimers.current.delete(clientMessageId);
    }
    if (!acceptedSendIds.current.has(clientMessageId)) {
      acceptedSendIds.current.add(clientMessageId);
      window.setTimeout(() => acceptedSendIds.current.delete(clientMessageId), SEND_ACK_TTL_MS);
    }
    const intent = sendIntents.current.get(threadId);
    if (intent?.clientMessageId === clientMessageId) {
      if (settleAcknowledgedComposer(threadId, intent)) sendIntents.current.delete(threadId);
    }
    finishDirectSendOperation(threadId, clientMessageId);
  }

  function acknowledgeQueueSnapshot(
    threadId: string,
    queue: QueuedTurn[],
    deliveredClientMessageIds: readonly string[] = [],
    _metadata?: QueueSnapshotMetadata,
  ): void {
    const sendIntent = queueIntents.current.get(threadId);
    if (sendIntent && (queue.some((item) => item.clientMessageId === sendIntent.clientMessageId)
      || deliveredClientMessageIds.includes(sendIntent.clientMessageId))) {
      acceptQueueSendIntent(threadId, sendIntent);
    }

    for (const [itemId, mutation] of queueMutationIntents.current) {
      if (mutation.threadId !== threadId) continue;
      const item = queue.find((candidate) => candidate.id === itemId);
      const accepted = mutation.kind === "delete"
        ? false
        : Boolean(item
          && item.status === "pending"
          && (mutation.text === undefined || item.text === mutation.text)
          && (mutation.files === undefined || sameFiles(item.files, mutation.files))
          && (mutation.previousVersion !== undefined
            ? item.version > mutation.previousVersion
            : item.text !== mutation.previousText
            || !sameFiles(item.files, mutation.previousFiles)
            || item.status !== mutation.previousStatus
            || item.updatedAt !== mutation.previousUpdatedAt));
      if (!accepted) continue;
      queueMutationIntents.current.delete(itemId);
      mutation.acknowledge();
      setMutatingQueuedTurns((current) => setQueueMutation(current, itemId));
      toast(mutation.kind === "delete" ? "Сообщение удалено из очереди" : "Сообщение в очереди обновлено", "success");
    }
  }

  const loadShell = useCallback(async (initial = false): Promise<boolean> => {
    const request = ++shellRequest.current;
    projectPageRequest.current++;
    projectPageLoadInFlight.current = false;
    setLoadingMoreProjects(false);
    if (initial) setShellLoading(true);
    setShellError(undefined);
    // Projects and the saved chat must open immediately, even when a provider
    // CLI takes several seconds to refresh its catalogue.
    void refreshProviderStatus().catch(() => undefined);
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const projectRevisionAtStart = projectListRevision.current;
        const nextProjectsPage = await api.projects();
        if (request !== shellRequest.current) return false;
        if (projectListRevision.current > projectRevisionAtStart) {
          if (attempt < 2) continue;
          window.setTimeout(() => {
            if (request === shellRequest.current) void loadShell(false);
          }, 0);
          return true;
        }
        let nextProjects = nextProjectsPage.projects;
        const previousProjectId = selectedProjectRef.current;
        if (previousProjectId && nextProjectsPage.page.hasMore && !nextProjects.some((project) => project.id === previousProjectId)) {
          try {
            const retained = await api.project(previousProjectId, { limit: 1 });
            if (request !== shellRequest.current) return false;
            nextProjects = [retained.project, ...nextProjects]
              .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
          } catch (cause) {
            if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
          }
          if (projectListRevision.current > projectRevisionAtStart) {
            if (attempt < 2) continue;
            window.setTimeout(() => {
              if (request === shellRequest.current) void loadShell(false);
            }, 0);
            return true;
          }
        }
        replaceProjects(nextProjects);
        replaceProjectsPage(nextProjectsPage.page);
        const candidate = nextProjects.some((project) => project.id === previousProjectId)
          ? previousProjectId
          : nextProjects[0]?.id;
        selectedProjectRef.current = candidate;
        setSelectedProjectId(candidate);
        if (candidate) safeLocalStorage.setItem(PROJECT_STORAGE_KEY, candidate);
        else safeLocalStorage.removeItem(PROJECT_STORAGE_KEY);
        return true;
      }
      return true;
    } catch (cause) {
      if (request === shellRequest.current) {
        setShellError(errorText(cause));
      }
      return false;
    } finally {
      if (request === shellRequest.current) setShellLoading(false);
    }
  }, [refreshProviderStatus]);

  const loadTeamContext = useCallback(async (threadId: string, projectId: string): Promise<boolean> => {
    const request = ++teamContextRequest.current;
    setTeamContextLoading(true);
    setTeamContextError(undefined);
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const revision = threadListRevision.current.get(projectId) ?? 0;
        const next = await api.teamContext(threadId, API_LIMITS.teamContextThreadsMax);
        if (request !== teamContextRequest.current || selectedThreadRef.current !== threadId || selectedProjectRef.current !== projectId) return false;
        if (next.selected.projectId !== projectId) return false;
        // A later live mutation wins over an older HTTP hierarchy snapshot.
        if ((threadListRevision.current.get(projectId) ?? 0) !== revision) continue;
        setTeamContext(next);
        updateThreads((current) => {
          const merged = new Map(current.map((thread) => [thread.id, thread]));
          for (const thread of next.threads) if (thread.projectId === projectId) merged.set(thread.id, thread);
          return [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
        });
        return true;
      }
      if (request === teamContextRequest.current) setTeamContextError("Состав команды меняется. Обновите список агентов.");
      return false;
    } catch (cause) {
      if (request === teamContextRequest.current && selectedThreadRef.current === threadId) setTeamContextError(errorText(cause));
      return false;
    } finally {
      if (request === teamContextRequest.current) setTeamContextLoading(false);
    }
  }, []);

  const loadProjectData = useCallback(async (projectId: string): Promise<boolean> => {
    const request = ++projectRequest.current;
    threadPageRequest.current++;
    threadPageLoadInFlight.current = false;
    setLoadingMoreThreads(false);
    const revisionAtStart = threadListRevision.current.get(projectId) ?? 0;
    const projectRevisionAtStart = projectRevision.current.get(projectId) ?? 0;
    setThreadsLoading(true);
    setThreadsError(undefined);
    try {
      const result = await api.project(projectId);
      if (request !== projectRequest.current || selectedProjectRef.current !== projectId) return false;
      if ((threadListRevision.current.get(projectId) ?? 0) > revisionAtStart) {
        // A websocket/local mutation landed while this snapshot was in flight.
        // Keep the fresher UI state and immediately request a new authoritative snapshot.
        void loadProjectData(projectId);
        return true;
      }
      const savedThreadId = safeLocalStorage.getItem(THREAD_STORAGE_KEY) ?? undefined;
      const selectedThreadAtLookup = selectedThreadRef.current;
      const requestedThreadId = selectedThreadAtLookup ?? savedThreadId;
      let selectedFromOlderPage: Thread | undefined;
      if (requestedThreadId && !result.threads.some((thread) => thread.id === requestedThreadId)) {
        try {
          const olderDetail = await api.thread(requestedThreadId, { limit: 1 });
          if (olderDetail.thread.projectId === projectId) selectedFromOlderPage = olderDetail.thread;
        } catch (cause) {
          // Only a confirmed deletion permits replacing the saved selection.
          // A timeout/disconnection must not silently switch the user's chat.
          if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
        }
        if (request !== projectRequest.current || selectedProjectRef.current !== projectId) return false;
      }
      if ((threadListRevision.current.get(projectId) ?? 0) !== revisionAtStart
        || selectedThreadRef.current !== selectedThreadAtLookup) {
        // Restoring an older selected chat adds another await. A live mutation
        // or a newer selection during that lookup invalidates the first page too.
        // Reload against the current selection without replacing it with this snapshot.
        void loadProjectData(projectId);
        return true;
      }
      const nextThreads = (selectedFromOlderPage
        ? [selectedFromOlderPage, ...result.threads]
        : result.threads
      ).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
      replaceThreads(nextThreads);
      replaceThreadsPage(result.threadPage);
      setEnvironments(result.environments);
      const receivedProjectEvent = (projectRevision.current.get(projectId) ?? 0) > projectRevisionAtStart;
      updateProjects((current) => upsertProject(current, result.project, !receivedProjectEvent));
      setSelectedThreadId((current) => {
        const candidate = nextThreads.some((thread) => thread.id === current)
          ? current
          : nextThreads.some((thread) => thread.id === savedThreadId)
            ? savedThreadId
            : nextThreads[0]?.id;
        selectedThreadRef.current = candidate;
        if (candidate) safeLocalStorage.setItem(THREAD_STORAGE_KEY, candidate);
        else safeLocalStorage.removeItem(THREAD_STORAGE_KEY);
        return candidate;
      });
      return true;
    } catch (cause) {
      if (request === projectRequest.current) setThreadsError(errorText(cause));
      return false;
    } finally {
      if (request === projectRequest.current) setThreadsLoading(false);
    }
  }, []);

  const loadMoreProjectsPage = useCallback(async (): Promise<void> => {
    const page = projectsPageRef.current;
    if (!page?.hasMore || !page.nextCursor || projectPageLoadInFlight.current) return;
    const request = ++projectPageRequest.current;
    const revisionAtStart = projectListRevision.current;
    projectPageLoadInFlight.current = true;
    setLoadingMoreProjects(true);
    try {
      const result = await api.projects({ cursor: page.nextCursor, limit: page.limit });
      if (request !== projectPageRequest.current) return;
      if (projectListRevision.current !== revisionAtStart) {
        void loadShell(false);
        return;
      }
      updateProjects((current) => {
        const known = new Set(current.map((project) => project.id));
        return [...current, ...result.projects.filter((project) => !known.has(project.id))]
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
      });
      replaceProjectsPage(result.page);
    } catch (cause) {
      if (request === projectPageRequest.current) toast(errorText(cause));
    } finally {
      if (request === projectPageRequest.current) {
        projectPageLoadInFlight.current = false;
        setLoadingMoreProjects(false);
      }
    }
  }, [loadShell, toast]);

  const loadMoreThreadsPage = useCallback(async (): Promise<void> => {
    const projectId = selectedProjectRef.current;
    const page = threadsPageRef.current;
    if (!projectId || !page?.hasMore || !page.nextCursor || threadPageLoadInFlight.current) return;
    const request = ++threadPageRequest.current;
    const revisionAtStart = threadListRevision.current.get(projectId) ?? 0;
    threadPageLoadInFlight.current = true;
    setLoadingMoreThreads(true);
    try {
      const result = await api.threads(projectId, { cursor: page.nextCursor, limit: page.limit });
      if (request !== threadPageRequest.current || selectedProjectRef.current !== projectId) return;
      if ((threadListRevision.current.get(projectId) ?? 0) !== revisionAtStart) {
        void loadProjectData(projectId);
        return;
      }
      updateThreads((current) => {
        const known = new Set(current.map((thread) => thread.id));
        return [...current, ...result.threads.filter((thread) => !known.has(thread.id))]
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
      });
      replaceThreadsPage(result.page);
    } catch (cause) {
      if (request === threadPageRequest.current && selectedProjectRef.current === projectId) toast(errorText(cause));
    } finally {
      if (request === threadPageRequest.current) {
        threadPageLoadInFlight.current = false;
        setLoadingMoreThreads(false);
      }
    }
  }, [loadProjectData, toast]);

  const loadDetail = useCallback(async (threadId: string, replaceTranscript = false): Promise<boolean> => {
    const request = ++detailRequest.current;
    const localRevisionAtStart = liveRevision.current.get(threadId) ?? 0;
    const localMutationEpochAtStart = localThreadMutationEpoch.current.get(threadId) ?? 0;
    const queueRevisionAtStart = queueRevision.current.get(threadId) ?? 0;
    setDetailLoading(true);
    setDetailError(undefined);
    try {
      const next = await api.thread(threadId);
      if (request !== detailRequest.current || selectedThreadRef.current !== threadId) return false;
      if (threadSnapshotWasSuperseded(
        localMutationEpochAtStart,
        localThreadMutationEpoch.current.get(threadId) ?? 0,
      )) {
        // This snapshot may predate a successful POST/PATCH/DELETE that landed
        // while it was in flight. Supersede it instead of rolling optimistic or
        // HTTP-confirmed state back when the websocket is unavailable.
        void loadDetail(threadId);
        return true;
      }
      const pendingSend = sendIntents.current.get(threadId);
      const persistedClientMessageIds = new Set(next.messages.flatMap((message) => message.clientMessageId ? [message.clientMessageId] : []));
      const directSendIds = new Set([pendingSend?.clientMessageId, sendOperationIds.current[threadId]].filter((id): id is string => Boolean(id)));
      for (const clientMessageId of directSendIds) {
        if (persistedClientMessageIds.has(clientMessageId)) acknowledgeDirectSend(threadId, clientMessageId);
      }
      const replayThroughLocalRevision = liveRevision.current.get(threadId) ?? 0;
      const snapshotRevision = next.snapshotRevision;
      if (snapshotRevision !== undefined) {
        serverThreadRevision.current.set(
          threadId,
          Math.max(serverThreadRevision.current.get(threadId) ?? 0, snapshotRevision),
        );
      }
      const receivedNewerQueueSnapshot = snapshotRevision === undefined
        && (queueRevision.current.get(threadId) ?? 0) > queueRevisionAtStart;
      const reconciled = receivedNewerQueueSnapshot && latestQueueSnapshot.current.has(threadId)
        ? { ...next, queue: latestQueueSnapshot.current.get(threadId)! }
        : next;
      const bufferedEvents = threadEventsAfterSnapshot((threadEventBuffer.current.get(threadId)?.events ?? [])
        .filter((item) => item.localRevision > localRevisionAtStart && item.localRevision <= replayThroughLocalRevision)
        .map((item) => item.event), snapshotRevision);
      const replayed = replayThreadRealtimeEvents(reconciled, bufferedEvents);
      latestQueueSnapshot.current.set(threadId, replayed.queue ?? []);
      latestQueueMetadata.current.set(
        threadId,
        replayed.queueSnapshot ?? { total: replayed.queue?.length ?? 0, complete: true },
      );
      acknowledgeQueueSnapshot(threadId, replayed.queue ?? [], [...persistedClientMessageIds], replayed.queueSnapshot);
      setDetail((current) => current?.thread.id === threadId
        ? {
            ...replayed,
            // Preserve only durable messages/pages already loaded by the
            // reader. Pending permissions, tool state and live deltas must
            // come from the snapshot plus versioned replay above; copying the
            // current live state here can resurrect state resolved by GET.
            // An edited user turn intentionally discards its old descendant
            // transcript. Merging the previous window here would resurrect a
            // stale answer after the server has truncated it.
            messages: replaceTranscript ? replayed.messages : mergeMessages(replayed.messages, current.messages),
            messagePage: replaceTranscript || current.messages.length <= replayed.messages.length
              ? replayed.messagePage
              : current.messagePage,
          }
        : replayed);
      const remainingEvents = (threadEventBuffer.current.get(threadId)?.events ?? [])
        .filter((item) => item.localRevision > replayThroughLocalRevision);
      if (remainingEvents.length) threadEventBuffer.current.set(threadId, {
        events: remainingEvents,
        encodedBytes: remainingEvents.reduce((bytes, item) => bytes + jsonEncodedBytes(item) + 1, 0),
      });
      else threadEventBuffer.current.delete(threadId);
      updateThreads((current) => upsertAuthoritativeThread(current, replayed.thread));
      return true;
    } catch (cause) {
      if (request === detailRequest.current) setDetailError(errorText(cause));
      return false;
    } finally {
      if (request === detailRequest.current) setDetailLoading(false);
    }
  }, []);

  resyncThreadRef.current = (threadId): void => {
    if (selectedThreadRef.current === threadId) void loadDetail(threadId);
  };

  const loadOlderMessages = useCallback(async (threadId: string, before: number): Promise<boolean> => {
    const request = ++historyRequest.current;
    try {
      const page = await api.thread(threadId, { before, limit: TRANSCRIPT_PAGE_SIZE });
      if (request !== historyRequest.current || selectedThreadRef.current !== threadId) return false;
      setDetail((current) => current?.thread.id === threadId ? {
        ...current,
        messages: mergeMessages(page.messages, current.messages),
        messagePage: page.messagePage,
      } : current);
      return true;
    } catch (cause) {
      if (request === historyRequest.current && selectedThreadRef.current === threadId) toast(errorText(cause));
      return false;
    }
  }, [toast]);

  const loadDiff = useCallback(async (threadId: string, requestedScope: ThreadDiffScope): Promise<boolean> => {
    const request = ++diffRequest.current;
    setDiffLoading(true);
    setDiffError(undefined);
    try {
      const next = await api.diff(threadId, requestedScope);
      if (request !== diffRequest.current || selectedThreadRef.current !== threadId) return false;
      setRawDiff(next.diff);
      setDiffRoot(next.path);
      setDiffThreadId(threadId);
      setDiffLoadedScope(requestedScope);
      setDiffTruncated(next.truncated);
      setDiffAvailability(next.availability);
      setDiffBaseRevision(next.baseRevision);
      return true;
    } catch (cause) {
      if (request === diffRequest.current) setDiffError(errorText(cause));
      return false;
    } finally {
      if (request === diffRequest.current) setDiffLoading(false);
    }
  }, []);

  useEffect(() => { void loadShell(true); }, [loadShell]);

  useEffect(() => subscribeApiConnection(setRestConnection), []);

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let transportFailures = 0;
    const schedule = (delay: number): void => {
      timer = window.setTimeout(() => void probe(), delay);
    };
    const probe = async (): Promise<void> => {
      try {
        await refreshProviderStatus();
        if (disposed) return;
        transportFailures = 0;
        if (streamConnectionRef.current !== "online") {
          setSidebarRefreshVersion((version) => version + 1);
          if (selectedProjectRef.current) void loadProjectData(selectedProjectRef.current);
          if (selectedThreadRef.current) void loadDetail(selectedThreadRef.current);
        }
        schedule(REST_PROBE_ONLINE_MS);
      } catch (cause) {
        if (disposed) return;
        const transportDown = !(cause instanceof ApiError);
        transportFailures = transportDown ? transportFailures + 1 : 0;
        const delay = transportDown
          ? Math.min(REST_PROBE_ONLINE_MS, REST_PROBE_RETRY_MS * 2 ** Math.min(transportFailures - 1, 3))
          : REST_PROBE_RETRY_MS;
        schedule(delay);
      }
    };
    schedule(REST_PROBE_RETRY_MS);
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [loadDetail, loadProjectData, refreshProviderStatus]);

  useEffect(() => {
    if (!selectedProjectId) {
      replaceThreads([]);
      replaceThreadsPage(undefined);
      setEnvironments([]);
      setSelectedThreadId(undefined);
      setThreadsLoading(false);
      safeLocalStorage.removeItem(PROJECT_STORAGE_KEY);
      return;
    }
    safeLocalStorage.setItem(PROJECT_STORAGE_KEY, selectedProjectId);
    void loadProjectData(selectedProjectId);
  }, [loadProjectData, selectedProjectId]);

  useEffect(() => {
    detailRequest.current++;
    historyRequest.current++;
    for (const threadId of threadEventBuffer.current.keys()) {
      if (threadId !== selectedThreadId) threadEventBuffer.current.delete(threadId);
    }
    setDetail(undefined);
    setDetailError(undefined);
    if (!selectedThreadId) {
      safeLocalStorage.removeItem(THREAD_STORAGE_KEY);
      return;
    }
    safeLocalStorage.setItem(THREAD_STORAGE_KEY, selectedThreadId);
    void loadDetail(selectedThreadId);
  }, [loadDetail, selectedThreadId]);

  useEffect(() => {
    teamContextRequest.current++;
    setTeamContext(undefined);
    setTeamContextError(undefined);
    setTeamContextLoading(false);
    if (selectedThreadId && selectedProjectId) void loadTeamContext(selectedThreadId, selectedProjectId);
  }, [loadTeamContext, selectedThreadId, selectedProjectId, threadsPage]);

  useEffect(() => {
    diffRequest.current++;
    setRawDiff("");
    setDiffRoot("");
    setDiffThreadId(undefined);
    setDiffLoadedScope(undefined);
    setDiffAvailability(undefined);
    setDiffBaseRevision(undefined);
    setDiffError(undefined);
    if (selectedThreadId) void loadDiff(selectedThreadId, diffScope);
  }, [diffScope, loadDiff, selectedThreadId]);

  useEffect(() => {
    if (!selectedThreadId) return;
    if (!Object.prototype.hasOwnProperty.call(reviewStatesRef.current, selectedThreadId)) {
      const restored = loadStoredReviewState(safeLocalStorage, selectedThreadId);
      reviewStatesRef.current = { ...reviewStatesRef.current, [selectedThreadId]: restored };
      setReviewStates(reviewStatesRef.current);
    }
    const stored = loadStoredComposerDraft(safeLocalStorage, selectedThreadId);
    if (!Object.prototype.hasOwnProperty.call(draftsRef.current, selectedThreadId)) {
      updateDraftRecords((current) => ({ ...current, [selectedThreadId]: stored.text }));
    }
    if (!Object.prototype.hasOwnProperty.call(attachmentsRef.current, selectedThreadId)) {
      updateAttachmentRecords((current) => ({ ...current, [selectedThreadId]: stored.files }));
    }
    if (operationIntents.hasSubmittedIntent(selectedThreadId)
      && (stored.corrupted || !stored.durable || (!stored.text && stored.files.length === 0))) {
      toast("Безопасный повтор заблокирован: браузер не смог восстановить точный текст и список вложений ранее отправленной операции.");
    }
  }, [selectedThreadId, toast]);

  useEffect(() => {
    if (!selectedThreadId
      || !Object.prototype.hasOwnProperty.call(drafts, selectedThreadId)
      || !Object.prototype.hasOwnProperty.call(attachments, selectedThreadId)) return;
    const threadId = selectedThreadId;
    const projectId = threadsRef.current.find((thread) => thread.id === threadId)?.projectId
      ?? selectedProjectId;
    if (!projectId) return;
    const persist = (): void => {
      persistStoredComposerDraft(
        safeLocalStorage,
        threadId,
        {
          text: draftsRef.current[threadId] ?? "",
          files: attachmentsRef.current[threadId] ?? [],
        },
        projectId,
      );
    };
    const timer = window.setTimeout(persist, 180);
    return () => {
      window.clearTimeout(timer);
      persist();
    };
  }, [attachments, drafts, selectedProjectId, selectedThreadId]);

  useEffect(() => {
    const persistBeforePageExit = (): void => {
      const threadId = selectedThreadRef.current;
      const projectId = threadId
        ? threadsRef.current.find((thread) => thread.id === threadId)?.projectId ?? selectedProjectRef.current
        : undefined;
      if (!threadId || !projectId) return;
      persistStoredComposerDraft(
        safeLocalStorage,
        threadId,
        {
          text: draftsRef.current[threadId] ?? "",
          files: attachmentsRef.current[threadId] ?? [],
        },
        projectId,
      );
    };
    window.addEventListener("pagehide", persistBeforePageExit);
    return () => {
      window.removeEventListener("pagehide", persistBeforePageExit);
      persistBeforePageExit();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      const shortcut = event.metaKey || event.ctrlKey;
      const target = event.target instanceof HTMLElement ? event.target : undefined;
      const editable = target instanceof HTMLInputElement
        || target instanceof HTMLTextAreaElement
        || target instanceof HTMLSelectElement
        || Boolean(target?.isContentEditable);
      if (dialog || paletteOpen || hasActiveOverlay()) return;
      if (editable && !(shortcut && ["n", "k"].includes(event.key.toLowerCase()))) return;
      if (shortcut && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen(true);
      }
      if (shortcut && event.key.toLowerCase() === "n") {
        event.preventDefault();
        if (event.shiftKey) {
          if (selectedProjectRef.current) openThreadDialog();
        } else {
          openNewChat();
        }
      }
      if (shortcut && event.shiftKey && event.key.toLowerCase() === "i") {
        event.preventDefault();
        setInspectorOpen((open) => !open);
      }
      if (shortcut && event.shiftKey && event.key.toLowerCase() === "j") {
        event.preventDefault();
        chooseNextAttentionThread();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dialog, paletteOpen, restConnection, unreadThreadIds]);

  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | undefined;
    let reconnectTimer: number | undefined;
    let consecutiveFailures = 0;
    const resetRealtimeTracking = (): void => {
      serverThreadRevision.current.clear();
      liveRevision.current.clear();
      threadEventBuffer.current.clear();
    };
    const resyncFromRest = (): void => {
      setSidebarRefreshVersion((version) => version + 1);
      void loadShell(false);
      if (selectedProjectRef.current) void loadProjectData(selectedProjectRef.current);
      if (selectedThreadRef.current) {
        void loadDetail(selectedThreadRef.current);
        void loadDiff(selectedThreadRef.current, diffScopeRef.current);
      }
    };
    const connect = (): void => {
      if (disposed) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      setStreamConnection((current) => current === "online" ? "online" : "connecting");
      const currentSocket = new WebSocket(`${protocol}//${window.location.host}/ws`);
      let receivedServerFrame = false;
      socket = currentSocket;
      streamSocketRef.current = currentSocket;
      currentSocket.onopen = () => {
        if (socket !== currentSocket) return;
        subscribeToThread(currentSocket, selectedThreadRef.current);
        setStreamConnection("online");
        setSidebarRefreshVersion((version) => version + 1);
        void loadShell(false);
        if (selectedProjectRef.current) void loadProjectData(selectedProjectRef.current);
      };
      currentSocket.onmessage = (message) => {
        if (socket !== currentSocket) return;
        let event: ServerEvent;
        try {
          event = parseServerEventEnvelope(String(message.data));
        } catch {
          // Unknown frames mean this client can no longer prove that its local
          // state matches the daemon. Reconnect and rebuild from REST instead
          // of remaining visibly online with silently skipped mutations.
          currentSocket.close(1003, "Некорректное событие сервера");
          return;
        }
        receivedServerFrame = true;
        consecutiveFailures = 0;
        try {
          const continuity = advanceRealtimeContinuity(realtimeContinuityRef.current, event);
          realtimeContinuityRef.current = continuity.state;
          if (continuity.continuityLost) {
            resetRealtimeTracking();
            resyncFromRest();
          }
          if (event.type === "subscribed") {
            const selected = selectedThreadRef.current;
            const expected = selected ? [selected] : [];
            if (event.threadIds.length !== expected.length || event.threadIds[0] !== expected[0]) {
              subscribeToThread(currentSocket, selected);
            } else if (selected) {
              // This GET begins after the server has applied the subscription,
              // closing the REST-before-subscribe race for detailed events.
              void loadDetail(selected);
              void loadDiff(selected, diffScopeRef.current);
            }
          }
          eventHandlerRef.current(event);
        } catch {
          currentSocket.close(1011, "Не удалось синхронизировать состояние");
        }
      };
      currentSocket.onclose = () => {
        if (disposed || socket !== currentSocket) return;
        if (streamSocketRef.current === currentSocket) streamSocketRef.current = undefined;
        resetRealtimeTracking();
        realtimeContinuityRef.current = closeRealtimeContinuity(realtimeContinuityRef.current);
        setStreamConnection("offline");
        // Revalidate immediately after losing a working stream. Repeated
        // failed handshakes have no new revisions to invalidate; the REST
        // fallback already refreshes them without five extra GETs per retry.
        if (receivedServerFrame) resyncFromRest();
        reconnectTimer = window.setTimeout(connect, realtimeReconnectDelay(++consecutiveFailures));
      };
      currentSocket.onerror = () => currentSocket.close();
    };
    connect();
    return () => {
      disposed = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (streamSocketRef.current === socket) streamSocketRef.current = undefined;
      socket?.close();
    };
  }, [loadDetail, loadDiff, loadProjectData, loadShell]);

  eventHandlerRef.current = (event: ServerEvent): void => {
    if (event.type === "hello" || event.type === "subscribed") return;
    if (event.type === "project.created" || event.type === "project.updated") {
      markProjectRevision(event.project.id);
      updateProjects((current) => upsertProject(current, event.project));
      return;
    }
    if (event.type === "project.deleted") {
      const cleanupDurable = clearProjectTransientState(event.projectId, threadsRef.current);
      const remaining = projectsRef.current.filter((project) => project.id !== event.projectId);
      markProjectRevision(event.projectId);
      replaceProjects(remaining);
      if (selectedProjectRef.current === event.projectId) {
        projectRequest.current++;
        detailRequest.current++;
        diffRequest.current++;
        setDialog(undefined);
        setThreadParentId(undefined);
        setPaletteOpen(false);
        replaceThreads([]);
        replaceThreadsPage(undefined);
        setEnvironments([]);
        setDetail(undefined);
        setRawDiff("");
        setDiffRoot("");
        setDiffThreadId(undefined);
        setDetailError(undefined);
        setDiffError(undefined);
        selectedProjectRef.current = remaining[0]?.id;
        selectedThreadRef.current = undefined;
        setThreadsLoading(Boolean(remaining[0]));
        setSelectedProjectId(remaining[0]?.id);
        setSelectedThreadId(undefined);
      }
      if (!cleanupDurable) toast("Проект удалён, но браузер не подтвердил очистку локальных черновиков и retry-id. Очистите данные сайта перед повторным использованием этого проекта.");
      return;
    }
    if (event.type === "environment.created" || event.type === "environment.deleted") {
      if (selectedProjectRef.current) void loadProjectData(selectedProjectRef.current);
      return;
    }
    if (event.type === "thread.created" || event.type === "thread.updated") {
      const localRevision = acceptThreadEvent(event.thread.id, event.revision);
      if (localRevision === undefined) return;
      if (event.type === "thread.updated") bufferThreadEvent(event, localRevision);
      markThreadListRevision(event.thread.projectId);
      if (event.thread.projectId === selectedProjectRef.current) updateThreads((current) => upsertAuthoritativeThread(current, event.thread));
      if (event.thread.id === selectedThreadRef.current) {
        setDetail((current) => current && event.type === "thread.updated"
          ? applyThreadRealtimeEvent(current, event)
          : current);
      }
      return;
    }
    if (event.type === "thread.deleted") {
      const deleted = threadsRef.current.find((thread) => thread.id === event.threadId);
      if (acceptThreadEvent(event.threadId, event.revision) === undefined) return;
      const affectedProjectId = deleted?.projectId ?? selectedProjectRef.current;
      if (affectedProjectId) markThreadListRevision(affectedProjectId);
      const remaining = threadsRef.current.filter((thread) => thread.id !== event.threadId);
      const cleanupDurable = clearThreadTransientState([event.threadId], affectedProjectId);
      replaceThreads(remaining);
      if (event.threadId === selectedThreadRef.current) {
        detailRequest.current++;
        diffRequest.current++;
        setDetail(undefined);
        setRawDiff("");
        setDiffRoot("");
        setDiffThreadId(undefined);
        setDetailError(undefined);
        setDiffError(undefined);
        selectedThreadRef.current = remaining[0]?.id;
        setSelectedThreadId(remaining[0]?.id);
      }
      if (!cleanupDurable) toast("Чат удалён, но браузер не подтвердил очистку его локальных данных, закреплений и retry-id. Очистите данные сайта перед повторным использованием этого чата.");
      return;
    }
    if (event.type === "thread.queue_updated") {
      if (event.threadId !== selectedThreadRef.current) return;
      const localRevision = acceptThreadEvent(event.threadId, event.revision);
      if (localRevision === undefined) return;
      bufferThreadEvent(event, localRevision);
      applyQueueSnapshot(event.threadId, event.queue, event.queueSnapshot);
      acknowledgeQueueSnapshot(event.threadId, event.queue, [], event.queueSnapshot);
      return;
    }
    if (event.type === "thread.transcript_replaced") {
      if (acceptThreadEvent(event.threadId, event.revision) === undefined) return;
      // This is a destructive-to-history event, not another message to merge.
      // A stale text window or a partial live answer would otherwise survive
      // beside the regenerated continuation.
      threadEventBuffer.current.delete(event.threadId);
      if (event.threadId === selectedThreadRef.current) {
        historyRequest.current++;
        historyFocusRequest.current++;
        setHistoryWindow((current) => current?.threadId === event.threadId ? undefined : current);
        setTranscriptFocus((current) => current?.threadId === event.threadId ? undefined : current);
        setDetail((current) => current?.thread.id === event.threadId
          ? { ...current, messages: [], messagePage: undefined, liveBlocks: undefined, pendingPermission: undefined, pendingPermissions: [] }
          : current);
        void loadDetail(event.threadId, true);
      }
      return;
    }
    if (event.type === "message.created") {
      if (event.message.threadId !== selectedThreadRef.current) return;
      const localRevision = acceptThreadEvent(event.message.threadId, event.revision);
      if (localRevision === undefined) return;
      bufferThreadEvent(event, localRevision);
      if (event.message.clientMessageId) {
        const clientMessageId = event.message.clientMessageId;
        acknowledgeDirectSend(event.message.threadId, clientMessageId);
        acknowledgeQueueSnapshot(
          event.message.threadId,
          queueSnapshot(event.message.threadId),
          [clientMessageId],
          latestQueueMetadata.current.get(event.message.threadId),
        );
      }
      if (event.message.threadId === selectedThreadRef.current) {
        setDetail((current) => current && current.thread.id === event.message.threadId
          ? applyThreadRealtimeEvent(current, event)
          : current);
      }
      return;
    }
    if (event.type === "thread.turn_started") {
      const localRevision = acceptThreadEvent(event.threadId, event.revision);
      if (localRevision === undefined) return;
      bufferThreadEvent(event, localRevision);
      updateThreads((current) => current.map((thread) => thread.id === event.threadId ? { ...thread, status: "running" } : thread));
      if (event.threadId === selectedThreadRef.current) {
        setDetail((current) => current && current.thread.id === event.threadId
          ? applyThreadRealtimeEvent(current, event)
          : current);
      }
      return;
    }
    if (event.type === "thread.turn_ended") {
      if (acceptThreadEvent(event.threadId, event.revision) === undefined) return;
      if (event.threadId === selectedThreadRef.current) {
        void loadDetail(event.threadId);
        void loadDiff(event.threadId, diffScopeRef.current);
      } else {
        setUnreadThreadIds((current) => {
          if (current.has(event.threadId)) return current;
          const next = new Set(current);
          next.add(event.threadId);
          return next;
        });
        const completed = threadsRef.current.find((thread) => thread.id === event.threadId);
        const selected = threadsRef.current.find((thread) => thread.id === selectedThreadRef.current);
        if (completed && selected && completed.environmentId === selected.environmentId) void loadDiff(selected.id, diffScopeRef.current);
      }
      if (selectedProjectRef.current) void loadProjectData(selectedProjectRef.current);
      void refreshProviderStatus().catch(() => undefined);
      return;
    }
    if (event.type === "thread.event") {
      const localRevision = acceptThreadEvent(event.threadId, event.revision);
      if (localRevision === undefined) return;
      bufferThreadEvent(event, localRevision);
      if (event.threadId !== selectedThreadRef.current) return;
      const agentEvent = event.event;
      if (agentEvent.type === "permission_resolved") {
        setResolvingPermissions((pending) => {
          if (pending[event.threadId]?.requestId !== agentEvent.requestId) return pending;
          const next = { ...pending };
          delete next[event.threadId];
          return next;
        });
      }
      setDetail((current) => {
        if (!current) return current;
        return applyThreadRealtimeEvent(current, event);
      });
    }
  };

  const selectedProject = projects.find((project) => project.id === selectedProjectId);
  const candidateThread = threads.find((thread) => thread.id === selectedThreadId) ?? (detail && detail.thread.id === selectedThreadId ? detail.thread : undefined);
  const selectedThread = candidateThread?.projectId === selectedProjectId ? candidateThread : undefined;
  const selectedReview = selectedThread ? reviewStates[selectedThread.id] : undefined;
  const selectedTeamContext = teamContext?.selected.id === selectedThread?.id ? teamContext : undefined;
  const teamContextNotice = !selectedThread || threadMode(selectedThread) === "chat" ? undefined
    : teamContextLoading ? "Загружаем состав команды…"
    : teamContextError ? `Состав команды не обновлён: ${teamContextError}`
    : !selectedTeamContext ? "Состав команды ещё не загружен"
    : selectedTeamContext.lineageIssue ? "Часть связей команды недоступна. Показаны найденные агенты."
    : !selectedTeamContext.complete ? `Показана часть команды (до ${selectedTeamContext.limit} агентов). Найдите нужный чат через поиск.`
    : undefined;
  const selectedEnvironment = environments.find((environment) => environment.id === selectedThread?.environmentId);
  const selectedProvider = providers.find((provider) => provider.id === selectedThread?.providerId);
  const selectedDetail = detail?.thread.id === selectedThread?.id ? detail : undefined;
  const selectedHistoryWindow = historyWindow?.threadId === selectedThread?.id ? historyWindow : undefined;
  const transcriptDetail = selectedHistoryWindow?.detail ?? selectedDetail;
  const dialogParentThread = threadParentId ? threads.find((thread) => thread.id === threadParentId) : undefined;
  const offline = restConnection !== "online";
  const sidebarProjects = useSidebarProjects({
    projects,
    selectedProjectId,
    selectedThreads: threads,
    selectedPage: threadsPage,
    offline,
    refreshVersion: sidebarRefreshVersion,
  });
  const creatingChat = Boolean(selectedProjectId && creatingChatProjects[selectedProjectId]);
  const quickChatUnavailable = quickChatDisabledReason(selectedProject, providers, offline, creatingChat);
  const draft = selectedThreadId ? drafts[selectedThreadId] ?? "" : "";
  const submittedComposerIntent: ComposerSubmittedIntent = selectedThreadId
    ? operationIntents.hasSubmittedIntent(selectedThreadId, "send_now")
      ? "send_now"
      : operationIntents.hasSubmittedIntent(selectedThreadId, "send")
      ? "send"
      : operationIntents.hasSubmittedIntent(selectedThreadId, "queue")
        ? "queue"
        : undefined
    : undefined;
  const pendingChildReply = Boolean(selectedThread && hasPendingChildReply(safeLocalStorage, selectedThread.projectId, selectedThread.id));
  const pendingChildReplyReason = pendingChildReply
    ? "Быстрый ответ ожидает подтверждения. Откройте его и повторите с сохранённым идентификатором."
    : undefined;
  const sending = Boolean(selectedThreadId && sendingThreads[selectedThreadId]);
  const queueing = Boolean(selectedThreadId && queueingThreads[selectedThreadId]);
  const stopping = Boolean(selectedThreadId && stoppingThreads[selectedThreadId]);
  const changingModel = Boolean(selectedThreadId && changingModelThreads[selectedThreadId]);
  const deleting = Boolean(selectedThreadId && deletingThreads[selectedThreadId]);
  const forking = Boolean(selectedThreadId && forkingThreads[selectedThreadId]);
  const pickingFiles = Boolean(selectedThreadId && pickingFilesThreads[selectedThreadId]);
  const resolvingPermission = selectedThreadId ? resolvingPermissions[selectedThreadId] : undefined;
  const selectedHasChildren = Boolean(selectedThread && threads.some((thread) => thread.parentId === selectedThread.id));
  const deleteDisabledReason = deleteThreadDisabledReason(selectedThread, {
    offline,
    deleting,
    forking,
    pickingFiles,
    hasChildren: selectedHasChildren,
    sending,
    queueing,
    changingModel,
    stopping,
    resolvingPermission: Boolean(resolvingPermission),
  });
  const threadActionDisabledReason = !selectedThread
    ? "Сначала выберите чат"
    : deleting
      ? "Чат уже удаляется"
      : forking
        ? "Дождитесь создания ветки чата"
      : pickingFiles
        ? "Дождитесь завершения выбора файлов"
      : offline
        ? "Восстановите подключение"
        : selectedThread.status === "running" || selectedThread.status === "waiting_permission"
          ? "Сначала завершите или остановите текущий запуск"
          : sending
            ? "Дождитесь отправки сообщения"
            : queueing
              ? "Дождитесь добавления сообщения в очередь"
            : changingModel
              ? "Дождитесь обновления чата"
              : stopping
                ? "Дождитесь остановки агента"
                : resolvingPermission
                  ? "Дождитесь ответа на запрос разрешения"
                  : undefined;
  const environmentBusyThread = selectedThread ? threads.find((thread) =>
    thread.id !== selectedThread.id
      && thread.environmentId === selectedThread.environmentId
      && (thread.status === "running" || thread.status === "waiting_permission")
      && (selectedThread.permissionMode !== "read_only" || thread.permissionMode !== "read_only"),
  ) : undefined;
  const worktreeChatDisabledReason = quickChatUnavailable;

  useEffect(() => {
    if (dialog !== "thread" || !threadParentId || threadsLoading) return;
    if (dialogParentThread && dialogParentThread.status !== "archived") return;
    setThreadParentId(undefined);
    setDialog(undefined);
    toast(dialogParentThread
      ? "Родительская команда перемещена в архив. Делегирование закрыто."
      : "Родительский чат больше не существует. Делегирование закрыто.");
  }, [dialog, dialogParentThread, threadParentId, threadsLoading, toast]);

  function chooseProject(projectId: string): void {
    setPendingNavigatorAction(undefined);
    deactivateDraftChat(safeSessionStorage, chatCreateTargetRef.current?.draftId);
    chatCreateTargetRef.current = undefined;
    setChatCreateTarget(undefined);
    closeDialog();
    setPaletteOpen(false);
    if (projectId === selectedProjectId) return;
    setThreadsLoading(true);
    projectRequest.current++;
    detailRequest.current++;
    diffRequest.current++;
    threadEventBuffer.current.clear();
    replaceThreads([]);
    replaceThreadsPage(undefined);
    setEnvironments([]);
    setDetail(undefined);
    setRawDiff("");
    setDiffRoot("");
    setDiffThreadId(undefined);
    setThreadsError(undefined);
    setDetailError(undefined);
    setDiffError(undefined);
    setSelectedThreadId(undefined);
    selectedThreadRef.current = undefined;
    safeLocalStorage.removeItem(THREAD_STORAGE_KEY);
    setSelectedProjectId(projectId);
    selectedProjectRef.current = projectId;
    setNavigatorOpen(false);
  }

  function chooseThread(threadId: string, projectId?: string): void {
    setPendingNavigatorAction(undefined);
    deactivateDraftChat(safeSessionStorage, chatCreateTargetRef.current?.draftId);
    chatCreateTargetRef.current = undefined;
    setChatCreateTarget(undefined);
    if (projectId && projectId !== selectedProjectRef.current) {
      if (!projectsRef.current.some((candidate) => candidate.id === projectId)) {
        toast("Папка проекта больше недоступна");
        return;
      }
      const cached = sidebarProjects.snapshots[projectId]?.threads.find((thread) => thread.id === threadId && thread.projectId === projectId);
      chooseProject(projectId);
      if (cached) updateThreads(() => [cached]);
    }
    if (threadId === selectedThreadId) {
      setNavigatorOpen(false);
      return;
    }
    detailRequest.current++;
    diffRequest.current++;
    historyFocusRequest.current++;
    setHistoryWindow(undefined);
    setTranscriptFocus(undefined);
    if (selectedThreadRef.current) threadEventBuffer.current.delete(selectedThreadRef.current);
    setDetail(undefined);
    setRawDiff("");
    setDiffRoot("");
    setDiffThreadId(undefined);
    setDetailError(undefined);
    setDiffError(undefined);
    selectedThreadRef.current = threadId;
    setSelectedThreadId(threadId);
    setNavigatorOpen(false);
  }

  function focusHistoryMatch(thread: Thread, sequence?: number): void {
    if (!Number.isSafeInteger(sequence) || !sequence || sequence < 1 || sequence >= Number.MAX_SAFE_INTEGER) {
      toast("У найденного сообщения нет корректной позиции в истории.");
      return;
    }
    const current = detail?.thread.id === thread.id ? detail : undefined;
    const visibleMessage = current?.messages.find((message) => message.sequence === sequence);
    if (thread.id === selectedThreadRef.current && visibleMessage) {
      historyFocusRequest.current++;
      setHistoryWindow(undefined);
      setTranscriptFocus({ threadId: thread.id, messageId: visibleMessage.id, token: ++transcriptFocusToken.current });
      return;
    }

    chooseThread(thread.id, thread.projectId);
    const request = ++historyFocusRequest.current;
    setHistoryWindow(undefined);
    setTranscriptFocus(undefined);
    void (async () => {
      try {
        const page = await api.thread(thread.id, { before: sequence + 1, limit: TRANSCRIPT_PAGE_SIZE });
        if (request !== historyFocusRequest.current || selectedThreadRef.current !== thread.id) return;
        const match = page.messages.find((message) => message.sequence === sequence);
        if (!match) {
          toast("Найденное сообщение больше недоступно. Повторите поиск.");
          return;
        }
        setHistoryWindow({ threadId: thread.id, detail: page, sequence });
        setTranscriptFocus({ threadId: thread.id, messageId: match.id, token: ++transcriptFocusToken.current });
      } catch {
        if (request === historyFocusRequest.current && selectedThreadRef.current === thread.id) {
          toast("Не удалось открыть найденное сообщение. Повторите поиск.");
        }
      }
    })();
  }

  function returnToLatestTranscript(): void {
    historyFocusRequest.current++;
    setHistoryWindow(undefined);
    setTranscriptFocus(undefined);
  }

  function chooseNextAttentionThread(): void {
    const threadId = nextAttentionThreadId(
      threadsRef.current,
      selectedThreadRef.current,
      { unreadThreadIds },
    );
    if (!threadId) {
      toast("Нет чатов, требующих внимания", "success");
      return;
    }
    chooseThread(threadId);
  }

  function openThreadDialog(parent?: Thread): void {
    if (!parent) {
      const project = projectsRef.current.find((candidate) => candidate.id === selectedProjectRef.current);
      const unavailable = quickChatDisabledReason(project, providersRef.current, offline, false);
      if (unavailable) {
        toast(unavailable);
        return;
      }
    }
    if (parent && (deletingThreads[parent.id] || forkingThreads[parent.id])) return;
    if (parent?.status === "archived") {
      toast("Сначала восстановите команду из архива");
      return;
    }
    if (parent && (threadMode(parent) !== "chief" || parent.parentId)) {
      toast("Дочерних агентов может запускать только руководитель команды");
      return;
    }
    setThreadParentId(parent?.id);
    setDialog("thread");
  }

  function openNewChat(target: StartDraftChatOptions = {}): void {
    setPendingNavigatorAction(undefined);
    if (target.projectId === PROJECTLESS_PROJECT_ID) {
      target = { ...target, projectId: "", environmentValue: "__project_checkout__" };
    }
    closeDialog();
    setInspectorOpen(false);
    setNavigatorOpen(false);
    const draft = startDraftChat(safeSessionStorage, target);
    if (!draft) {
      const raw = draftChatStorageRecovery(safeSessionStorage);
      if (!raw) {
        toast("Не удалось сохранить новый черновик. Текст существующих чатов не затронут.");
        return;
      }
      const recovery = { recoveryRaw: raw, recoveryTarget: target };
      chatCreateTargetRef.current = recovery;
      setChatCreateTarget(recovery);
      return;
    }
    const next = { draftId: draft.id };
    chatCreateTargetRef.current = next;
    setChatCreateTarget(next);
  }

  function openSavedDraft(draftId: string): void {
    const draft = activateDraftChat(safeSessionStorage, draftId);
    if (!draft) {
      toast("Этот черновик больше недоступен.");
      return;
    }
    const next = { draftId: draft.id };
    chatCreateTargetRef.current = next;
    setChatCreateTarget(next);
  }

  async function registerProjectPath(path: string): Promise<Project> {
    const existing = projectsRef.current.find((project) => project.path === path);
    if (existing) return existing;
    const { project } = await api.createProject({ path });
    markProjectRevision(project.id);
    updateProjects((current) => upsertProject(current, project));
    return project;
  }

  async function openProjectFolder(): Promise<void> {
    if (offline || pickingProjectRef.current) return;
    pickingProjectRef.current = true;
    try {
      const picked = await api.pickDirectory();
      if (picked.status !== "selected") return;
      const project = await registerProjectPath(picked.path);
    openNewChat({ projectId: project.id });
    } catch (cause) {
      toast(errorText(cause));
    } finally {
      pickingProjectRef.current = false;
    }
  }

  function openWorktreeChatDialog(projectId?: string): void {
    openNewChat({ projectId, environmentValue: NEW_WORKTREE_ENVIRONMENT_VALUE });
  }

  function closeDialog(): void {
    setThreadParentId(undefined);
    setDialog(undefined);
  }

  async function createChat(options: DraftChatCreateOptions): Promise<boolean> {
    const origin = chatCreateTargetRef.current;
    const requestedProjectId = options.projectId;
    const project = requestedProjectId ? projectsRef.current.find((candidate) => candidate.id === requestedProjectId) : undefined;
    if (requestedProjectId && !project) {
      toast("Выбранный проект больше недоступен. Откройте нужный проект и повторите создание чата.");
      return false;
    }
    // This is deliberately not a user project ID. It only prevents two
    // simultaneous creates of the same unbound draft, while allowing the API
    // to allocate its private projectless workspace.
    const creationScope = requestedProjectId || "__projectless__";
    if (offline || creatingChatProjectsRef.current.has(creationScope)) return false;
    const provider = providersRef.current.find((candidate) => candidate.id === options.providerId);
    const model = provider?.models.find((candidate) => candidate.id === options.model)?.id;
    if (!provider?.health.ok || !model) {
      toast("Для нового чата нет доступного провайдера и модели");
      return false;
    }
    const prompt = options.prompt.trim();
    if (!prompt || !withinLimit(prompt, API_LIMITS.messageChars)) return false;
    const title = Array.from(prompt.split("\n")[0]!).slice(0, 80).join("");
    if (!withinLimit(title, API_LIMITS.threadTitleChars)) {
      toast(`Название чата не должно превышать ${API_LIMITS.threadTitleChars} символов`);
      return false;
    }
    creatingChatProjectsRef.current.add(creationScope);
    setCreatingChatProjects((current) => setPendingFlag(current, creationScope, true));
    let lease: ThreadCreateIntentLease | undefined;
    try {
      const input: CreateThreadBody = {
        // Empty is the explicit projectless value accepted by the API. Keeping
        // it in this object also makes retry identity stable across reloads.
        projectId: requestedProjectId,
        providerId: provider.id,
        model,
        permissionMode: options.permissionMode,
        reasoningEffort: options.reasoningEffort,
        prompt,
        ...(requestedProjectId && (options.environmentId ? { environmentId: options.environmentId } : { isolate: options.isolate === true })),
        title,
        mode: "chat",
      };
      lease = await createThreadIntents.claim(input);
      const result = await api.createThread({
        ...withThreadCreateClientRequestId(input, lease),
        // The draft keeps this identity with its pending payload, including
        // across reloads longer than the general registry's retention window.
        clientRequestId: options.clientRequestId ?? lease.clientRequestId,
      });
      createThreadIntents.forget(lease);
      const projectId = result.thread.projectId;
      markLocalThreadMutation(result.thread.id);
      markThreadListRevision(projectId);
      // A projectless create returns the daemon-owned, fileless workspace ID.
      // Fetch its authoritative project row before navigating, instead of
      // inventing a path or attributing the chat to whichever folder was open.
      if (!projectsRef.current.some((candidate) => candidate.id === projectId)) {
        const loaded = await api.project(projectId, { limit: 1 });
        updateProjects((current) => upsertProject(current, loaded.project));
      }
      if (chatCreateTargetRef.current !== origin) {
        if (selectedProjectRef.current === projectId) {
          updateThreads((current) => upsertAuthoritativeThread(current, result.thread));
          setEnvironments((current) => upsertEnvironment(current, result.environment));
        }
        return true;
      }
      chatCreateTargetRef.current = undefined;
      setChatCreateTarget(undefined);
      if (selectedProjectRef.current !== projectId) {
        // The dialog can intentionally target another loaded project. Move to
        // that project before revealing the new chat, rather than quietly
        // leaving the user on the old repository and making creation look
        // like it happened there.
        projectRequest.current++;
        detailRequest.current++;
        diffRequest.current++;
        replaceThreads([]);
        replaceThreadsPage(undefined);
        setEnvironments([]);
        setDetail(undefined);
        setRawDiff("");
        setDiffRoot("");
        setDiffThreadId(undefined);
        setDetailError(undefined);
        setDiffError(undefined);
        selectedProjectRef.current = projectId;
        selectedThreadRef.current = undefined;
        setThreadsLoading(true);
        setSelectedProjectId(projectId);
        setSelectedThreadId(undefined);
      }
      if (selectedProjectRef.current === projectId) {
        updateThreads((current) => upsertAuthoritativeThread(current, result.thread));
        setEnvironments((current) => upsertEnvironment(current, result.environment));
        detailRequest.current++;
        diffRequest.current++;
        setDetail(undefined);
        setRawDiff("");
        setDiffRoot("");
        setDiffThreadId(undefined);
        setDetailError(undefined);
        setDiffError(undefined);
        selectedThreadRef.current = result.thread.id;
        setSelectedThreadId(result.thread.id);
        setNavigatorOpen(false);
      }
      if (requestedProjectId && options.isolate) toast("Чат создан в отдельном worktree", "success");
      else if (options.environmentId) toast("Чат создан в выбранной рабочей среде", "success");
      return true;
    } catch (cause) {
      if (lease) settleThreadCreateFailure(createThreadIntents, lease, cause);
      throw cause;
    } finally {
      creatingChatProjectsRef.current.delete(creationScope);
      setCreatingChatProjects((current) => setPendingFlag(current, creationScope, false));
    }
  }

  async function editAndResendMessage(messageId: string, expectedSequence: number | undefined, rawText: string): Promise<boolean> {
    const text = rawText.trim();
    const thread = selectedThread;
    if (!thread || !text || !withinLimit(text, API_LIMITS.messageChars) || !Number.isSafeInteger(expectedSequence) || expectedSequence === undefined) return false;
    const threadId = thread.id;
    const pendingQueue = selectedDetail?.queue.some((item) => item.status === "pending") ?? false;
    // A transport loss after POST may coincide with the replacement turn
    // already running. It is safe to repeat only the exact durable edit body;
    // fresh edits remain unavailable while any work is active.
    const retryingSubmittedEdit = operationIntents.hasSubmittedIntent(threadId, "edit");
    if (offline || thread.status === "archived" || (!retryingSubmittedEdit && (thread.status === "running" || thread.status === "waiting_permission" || pendingQueue || stoppingThreads[threadId] || sendingThreads[threadId])) || editingMessageIds[messageId]) return false;

    let lease: OperationIntentLease;
    try {
      lease = await operationIntents.claim({
        kind: "edit",
        projectId: thread.projectId,
        threadId,
        messageId,
        expectedSequence,
        text,
      });
      lease = operationIntents.markSubmitted(lease);
      if (!lease.durable) throw new Error("Browser session storage is unavailable");
    } catch (cause) {
      toast(`Повторный запуск заблокирован: не удалось сохранить идентификатор безопасного повтора. ${errorText(cause)}`);
      return false;
    }

    setEditingMessageIds((current) => setPendingFlag(current, messageId, true));
    try {
      await api.editMessage(threadId, messageId, {
        text,
        expectedSequence,
        clientMessageId: lease.clientRequestId,
      });
      // A 202 means the old continuation has been cut off on the server.
      // Remove every local derivative immediately, including a separately
      // loaded history search window and partial live blocks, then replace it
      // from one authoritative snapshot. The regular merge path is unsafe.
      markLocalThreadMutation(threadId);
      historyRequest.current++;
      historyFocusRequest.current++;
      setHistoryWindow((current) => current?.threadId === threadId ? undefined : current);
      setTranscriptFocus((current) => current?.threadId === threadId ? undefined : current);
      threadEventBuffer.current.delete(threadId);
      setDetail((current) => current?.thread.id === threadId
        ? { ...current, messages: [], messagePage: undefined, liveBlocks: undefined, pendingPermission: undefined, pendingPermissions: [] }
        : current);
      await loadDetail(threadId, true);
      if (!operationIntents.forget(lease)) {
        toast("Ответ перезапущен, но браузер не смог закрыть запись безопасного повтора. Перезагрузите страницу перед новым редактированием.");
      }
      return true;
    } catch (cause) {
      toast(errorText(cause));
      return false;
    } finally {
      setEditingMessageIds((current) => setPendingFlag(current, messageId, false));
    }
  }

  async function sendMessage(requestedDelivery?: "send" | "send_now"): Promise<void> {
    const text = draft.trim();
    if (!withinLimit(text, API_LIMITS.messageChars)) {
      toast(`Сообщение не должно превышать ${API_LIMITS.messageChars} символов`);
      return;
    }
    if (!selectedThread || !text || sending || queueing || stopping || changingModel || forkingThreads[selectedThread.id] || deletingThreads[selectedThread.id] || selectedThread.status === "archived" || offline) return;
    const threadId = selectedThread.id;
    if (hasPendingChildReply(safeLocalStorage, selectedThread.projectId, threadId)) {
      toast("Сначала подтвердите быстрый ответ в просмотре этого агента. Основной черновик сохранён.");
      return;
    }
    if (filePickersInFlight.current.has(threadId)) {
      toast("Дождитесь завершения выбора файлов перед отправкой сообщения.");
      return;
    }
    if (!selectedProvider?.health.ok || !selectedProvider.models.some((model) => model.id === selectedThread.model)) return;
    const retryingSubmittedNow = operationIntents.hasSubmittedIntent(threadId, "send_now");
    const retryingSubmittedSend = retryingSubmittedNow || operationIntents.hasSubmittedIntent(threadId, "send");
    let delivery: "send" | "send_now" = retryingSubmittedNow ? "send_now"
      : retryingSubmittedSend ? "send" : requestedDelivery ?? "send";
    if (!retryingSubmittedSend && operationIntents.hasSubmittedIntent(threadId, "queue")) {
      await queueMessage();
      return;
    }
    if (!retryingSubmittedSend) {
      const currentThread = threadsRef.current.find((thread) => thread.id === threadId) ?? selectedThread;
      const pendingQueueNow = queueSnapshot(threadId).some((item) => item.status === "pending");
      const environmentBusyNow = threadsRef.current.some((thread) =>
        thread.id !== currentThread.id
          && thread.environmentId === currentThread.environmentId
          && (thread.status === "running" || thread.status === "waiting_permission")
          && (currentThread.permissionMode !== "read_only" || thread.permissionMode !== "read_only"),
      );
      if (environmentBusyNow) {
        await queueMessage();
        return;
      }
      if (currentThread.status === "running" || currentThread.status === "waiting_permission" || pendingQueueNow) delivery = "send_now";
    }
    if (sendOperationIds.current[threadId]) return;
    if (operationIntents.hasSubmittedIntent(threadId, "queue")) {
      toast("Сначала завершите безопасный повтор сообщения, уже принятого в очередь.");
      return;
    }
    const files = [...(attachmentsRef.current[threadId] ?? [])];
    const draftRevisionAtClaim = draftRevision.current.get(threadId) ?? 0;
    const attachmentRevisionAtClaim = attachmentRevision.current.get(threadId) ?? 0;
    if (!persistStoredComposerDraft(
      safeLocalStorage,
      threadId,
      { text, files },
      selectedThread.projectId,
    )) {
      toast("Отправка заблокирована: браузер не смог надёжно сохранить точный текст и список вложений для безопасного повтора после перезагрузки.");
      return;
    }
    let intent = sendIntents.current.get(threadId);
    if (!intent || intent.text !== text || !sameFiles(intent.files, files) || intent.delivery !== delivery) {
      let lease: OperationIntentLease;
      try {
        lease = await operationIntents.claim({ kind: delivery, projectId: selectedThread.projectId, threadId, text, files });
      } catch (cause) {
        toast(errorText(cause));
        return;
      }
      if (sendOperationIds.current[threadId]) return;
      if (selectedThreadRef.current !== threadId
        || operationIntents.hasSubmittedIntent(threadId, "queue")
        || (draftRevision.current.get(threadId) ?? 0) !== draftRevisionAtClaim
        || (attachmentRevision.current.get(threadId) ?? 0) !== attachmentRevisionAtClaim
        || (draftsRef.current[threadId] ?? "").trim() !== text
        || !sameFiles(attachmentsRef.current[threadId], files)) {
        operationIntents.discardPrepared(lease);
        toast("Черновик или вложения изменились во время подготовки отправки. Проверьте их и отправьте ещё раз.");
        return;
      }
      intent = {
        delivery,
        projectId: selectedThread.projectId,
        text,
        files: [...files],
        clientMessageId: lease.clientRequestId,
        lease,
        draftRevision: draftRevisionAtClaim,
        attachmentRevision: attachmentRevisionAtClaim,
      };
      sendIntents.current.set(threadId, intent);
    }
    let rerouteToQueue: SendIntent | undefined;
    try {
      const lease = operationIntents.markSubmitted(intent.lease);
      if (!lease.durable) throw new Error("Browser session storage is unavailable");
      intent = { ...intent, lease, clientMessageId: lease.clientRequestId };
      sendIntents.current.set(threadId, intent);
    } catch (cause) {
      // markSubmitted may have failed while retrying an operation which was
      // already ambiguous. Never forget that uncertainty merely because the
      // current storage write failed; reload is the only safe recovery path.
      if (!operationIntents.hasSubmittedIntent(threadId, delivery)) sendIntents.current.delete(threadId);
      toast(`Отправка заблокирована: браузер не смог сохранить идентификатор безопасного повтора. Перезагрузите страницу. ${errorText(cause)}`);
      return;
    }
    const { clientMessageId, files: submittedFiles } = intent;
    const revisionAtStart = liveRevision.current.get(threadId) ?? 0;
    const previousFailureTimer = sendFailureTimers.current.get(clientMessageId);
    if (previousFailureTimer !== undefined) {
      window.clearTimeout(previousFailureTimer);
      sendFailureTimers.current.delete(clientMessageId);
    }
    sendOperationIds.current = { ...sendOperationIds.current, [threadId]: clientMessageId };
    setSendingThreads((current) => setPendingFlag(current, threadId, true));
    try {
      const { message, started } = await (intent.delivery === "send_now" ? api.sendNow : api.send)(threadId, intent.text, submittedFiles.length ? submittedFiles : undefined, clientMessageId);
      const receivedLifecycleEvent = (liveRevision.current.get(threadId) ?? 0) > revisionAtStart;
      markLocalThreadMutation(threadId);
      markThreadListRevision(selectedThread.projectId);
      setDetail((current) => current && current.thread.id === threadId
        ? {
            ...current,
            thread: applyOptimisticSendStatus(current.thread, started, receivedLifecycleEvent),
            messages: mergeMessages(current.messages, [message]),
          }
        : current);
      updateThreads((current) => current.map((thread) => thread.id === threadId
        ? applyOptimisticSendStatus(thread, started, receivedLifecycleEvent)
        : thread));
      acknowledgeDirectSend(threadId, clientMessageId);
    } catch (cause) {
      if (acceptedSendIds.current.has(clientMessageId)) return;
      else if (cause instanceof ApiError && cause.code === "send_now_recovery_required") {
        toast(errorText(cause));
      }
      else if (retryingSubmittedSend && cause instanceof ApiError && cause.status >= 400 && cause.status < 500) {
        // This response rejects only this attempt. An earlier timed-out HTTP
        // attempt can still be resolving attachments before acceptance. Keep
        // its identity until a positive replay/ack settles every such attempt.
        toast(`Повтор пока не подтверждён. Сохранён прежний идентификатор отправки; дождитесь завершения текущего хода и повторите исходное сообщение. ${errorText(cause)}`);
      }
      else if (intent.delivery !== "send_now" && isQueueableSendConflict(cause)) {
        const forgotten = operationIntents.forget(intent.lease);
        if (!forgotten) {
          toast(`Прямая отправка отклонена, но браузер не смог очистить retry-id. Автоматический перенос в очередь заблокирован до перезагрузки. ${errorText(cause)}`);
        } else {
          sendIntents.current.delete(threadId);
          if (cause instanceof ApiError && (cause.code === "thread_active" || cause.code === "queue_pending")) {
            // A new own-thread run is not consent to defer this instruction.
            // This first request was definitively rejected, so retain the draft
            // and let the user confirm interruption under a fresh now intent.
            void loadDetail(threadId);
            toast("Агент уже начал работу. Черновик сохранён. Нажмите «Отправить сейчас», чтобы прервать текущий ответ; сообщение не добавлено в очередь.");
            return;
          }
          const composerUnchanged = sameComposerSnapshot(
            { threadId, text: intent.text, files: intent.files, draftRevision: intent.draftRevision, attachmentRevision: intent.attachmentRevision },
            {
              selectedThreadId: selectedThreadRef.current,
              text: draftsRef.current[threadId] ?? "",
              files: attachmentsRef.current[threadId] ?? [],
              draftRevision: draftRevision.current.get(threadId) ?? 0,
              attachmentRevision: attachmentRevision.current.get(threadId) ?? 0,
            },
          );
          if (composerUnchanged) rerouteToQueue = intent;
          else toast("Рабочая копия стала занята, но черновик, вложения или выбранный чат уже изменились. Автоперенос отменён — проверьте сообщение и отправьте его ещё раз.");
        }
      }
      else if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500) {
        const forgotten = operationIntents.forget(intent.lease);
        if (forgotten) sendIntents.current.delete(threadId);
        toast(forgotten
          ? errorText(cause)
          : `Запрос отклонён, но браузер не смог очистить retry-id. Новая отправка заблокирована до перезагрузки. ${errorText(cause)}`);
      }
      else {
        const existingTimer = sendFailureTimers.current.get(clientMessageId);
        if (existingTimer !== undefined) window.clearTimeout(existingTimer);
        const message = `Не удалось подтвердить отправку. Черновик сохранён — сообщение можно безопасно отправить ещё раз. ${errorText(cause)}`;
        const timer = window.setTimeout(() => {
          sendFailureTimers.current.delete(clientMessageId);
          if (!acceptedSendIds.current.has(clientMessageId)) toast(message);
        }, 500);
        sendFailureTimers.current.set(clientMessageId, timer);
      }
    } finally {
      finishDirectSendOperation(threadId, clientMessageId);
    }
    // The direct HTTP operation is fully settled and its submitted identity is
    // durably forgotten before a distinct queue identity can be claimed.
    if (rerouteToQueue) await queueMessage({ reroutedSend: rerouteToQueue });
  }

  async function queueMessage(options?: { reroutedSend?: SendIntent }): Promise<void> {
    const reroutedSend = options?.reroutedSend;
    const text = reroutedSend?.text ?? draft.trim();
    if (!withinLimit(text, API_LIMITS.messageChars)) {
      toast(`Сообщение не должно превышать ${API_LIMITS.messageChars} символов`);
      return;
    }
    if (!selectedThread || !text || queueing || sending || stopping || changingModel || forkingThreads[selectedThread.id] || deletingThreads[selectedThread.id]
      || selectedThread.status === "archived" || offline) return;
    const threadId = selectedThread.id;
    if (hasPendingChildReply(safeLocalStorage, selectedThread.projectId, threadId)) {
      toast("Сначала подтвердите быстрый ответ в просмотре этого агента. Основной черновик сохранён.");
      return;
    }
    if (filePickersInFlight.current.has(threadId)) {
      toast("Дождитесь завершения выбора файлов перед добавлением сообщения в очередь.");
      return;
    }
    if (!selectedProvider?.health.ok || !selectedProvider.models.some((model) => model.id === selectedThread.model)) return;
    const retryingSubmittedQueue = operationIntents.hasSubmittedIntent(threadId, "queue");
    if (!retryingSubmittedQueue && !reroutedSend && selectedDetail?.queueSnapshot?.complete === false) {
      toast("Полная очередь ещё не загружена. Дождитесь обновления перед добавлением нового сообщения.");
      return;
    }
    if (queueOperationsInFlight.current.has(threadId)) return;
    if (operationIntents.hasSubmittedIntent(threadId, "send") || operationIntents.hasSubmittedIntent(threadId, "send_now")) {
      toast("Сначала завершите безопасный повтор ранее отправленного сообщения.");
      return;
    }
    const queueRevisionAtStart = queueRevision.current.get(threadId) ?? 0;
    const files = [...(reroutedSend?.files ?? attachmentsRef.current[threadId] ?? [])];
    const draftRevisionAtClaim = reroutedSend?.draftRevision ?? draftRevision.current.get(threadId) ?? 0;
    const attachmentRevisionAtClaim = reroutedSend?.attachmentRevision ?? attachmentRevision.current.get(threadId) ?? 0;
    if (!persistStoredComposerDraft(
      safeLocalStorage,
      threadId,
      { text, files },
      selectedThread.projectId,
    )) {
      toast("Очередь заблокирована: браузер не смог надёжно сохранить точный текст и список вложений для безопасного повтора после перезагрузки.");
      return;
    }
    let intent = queueIntents.current.get(threadId);
    if (!intent || intent.text !== text || !sameFiles(intent.files, files)) {
      let lease: OperationIntentLease;
      try {
        lease = await operationIntents.claim({ kind: "queue", projectId: selectedThread.projectId, threadId, text, files });
      } catch (cause) {
        toast(errorText(cause));
        return;
      }
      if (queueOperationsInFlight.current.has(threadId)) return;
      if (selectedThreadRef.current !== threadId
        || operationIntents.hasSubmittedIntent(threadId, "send") || operationIntents.hasSubmittedIntent(threadId, "send_now")
        || (draftRevision.current.get(threadId) ?? 0) !== draftRevisionAtClaim
        || (attachmentRevision.current.get(threadId) ?? 0) !== attachmentRevisionAtClaim
        || (draftsRef.current[threadId] ?? "").trim() !== text
        || !sameFiles(attachmentsRef.current[threadId], files)) {
        operationIntents.discardPrepared(lease);
        toast("Черновик или вложения изменились во время подготовки очереди. Проверьте их и повторите.");
        return;
      }
      intent = {
        projectId: selectedThread.projectId,
        text,
        files: [...files],
        clientMessageId: lease.clientRequestId,
        lease,
        draftRevision: draftRevisionAtClaim,
        attachmentRevision: attachmentRevisionAtClaim,
        ...createAcknowledgement(),
      };
      queueIntents.current.set(threadId, intent);
    }
    try {
      const lease = operationIntents.markSubmitted(intent.lease);
      if (!lease.durable) throw new Error("Browser session storage is unavailable");
      intent = { ...intent, lease, clientMessageId: lease.clientRequestId };
      queueIntents.current.set(threadId, intent);
    } catch (cause) {
      if (!operationIntents.hasSubmittedIntent(threadId, "queue")) queueIntents.current.delete(threadId);
      toast(`Очередь заблокирована: браузер не смог сохранить идентификатор безопасного повтора. Перезагрузите страницу. ${errorText(cause)}`);
      return;
    }
    const { clientMessageId, files: submittedFiles } = intent;
    queueOperationsInFlight.current.add(threadId);
    setQueueingThreads((current) => setPendingFlag(current, threadId, true));
    try {
      const outcome = await Promise.race([
        api.enqueue(threadId, intent.text, submittedFiles.length ? submittedFiles : undefined, clientMessageId)
          .then((queued) => ({ source: "http" as const, queued })),
        intent.acknowledged.then(() => ({ source: "event" as const })),
      ]);
      if (outcome.source === "event") return;
      if (queueIntents.current.get(threadId)?.clientMessageId !== clientMessageId) return;
      const receivedNewerQueueSnapshot = (queueRevision.current.get(threadId) ?? 0) > queueRevisionAtStart;
      const nextQueue = reconcileQueuedTurnResponse(queueSnapshot(threadId), outcome.queued, receivedNewerQueueSnapshot);
      markLocalThreadMutation(threadId);
      applyQueueSnapshot(threadId, nextQueue);
      acceptQueueSendIntent(threadId, intent);
    } catch (cause) {
      if (queueIntents.current.get(threadId)?.clientMessageId === clientMessageId) {
        if (cause instanceof ApiError && cause.code === "queue_item_delivered") {
          acceptQueueSendIntent(threadId, intent, "Сообщение уже доставлено агенту");
        } else if (retryingSubmittedQueue && cause instanceof ApiError && cause.status >= 400 && cause.status < 500) {
          // A negative retry response cannot disprove acceptance by the
          // earlier request whose transport outcome remains unknown.
          toast(`Повтор очереди пока не подтверждён. Сохранён прежний идентификатор; повторите исходное сообщение после обновления состояния. ${errorText(cause)}`);
        } else if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500) {
          const forgotten = operationIntents.forget(intent.lease);
          if (forgotten) queueIntents.current.delete(threadId);
          toast(forgotten
            ? errorText(cause)
            : `Запрос очереди отклонён, но браузер не смог очистить retry-id. Новая операция заблокирована до перезагрузки. ${errorText(cause)}`);
        } else {
          toast(`Не удалось подтвердить очередь. Черновик сохранён — можно безопасно повторить. ${errorText(cause)}`);
        }
      }
    } finally {
      queueOperationsInFlight.current.delete(threadId);
      if (queueIntents.current.get(threadId)?.clientMessageId === clientMessageId) {
        setQueueingThreads((current) => setPendingFlag(current, threadId, false));
      }
    }
  }

  async function acquireQueuedFollowupEditLease(
    threadId: string,
    itemId: string,
    expectedVersion: number,
    leaseId: string,
  ): Promise<QueuedTurnEditLeaseResponse> {
    const queueRevisionAtStart = queueRevision.current.get(threadId) ?? 0;
    const response = await api.acquireQueuedTurnEditLease(threadId, itemId, { expectedVersion, leaseId });
    if (selectedThreadRef.current === threadId) {
      const receivedNewerQueueSnapshot = (queueRevision.current.get(threadId) ?? 0) > queueRevisionAtStart;
      const nextQueue = reconcileQueuedTurnResponse(queueSnapshot(threadId), response.queuedTurn, receivedNewerQueueSnapshot);
      applyQueueSnapshot(threadId, nextQueue);
    }
    return response;
  }

  async function releaseQueuedFollowupEditLease(threadId: string, itemId: string, leaseId: string): Promise<void> {
    const queueRevisionAtStart = queueRevision.current.get(threadId) ?? 0;
    const released = await api.releaseQueuedTurnEditLease(threadId, itemId, { leaseId });
    if (selectedThreadRef.current !== threadId) return;
    const receivedNewerQueueSnapshot = (queueRevision.current.get(threadId) ?? 0) > queueRevisionAtStart;
    const nextQueue = reconcileQueuedTurnResponse(queueSnapshot(threadId), released, receivedNewerQueueSnapshot);
    applyQueueSnapshot(threadId, nextQueue);
  }

  async function updateQueuedFollowup(
    item: QueuedTurn,
    text: string,
    files?: string[],
    editorLease?: QueueEditorLease,
  ): Promise<QueueUpdateResult> {
    const normalized = text.trim();
    if (!withinLimit(normalized, API_LIMITS.messageChars)) {
      const message = `Сообщение не должно превышать ${API_LIMITS.messageChars} символов`;
      toast(message);
      return { outcome: "failed", message };
    }
    if (item.wireTruncated || selectedDetail?.queueSnapshot?.complete === false) {
      const message = "Полный текст этой записи не загружен. Её нельзя безопасно изменить или повторить — удалите запись либо дождитесь запуска.";
      toast(message);
      return { outcome: "failed", message };
    }
    if (!selectedThread || !normalized || mutatingQueuedTurns[item.id] || offline) {
      return { outcome: "failed", message: offline ? "Нет подключения" : "Редактирование сейчас недоступно" };
    }
    if (selectedThread.status === "archived" || deletingThreads[selectedThread.id] || forkingThreads[selectedThread.id] || changingModelThreads[selectedThread.id] || queueingThreads[selectedThread.id]) {
      return { outcome: "failed", message: "Дождитесь завершения текущей операции с чатом" };
    }
    if (editorLease && (editorLease.threadId !== item.threadId || editorLease.itemId !== item.id || editorLease.expectedVersion !== item.version)) {
      const message = "Защищённая версия редактора больше не совпадает с сообщением. Набранный текст сохранён локально.";
      return { outcome: "conflict", message };
    }
    if (!editorLease && item.status === "pending" && normalized === item.text && files === undefined) return { outcome: "saved" };
    const threadId = selectedThread.id;
    const queueRevisionAtStart = queueRevision.current.get(threadId) ?? 0;
    const operationId = createClientMessageId();
    const mutation: QueueMutationIntent = {
      operationId,
      threadId,
      itemId: item.id,
      kind: "update",
      text: normalized,
      ...(files === undefined ? {} : { files: [...files] }),
      previousText: item.text,
      previousFiles: item.files ? [...item.files] : undefined,
      previousStatus: item.status,
      previousUpdatedAt: item.updatedAt,
      previousVersion: item.version,
      ...createAcknowledgement(),
    };
    queueMutationIntents.current.set(item.id, mutation);
    setMutatingQueuedTurns((current) => setQueueMutation(current, item.id, "update"));
    try {
      const outcome = await Promise.race([
        api.updateQueuedTurn(threadId, item.id, {
          expectedVersion: editorLease?.expectedVersion ?? item.version,
          ...(editorLease ? { editLeaseId: editorLease.leaseId } : {}),
          text: normalized,
          ...(files === undefined ? {} : { files }),
        })
          .then((updated) => ({ source: "http" as const, updated })),
        mutation.acknowledged.then(() => ({ source: "event" as const })),
      ]);
      if (outcome.source === "event") return { outcome: "saved" };
      if (queueMutationIntents.current.get(item.id)?.operationId !== operationId) return { outcome: "saved" };
      const receivedNewerQueueSnapshot = (queueRevision.current.get(threadId) ?? 0) > queueRevisionAtStart;
      const nextQueue = reconcileQueuedTurnResponse(queueSnapshot(threadId), outcome.updated, receivedNewerQueueSnapshot);
      markLocalThreadMutation(threadId);
      applyQueueSnapshot(threadId, nextQueue);
      queueMutationIntents.current.delete(item.id);
      setMutatingQueuedTurns((current) => setQueueMutation(current, item.id));
      toast("Сообщение в очереди обновлено", "success");
      return { outcome: "saved" };
    } catch (cause) {
      if (queueMutationIntents.current.get(item.id)?.operationId !== operationId) return { outcome: "saved" };
      queueMutationIntents.current.delete(item.id);
      setMutatingQueuedTurns((current) => setQueueMutation(current, item.id));
      const message = errorText(cause);
      if (cause instanceof ApiError && cause.status === 409) return { outcome: "conflict", message };
      if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500) {
        toast(message);
        return { outcome: "failed", message };
      }
      const uncertain = `Не удалось подтвердить сохранение. Набранный текст сохранён локально; перед повтором будет получена новая защита. ${message}`;
      toast(uncertain);
      return { outcome: "conflict", message: uncertain };
    }
  }

  async function deleteQueuedFollowup(item: QueuedTurn): Promise<boolean> {
    if (!selectedThread || mutatingQueuedTurns[item.id] || offline) return false;
    if (selectedThread.status === "archived" || deletingThreads[selectedThread.id] || forkingThreads[selectedThread.id] || changingModelThreads[selectedThread.id] || queueingThreads[selectedThread.id]) return false;
    const threadId = selectedThread.id;
    const normalizedPreview = item.text.replace(/\s+/gu, " ").trim();
    const previewUnits = Array.from(normalizedPreview);
    const preview = `${previewUnits.slice(0, 120).join("")}${previewUnits.length > 120 ? "…" : ""}`;
    const attachmentWarning = item.files?.length
      ? ` Вложения (${item.files.length}) также будут удалены из очереди.`
      : "";
    const confirmed = await requestConfirmation({
      title: "Удалить сообщение из очереди?",
      message: `Сообщение «${preview}» будет удалено навсегда.${attachmentWarning} Это действие нельзя отменить.`,
      confirmLabel: "Удалить сообщение",
      tone: "danger",
    });
    // Cancellation is a completed, non-mutating outcome. The confirmation
    // dialog restores focus to the original Delete button itself.
    if (!confirmed) return true;
    if (selectedThreadRef.current !== threadId) return false;
    const currentItem = queueSnapshot(threadId).find((candidate) => candidate.id === item.id);
    if (!currentItem) {
      toast("Сообщения уже нет в очереди — удаление не выполнялось.");
      return true;
    }
    if (currentItem.version !== item.version) {
      toast("Сообщение изменилось во время подтверждения. Проверьте новую версию перед удалением.");
      return false;
    }
    const operationId = createClientMessageId();
    const mutation: QueueMutationIntent = { operationId, threadId, itemId: item.id, kind: "delete", ...createAcknowledgement() };
    queueMutationIntents.current.set(item.id, mutation);
    setMutatingQueuedTurns((current) => setQueueMutation(current, item.id, "delete"));
    try {
      // Only the HTTP response can prove that this CAS delete won. A realtime
      // snapshot where the item vanished could instead mean that another tab
      // edited it or the queue supervisor delivered it.
      const snapshot = await api.deleteQueuedTurn(threadId, item.id, { expectedVersion: item.version });
      if (queueMutationIntents.current.get(item.id)?.operationId !== operationId) return true;
      markLocalThreadMutation(threadId);
      applyQueueSnapshot(
        threadId,
        snapshot.queue,
        { total: snapshot.total, complete: snapshot.complete },
      );
      queueMutationIntents.current.delete(item.id);
      setMutatingQueuedTurns((current) => setQueueMutation(current, item.id));
      toast("Сообщение удалено из очереди", "success");
      return true;
    } catch (cause) {
      if (queueMutationIntents.current.get(item.id)?.operationId !== operationId) return true;
      queueMutationIntents.current.delete(item.id);
      setMutatingQueuedTurns((current) => setQueueMutation(current, item.id));
      toast(errorText(cause));
      return false;
    }
  }

  async function pickAttachments(): Promise<void> {
    if (!selectedThread || !selectedEnvironment || offline || filePickersInFlight.current.has(selectedThread.id)
      || deletingThreads[selectedThread.id] || forkingThreads[selectedThread.id] || selectedThread.status === "archived") return;
    const threadId = selectedThread.id;
    if (operationIntents.hasSubmittedIntent(threadId)) {
      toast("Список вложений зафиксирован для безопасного повтора. Сначала повторите или дождитесь подтверждения текущей операции.");
      return;
    }
    filePickersInFlight.current.add(threadId);
    setPickingFilesThreads((current) => setPendingFlag(current, threadId, true));
    try {
      const result = await api.pickFiles(selectedEnvironment.id);
      if (result.status === "selected") {
        if (selectedThreadRef.current !== threadId) {
          toast("Файлы не добавлены: за время выбора был открыт другой чат.");
          return;
        }
        if (operationIntents.hasSubmittedIntent(threadId)) {
          toast("Файлы выбраны, но не добавлены: список вложений уже зафиксирован для безопасного повтора текущей операции.");
          return;
        }
        const merged = mergeAttachmentPaths(attachmentsRef.current[threadId] ?? [], result.paths);
        attachmentRevision.current.set(threadId, (attachmentRevision.current.get(threadId) ?? 0) + 1);
        updateAttachmentRecords((current) => ({ ...current, [threadId]: merged.files }));
        if (!persistStoredComposerDraft(safeLocalStorage, threadId, {
          text: draftsRef.current[threadId] ?? "",
          files: merged.files,
        }, selectedThread.projectId)) {
          toast("Вложения пока хранятся только в памяти. Отправка будет заблокирована, если браузер не восстановит локальное хранилище.");
        }
        if (merged.omitted > 0) {
          toast(`Лимит — ${API_LIMITS.attachmentCount} файлов. Не добавлено: ${merged.omitted}.`);
        }
      }
    } catch (cause) {
      toast(errorText(cause));
    } finally {
      filePickersInFlight.current.delete(threadId);
      setPickingFilesThreads((current) => setPendingFlag(current, threadId, false));
    }
  }

  function removeAttachment(path: string): void {
    if (!selectedThread) return;
    const threadId = selectedThread.id;
    if (operationIntents.hasSubmittedIntent(threadId)) {
      toast("Вложения зафиксированы для безопасного повтора. Сначала повторите или дождитесь подтверждения текущей операции.");
      return;
    }
    attachmentRevision.current.set(threadId, (attachmentRevision.current.get(threadId) ?? 0) + 1);
    updateAttachmentRecords((current) => ({
      ...current,
      [threadId]: (current[threadId] ?? []).filter((file) => file !== path),
    }));
    if (!persistStoredComposerDraft(safeLocalStorage, threadId, {
      text: draftsRef.current[threadId] ?? "",
      files: attachmentsRef.current[threadId] ?? [],
    }, selectedThread.projectId)) {
      toast("Изменение вложений пока хранится только в памяти. Отправка будет заблокирована, если браузер не восстановит локальное хранилище.");
    }
  }

  function updateCurrentDraft(value: string): void {
    if (!selectedThreadId) return;
    if (operationIntents.hasSubmittedIntent(selectedThreadId)) {
      toast("Текст зафиксирован для безопасного повтора. Сначала повторите или дождитесь подтверждения текущей операции.");
      return;
    }
    draftRevision.current.set(selectedThreadId, (draftRevision.current.get(selectedThreadId) ?? 0) + 1);
    const intent = sendIntents.current.get(selectedThreadId);
    if (intent && intent.text !== value.trim()) sendIntents.current.delete(selectedThreadId);
    updateDraftRecords((current) => ({ ...current, [selectedThreadId]: value }));
  }

  async function replyToAgent(threadId: string, text: string, delivery: AgentReplyDelivery, clientMessageId: string, retry: boolean): Promise<AgentReplyResult> {
    const target = threadsRef.current.find((candidate) => candidate.id === threadId);
    const reject = (message: string): never => {
      // Rejecting this retry cannot disprove acceptance of an earlier request.
      if (retry) throw new Error(message);
      throw new AgentReplyRejectedError(message);
    };
    if (!target || target.projectId !== selectedProjectRef.current || !target.parentId) {
      return reject("Этот дочерний агент больше не открыт в текущем проекте. Вернитесь к его команде.");
    }
    const savedReply = loadChildReply(safeLocalStorage, target.projectId, threadId);
    if (savedReply.corrupted || !savedReply.durable || savedReply.record.intent?.clientMessageId !== clientMessageId
      || savedReply.record.intent.text !== text || savedReply.record.intent.delivery !== delivery) {
      throw new Error("Точный быстрый ответ не найден в надёжном хранилище. Обновите его просмотр, не создавая новую отправку.");
    }
    if (offline) return reject("Нет подключения. Быстрый ответ сохранён локально.");
    if (!text.trim() || !withinLimit(text.trim(), API_LIMITS.messageChars)) return reject("Проверьте текст и размер быстрого ответа.");
    if (childRepliesInFlight.current.has(threadId)) throw new Error("Дождитесь подтверждения уже отправляемого быстрого ответа.");
    if (!retry && (target.status === "archived" || stoppingThreads[threadId] || deletingThreads[threadId]
      || changingModelThreads[threadId] || forkingThreads[threadId] || sendingThreads[threadId] || queueingThreads[threadId]
      || sendOperationIds.current[threadId] || queueOperationsInFlight.current.has(threadId)
      || operationIntents.hasSubmittedIntent(threadId))) {
      return reject("Сначала завершите текущую операцию в чате агента; быстрый черновик оставлен на месте.");
    }
    childRepliesInFlight.current.add(threadId);
    try {
      const accepted = await sendAgentReply(threadId, text, delivery, clientMessageId, retry);
      markLocalThreadMutation(threadId);
      markThreadListRevision(target.projectId);
      // Refresh a child without replacing the selected parent's transcript or
      // turning a successful POST into an ambiguous failure if refresh fails.
      void refreshAgentStatus(threadId, target.projectId).catch(() => false);
      return accepted;
    } catch (cause) {
      // A child can start while its idle preview is open. Refresh only its
      // status so the next explicit click offers Now; never reroute the reply.
      void refreshAgentStatus(threadId, target.projectId).catch(() => false);
      throw cause;
    } finally {
      childRepliesInFlight.current.delete(threadId);
    }
  }

  function prepareTeamSummary(rootId: string, text: string): boolean {
    const root = threadsRef.current.find((candidate) => candidate.id === rootId);
    if (!root || root.projectId !== selectedProjectRef.current || threadMode(root) !== "chief" || root.status === "archived") {
      toast("Руководитель этой команды недоступен. Сводка осталась в панели результатов.");
      return false;
    }
    if (operationIntents.hasSubmittedIntent(rootId) || hasPendingChildReply(safeLocalStorage, root.projectId, rootId)) {
      toast("Сначала подтвердите предыдущую отправку руководителю. Сводка осталась в панели результатов.");
      return false;
    }
    const stored = loadStoredComposerDraft(safeLocalStorage, rootId);
    if (stored.corrupted) {
      toast("Сохранённый черновик руководителя повреждён. Автоматическая вставка отменена.");
      return false;
    }
    const previousText = draftsRef.current[rootId] ?? stored.text;
    const files = attachmentsRef.current[rootId] ?? stored.files;
    const nextText = appendComposerSuggestion(previousText, text);
    if (nextText === undefined) {
      toast("Сводка не помещается в черновик руководителя. Исходный текст не изменён.");
      return false;
    }
    if (!persistStoredComposerDraft(safeLocalStorage, rootId, { text: nextText, files }, root.projectId)) {
      toast("Браузер не подтвердил сохранение. Сводка осталась в панели результатов.");
      return false;
    }
    draftRevision.current.set(rootId, (draftRevision.current.get(rootId) ?? 0) + 1);
    attachmentRevision.current.set(rootId, (attachmentRevision.current.get(rootId) ?? 0) + 1);
    updateDraftRecords((current) => ({ ...current, [rootId]: nextText }));
    updateAttachmentRecords((current) => ({ ...current, [rootId]: [...files] }));
    openAgentComposer(rootId);
    toast("Сводка добавлена в черновик руководителя, без отправки.", "success");
    return true;
  }

  async function cancelThread(threadId: string): Promise<void> {
    const target = threadsRef.current.find((thread) => thread.id === threadId)
      ?? (selectedThread?.id === threadId ? selectedThread : undefined);
    // The inline preview can have a newer REST lifecycle than the sidebar.
    // Core cancellation is idempotent; don't drop an explicit Stop on a stale prop.
    if (!target || stoppingThreads[threadId] || deletingThreads[threadId] || offline) return;
    setStoppingThreads((current) => setPendingFlag(current, threadId, true));
    try {
      await api.cancel(threadId);
      markLocalThreadMutation(threadId);
      await syncSuccessfulRestMutation(threadId, true);
    } catch (cause) {
      toast(errorText(cause));
    } finally {
      setStoppingThreads((current) => setPendingFlag(current, threadId, false));
    }
  }

  async function cancelRun(): Promise<void> {
    if (!selectedThread) return;
    await cancelThread(selectedThread.id);
  }

  function openAgentComposer(threadId: string): void {
    chooseThread(threadId);
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>(".cc-composer textarea")?.focus();
    }));
  }

  async function reconfigureThread(change: { title?: string; archived?: boolean; providerId?: string; model?: string; permissionMode?: PermissionMode; reasoningEffort?: ReasoningEffort }, successMessage: (thread: Thread) => string): Promise<Thread | undefined> {
    if (!selectedThread) return undefined;
    const threadId = selectedThread.id;
    if (change.archived !== false && hasPendingChildReply(safeLocalStorage, selectedThread.projectId, threadId)) {
      toast("Настройки зафиксированы до подтверждения быстрого ответа. Откройте просмотр агента.");
      return undefined;
    }
    if (changingModelThreads[threadId] || sendingThreads[threadId] || queueingThreads[threadId]
      || deletingThreads[threadId] || forkingThreads[threadId] || offline
      || selectedThread.status === "running" || selectedThread.status === "waiting_permission") return undefined;
    if (filePickersInFlight.current.has(threadId)) {
      toast("Дождитесь завершения выбора файлов перед изменением настроек чата.");
      return undefined;
    }
    if (operationIntents.hasSubmittedIntent(threadId)) {
      toast("Настройки зафиксированы до подтверждения отправки. Сначала выполните безопасный повтор или дождитесь подтверждения.");
      return undefined;
    }
    const revisionAtStart = liveRevision.current.get(threadId) ?? 0;
    setChangingModelThreads((current) => setPendingFlag(current, threadId, true));
    try {
      const updated = await api.updateThread(threadId, change);
      const receivedNewerEvent = (liveRevision.current.get(threadId) ?? 0) > revisionAtStart;
      markLocalThreadMutation(threadId);
      markThreadListRevision(updated.projectId);
      if (!receivedNewerEvent && selectedProjectRef.current === updated.projectId) {
        updateThreads((current) => upsertAuthoritativeThread(current, updated));
      }
      setDetail((current) => current?.thread.id === threadId
        ? receivedNewerEvent ? current : { ...current, thread: updated }
        : current);
      toast(successMessage(updated), "success");
      return updated;
    } catch (cause) {
      toast(errorText(cause));
      return undefined;
    } finally {
      setChangingModelThreads((current) => setPendingFlag(current, threadId, false));
    }
  }

  async function changeModel(providerId: string, model: string): Promise<void> {
    if (!selectedThread || selectedThread.status === "archived" || (providerId === selectedThread.providerId && model === selectedThread.model)) return;
    const provider = providersRef.current.find((candidate) => candidate.id === providerId);
    if (!provider?.health.ok || !provider.models.some((candidate) => candidate.id === model)) return;
    await reconfigureThread({ providerId, model }, (updated) => `Модель изменена: ${providerLabel(updated.providerId)} · ${updated.model}`);
  }

  async function changePermissionMode(permissionMode: PermissionMode): Promise<void> {
    if (!selectedThread || selectedThread.status === "archived" || permissionMode === selectedThread.permissionMode) return;
    const targetThread = selectedThread;
    if (permissionMode === "auto") {
      const workspace = selectedEnvironment?.kind === "worktree" ? "этом изолированном worktree" : "текущей рабочей копии";
      const confirmed = await requestConfirmation({
        title: "Включить полный доступ?",
        message: `Агент «${threadTitle(targetThread)}» сможет без подтверждения изменять файлы и запускать команды в ${workspace}. Режим можно отключить в любой момент.`,
        confirmLabel: "Включить полный доступ",
        tone: "warning",
      });
      if (!confirmed || selectedThreadRef.current !== targetThread.id) return;
    }
    await reconfigureThread(
      { permissionMode },
      (updated) => `Режим доступа изменён: ${permissionModeLabel(updated.permissionMode)}`,
    );
  }

  async function changeReasoningEffort(reasoningEffort: ReasoningEffort): Promise<void> {
    if (!selectedThread || selectedThread.status === "archived" || reasoningEffort === (selectedThread.reasoningEffort ?? "default")) return;
    const model = selectedProvider?.models.find((candidate) => candidate.id === selectedThread.model);
    const supported = model?.reasoningEfforts?.length ? model.reasoningEfforts : ["default"];
    if (!supported.includes(reasoningEffort)) return;
    await reconfigureThread(
      { reasoningEffort },
      (updated) => `Глубина рассуждений изменена: ${reasoningEffortLabel(updated.reasoningEffort ?? "default", updated.providerId)}`,
    );
  }

  async function renameCurrentThread(title: string): Promise<boolean> {
    const trimmed = title.trim();
    if (!selectedThread || !trimmed) return false;
    if (trimmed === selectedThread.title) return true;
    const updated = await reconfigureThread(
      { title: trimmed },
      () => "Чат переименован",
    );
    return Boolean(updated);
  }

  async function forkCurrentThread(): Promise<void> {
    if (!selectedThread || threadActionDisabledReason || forkingThreads[selectedThread.id] || forkOperationsInFlight.current.has(selectedThread.id)) return;
    const source = selectedThread;
    const sourceId = source.id;
    let lease = forkIntents.current.get(sourceId);
    if (!lease) {
      try {
        lease = await operationIntents.claim({ kind: "fork", projectId: source.projectId, threadId: sourceId });
      } catch (cause) {
        toast(errorText(cause));
        return;
      }
      if (forkOperationsInFlight.current.has(sourceId)) return;
      forkIntents.current.set(sourceId, lease);
    }
    const { clientRequestId } = lease;
    forkOperationsInFlight.current.add(sourceId);
    setForkingThreads((current) => setPendingFlag(current, sourceId, true));
    try {
      const result = await api.forkThread(sourceId, { clientRequestId });
      if (forkIntents.current.get(sourceId)?.clientRequestId === clientRequestId) forkIntents.current.delete(sourceId);
      operationIntents.forget(lease);
      markLocalThreadMutation(result.thread.id);
      markThreadListRevision(result.thread.projectId);
      if (selectedProjectRef.current === result.thread.projectId) {
        updateThreads((current) => upsertAuthoritativeThread(current, result.thread));
      }
      if (selectedThreadRef.current === sourceId) {
        detailRequest.current++;
        diffRequest.current++;
        setDetail(undefined);
        setRawDiff("");
        setDiffRoot("");
        setDiffThreadId(undefined);
        setDetailError(undefined);
        setDiffError(undefined);
        selectedThreadRef.current = result.thread.id;
        setSelectedThreadId(result.thread.id);
        setNavigatorOpen(false);
      }
      toast(`Создана ветка чата «${threadTitle(result.thread)}»`, "success");
    } catch (cause) {
      const deterministicRejection = cause instanceof ApiError && cause.status >= 400 && cause.status < 500;
      if (deterministicRejection && forkIntents.current.get(sourceId)?.clientRequestId === clientRequestId) {
        forkIntents.current.delete(sourceId);
        operationIntents.forget(lease);
      }
      toast(deterministicRejection
        ? errorText(cause)
        : `Не удалось подтвердить создание ветки. Запрос можно безопасно повторить. ${errorText(cause)}`);
    } finally {
      forkOperationsInFlight.current.delete(sourceId);
      setForkingThreads((current) => setPendingFlag(current, sourceId, false));
    }
  }

  async function toggleArchiveCurrentThread(): Promise<void> {
    if (!selectedThread) return;
    const archived = selectedThread.status !== "archived";
    await reconfigureThread(
      { archived },
      () => archiveSuccessMessage(selectedThread, archived),
    );
  }

  async function answerPermission(request: PermissionRequest, decision: PermissionDecision): Promise<void> {
    if (!selectedThread || resolvingPermissions[selectedThread.id] || stoppingThreads[selectedThread.id]
      || deletingThreads[selectedThread.id] || offline) return;
    const threadId = selectedThread.id;
    setResolvingPermissions((current) => ({ ...current, [threadId]: { requestId: request.requestId, decision } }));
    try {
      await api.permission(threadId, request.requestId, decision);
      markLocalThreadMutation(threadId);
      setDetail((current) => {
        if (!current || current.thread.id !== threadId) return current;
        const nextQueue = permissionQueue(current).filter((item) => item.requestId !== request.requestId);
        return { ...current, pendingPermission: nextQueue[0], pendingPermissions: nextQueue };
      });
      await syncSuccessfulRestMutation(threadId);
    } catch (cause) {
      toast(errorText(cause));
    } finally {
      setResolvingPermissions((current) => {
        if (current[threadId]?.requestId !== request.requestId) return current;
        const next = { ...current };
        delete next[threadId];
        return next;
      });
    }
  }

  async function deleteCurrentThread(): Promise<void> {
    if (!selectedThread || deleteDisabledReason) return;
    const threadId = selectedThread.id;
    const confirmed = await requestConfirmation({
      title: "Удалить чат?",
      message: `Чат «${threadTitle(selectedThread)}» и его история будут удалены навсегда. Это действие нельзя отменить.`,
      confirmLabel: "Удалить чат",
      tone: "danger",
    });
    if (!confirmed || selectedThreadRef.current !== threadId || deletingThreads[threadId]) return;
    const retainedWorktree = selectedEnvironment?.kind === "worktree";
    setDeletingThreads((current) => setPendingFlag(current, threadId, true));
    try {
      await api.deleteThread(threadId);
      detailRequest.current++;
      historyRequest.current++;
      diffRequest.current++;
      const cleanupDurable = clearThreadTransientState([threadId], selectedThread.projectId);
      markThreadListRevision(selectedThread.projectId);
      updateThreads((current) => current.filter((thread) => thread.id !== threadId));
      const nextThreadId = threadsRef.current[0]?.id;
      setSelectedThreadId((current) => {
        if (current !== threadId) return current;
        selectedThreadRef.current = nextThreadId;
        return nextThreadId;
      });
      toast(cleanupDurable
        ? retainedWorktree ? "Чат удалён; его worktree доступен в настройках проекта" : "Чат удалён"
        : "Чат удалён, но браузер не подтвердил очистку локальных данных, закреплений и retry-id. Очистите данные сайта.",
      cleanupDurable ? "success" : "error");
    } catch (cause) {
      toast(errorText(cause));
    } finally {
      setDeletingThreads((current) => setPendingFlag(current, threadId, false));
    }
  }

  async function refreshCurrent(): Promise<void> {
    setSidebarRefreshVersion((version) => version + 1);
    const providerRefresh = refreshProviderStatus().then(() => true, () => false);
    const results = [await loadShell(false)];
    // Shell refresh can overlap navigation. Read the authoritative refs only
    // after it settles so an old render cannot invalidate the new project's
    // requests by starting another load for the project we already left.
    const projectId = selectedProjectRef.current;
    const threadId = selectedThreadRef.current;
    if (projectId) results.push(await loadProjectData(projectId));
    if (threadId && selectedThreadRef.current === threadId) {
      results.push(...await Promise.all([loadDetail(threadId), loadDiff(threadId, diffScopeRef.current)]));
    }
    results.push(await providerRefresh);
    if (results.every(Boolean)) toast("Рабочее пространство обновлено", "success");
    else toast("Не удалось обновить часть данных рабочего пространства");
  }

  async function revealCurrentEnvironment(): Promise<void> {
    if (!selectedEnvironment || offline || revealingCurrentPath) return;
    setRevealingCurrentPath(true);
    try {
      await api.revealPath(selectedEnvironment.path);
      toast("Рабочая папка показана в Finder", "success");
    } catch (cause) {
      toast(errorText(cause));
    } finally {
      setRevealingCurrentPath(false);
    }
  }

  async function copyLocalPathFallback(path: string, line: number | undefined, reason: string): Promise<void> {
    const location = line ? `${path}:${line}` : path;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard_unavailable");
      await navigator.clipboard.writeText(location);
      toast(`${reason} Путь${line ? " со строкой" : ""} скопирован в буфер обмена.`, "success");
    } catch {
      toast(`${reason} Не удалось скопировать путь автоматически.`);
    }
  }

  async function revealMessagePath(path: string, line?: number): Promise<void> {
    if (revealingCurrentPath) {
      toast("Дождитесь открытия предыдущего файла");
      return;
    }
    if (!selectedEnvironment) {
      await copyLocalPathFallback(path, line, "Рабочая среда файла не выбрана.");
      return;
    }
    if (offline) {
      await copyLocalPathFallback(path, line, "Локальный API недоступен.");
      return;
    }
    setRevealingCurrentPath(true);
    try {
      await api.revealPath(path, selectedEnvironment.id);
      toast(line ? `Файл показан в Finder · строка ${line}` : "Файл показан в Finder", "success");
    } catch (cause) {
      await copyLocalPathFallback(path, line, `${errorText(cause)}.`);
    } finally {
      setRevealingCurrentPath(false);
    }
  }

  function toggleNavigatorCollapsed(): void {
    setNavigatorCollapsed((current) => {
      const next = !current;
      safeLocalStorage.setItem(SIDEBAR_OPEN_STORAGE_KEY, serializeSidebarOpen(!next));
      return next;
    });
  }

  function resizeNavigator(event: ReactMouseEvent<HTMLDivElement>): void {
    if (event.button !== 0 || navigatorCollapsed) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = navigatorWidth;
    let latestWidth = startWidth;
    document.body.classList.add("is-resizing-nav");

    const onMove = (moveEvent: globalThis.MouseEvent): void => {
      latestWidth = parsePersistedSidebarWidth(String(startWidth + moveEvent.clientX - startX), startWidth);
      setNavigatorWidth(latestWidth);
    };
    const onUp = (): void => {
      document.body.classList.remove("is-resizing-nav");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      safeLocalStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, serializeSidebarWidth(latestWidth));
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp, { once: true });
  }

  function handleNavigatorThreadAction(threadId: string, action: NavigatorThreadAction, projectId?: string): void {
    chooseThread(threadId, projectId);
    if (projectId && projectId !== selectedProjectRef.current) return;
    setPendingNavigatorAction({ threadId, action });
  }

  useEffect(() => {
    if (!pendingNavigatorAction || selectedThreadId !== pendingNavigatorAction.threadId) return;
    if (threadsLoading || detailLoading || (selectedThread && !selectedDetail && !detailError)) return;
    if (!selectedThread) {
      setPendingNavigatorAction(undefined);
      toast("Чат больше не доступен");
      return;
    }

    const { action } = pendingNavigatorAction;
    setPendingNavigatorAction(undefined);
    if (action === "delete") {
      if (deleteDisabledReason) toast(deleteDisabledReason);
      else void deleteCurrentThread();
      return;
    }
    if (threadActionDisabledReason) {
      toast(threadActionDisabledReason);
      return;
    }
    if (action === "rename") setDialog("rename");
    else if (action === "fork") void forkCurrentThread();
    else void toggleArchiveCurrentThread();
  }, [pendingNavigatorAction, selectedThread, selectedThreadId, selectedDetail, threadsLoading, detailLoading, detailError]);

  function invokeFromNavigator(action: () => void): void {
    // Move focus to a stable element before a mobile drawer action mounts a
    // dialog in the same React batch. The dialog can then return focus to the
    // visible navigator trigger instead of a detached/hidden drawer control.
    if (navigatorOpen) document.querySelector<HTMLButtonElement>(".cc-nav-trigger")?.focus();
    setNavigatorOpen(false);
    action();
  }

  return (
    <div
      className={`cc-shell ${navigatorOpen ? "has-nav-open" : ""} ${navigatorCollapsed ? "is-nav-collapsed" : ""} ${inspectorOpen && !chatCreateTarget ? "has-inspector" : ""}`}
      style={{ "--ff-nav-width": `${navigatorWidth}px` } as CSSProperties}
    >
      <WorkspaceNavigator
        isDraft={Boolean(chatCreateTarget)}
        projectSnapshots={sidebarProjects.snapshots}
        onLoadProject={(projectId, more) => {
          if (projectId === selectedProjectRef.current) {
            if (more) void loadMoreThreadsPage();
            else void loadProjectData(projectId);
          } else sidebarProjects.loadProject(projectId, more);
        }}
        project={selectedProject}
        projects={projects}
        threads={threads}
        environments={environments}
        providers={providers}
        projectsPage={projectsPage}
        threadsPage={threadsPage}
        selectedId={chatCreateTarget ? undefined : selectedThreadId}
        unreadThreadIds={unreadThreadIds}
        loading={shellLoading || threadsLoading}
        error={threadsError}
        open={navigatorOpen}
        collapsed={navigatorCollapsed}
        offline={offline}
        restConnection={restConnection}
        streamConnection={streamConnection}
        creatingChat={creatingChat}
        loadingMoreProjects={loadingMoreProjects}
        loadingMoreThreads={loadingMoreThreads}
        quickCreateDisabledReason={quickChatUnavailable}
        contextNotice={teamContextNotice}
        onProject={chooseProject}
        onSelect={chooseThread}
        onClose={() => setNavigatorOpen(false)}
        onToggleCollapsed={toggleNavigatorCollapsed}
        width={navigatorWidth}
        onResizeMouseDown={resizeNavigator}
        onResizeKeyboard={(width) => {
          const next = parsePersistedSidebarWidth(String(width), navigatorWidth);
          setNavigatorWidth(next);
          safeLocalStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, serializeSidebarWidth(next));
        }}
        onCreateChat={(projectId) => invokeFromNavigator(() => openNewChat({ projectId }))}
        onCreateWorktreeChat={() => invokeFromNavigator(() => openWorktreeChatDialog())}
        onCreateChief={() => invokeFromNavigator(() => openThreadDialog())}
        onCreateProject={() => invokeFromNavigator(() => void openProjectFolder())}
        onAppearance={() => invokeFromNavigator(() => setDialog("appearance"))}
        onConnections={() => invokeFromNavigator(() => setDialog("connections"))}
        onPalette={() => invokeFromNavigator(() => setPaletteOpen(true))}
        onSettings={() => invokeFromNavigator(() => setDialog("settings"))}
        onRetry={() => selectedProjectId && void loadProjectData(selectedProjectId)}
        onLoadMoreProjects={() => void loadMoreProjectsPage()}
        onLoadMoreThreads={() => void loadMoreThreadsPage()}
        onThreadAction={handleNavigatorThreadAction}
      />

      <main className="cc-workspace">
        {restConnection !== "online" || streamConnection !== "online"
          ? <ConnectionBanner rest={restConnection} stream={streamConnection} />
          : null}
        <WorkspaceHeader
          isDraft={Boolean(chatCreateTarget)}
          project={chatCreateTarget ? undefined : selectedProject}
          thread={chatCreateTarget ? undefined : selectedThread}
          environment={chatCreateTarget ? undefined : selectedEnvironment}
          projectless={selectedThread?.projectId === PROJECTLESS_PROJECT_ID}
          inspectorOpen={inspectorOpen}
          revealing={revealingCurrentPath}
          updating={changingModel}
          forking={forking}
          deleting={deleting}
          offline={offline}
          actionDisabledReason={threadActionDisabledReason}
          deleteDisabledReason={deleteDisabledReason}
          onOpenNavigator={() => setNavigatorOpen(true)}
          onToggleInspector={() => setInspectorOpen((open) => !open)}
          onReveal={() => void revealCurrentEnvironment()}
          onDelegate={() => selectedThread && openThreadDialog(selectedThread)}
          onRename={() => setDialog("rename")}
          onFork={() => void forkCurrentThread()}
          onArchive={() => void toggleArchiveCurrentThread()}
          onDelete={() => void deleteCurrentThread()}
          onPalette={() => setPaletteOpen(true)}
        />

        {chatCreateTarget?.recoveryRaw ? <DraftChatStorageRecovery
          raw={chatCreateTarget.recoveryRaw}
          onError={toast}
          onReset={() => {
            const target = chatCreateTarget.recoveryTarget;
            resetDraftChatStorage(safeSessionStorage);
            chatCreateTargetRef.current = undefined;
            setChatCreateTarget(undefined);
            openNewChat(target);
          }}
        /> : chatCreateTarget?.draftId ? <DraftChat
          key={chatCreateTarget.draftId}
          projects={projects}
          providers={providers}
          environments={environments}
          draftId={chatCreateTarget.draftId}
          recoveryDrafts={listDraftChatStates(safeSessionStorage, chatCreateTarget.draftId)}
          offline={offline}
          onError={toast}
          onCreate={createChat}
          onAddProject={registerProjectPath}
          onOpenDraft={openSavedDraft}
        /> : <Transcript
          shellLoading={shellLoading}
          project={selectedProject}
          thread={selectedThread}
          detail={transcriptDetail}
          historyWindow={selectedHistoryWindow ? { sequence: selectedHistoryWindow.sequence } : undefined}
          focusedMessage={transcriptFocus?.threadId === selectedThread?.id ? transcriptFocus : undefined}
          loading={!selectedHistoryWindow && (detailLoading || Boolean(selectedThread && !selectedDetail && !detailError))}
          error={selectedHistoryWindow ? undefined : detailError ?? (!selectedProject && shellError ? shellError : undefined)}
          offline={offline}
          createThreadDisabledReason={quickChatUnavailable}
          onCreateProject={() => void openProjectFolder()}
          onCreateThread={() => openNewChat()}
          onRetry={() => selectedThreadId ? void loadDetail(selectedThreadId) : void loadShell(false)}
          onLoadOlder={(before) => selectedThread ? loadOlderMessages(selectedThread.id, before) : Promise.resolve(false)}
          onReturnToLatest={returnToLatestTranscript}
          onError={toast}
          onOpenLocalPath={(path, line) => void revealMessagePath(path, line)}
          editingMessageIds={editingMessageIds}
          onEditAndResend={(messageId, sequence, text) => editAndResendMessage(messageId, sequence, text)}
          onPrompt={(value) => {
            if (submittedComposerIntent) {
              toast("Черновик зафиксирован до подтверждения отправки. Сначала завершите безопасный повтор.");
              return;
            }
            const nextDraft = appendComposerSuggestion(draft, value);
            if (nextDraft === undefined) {
              toast("Для примера не хватает места в сообщении. Ваш черновик оставлен без изменений.");
              return;
            }
            updateCurrentDraft(nextDraft);
            window.requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".cc-composer textarea")?.focus());
          }}
        />}

        {!chatCreateTarget && selectedThread ? (
          <div className="cc-action-dock">
            <RunStatusLine
              thread={selectedThread}
              threads={threads}
              complete={threadMode(selectedThread) === "chat" || selectedTeamContext?.complete === true}
              offline={offline}
              onOpen={chooseThread}
            />
            <AgentActivityTray
              selected={selectedThread}
              allThreads={threads}
              contextNotice={teamContextNotice}
              contextComplete={selectedTeamContext?.complete === true}
              refreshingContext={teamContextLoading}
              onRefreshContext={() => void loadTeamContext(selectedThread.id, selectedThread.projectId)}
              providers={providers}
              stoppingIds={new Set(Object.entries(stoppingThreads).filter(([, value]) => value).map(([threadId]) => threadId))}
              offline={offline}
              onOpen={chooseThread}
              onCompose={openAgentComposer}
              onReply={replyToAgent}
              onPrepareSummary={prepareTeamSummary}
              replyFocusRequest={replyFocusRequest}
              onStop={(threadId) => void cancelThread(threadId)}
            />
            <PermissionDock
              requests={permissionQueue(selectedDetail)}
              resolving={resolvingPermission}
              offline={offline}
              blocked={stopping || deleting}
              onAnswer={(request, decision) => void answerPermission(request, decision)}
            />
            <ComposerDock
              key={selectedThread.id}
              draft={draft}
              attachments={attachments[selectedThread.id] ?? []}
              queue={selectedDetail?.queue ?? latestQueueSnapshot.current.get(selectedThread.id) ?? []}
              queueSnapshot={selectedDetail?.queueSnapshot}
              detailReady={Boolean(selectedDetail) && !detailLoading && !detailError}
              thread={selectedThread}
              provider={selectedProvider}
              providers={providers}
              project={selectedProject}
              environment={selectedEnvironment}
              projectless={selectedThread.projectId === PROJECTLESS_PROJECT_ID}
              sending={sending}
              queueing={queueing}
              stopping={stopping}
              changingModel={changingModel}
              forking={forking}
              pickingFiles={Boolean(pickingFilesThreads[selectedThread.id])}
              deleting={deleting}
              environmentBusyThread={environmentBusyThread}
              submittedIntent={submittedComposerIntent}
              externalDispatchBlockedReason={pendingChildReplyReason}
              onOpenPendingReply={() => setReplyFocusRequest((current) => ({ threadId: selectedThread.id, sequence: (current?.sequence ?? 0) + 1 }))}
              worktreeDisabledReason={worktreeChatDisabledReason}
              mutatingQueuedTurns={mutatingQueuedTurns}
              offline={offline}
              onDraft={updateCurrentDraft}
              onSend={(delivery) => void sendMessage(delivery)}
              onQueue={() => void queueMessage()}
              onPickFiles={() => void pickAttachments()}
              onRemoveFile={removeAttachment}
              onStop={() => void cancelRun()}
              onModelChange={(providerId, model) => void changeModel(providerId, model)}
              onReasoningEffortChange={(effort) => void changeReasoningEffort(effort)}
              onPermissionModeChange={(mode) => void changePermissionMode(mode)}
              onAcquireQueuedTurnEditLease={(threadId, itemId, expectedVersion, leaseId) => acquireQueuedFollowupEditLease(threadId, itemId, expectedVersion, leaseId)}
              onReleaseQueuedTurnEditLease={(threadId, itemId, leaseId) => releaseQueuedFollowupEditLease(threadId, itemId, leaseId)}
              onUpdateQueuedTurn={(item, text, files, editorLease) => updateQueuedFollowup(item, text, files, editorLease)}
              onDeleteQueuedTurn={(item) => deleteQueuedFollowup(item)}
              onOpenBusyThread={(threadId) => chooseThread(threadId)}
              onCreateWorktree={() => openWorktreeChatDialog(selectedThread.projectId)}
              onRestore={() => void toggleArchiveCurrentThread()}
            />
          </div>
        ) : null}
      </main>

      {inspectorOpen && !chatCreateTarget ? (
        <Inspector
          tab={inspectorTab}
          onTab={setInspectorTab}
          project={selectedProject}
          thread={selectedThread}
          environment={selectedEnvironment}
          provider={selectedProvider}
          detail={selectedDetail}
          detailLoading={detailLoading || Boolean(selectedThread && !selectedDetail && !detailError)}
          detailError={detailError}
          diffScope={diffScope}
          diffAvailability={diffThreadId === selectedThread?.id && diffLoadedScope === diffScope ? diffAvailability : undefined}
          diffBaseRevision={diffThreadId === selectedThread?.id && diffLoadedScope === diffScope ? diffBaseRevision : undefined}
          rawDiff={diffThreadId === selectedThread?.id && diffLoadedScope === diffScope ? rawDiff : ""}
          diffRoot={diffThreadId === selectedThread?.id && diffLoadedScope === diffScope ? diffRoot : ""}
          diffTruncated={diffThreadId === selectedThread?.id && diffLoadedScope === diffScope && diffTruncated}
          loading={diffLoading || Boolean(selectedThread && (diffThreadId !== selectedThread.id || diffLoadedScope !== diffScope) && !diffError)}
          error={diffError}
          reviewState={selectedReview?.state ?? EMPTY_REVIEW_STATE}
          reviewStorageFailed={Boolean(selectedReview && (!selectedReview.durable || selectedReview.corrupted))}
          deleting={deleting}
          hasChildren={selectedHasChildren}
          deleteDisabledReason={deleteDisabledReason}
          onClose={() => setInspectorOpen(false)}
          onRefresh={() => selectedThreadId && void loadDiff(selectedThreadId, diffScope)}
          onDiffScope={setDiffScope}
          onReviewState={(updater) => {
            if (!selectedThread || selectedThreadRef.current !== selectedThread.id) return false;
            return updateReviewState(selectedThread.id, selectedThread.projectId, updater);
          }}
          onReviewPrompt={(value) => {
            if (!selectedThreadId) return false;
            if (submittedComposerIntent) {
              toast("Сначала завершите или повторите уже зафиксированную отправку.");
              return false;
            }
            const current = draftsRef.current[selectedThreadId]?.trim() ?? "";
            const next = current.includes(value) ? current : current ? `${current}\n\n${value}` : value;
            if (!withinLimit(next, API_LIMITS.messageChars)) {
              toast(`Сообщение с замечаниями превысит лимит ${API_LIMITS.messageChars} символов.`);
              return false;
            }
            if (!selectedThread || !persistStoredComposerDraft(safeLocalStorage, selectedThreadId, {
              text: next,
              files: attachmentsRef.current[selectedThreadId] ?? [],
            }, selectedThread.projectId)) {
              toast("Не удалось сохранить черновик. Замечания сохранены в панели ревью; повторите перенос после освобождения хранилища.");
              return false;
            }
            updateCurrentDraft(next);
            window.requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".cc-composer textarea")?.focus());
            return true;
          }}
          onPreviewFile={selectedThread?.projectId !== PROJECTLESS_PROJECT_ID && selectedEnvironment && !offline
            ? (path) => api.previewEnvironmentFile(selectedEnvironment.id, path)
            : undefined}
          previewFileDisabledReason={selectedThread?.projectId === PROJECTLESS_PROJECT_ID ? "В чате без папки нет локальных файлов." : offline ? "Нет связи с локальным сервисом FF." : undefined}
          onRevealFile={(path) => void revealMessagePath(path)}
          revealFileDisabledReason={selectedThread?.projectId === PROJECTLESS_PROJECT_ID
            ? "В чате без папки нет локальных файлов."
            : offline
            ? "Локальный API недоступен."
            : !selectedEnvironment
              ? "Рабочая среда файла не выбрана."
              : undefined}
          onRefreshDetail={() => selectedThreadId && void loadDetail(selectedThreadId)}
          onDelete={() => void deleteCurrentThread()}
          onError={toast}
        />
      ) : null}

      {navigatorOpen ? <button className="cc-mobile-scrim" type="button" aria-label="Закрыть список чатов" onClick={() => setNavigatorOpen(false)} /> : null}

      {paletteOpen ? (
        <CommandPalette
          projects={projects}
          threads={Object.values(sidebarProjects.snapshots).flatMap((snapshot) => snapshot.threads)}
          projectsIncomplete={projectsPage?.hasMore === true}
          selectedProject={selectedProject}
          selectedThread={chatCreateTarget ? undefined : selectedThread}
          offline={offline}
          createChatDisabledReason={quickChatUnavailable}
          onClose={() => setPaletteOpen(false)}
          onProject={chooseProject}
          onSearchThread={(thread, history) => {
            if (history?.source === "message") focusHistoryMatch(thread, history.messageSequence);
            else chooseThread(thread.id, thread.projectId);
            if (thread.projectId === selectedProjectRef.current) {
              updateThreads((current) => upsertAuthoritativeThread(current, thread));
            }
          }}
          attentionAvailable={Boolean(nextAttentionThreadId(threads, selectedThreadId, { unreadThreadIds }))}
          onNextAttention={chooseNextAttentionThread}
          onCreateProject={() => void openProjectFolder()}
          onCreateChat={() => openNewChat()}
          onCreateWorktreeChat={() => openWorktreeChatDialog()}
          onCreateChief={() => openThreadDialog()}
          onFork={() => void forkCurrentThread()}
          forkDisabledReason={threadActionDisabledReason}
          onAppearance={() => setDialog("appearance")}
          onSettings={() => setDialog("settings")}
          onInspector={() => setInspectorOpen((open) => !open)}
          onRefresh={() => void refreshCurrent()}
        />
      ) : null}

      {dialog === "project" ? (
        <NewProjectDialog
          key="new-project"
          offline={offline}
          onClose={closeDialog}
          onCreated={(project) => {
            projectRequest.current++;
            detailRequest.current++;
            diffRequest.current++;
            markProjectRevision(project.id);
            updateProjects((current) => upsertProject(current, project));
            replaceThreads([]);
            replaceThreadsPage(undefined);
            setEnvironments([]);
            setDetail(undefined);
            setRawDiff("");
            setDiffRoot("");
            setDiffThreadId(undefined);
            selectedProjectRef.current = project.id;
            selectedThreadRef.current = undefined;
            setThreadsLoading(true);
            setSelectedThreadId(undefined);
            setSelectedProjectId(project.id);
            closeDialog();
            toast("Проект добавлен", "success");
          }}
          onError={toast}
        />
      ) : null}

      {dialog === "thread" && selectedProject && (!threadParentId || dialogParentThread) ? (
        <NewThreadDialog
          key={`thread:${selectedProject.id}:${threadParentId ?? "root"}`}
          project={selectedProject}
          parentThread={dialogParentThread}
          providers={providers}
          environments={environments}
          threads={threads}
          createThreadIntents={createThreadIntents}
          offline={offline}
          onClose={closeDialog}
          onCreated={({ thread, environment }) => {
            markLocalThreadMutation(thread.id);
            markThreadListRevision(thread.projectId);
            updateThreads((current) => upsertAuthoritativeThread(current, thread));
            setEnvironments((current) => upsertEnvironment(current, environment));
            detailRequest.current++;
            diffRequest.current++;
            setDetail(undefined);
            setRawDiff("");
            setDiffRoot("");
            setDiffThreadId(undefined);
            setDetailError(undefined);
            setDiffError(undefined);
            selectedThreadRef.current = thread.id;
            setSelectedThreadId(thread.id);
            closeDialog();
            toast(thread.parentId
              ? thread.status === "running" ? "Дочерний агент запущен" : "Дочерний агент создан"
              : "Команда агентов создана", "success");
          }}
          onError={toast}
        />
      ) : null}

      {dialog === "settings" && selectedProject ? (
        <ProjectSettingsDialog
          key={`settings:${selectedProject.id}`}
          project={selectedProject}
          providers={providers}
          environments={environments}
          threads={threads}
          offline={offline}
          onClose={closeDialog}
          onSaved={(project) => {
            markProjectRevision(project.id);
            updateProjects((current) => upsertProject(current, project));
            closeDialog();
            toast("Настройки проекта сохранены", "success");
          }}
          onEnvironmentDeleted={(environmentId) => {
            setEnvironments((current) => current.filter((environment) => environment.id !== environmentId));
            toast("Worktree удалён", "success");
          }}
          onCreateChat={(environmentId) => openNewChat({
            projectId: selectedProject.id,
            environmentValue: environmentId,
          })}
          onDeleted={(projectId) => {
            const cleanupDurable = clearProjectTransientState(projectId, threadsRef.current);
            projectRequest.current++;
            detailRequest.current++;
            diffRequest.current++;
            markProjectRevision(projectId);
            updateProjects((current) => current.filter((project) => project.id !== projectId));
            const nextProject = projectsRef.current.find((project) => project.id !== projectId);
            replaceThreads([]);
            replaceThreadsPage(undefined);
            setEnvironments([]);
            setDetail(undefined);
            setRawDiff("");
            setDiffRoot("");
            setDiffThreadId(undefined);
            selectedProjectRef.current = nextProject?.id;
            selectedThreadRef.current = undefined;
            setThreadsLoading(Boolean(nextProject));
            setSelectedProjectId(nextProject?.id);
            setSelectedThreadId(undefined);
            closeDialog();
            toast(cleanupDurable
              ? "Проект удалён"
              : "Проект удалён, но браузер не подтвердил очистку локальных данных, закреплений и retry-id. Очистите данные сайта.",
            cleanupDurable ? "success" : "error");
          }}
          onError={toast}
        />
      ) : null}

      {dialog === "connections" ? <ProviderConnectionsDialog offline={offline} onClose={closeDialog} onRefreshProviders={refreshProviderStatus} /> : null}

      {dialog === "rename" && selectedThread ? (
        <RenameThreadDialog
          key={`rename:${selectedThread.id}`}
          thread={selectedThread}
          offline={offline}
          updating={changingModel}
          onClose={closeDialog}
          onRename={async (title) => {
            const renamed = await renameCurrentThread(title);
            if (renamed) closeDialog();
            return renamed;
          }}
        />
      ) : null}

      <AppearanceDialog open={dialog === "appearance"} onClose={closeDialog} />

      {confirmationDialog}

      {notice ? <div className={`cc-toast is-${notice.kind}`} role={notice.kind === "error" ? "alert" : "status"}>{notice.kind === "error" ? <AlertTriangle size={15} /> : <Check size={15} />}<span>{notice.message}</span><button type="button" onClick={dismissNotice} aria-label="Закрыть уведомление"><X size={14} /></button></div> : null}
      <span className="cc-sr-only" aria-live="polite">{status ? `Агентов в работе: ${status.counts.running}` : ""}</span>
    </div>
  );
}

function ConnectionBanner({ rest, stream }: { rest: ConnectionState; stream: ConnectionState }): ReactNode {
  const apiUnavailable = rest !== "online";
  const connecting = apiUnavailable ? rest === "connecting" : stream === "connecting";
  return (
    <div className={`cc-connection-banner is-${apiUnavailable ? rest : stream} ${apiUnavailable ? "is-api" : "is-stream"}`} role="status">
      {connecting ? <LoaderCircle className="cc-spin" size={14} /> : <WifiOff size={14} />}
      {apiUnavailable
        ? rest === "connecting"
          ? "Подключаемся к API ядра ff…"
          : "API ядра недоступен. Показываем сохранённые данные; действия возобновятся после подключения."
        : stream === "connecting"
          ? "API доступен. Подключаем live-обновления…"
          : "API доступен, но live-обновления прерваны. Действия работают; состояние синхронизируется через API."}
    </div>
  );
}

export function WorkspaceHeader({ isDraft = false, project, thread, environment, projectless = false, inspectorOpen, revealing, updating, forking, deleting, offline, actionDisabledReason, deleteDisabledReason, onOpenNavigator, onToggleInspector, onReveal, onDelegate, onRename, onFork, onArchive, onDelete, onPalette }: {
  isDraft?: boolean;
  project?: Project;
  thread?: Thread;
  environment?: Environment;
  projectless?: boolean;
  inspectorOpen: boolean;
  revealing: boolean;
  updating: boolean;
  forking: boolean;
  deleting: boolean;
  offline: boolean;
  actionDisabledReason?: string;
  deleteDisabledReason?: string;
  onOpenNavigator: () => void;
  onToggleInspector: () => void;
  onReveal: () => void;
  onDelegate: () => void;
  onRename: () => void;
  onFork: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onPalette: () => void;
}): ReactNode {
  const mode = thread ? threadMode(thread) : undefined;
  return (
    <header className="cc-workspace-header">
      <button type="button" className="cc-icon-button cc-nav-trigger" onClick={onOpenNavigator} aria-label="Открыть список чатов"><Menu size={18} /></button>
      <div className="cc-workspace-heading">
        <div className="cc-breadcrumb"><span>{project?.name ?? "ff"}</span>{environment?.branch ? <><ChevronRight size={12} /><span><GitBranch size={12} />{environment.branch}</span></> : null}</div>
        <div className="cc-title-line">
          <h1 title={thread ? threadTitle(thread) : undefined}>{isDraft ? "Новый чат" : thread ? threadTitle(thread) : project ? "Выберите чат" : "Рабочее пространство агентов"}</h1>
          {thread && mode !== "chat" ? <span className={`cc-role-pill is-${mode}`}>{mode === "child" ? <GitFork size={12} /> : <UsersRound size={13} />}{mode === "child" ? "Дочерний агент" : "Команда"}</span> : null}
          {thread && thread.status !== "idle" ? <span className={`cc-status-pill is-${thread.status}`}><StatusMark status={thread.status} />{statusLabel(thread)}</span> : null}
        </div>
      </div>
      <div className="cc-workspace-actions">
        {environment && !projectless ? <button type="button" className="cc-header-open" onClick={onReveal} disabled={offline || revealing} title="Показать рабочую папку в Finder">{revealing ? <LoaderCircle className="cc-spin" size={14} /> : <FolderOpen size={14} />}<span>Открыть</span></button> : null}
        {thread && mode === "chief" ? <button type="button" className="cc-header-delegate" onClick={onDelegate} disabled={offline || deleting || forking || thread.status === "archived"} title={offline ? "Сначала восстановите подключение" : deleting ? "Дождитесь удаления чата" : forking ? "Дождитесь создания ветки чата" : thread.status === "archived" ? "Сначала восстановите команду из архива" : "Поручить отдельную задачу дочернему агенту"}><GitFork size={14} /><span>Делегировать</span></button> : null}
        {thread ? <ThreadActionsMenu thread={thread} projectless={projectless} revealing={revealing} updating={updating} forking={forking} deleting={deleting} revealDisabledReason={!environment ? "Рабочая папка недоступна" : offline ? "Восстановите подключение" : undefined} actionDisabledReason={actionDisabledReason} deleteDisabledReason={deleteDisabledReason} onReveal={onReveal} onRename={onRename} onFork={onFork} onArchive={onArchive} onDelete={onDelete} /> : null}
        <button type="button" className="cc-icon-button cc-header-palette" onClick={onPalette} aria-label="Открыть палитру команд" title="Команды (⌘K)"><Command size={16} /></button>
        {!isDraft ? <button type="button" className={`cc-icon-button cc-inspector-trigger ${inspectorOpen ? "is-active" : ""}`} aria-pressed={inspectorOpen} onClick={onToggleInspector} aria-label="Показать или скрыть инспектор"><PanelRight size={17} /></button> : null}
      </div>
    </header>
  );
}

function ThreadActionsMenu({ thread, projectless = false, revealing, updating, forking, deleting, revealDisabledReason, actionDisabledReason, deleteDisabledReason, onReveal, onRename, onFork, onArchive, onDelete }: {
  thread: Thread;
  projectless?: boolean;
  revealing: boolean;
  updating: boolean;
  forking: boolean;
  deleting: boolean;
  revealDisabledReason?: string;
  actionDisabledReason?: string;
  deleteDisabledReason?: string;
  onReveal: () => void;
  onRename: () => void;
  onFork: () => void;
  onArchive: () => void;
  onDelete: () => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const overlayTokenRef = useRef(Symbol("thread-actions"));

  useEffect(() => {
    if (!open) return;
    const token = overlayTokenRef.current;
    const unregisterOverlay = registerOverlay(token);
    const onPointerDown = (event: PointerEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || !isTopmostOverlay(token)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
      if (!items.length) return;
      event.preventDefault();
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "ArrowDown"
        ? items[(index + 1 + items.length) % items.length]
        : items[(index - 1 + items.length) % items.length];
      next?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus());
    return () => {
      unregisterOverlay();
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function choose(action: () => void): void {
    triggerRef.current?.focus();
    setOpen(false);
    action();
  }

  return (
    <div className="cc-thread-actions" ref={rootRef} onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
    }}>
      <button
        ref={triggerRef}
        type="button"
        className={`cc-icon-button ${open ? "is-active" : ""}`}
        aria-label={`Действия с чатом «${threadTitle(thread)}»`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        title="Действия с чатом"
      >
        {updating || forking || deleting ? <LoaderCircle className="cc-spin" size={16} /> : <Ellipsis size={18} />}
      </button>
      {open ? (
        <div className="cc-thread-actions-menu" ref={menuRef} role="menu" aria-label="Действия с текущим чатом">
          {!projectless ? <button type="button" role="menuitem" onClick={() => choose(onReveal)} disabled={Boolean(revealDisabledReason)} title={revealDisabledReason}>{revealing ? <LoaderCircle className="cc-spin" size={15} /> : <FolderOpen size={15} />}<span><strong>Показать рабочую папку</strong><small>{revealDisabledReason ?? "Открыть текущую среду в Finder"}</small></span></button> : null}
          <button type="button" role="menuitem" onClick={() => choose(onRename)} disabled={Boolean(actionDisabledReason)} title={actionDisabledReason}><Pencil size={15} /><span><strong>Переименовать</strong><small>{actionDisabledReason ?? "Изменить название чата"}</small></span></button>
          {!projectless ? <button type="button" role="menuitem" onClick={() => choose(onFork)} disabled={Boolean(actionDisabledReason)} title={actionDisabledReason}><GitFork size={15} /><span><strong>Создать ветку</strong><small>{actionDisabledReason ?? "Продолжить с этой точки в новом чате"}</small></span></button> : null}
          <button type="button" role="menuitem" onClick={() => choose(onArchive)} disabled={Boolean(actionDisabledReason)} title={actionDisabledReason}>{thread.status === "archived" ? <ArchiveRestore size={15} /> : <Archive size={15} />}<span><strong>{thread.status === "archived" ? "Восстановить" : "В архив"}</strong><small>{actionDisabledReason ?? archiveMenuDescription(thread)}</small></span></button>
          <div role="separator" />
          <button type="button" role="menuitem" className="is-danger" onClick={() => choose(onDelete)} disabled={Boolean(deleteDisabledReason)} title={deleteDisabledReason}><Trash2 size={15} /><span><strong>Удалить</strong><small>{deleteDisabledReason ?? "История будет удалена навсегда"}</small></span></button>
        </div>
      ) : null}
    </div>
  );
}

function Transcript({ shellLoading, project, thread, detail, historyWindow, focusedMessage, loading, error, offline, createThreadDisabledReason, onCreateProject, onCreateThread, onRetry, onLoadOlder, onReturnToLatest, onError, onOpenLocalPath, editingMessageIds, onEditAndResend, onPrompt }: {
  shellLoading: boolean;
  project?: Project;
  thread?: Thread;
  detail?: ThreadDetail;
  historyWindow?: { sequence: number };
  focusedMessage?: { threadId: string; messageId: string; token: number };
  loading: boolean;
  error?: string;
  offline: boolean;
  createThreadDisabledReason?: string;
  onCreateProject: () => void;
  onCreateThread: () => void;
  onRetry: () => void;
  onLoadOlder: (before: number) => Promise<boolean>;
  onReturnToLatest: () => void;
  onError: (message: string, kind?: Notice["kind"]) => void;
  onOpenLocalPath: (path: string, line?: number) => void;
  editingMessageIds: Record<string, boolean>;
  onEditAndResend: (messageId: string, sequence: number | undefined, text: string) => Promise<boolean>;
  onPrompt: (value: string) => void;
}): ReactNode {
  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const activeThreadRef = useRef(thread?.id);
  activeThreadRef.current = thread?.id;
  const messageTotalRef = useRef({ threadId: thread?.id, count: detail?.messages.length ?? 0 });
  const [followingTail, setFollowingTail] = useState(true);
  const [visibleMessageCount, setVisibleMessageCount] = useState(INITIAL_TRANSCRIPT_WINDOW);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [editingMessage, setEditingMessage] = useState<{ id: string; text: string; expectedSequence: number }>();
  const focusedMessageTokenRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    messageTotalRef.current = { threadId: thread?.id, count: detail?.messages.length ?? 0 };
    setFollowingTail(true);
    setVisibleMessageCount(INITIAL_TRANSCRIPT_WINDOW);
    setLoadingOlder(false);
    window.requestAnimationFrame(() => bottomRef.current?.scrollIntoView({ block: "end" }));
  }, [thread?.id]);
  useEffect(() => {
    if (editingMessage && !detail?.messages.some((message) => message.id === editingMessage.id)) setEditingMessage(undefined);
  }, [detail?.messages, editingMessage]);

  function editableMessageText(blocks: ThreadDetail["messages"][number]["blocks"]): string | undefined {
    const textBlocks = blocks.filter((block): block is TextBlock => block.type === "text");
    if (!textBlocks.length || textBlocks.length !== blocks.length) return undefined;
    return textBlocks.map((block) => block.text).join("\n");
  }

  function editBlockedReason(): string | undefined {
    if (historyWindow) return "Вернитесь к последним сообщениям, чтобы изменить и повторно отправить задачу.";
    if (offline) return "Сначала восстановите подключение.";
    if (thread?.status === "archived") return "Сначала восстановите чат из архива.";
    if (thread?.status === "running" || thread?.status === "waiting_permission") return "Дождитесь завершения или остановите текущий ответ.";
    if (detail?.queue.some((item) => item.status === "pending")) return "Сначала завершите или удалите сообщения в очереди.";
    if (thread?.status !== "idle" && thread?.status !== "error") return "Редактирование доступно после завершения ответа.";
    return undefined;
  }

  async function submitEditedMessage(messageId: string): Promise<void> {
    if (!editingMessage || editingMessage.id !== messageId) return;
    const accepted = await onEditAndResend(messageId, editingMessage.expectedSequence, editingMessage.text);
    if (accepted) setEditingMessage(undefined);
  }
  useEffect(() => {
    const nextCount = detail?.messages.length ?? 0;
    const previous = messageTotalRef.current;
    if (previous.threadId === thread?.id && !followingTail && nextCount > previous.count) {
      // Keep the oldest visible message anchored while durable messages arrive
      // below the reader. Jumping back to latest collapses the window again.
      setVisibleMessageCount((count) => count + nextCount - previous.count);
    }
    messageTotalRef.current = { threadId: thread?.id, count: nextCount };
  }, [detail?.messages.length, followingTail, thread?.id]);
  useEffect(() => {
    if (followingTail) bottomRef.current?.scrollIntoView({ block: "end" });
  }, [detail?.messages.length, detail?.liveBlocks, followingTail]);
  useEffect(() => {
    if (!focusedMessage || focusedMessage.threadId !== thread?.id || focusedMessageTokenRef.current === focusedMessage.token) return;
    const messageIndex = detail?.messages.findIndex((message) => message.id === focusedMessage.messageId) ?? -1;
    if (messageIndex < 0 || !detail) return;
    const requiredCount = detail.messages.length - messageIndex;
    if (visibleMessageCount < requiredCount) {
      setFollowingTail(false);
      setVisibleMessageCount(requiredCount);
      return;
    }
    const element = document.getElementById(`ff-message-${focusedMessage.messageId}`);
    if (!element) return;
    focusedMessageTokenRef.current = focusedMessage.token;
    element.scrollIntoView({ block: "center", behavior: "smooth" });
    element.focus({ preventScroll: true });
  }, [detail, focusedMessage, thread?.id, visibleMessageCount]);

  function trackScroll(): void {
    const element = scrollRef.current;
    if (!element) return;
    setFollowingTail(element.scrollHeight - element.scrollTop - element.clientHeight < 96);
  }

  function jumpToLatest(): void {
    setFollowingTail(true);
    setVisibleMessageCount(INITIAL_TRANSCRIPT_WINDOW);
    bottomRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
  }

  async function showOlderMessages(hiddenCount: number, nextBeforeSequence?: number): Promise<void> {
    if (loadingOlder) return;
    const requestThreadId = thread?.id;
    const element = scrollRef.current;
    const previousHeight = element?.scrollHeight ?? 0;
    setFollowingTail(false);
    if (hiddenCount > 0) {
      setVisibleMessageCount((count) => count + TRANSCRIPT_WINDOW_STEP);
    } else if (nextBeforeSequence !== undefined) {
      setLoadingOlder(true);
      try {
        await onLoadOlder(nextBeforeSequence);
      } finally {
        if (activeThreadRef.current === requestThreadId) setLoadingOlder(false);
      }
    }
    if (activeThreadRef.current !== requestThreadId) return;
    window.requestAnimationFrame(() => {
      if (!element || activeThreadRef.current !== requestThreadId) return;
      element.scrollTop += element.scrollHeight - previousHeight;
    });
  }

  if (shellLoading) return <div className="cc-transcript cc-transcript-loading" ref={scrollRef}><LoadingRows count={6} /></div>;
  if (error && !detail) return <div className="cc-transcript" ref={scrollRef}><InlineError message={error} retry={onRetry} /></div>;
  if (!project) {
    return <div className="cc-transcript" ref={scrollRef}><EmptyState icon={<FolderGit2 size={25} />} title="Подключите первый проект" body="Выберите локальный репозиторий и запустите GLM Coding Plan или Grok Build на его реальных файлах." action={<button type="button" className="cc-primary-button" onClick={onCreateProject} disabled={offline}><Plus size={15} />Добавить проект</button>} /></div>;
  }
  if (!thread) {
    return <div className="cc-transcript" ref={scrollRef}><EmptyState icon={<MessagesSquare size={26} />} title="Что хотите сделать?" body="Обычный чат подходит для повседневной работы с кодом. Для параллельных задач создайте команду агентов." action={<button type="button" className="cc-primary-button" onClick={onCreateThread} disabled={Boolean(createThreadDisabledReason)} title={createThreadDisabledReason}><MessageSquarePlus size={16} />Новый чат</button>} /></div>;
  }
  if (loading && !detail) return <div className="cc-transcript cc-transcript-loading" ref={scrollRef}><LoadingRows count={6} /></div>;
  if (!detail) return <div className="cc-transcript" ref={scrollRef}><InlineError message="Данные чата недоступны." retry={onRetry} /></div>;

  // A focused history page is a durable snapshot around one match. Current
  // streaming state remains in the latest detail behind this window.
  const hasContent = detail.messages.length > 0 || (!historyWindow && (detail.liveBlocks?.length ?? 0) > 0);
  const visible = visibleTranscriptMessages(detail.messages, visibleMessageCount);
  const nextBeforeSequence = !historyWindow && detail.messagePage?.hasMore ? detail.messagePage.nextBeforeSequence : undefined;
  return (
    <div className="cc-transcript" ref={scrollRef} onScroll={trackScroll}>
      <div className={`cc-transcript-inner ${!hasContent && !error ? "is-empty" : ""}`}>
        {error ? <InlineError title="Показаны сохранённые сообщения; обновить чат не удалось" message={error} retry={onRetry} /> : null}
        {historyWindow ? <section className="cc-history-window" aria-live="polite"><span>Показан фрагмент истории около найденного сообщения.</span><button type="button" onClick={onReturnToLatest}>Вернуться к последним</button></section> : null}
        {visible.hiddenCount > 0 || nextBeforeSequence !== undefined ? <button type="button" className="cc-load-older" onClick={() => void showOlderMessages(visible.hiddenCount, nextBeforeSequence)} disabled={loadingOlder}>{loadingOlder ? <LoaderCircle className="cc-spin" size={13} /> : null}{visible.hiddenCount > 0 ? `Показать предыдущие ${Math.min(TRANSCRIPT_WINDOW_STEP, visible.hiddenCount)} из ${visible.hiddenCount}` : "Загрузить предыдущие сообщения"}</button> : null}
        {!hasContent && !error ? <ConversationWelcome projectName={project.name} mode={threadMode(thread)} archived={thread.status === "archived"} providerId={thread.providerId} onPrompt={onPrompt} /> : null}
        {visible.messages.map((message) => {
          const messageText = message.role === "user" ? editableMessageText(message.blocks) : undefined;
          const isEditing = editingMessage?.id === message.id;
          const blockedReason = editBlockedReason();
          const transcriptTailSequence = detail.messages.at(-1)?.sequence;
          const canEdit = message.role === "user" && messageText !== undefined && transcriptTailSequence !== undefined;
          return (
          <article id={`ff-message-${message.id}`} tabIndex={focusedMessage?.messageId === message.id ? -1 : undefined} className={`cc-message is-${message.role}${focusedMessage?.messageId === message.id ? " is-history-focus" : ""}${isEditing ? " is-editing" : ""}`} aria-label={`Сообщение от ${message.role === "user" ? "вас" : message.role === "assistant" ? "агента" : "системы"}. ${absoluteTime(message.createdAt)}`} key={message.id}>
            <div className="cc-message-avatar">{message.role === "user" ? <UserRound size={15} /> : message.role === "assistant" ? <BrandMark /> : <ShieldCheck size={15} />}</div>
            <div className="cc-message-body">
              <header className="cc-message-meta"><span className="cc-sr-only">{message.role === "user" ? "Вы" : message.role === "assistant" ? "Агент" : "Система"}</span><time title={absoluteTime(message.createdAt)}>{relativeTime(message.createdAt)}</time>{canEdit && !isEditing ? <button type="button" className="cc-message-edit" onClick={() => setEditingMessage({ id: message.id, text: messageText!, expectedSequence: transcriptTailSequence! })} disabled={Boolean(blockedReason) || Boolean(editingMessageIds[message.id])} title={blockedReason ?? "Изменить задачу и запустить новый ответ"} aria-label="Изменить и повторно отправить сообщение"><Pencil size={14} /></button> : null}</header>
              {isEditing ? <div className="cc-message-editor"><textarea value={editingMessage.text} onChange={(event) => setEditingMessage({ ...editingMessage, text: boundedInputForValidation(event.target.value, API_LIMITS.messageChars) })} aria-label="Изменённое сообщение" autoFocus rows={3} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setEditingMessage(undefined); } if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submitEditedMessage(message.id); } }} /><p><AlertTriangle size={14} />Повторный запуск удалит последующие сообщения и прежний ответ. Уже выполненные изменения файлов не отменяются.</p><footer><button type="button" className="cc-secondary-button" onClick={() => setEditingMessage(undefined)} disabled={Boolean(editingMessageIds[message.id])}>Отмена</button><button type="button" className="cc-primary-button" onClick={() => void submitEditedMessage(message.id)} disabled={!editingMessage.text.trim() || Boolean(editingMessageIds[message.id])}>{editingMessageIds[message.id] ? <LoaderCircle className="cc-spin" size={14} /> : <CornerDownLeft size={14} />}Сохранить и отправить</button></footer></div> : <ContentBlocks blocks={message.blocks} onError={onError} onOpenLocalPath={onOpenLocalPath} />}
              {message.role === "assistant" ? <MessageCopyAction blocks={message.blocks} onError={onError} /> : null}
            </div>
          </article>
          );
        })}
        {!historyWindow && detail.liveBlocks?.length ? (
          <article className="cc-message is-assistant is-live" aria-label="Ответ агента в процессе">
            <div className="cc-message-avatar"><BrandMark /></div>
            <div className="cc-message-body"><header className="cc-message-meta"><span className="cc-sr-only">Агент</span><span className="cc-live-label"><i />В работе</span></header><ContentBlocks blocks={detail.liveBlocks} live={thread.status === "running" && !offline} onError={onError} onOpenLocalPath={onOpenLocalPath} /></div>
          </article>
        ) : !historyWindow && thread.status === "running" ? <div className="cc-agent-working"><LoaderCircle className="cc-spin" size={14} />Агент работает…</div> : null}
        <div ref={bottomRef} />
      </div>
      {!followingTail ? <button type="button" className="cc-jump-latest" onClick={jumpToLatest}><ArrowDown size={13} />К новым сообщениям</button> : null}
    </div>
  );
}

function PermissionDock({ requests, resolving, offline, blocked, onAnswer }: {
  requests: PermissionRequest[];
  resolving?: { requestId: string; decision: PermissionDecision };
  offline: boolean;
  blocked: boolean;
  onAnswer: (request: PermissionRequest, decision: PermissionDecision) => void;
}): ReactNode {
  const request = requests[0];
  if (!request) return null;
  const availableDecisions: { value: PermissionDecision; label: string; danger?: boolean }[] = [
    { value: "deny_once", label: "Отклонить", danger: true },
    { value: "allow_once", label: "Разрешить один раз" },
    { value: "allow_always", label: "Разрешать всегда" },
    { value: "deny_always", label: "Всегда отклонять", danger: true },
  ];
  const decisions = availableDecisions.filter((item) => request.options.includes(item.value));
  return (
    <section className="cc-permission-dock" role="region" aria-label={`Запрос разрешения: ${request.toolCall.title ?? request.toolCall.name}`}>
      <span className="cc-sr-only" role="alert" aria-live="assertive">{`Требуется разрешение: ${request.toolCall.title ?? request.toolCall.name}`}</span>
      <div className="cc-permission-icon"><ShieldCheck size={17} /></div>
      <div className="cc-permission-copy">
        <span>Требуется разрешение {requests.length > 1 ? `· 1 из ${requests.length}` : ""}</span>
        <strong>{request.toolCall.title ?? request.toolCall.name}</strong>
        {request.toolCall.locations?.length ? <small>{request.toolCall.locations.join(" · ")}</small> : null}
        <code className="cc-permission-input">{formatUnknown(request.toolCall.input)}</code>
        {request.options.some((option) => option === "allow_always" || option === "deny_always") ? <small className="cc-permission-scope">Решение «всегда» действует до конца текущей сессии агента.</small> : null}
      </div>
      <div className="cc-permission-actions">
        {decisions.map((item) => <button type="button" className={item.danger ? "is-danger" : item.value === "allow_once" ? "is-primary" : ""} disabled={Boolean(resolving) || offline || blocked} onClick={() => onAnswer(request, item.value)} key={item.value}>{resolving?.requestId === request.requestId && resolving.decision === item.value ? <LoaderCircle className="cc-spin" size={13} /> : null}{item.label}</button>)}
      </div>
    </section>
  );
}

function permissionModeLabel(mode: PermissionMode): string {
  if (mode === "read_only") return "Только чтение";
  if (mode === "accept_edits") return "Правки без запроса";
  if (mode === "auto") return "Полный доступ · Авто";
  return "Спрашивать перед действиями";
}

function permissionModeCompactLabel(mode: PermissionMode): string {
  if (mode === "read_only") return "Чтение";
  if (mode === "ask") return "Запрос";
  if (mode === "accept_edits") return "Правки";
  return "Авто";
}

function reasoningEffortLabel(effort: ReasoningEffort, providerId?: string): string {
  if (effort === "default") return "Авто";
  if (effort === "none") return "Выкл";
  if (providerId === "glm" && effort === "high") return "Вкл";
  if (effort === "low") return "Низкая";
  if (effort === "medium") return "Средняя";
  if (effort === "high") return "Высокая";
  return "Максимальная";
}

function reasoningEffortCompactLabel(effort: ReasoningEffort, providerId?: string): string {
  if (effort === "default") return "Авто";
  if (effort === "none") return "Выкл";
  if (effort === "low") return "Низк.";
  if (effort === "medium") return "Сред.";
  if (effort === "high") return providerId === "glm" ? "Вкл" : "Выс.";
  return "Макс.";
}

function reasoningEffortDescription(effort: ReasoningEffort, providerId: string): string {
  if (effort === "default") return "Использовать настройку модели";
  if (providerId === "glm") return effort === "none" ? "Отключить thinking" : "Включить thinking";
  if (effort === "low") return "Быстрее, для простых задач";
  if (effort === "medium") return "Баланс скорости и анализа";
  if (effort === "high") return "Глубокий анализ сложных задач";
  return "Максимальная глубина анализа";
}

function queuedTurnFailureText(item: QueuedTurn): string {
  const message = errorText({ code: item.errorCode, message: item.error ?? "Не удалось запустить сообщение из очереди." });
  return item.wireErrorTruncated ? `${message} Диагностика сокращена.` : message;
}

const QUEUED_TURN_WIRE_REASON = "Полный текст не загружен — редактирование и повтор недоступны";

function queuedTurnWireNote(item: QueuedTurn): string {
  return item.status === "failed"
    ? "Показан сокращённый текст. Удалите запись: безопасный повтор недоступен."
    : "Показан сокращённый текст. Полная версия сохранена и будет передана агенту.";
}

function russianPlural(count: number, one: string, few: string, many: string): string {
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function queueAttentionSummary(failed: number, pending: number, acceptedSummary?: string): string {
  const failedCopy = failed
    ? `${failed} ${russianPlural(failed, "сообщение требует", "сообщения требуют", "сообщений требуют")} внимания`
    : "";
  const pendingCopy = pending
    ? acceptedSummary ?? `${pending} ${russianPlural(pending, "сообщение ожидает", "сообщения ожидают", "сообщений ожидают")} запуска`
    : "";
  if (failedCopy && pendingCopy) return `${failedCopy}; ${pendingCopy}`;
  if (failedCopy) return `${failedCopy}; исправьте или удалите ${failed === 1 ? "его" : "их"}`;
  return pendingCopy || "Очередь пуста";
}

function QueuedTurns({ items, snapshot, pendingSummary, mutating, blockedReason, onAcquireEditLease, onReleaseEditLease, onUpdate, onDelete, onFallbackFocus }: {
  items: QueuedTurn[];
  snapshot?: QueueSnapshotMetadata;
  pendingSummary?: string;
  mutating: Record<string, QueueMutationKind | undefined>;
  blockedReason?: string;
  onAcquireEditLease: (threadId: string, itemId: string, expectedVersion: number, leaseId: string) => Promise<QueuedTurnEditLeaseResponse>;
  onReleaseEditLease: (threadId: string, itemId: string, leaseId: string) => Promise<void>;
  onUpdate: (item: QueuedTurn, text: string, files?: string[], editorLease?: QueueEditorLease) => Promise<QueueUpdateResult>;
  onDelete: (item: QueuedTurn) => Promise<boolean>;
  onFallbackFocus: () => void;
}): ReactNode {
  const [activeLease, setActiveLease] = useState<QueueEditorLease | undefined>(undefined);
  const [startingId, setStartingId] = useState<string | undefined>(undefined);
  const [value, setValue] = useState("");
  const [expandedEditor, setExpandedEditor] = useState(false);
  const [notice, setNotice] = useState<QueueEditorNotice | undefined>(undefined);
  const [recovery, setRecovery] = useState<QueueEditRecovery | undefined>(undefined);
  const [, setLeaseExpiryTick] = useState(0);
  const editing = activeLease
    ? items.find((item) => item.id === activeLease.itemId && item.version === activeLease.expectedVersion)
    : undefined;
  const recoverableItem = recovery ? items.find((item) => item.id === recovery.itemId && !item.wireTruncated) : undefined;
  const leaseNow = Date.now();
  const locallyOwnedItemId = activeLease?.itemId ?? startingId;
  const foreignLeaseExpiryById = new Map<string, number>();
  for (const item of items) {
    const expiry = foreignQueuedTurnEditLeaseExpiry(item, locallyOwnedItemId, leaseNow);
    if (expiry !== undefined) foreignLeaseExpiryById.set(item.id, expiry);
  }
  const nextForeignLeaseExpiry = nextForeignQueuedTurnEditLeaseExpiry(items, locallyOwnedItemId, leaseNow);
  const failedCount = items.filter((item) => item.status === "failed").length;
  const pendingCount = items.filter((item) => item.status === "pending").length;
  const partialReason = snapshot?.complete === false
    ? `Показано ${items.length} из ${snapshot.total}. Удаляйте видимые записи, чтобы открыть остальные.`
    : undefined;
  const summary = partialReason ?? queueAttentionSummary(failedCount, pendingCount, pendingSummary);
  const totalCount = snapshot?.total ?? items.length;
  const editButtons = useRef(new Map<string, HTMLButtonElement>());
  const editorTextarea = useRef<HTMLTextAreaElement>(null);
  const previousItems = useRef(items);
  const itemsRef = useRef(items);
  const valueRef = useRef(value);
  const activeLeaseRef = useRef<QueueEditorLease | undefined>(undefined);
  const acquireLeaseRef = useRef(onAcquireEditLease);
  const releaseLeaseRef = useRef(onReleaseEditLease);
  const blockedReasonRef = useRef(blockedReason);
  const focusedAction = useRef<{ itemId: string; status: QueuedTurn["status"] } | undefined>(undefined);
  const beginRequest = useRef(0);
  const starting = useRef(false);
  const renewInFlight = useRef<{ leaseId: string; settled: Promise<void> } | undefined>(undefined);
  const saving = useRef(false);
  const mounted = useRef(true);
  itemsRef.current = items;
  acquireLeaseRef.current = onAcquireEditLease;
  releaseLeaseRef.current = onReleaseEditLease;
  blockedReasonRef.current = blockedReason;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      beginRequest.current += 1;
      starting.current = false;
      const lease = activeLeaseRef.current;
      activeLeaseRef.current = undefined;
      if (lease) releaseLease(lease);
    };
  }, []);

  useEffect(() => {
    if (nextForeignLeaseExpiry === undefined) return;
    const timer = window.setTimeout(
      () => setLeaseExpiryTick((current) => current + 1),
      Math.max(0, nextForeignLeaseExpiry - Date.now() + 25),
    );
    return () => window.clearTimeout(timer);
  }, [nextForeignLeaseExpiry]);

  useEffect(() => {
    const lease = activeLeaseRef.current;
    if (!lease || saving.current) return;
    const current = items.find((item) => item.id === lease.itemId && !item.wireTruncated);
    if (!current) {
      preserveRecovery("Сообщение уже запускается или удалено. Набранный текст сохранён локально.");
      return;
    }
    if (current.version !== lease.expectedVersion) {
      preserveRecovery("Сообщение изменилось в другом окне. Набранный текст сохранён локально.");
    }
  }, [items]);

  useEffect(() => {
    if (!activeLease) return;
    let cancelled = false;
    async function renewLease(): Promise<void> {
      const current = activeLeaseRef.current;
      if (!current || renewInFlight.current || saving.current) return;
      const request = Promise.resolve().then(async () => {
        try {
          const response = await acquireLeaseRef.current(current.threadId, current.itemId, current.expectedVersion, current.leaseId);
          if (cancelled || activeLeaseRef.current?.leaseId !== current.leaseId) return;
          const renewed: QueueEditorLease = {
            ...current,
            expectedVersion: response.queuedTurn.version,
            expiresAt: response.expiresAt,
          };
          activeLeaseRef.current = renewed;
          setActiveLease(renewed);
          setNotice(undefined);
        } catch (cause) {
          if (cancelled || activeLeaseRef.current?.leaseId !== current.leaseId) return;
          if (cause instanceof ApiError && cause.status === 409) {
            preserveRecovery(errorText(cause));
          } else {
            setNotice({ tone: "warning", message: `Не удалось продлить защиту редактора. Повторяем автоматически; до истечения срока текст остаётся доступен. ${errorText(cause)}` });
          }
        }
      });
      let settled: Promise<void>;
      settled = request.finally(() => {
        if (renewInFlight.current?.settled === settled) renewInFlight.current = undefined;
      });
      renewInFlight.current = { leaseId: current.leaseId, settled };
      await settled;
    }
    const interval = window.setInterval(() => void renewLease(), QUEUE_EDIT_LEASE_RENEW_MS);
    const expiresAt = Date.parse(activeLease.expiresAt);
    const expiryDelay = Number.isFinite(expiresAt)
      ? Math.max(0, expiresAt - Date.now() - QUEUE_EDIT_LEASE_EXPIRY_GUARD_MS)
      : 0;
    const expiry = window.setTimeout(() => {
      if (cancelled) return;
      const current = activeLeaseRef.current;
      if (!saving.current && current?.leaseId === activeLease.leaseId && current.expiresAt === activeLease.expiresAt) {
        preserveRecovery("Время защищённого редактирования истекло. Набранный текст сохранён локально.");
      }
    }, expiryDelay);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.clearTimeout(expiry);
    };
  }, [activeLease?.leaseId, activeLease?.expiresAt]);

  useLayoutEffect(() => {
    const previous = previousItems.current;
    previousItems.current = items;
    const focused = focusedAction.current;
    if (!focused) return;
    const currentItem = items.find((item) => item.id === focused.itemId);
    const focusedControlDisappeared = !currentItem
      || (focused.status === "failed" && currentItem.status !== "failed");
    if (!focusedControlDisappeared) return;
    focusedAction.current = undefined;
    if (!document.hasFocus()) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    const previousIndex = previous.findIndex((item) => item.id === focused.itemId);
    const candidates = [
      currentItem?.id,
      previous[previousIndex + 1]?.id,
      previous[previousIndex - 1]?.id,
      items[0]?.id,
    ];
    const targetId = candidates.find((id): id is string => Boolean(id && editButtons.current.get(id) && !editButtons.current.get(id)?.disabled));
    if (targetId) editButtons.current.get(targetId)?.focus();
    else onFallbackFocus();
  }, [items, onFallbackFocus]);

  function updateValue(next: string): void {
    valueRef.current = next;
    setValue(next);
  }

  function installLease(next: QueueEditorLease | undefined): void {
    activeLeaseRef.current = next;
    setActiveLease(next);
  }

  function restoreEditorFocus(itemId: string | undefined): void {
    const itemIndex = itemId ? itemsRef.current.findIndex((item) => item.id === itemId) : -1;
    const fallbackId = itemIndex >= 0
      ? itemsRef.current[itemIndex + 1]?.id ?? itemsRef.current[itemIndex - 1]?.id
      : itemsRef.current[0]?.id;
    window.requestAnimationFrame(() => {
      if (!mounted.current || !document.hasFocus()) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const target = itemId ? editButtons.current.get(itemId) : undefined;
      const fallback = fallbackId ? editButtons.current.get(fallbackId) : undefined;
      if ((target && !target.disabled) || (fallback && !fallback.disabled)) (target && !target.disabled ? target : fallback)!.focus();
      else onFallbackFocus();
    });
  }

  function releaseLease(lease: QueueEditorLease): void {
    const renewal = renewInFlight.current?.leaseId === lease.leaseId
      ? renewInFlight.current.settled
      : undefined;
    void releaseQueuedTurnEditLeaseAfterRenewal(
      renewal,
      () => releaseLeaseRef.current(lease.threadId, lease.itemId, lease.leaseId),
    ).catch((cause: unknown) => {
      if (mounted.current) setNotice({ tone: "warning", message: `Редактор закрыт. Не удалось сразу освободить защиту; она снимется автоматически. ${errorText(cause)}` });
    });
  }

  function closeEditor(itemId: string | undefined, shouldRelease: boolean): void {
    const lease = activeLeaseRef.current;
    installLease(undefined);
    setExpandedEditor(false);
    setNotice(undefined);
    if (shouldRelease && lease) releaseLease(lease);
    restoreEditorFocus(itemId);
  }

  function preserveRecovery(message: string): void {
    const lease = activeLeaseRef.current;
    if (!lease) return;
    setRecovery({ itemId: lease.itemId, text: valueRef.current, message });
    installLease(undefined);
    setExpandedEditor(false);
    setNotice({ tone: "error", message });
    releaseLease(lease);
    restoreEditorFocus(lease.itemId);
  }

  async function begin(item: QueuedTurn, recoveredValue?: string): Promise<void> {
    if (item.wireTruncated || partialReason || blockedReasonRef.current || starting.current || activeLeaseRef.current) return;
    const request = ++beginRequest.current;
    const leaseId = createQueueEditLeaseId();
    starting.current = true;
    setStartingId(item.id);
    setNotice({ tone: "warning", message: "Защищаем сообщение перед редактированием…" });
    try {
      const response = await acquireLeaseRef.current(item.threadId, item.id, item.version, leaseId);
      if (!mounted.current || request !== beginRequest.current || blockedReasonRef.current) {
        void releaseLeaseRef.current(item.threadId, item.id, leaseId).catch(() => undefined);
        return;
      }
      const current = itemsRef.current.find((candidate) => candidate.id === item.id && !candidate.wireTruncated);
      if (!current || current.version !== response.queuedTurn.version) {
        void releaseLeaseRef.current(item.threadId, item.id, leaseId).catch(() => undefined);
        setNotice({ tone: "error", message: "Сообщение изменилось до открытия редактора. Обновите данные и попробуйте ещё раз." });
        return;
      }
      installLease({
        threadId: item.threadId,
        itemId: item.id,
        leaseId,
        expectedVersion: response.queuedTurn.version,
        expiresAt: response.expiresAt,
      });
      updateValue(recoveredValue ?? response.queuedTurn.text);
      setRecovery(undefined);
      setNotice(undefined);
    } catch (cause) {
      if (mounted.current && request === beginRequest.current) setNotice({ tone: "error", message: errorText(cause) });
    } finally {
      if (request === beginRequest.current) {
        starting.current = false;
        if (mounted.current) setStartingId(undefined);
      }
    }
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    const lease = activeLeaseRef.current;
    if (!lease || saving.current || !editing || editing.wireTruncated || partialReason || !value.trim() || !withinLimit(value.trim(), API_LIMITS.messageChars) || mutating[editing.id] || blockedReason) return;
    saving.current = true;
    let result: QueueUpdateResult;
    try {
      result = await onUpdate(editing, value, undefined, lease);
    } catch (cause) {
      result = { outcome: "conflict", message: `Не удалось подтвердить сохранение. Набранный текст сохранён локально. ${errorText(cause)}` };
    } finally {
      saving.current = false;
    }
    if (result.outcome === "saved") {
      closeEditor(editing.id, false);
      setRecovery(undefined);
      return;
    }
    if (result.outcome === "conflict") {
      preserveRecovery(result.message);
      return;
    }
    if (Date.parse(lease.expiresAt) <= Date.now() + QUEUE_EDIT_LEASE_EXPIRY_GUARD_MS) {
      preserveRecovery("Время защищённого редактирования истекло. Набранный текст сохранён локально.");
      return;
    }
    setNotice({ tone: "error", message: result.message });
    window.requestAnimationFrame(() => {
      if (!mounted.current || !document.hasFocus()) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      if (editorTextarea.current && !editorTextarea.current.disabled) editorTextarea.current.focus();
      else onFallbackFocus();
    });
  }

  function restoreAfterFailedAction(itemId: string): void {
    focusedAction.current = undefined;
    restoreEditorFocus(itemId);
  }

  async function retry(item: QueuedTurn): Promise<void> {
    if (item.wireTruncated || partialReason || activeLeaseRef.current || startingId) return;
    focusedAction.current = { itemId: item.id, status: item.status };
    const result = await onUpdate(item, item.text, item.errorCode === "queued_attachment_unavailable" && item.files?.length ? [] : undefined);
    if (result.outcome !== "saved") {
      setNotice({ tone: "error", message: result.message });
      restoreAfterFailedAction(item.id);
    }
  }

  async function remove(item: QueuedTurn): Promise<void> {
    focusedAction.current = { itemId: item.id, status: item.status };
    const succeeded = await onDelete(item);
    if (!succeeded) restoreAfterFailedAction(item.id);
  }

  async function copyRecovery(): Promise<void> {
    if (!recovery) return;
    try {
      await navigator.clipboard.writeText(recovery.text);
      setNotice({ tone: "success", message: "Локальный текст скопирован" });
    } catch {
      setNotice({ tone: "warning", message: "Не удалось скопировать автоматически. Выделите текст в карточке восстановления." });
    }
  }

  function foreignLeaseBlockedReason(itemId: string): string | undefined {
    const expiry = foreignLeaseExpiryById.get(itemId);
    return expiry === undefined
      ? undefined
      : `Редактируется в другом окне. Доступ вернётся после ${absoluteTime(new Date(expiry).toISOString())}.`;
  }

  const editorBusy = Boolean(activeLease || startingId);
  return (
    <section className="cc-followup-queue" aria-label={`Следующие сообщения: ${totalCount}`} hidden={totalCount === 0 && !recovery}>
      <header><span><strong>Следующие сообщения</strong><small>{summary}</small></span><b>{totalCount}</b></header>
      {notice && !activeLease ? <div className={`cc-followup-lease-notice is-${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"}><LockKeyhole size={13} aria-hidden="true" /><span>{notice.message}</span></div> : null}
      {recovery ? (
        <div className="cc-followup-recovery" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <div><strong>Изменения сохранены локально</strong><small>{recovery.message}</small><textarea readOnly rows={2} value={recovery.text} aria-label="Локально сохранённый текст сообщения" /></div>
          <div className="cc-followup-recovery-actions">
            <button type="button" onClick={() => recoverableItem && void begin(recoverableItem, recovery.text)} disabled={!recoverableItem || Boolean(blockedReason) || editorBusy || Boolean(mutating[recovery.itemId])} title={recoverableItem ? "Получить новую защиту и продолжить с сохранённым текстом" : "Исходное сообщение уже недоступно"}><RefreshCw size={13} />Продолжить</button>
            <button type="button" onClick={() => void copyRecovery()}><Copy size={13} />Скопировать</button>
          </div>
        </div>
      ) : null}
      <ol className="cc-followup-items" aria-label="Очередь сообщений по порядку">
        {items.map((item, index) => editing?.id === item.id ? (
          <li className="cc-followup-shell" key={item.id}>
            <form className="cc-followup-edit" onSubmit={(event) => void submit(event)}>
              <span>{index + 1}</span>
              <div className="cc-followup-edit-field">
                <textarea ref={editorTextarea} autoFocus rows={2} value={value} onChange={(event) => updateValue(boundedInputForValidation(event.target.value, API_LIMITS.messageChars))} onKeyDown={(event) => { if (event.key === "Escape" && !mutating[item.id]) { event.preventDefault(); closeEditor(item.id, true); } }} disabled={Boolean(mutating[item.id]) || Boolean(blockedReason)} aria-label={`Текст сообщения ${index + 1}`} aria-describedby={`queue-edit-lease-${item.id}`} />
                <div className="ff-queue-editor-tools"><small id={`queue-edit-lease-${item.id}`} className={notice?.tone === "warning" ? "is-warning" : ""}><LockKeyhole size={11} aria-hidden="true" />{notice?.tone === "warning" ? notice.message : "Сообщение не запустится, пока вы его редактируете"}</small><button type="button" onClick={() => setExpandedEditor(true)} disabled={Boolean(mutating[item.id])} title="Открыть большой редактор"><Maximize2 size={13} />Развернуть</button></div>
              </div>
              <button type="button" onClick={() => closeEditor(item.id, true)} disabled={Boolean(mutating[item.id])} aria-label="Отменить редактирование" title="Отмена и освобождение редактора"><X size={14} /></button>
              <button type="submit" disabled={!value.trim() || !withinLimit(value.trim(), API_LIMITS.messageChars) || Boolean(mutating[item.id]) || Boolean(blockedReason)} aria-label="Сохранить сообщение" title={blockedReason ?? "Сохранить защищённую версию"}>{mutating[item.id] === "update" ? <LoaderCircle className="cc-spin" size={14} /> : <Check size={14} />}</button>
            </form>
          </li>
        ) : (
          <li className={`cc-followup-item ${item.status === "failed" ? "is-failed" : ""} ${item.wireTruncated ? "is-wire-truncated" : ""} ${foreignLeaseBlockedReason(item.id) ? "is-edit-locked" : ""}`} aria-label={item.status === "failed" ? `Сообщение ${index + 1}: требуется внимание` : undefined} key={item.id}>
            <span>{item.status === "failed" ? <AlertTriangle size={12} /> : index + 1}</span>
            <div title={item.text}><strong>{item.text}</strong>{foreignLeaseBlockedReason(item.id) ? <small className="cc-followup-edit-lock"><LockKeyhole size={11} aria-hidden="true" />Редактируется в другом окне</small> : null}{item.wireTruncated ? <small className="cc-followup-wire-note" role="note">{queuedTurnWireNote(item)}</small> : null}{item.status === "failed" ? <small className="cc-followup-error">{queuedTurnFailureText(item)}</small> : null}{item.files?.length ? <small title={item.files.join("\n")}>Вложения: {item.files.map(fileName).join(", ")}</small> : null}</div>
            {item.status === "failed" ? <button type="button" onFocus={() => { focusedAction.current = { itemId: item.id, status: item.status }; }} onClick={() => void retry(item)} disabled={Boolean(mutating[item.id]) || Boolean(blockedReason) || Boolean(item.wireTruncated) || Boolean(partialReason) || editorBusy || Boolean(foreignLeaseBlockedReason(item.id))} aria-label={`Повторить сообщение ${index + 1}${item.errorCode === "queued_attachment_unavailable" && item.files?.length ? " без вложений" : ""}`} title={blockedReason ?? foreignLeaseBlockedReason(item.id) ?? (editorBusy ? "Сначала завершите редактирование" : partialReason ?? (item.wireTruncated ? QUEUED_TURN_WIRE_REASON : item.errorCode === "queued_attachment_unavailable" && item.files?.length ? "Убрать все вложения и повторить" : "Повторить с теми же данными"))}>{mutating[item.id] === "update" ? <LoaderCircle className="cc-spin" size={13} /> : <RefreshCw size={13} />}</button> : null}
            <button ref={(node) => { if (node) editButtons.current.set(item.id, node); else editButtons.current.delete(item.id); }} type="button" onFocus={() => { focusedAction.current = { itemId: item.id, status: item.status }; }} onClick={() => void begin(item)} disabled={Boolean(mutating[item.id]) || Boolean(blockedReason) || Boolean(item.wireTruncated) || Boolean(partialReason) || editorBusy || Boolean(foreignLeaseBlockedReason(item.id))} aria-label={`Изменить сообщение ${index + 1}`} title={blockedReason ?? foreignLeaseBlockedReason(item.id) ?? (editorBusy ? "Сначала завершите редактирование" : partialReason ?? (item.wireTruncated ? QUEUED_TURN_WIRE_REASON : "Изменить защищённо"))}>{startingId === item.id ? <LoaderCircle className="cc-spin" size={13} /> : <Pencil size={13} />}</button>
            <button type="button" onFocus={() => { focusedAction.current = { itemId: item.id, status: item.status }; }} onClick={() => void remove(item)} disabled={Boolean(mutating[item.id]) || Boolean(blockedReason) || editorBusy || Boolean(foreignLeaseBlockedReason(item.id))} aria-label={`Удалить сообщение ${index + 1} из очереди`} title={blockedReason ?? foreignLeaseBlockedReason(item.id) ?? (editorBusy ? "Сначала завершите редактирование" : "Удалить из очереди")}>{mutating[item.id] === "delete" ? <LoaderCircle className="cc-spin" size={13} /> : <Trash2 size={13} />}</button>
          </li>
        ))}
      </ol>
      {expandedEditor && editing ? <ExpandedTextEditor
        title="Редактирование сообщения"
        context="Очередь · текущий запуск агента продолжает работу"
        value={value}
        limit={API_LIMITS.messageChars}
        attachments={editing.files}
        readOnly={Boolean(blockedReason)}
        busy={Boolean(mutating[editing.id])}
        submitDisabled={!value.trim() || !withinLimit(value.trim(), API_LIMITS.messageChars) || Boolean(blockedReason)}
        submitLabel="Сохранить в очереди"
        note={blockedReason ?? notice?.message ?? "Очередь сохраняет порядок. Пока редактор открыт, это сообщение защищено от запуска."}
        onChange={(next) => updateValue(boundedInputForValidation(next, API_LIMITS.messageChars))}
        onSubmit={(event) => void submit(event)}
        onClose={() => setExpandedEditor(false)}
      /> : null}
    </section>
  );
}

export function ComposerDock({ draft, attachments, queue, queueSnapshot, detailReady, thread, provider, providers, project, environment, projectless = false, sending, queueing, stopping, changingModel, forking, pickingFiles, deleting, environmentBusyThread, submittedIntent, externalDispatchBlockedReason, onOpenPendingReply, worktreeDisabledReason, mutatingQueuedTurns, offline, onDraft, onSend, onQueue, onStop, onPickFiles, onRemoveFile, onModelChange, onReasoningEffortChange, onPermissionModeChange, onAcquireQueuedTurnEditLease, onReleaseQueuedTurnEditLease, onUpdateQueuedTurn, onDeleteQueuedTurn, onOpenBusyThread, onCreateWorktree, onRestore }: {
  draft: string;
  attachments: string[];
  queue: QueuedTurn[];
  queueSnapshot?: QueueSnapshotMetadata;
  detailReady: boolean;
  thread: Thread;
  provider?: ProviderInfo;
  providers: ProviderInfo[];
  project?: Project;
  environment?: Environment;
  projectless?: boolean;
  sending: boolean;
  queueing: boolean;
  stopping: boolean;
  changingModel: boolean;
  forking: boolean;
  pickingFiles: boolean;
  deleting: boolean;
  environmentBusyThread?: Thread;
  submittedIntent?: ComposerSubmittedIntent;
  externalDispatchBlockedReason?: string;
  onOpenPendingReply: () => void;
  worktreeDisabledReason?: string;
  mutatingQueuedTurns: Record<string, QueueMutationKind | undefined>;
  offline: boolean;
  onDraft: (value: string) => void;
  onSend: (delivery?: "send" | "send_now") => void;
  onQueue: () => void;
  onStop: () => void;
  onPickFiles: () => void;
  onRemoveFile: (path: string) => void;
  onModelChange: (providerId: string, model: string) => void;
  onReasoningEffortChange: (effort: ReasoningEffort) => void;
  onPermissionModeChange: (mode: PermissionMode) => void;
  onAcquireQueuedTurnEditLease: (threadId: string, itemId: string, expectedVersion: number, leaseId: string) => Promise<QueuedTurnEditLeaseResponse>;
  onReleaseQueuedTurnEditLease: (threadId: string, itemId: string, leaseId: string) => Promise<void>;
  onUpdateQueuedTurn: (item: QueuedTurn, text: string, files?: string[], editorLease?: QueueEditorLease) => Promise<QueueUpdateResult>;
  onDeleteQueuedTurn: (item: QueuedTurn) => Promise<boolean>;
  onOpenBusyThread: (threadId: string) => void;
  onCreateWorktree: () => void;
  onRestore: () => void;
}): ReactNode {
  const busy = thread.status === "running" || thread.status === "waiting_permission";
  const archived = thread.status === "archived";
  const modelAvailable = Boolean(provider?.models.some((model) => model.id === thread.model));
  const providerReady = Boolean(provider?.health.ok && modelAvailable);
  const environmentBusy = Boolean(environmentBusyThread);
  const modelProviders = providers.filter((candidate) => candidate.health.ok && candidate.models.length > 0);
  const selectedModel = provider?.models.find((candidate) => candidate.id === thread.model);
  const reasoningEfforts = selectedModel?.reasoningEfforts?.length ? selectedModel.reasoningEfforts : ["default" as const];
  const selectedReasoningEffort = reasoningEfforts.includes(thread.reasoningEffort ?? "default")
    ? thread.reasoningEffort ?? "default"
    : selectedModel?.defaultReasoningEffort ?? "default";
  const modelOptions: SelectMenuOption[] = modelProviders.flatMap((candidate) => candidate.models.map((model) => ({
    value: modelChoiceValue(candidate.id, model.id),
    label: model.name,
    description: model.isDefault ? "По умолчанию для провайдера" : undefined,
    group: candidate.name,
  })));
  if (!providerReady) modelOptions.unshift({
    value: modelChoiceValue(thread.providerId, thread.model),
    label: thread.model,
    description: "Сейчас недоступна",
    group: providerLabel(thread.providerId),
    disabled: true,
  });
  const pendingQueueCount = queue.filter((item) => item.status === "pending").length;
  const failedQueueCount = queue.filter((item) => item.status === "failed").length;
  const queueSnapshotIncomplete = queueSnapshot?.complete === false;
  const hasPendingQueue = pendingQueueCount > 0;
  const [deliveryChoice, setDeliveryChoice] = useState<{ threadId: string; value: "send_now" | "queue" }>();
  const canChooseDelivery = (busy || hasPendingQueue) && !environmentBusy;
  const deliveryPreference = canChooseDelivery && deliveryChoice?.threadId === thread.id ? deliveryChoice.value : undefined;
  const transitioning = changingModel || forking;
  const draftLength = characterCount(draft.trim());
  const draftWithinLimit = draftLength <= API_LIMITS.messageChars;
  const baseDispatchState = deriveComposerDispatchState({
    draftPresent: Boolean(draft.trim()),
    draftWithinLimit,
    detailReady,
    providerReady,
    archived,
    offline,
    threadBusy: busy,
    sending,
    queueing,
    stopping,
    transitioning,
    deleting,
    pickingFiles,
    queueSnapshotComplete: !queueSnapshotIncomplete,
    pendingQueueCount,
    ...(deliveryPreference ? { deliveryPreference } : {}),
    ...(environmentBusyThread ? { environmentBusyOwner: threadTitle(environmentBusyThread) } : {}),
    ...(submittedIntent ? { submittedIntent } : {}),
  });
  const dispatchState = externalDispatchBlockedReason
    ? { ...baseDispatchState, enabled: false, disabledReason: externalDispatchBlockedReason, inlineStatus: externalDispatchBlockedReason }
    : baseDispatchState;
  const deliveryCapabilities = agentDeliveryCapabilities(thread.providerId);
  const queueMode = dispatchState.action === "queue";
  const settingsInteractionDisabledReason = externalDispatchBlockedReason
    ? externalDispatchBlockedReason
    : pickingFiles
    ? "Дождитесь завершения выбора файлов"
    : submittedIntent
      ? "Настройки зафиксированы до подтверждения безопасного повтора"
      : undefined;
  const settingsDisabled = !detailReady || offline || archived || busy || sending || queueing || transitioning || deleting || Boolean(settingsInteractionDisabledReason);
  const modelDisabled = settingsDisabled || modelProviders.length === 0;
  const modelDisabledReason = !detailReady
    ? "Загружаем актуальное состояние чата…"
    : offline
    ? "Выбор модели недоступен без подключения"
    : archived
      ? "Сначала восстановите чат из архива"
    : deleting
      ? "Дождитесь удаления чата"
      : settingsInteractionDisabledReason
        ? settingsInteractionDisabledReason
      : thread.status === "waiting_permission"
      ? "Сначала ответьте на запрос разрешения"
      : thread.status === "running"
        ? "Остановите или завершите текущий запуск"
        : sending
          ? "Дождитесь отправки сообщения"
          : queueing
            ? "Дождитесь добавления сообщения в очередь"
          : forking
            ? "Создаём ветку чата…"
          : changingModel
            ? "Обновляем настройки чата…"
            : modelProviders.length === 0
              ? "Ни один провайдер сейчас не предлагает доступную модель"
                : undefined;
  const permissionDisabledReason = !detailReady
    ? "Загружаем актуальное состояние чата…"
    : offline
    ? "Настройки доступа недоступны без подключения"
    : archived
      ? "Сначала восстановите чат из архива"
    : deleting
      ? "Дождитесь удаления чата"
      : settingsInteractionDisabledReason
        ? settingsInteractionDisabledReason
      : thread.status === "waiting_permission"
        ? "Сначала ответьте на запрос разрешения"
        : thread.status === "running"
          ? "Остановите или завершите текущий запуск"
          : sending
            ? "Дождитесь отправки сообщения"
            : queueing
              ? "Дождитесь добавления сообщения в очередь"
            : forking
              ? "Создаём ветку чата…"
            : changingModel
              ? "Обновляем настройки чата…"
              : undefined;
  const queueMutationBlockedReason = !detailReady
    ? "Загружаем актуальное состояние чата…"
    : offline
    ? "Нет подключения"
    : archived
      ? "Сначала восстановите чат из архива"
      : deleting
        ? "Дождитесь удаления чата"
        : forking
          ? "Дождитесь создания ветки чата"
        : changingModel
          ? "Дождитесь обновления настроек чата"
          : queueing
            ? "Дождитесь добавления нового сообщения"
            : undefined;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [expandedComposer, setExpandedComposer] = useState(false);
  const activity = externalDispatchBlockedReason
    ? { label: "Подтвердите быстрый ответ", tone: "waiting" }
    : !detailReady
    ? { label: "Загружаем чат", tone: "updating" }
    : offline
    ? { label: "Нет подключения", tone: "offline" }
    : archived
      ? { label: "В архиве", tone: "locked" }
    : deleting
      ? { label: "Удаляем чат", tone: "updating" }
    : forking
      ? { label: "Создаём ветку чата", tone: "updating" }
      : changingModel
      ? { label: "Обновляем настройки", tone: "updating" }
    : sending || queueing
      ? { label: "Подтверждаем сообщение", tone: "updating" }
    : dispatchState.retry
      ? { label: "Нужен безопасный повтор", tone: "waiting" }
    : thread.status === "waiting_permission"
      ? { label: "Ждём подтверждения", tone: "waiting" }
      : busy || sending
        ? { label: failedQueueCount ? "В работе · очередь требует внимания" : "В работе", tone: "running" }
        : !provider?.health.ok
          ? { label: "Провайдер недоступен", tone: "offline" }
        : !modelAvailable
          ? { label: "Выберите модель", tone: "waiting" }
        : hasPendingQueue
          ? { label: `В очереди: ${pendingQueueCount}`, tone: "waiting" }
        : failedQueueCount
          ? { label: failedQueueCount === 1 ? "Ошибка в очереди" : `Ошибок в очереди: ${failedQueueCount}`, tone: "waiting" }
        : environmentBusy
          ? { label: "Рабочая копия занята", tone: "locked" }
          : { label: "Готов", tone: "ready" };

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 184)}px`;
  }, [draft]);

  function keyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>): void {
    if (dispatchState.enabled && event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (dispatchState.action === "queue") onQueue();
      else onSend(dispatchState.action);
    }
  }
  function dispatch(): void {
    if (!dispatchState.enabled) return;
    if (dispatchState.action === "queue") onQueue();
    else onSend(dispatchState.action);
  }
  const dispatchStatusId = `composer-dispatch-${thread.id}`;
  const routineInterruptionNotice = busy && dispatchState.action === "send_now" && !dispatchState.retry && !externalDispatchBlockedReason;
  const actionInFlight = dispatchState.action === "queue" ? queueing : sending;
  const signedAction = dispatchState.retry;
  return (
    <div className="cc-composer-region">
      <div className={`cc-composer ${archived ? "is-archived" : ""} ${busy ? "is-running" : ""} ${queueMode ? "is-queue-mode" : ""} ${!busy && (hasPendingQueue || environmentBusy) ? "is-queued" : ""} ${transitioning || deleting ? "is-changing-model" : ""}`} aria-busy={sending || queueing || transitioning || deleting || stopping}>
        {archived ? <div className="cc-composer-archive-note"><Archive size={17} /><span><strong>{threadMode(thread) === "chief" ? "Команда находится в архиве" : threadMode(thread) === "child" ? "Дочерний агент находится в архиве" : "Чат находится в архиве"}</strong><small>{threadMode(thread) === "chief" ? "История сохранена; уже запущенные дочерние агенты продолжают работать независимо." : "История и настройки сохранены. Восстановите, чтобы продолжить работу."}</small></span><button type="button" onClick={onRestore} disabled={offline || transitioning}>{transitioning ? <LoaderCircle className="cc-spin" size={14} /> : <ArchiveRestore size={14} />}Восстановить</button></div> : null}
        {!archived && environmentBusyThread ? (
          <section className="cc-environment-busy" role="status" aria-label={`Рабочая копия занята агентом «${threadTitle(environmentBusyThread)}»`}>
            <span className="cc-environment-busy-icon"><LockKeyhole size={15} /></span>
            <div><strong>Рабочую копию использует «{threadTitle(environmentBusyThread)}»</strong><small>{statusLabel(environmentBusyThread)}. {dispatchState.retry ? dispatchState.inlineStatus : dispatchState.queueSummary ?? "Новое сообщение будет принято в очередь и автоматически запустится после освобождения рабочей копии."}</small></div>
            <div className="cc-environment-busy-actions">
              <button type="button" onClick={() => onOpenBusyThread(environmentBusyThread.id)}><ArrowRight size={14} />Открыть агента</button>
              <button type="button" onClick={onCreateWorktree} disabled={Boolean(worktreeDisabledReason)} title={worktreeDisabledReason ?? "Создать новый чат в отдельном worktree"}><GitBranch size={14} />Новый чат в worktree</button>
            </div>
          </section>
        ) : null}
        <span className="cc-sr-only" aria-live="polite">{queueAttentionSummary(failedQueueCount, pendingQueueCount, dispatchState.queueSummary)}</span>
        <textarea ref={textareaRef} value={draft} onChange={(event) => onDraft(boundedInputForValidation(event.target.value, API_LIMITS.messageChars))} onKeyDown={keyDown} rows={1} disabled={archived} readOnly={dispatchState.readOnly} placeholder={archived ? "Восстановите чат, чтобы отправить сообщение…" : forking ? "Можно писать, пока создаётся ветка чата…" : changingModel ? "Можно писать, пока обновляются настройки…" : dispatchState.placeholder} aria-label={`Сообщение агенту · ${draftLength}/${API_LIMITS.messageChars} символов`} aria-describedby={dispatchState.inlineStatus ? dispatchStatusId : undefined} />
        {dispatchState.inlineStatus ? <div id={dispatchStatusId} className={routineInterruptionNotice ? "cc-sr-only" : `cc-composer-dispatch-note ${dispatchState.retry ? "is-retry" : hasPendingQueue ? "is-accepted" : ""}`} role="status"><Clock3 size={13} aria-hidden="true" /><span>{routineInterruptionNotice ? "Текущий ответ будет остановлен. Очередь сохранится." : dispatchState.inlineStatus}</span>{externalDispatchBlockedReason ? <button type="button" className="ff-reply-recovery-link" onClick={onOpenPendingReply}>Открыть быстрый ответ</button> : null}</div> : null}
        {attachments.length ? (
          <div className="cc-attachment-strip" aria-label="Прикреплённые файлы">
            {attachments.map((path) => (
              <span title={path} key={path}>
                <FileCode2 size={13} aria-hidden="true" />
                <strong>{fileName(path)}</strong>
                <button type="button" onClick={() => onRemoveFile(path)} disabled={sending || dispatchState.readOnly} aria-label={`Открепить файл ${fileName(path)}`} title={dispatchState.readOnly ? "Вложения зафиксированы для безопасного повтора" : "Открепить файл"}><X size={12} /></button>
              </span>
            ))}
          </div>
        ) : null}
        <QueuedTurns items={queue} snapshot={queueSnapshot} pendingSummary={dispatchState.queueSummary} mutating={mutatingQueuedTurns} blockedReason={queueMutationBlockedReason} onAcquireEditLease={onAcquireQueuedTurnEditLease} onReleaseEditLease={onReleaseQueuedTurnEditLease} onUpdate={onUpdateQueuedTurn} onDelete={onDeleteQueuedTurn} onFallbackFocus={() => textareaRef.current?.focus()} />
        <div className="cc-composer-footer">
          <div className="cc-composer-tools">
            {!projectless ? <button
              type="button"
              className="cc-composer-plus"
              onClick={onPickFiles}
              disabled={!environment || offline || archived || deleting || forking || pickingFiles || dispatchState.readOnly || attachments.length >= API_LIMITS.attachmentCount}
              aria-label="Прикрепить файлы из рабочей папки"
              title={!environment ? "Рабочая папка чата недоступна" : forking ? "Дождитесь создания ветки чата" : dispatchState.readOnly ? "Вложения зафиксированы для безопасного повтора" : attachments.length >= API_LIMITS.attachmentCount ? `Можно прикрепить не больше ${API_LIMITS.attachmentCount} файлов` : "Прикрепить файлы из рабочей папки"}
            >
              {pickingFiles ? <LoaderCircle className="cc-spin" size={17} /> : <Plus size={19} />}
            </button> : null}
            <SelectMenu
              className={`cc-composer-select is-model ${changingModel ? "is-changing" : ""}`}
              value={modelChoiceValue(thread.providerId, thread.model)}
              options={modelOptions}
              onChange={(value) => {
                const choice = parseModelChoice(value);
                if (choice) onModelChange(choice.providerId, choice.model);
              }}
              ariaLabel={`Выбранная модель: ${providerLabel(thread.providerId)} · ${selectedModel?.name ?? thread.model}. ${modelDisabledReason ?? "Можно изменить модель этого чата"}`}
              menuLabel="Доступные модели для программирования"
              title={modelDisabledReason ?? "Изменить модель этого чата"}
              disabled={modelDisabled}
              busy={changingModel}
              icon={changingModel ? <LoaderCircle className="cc-spin" size={15} /> : <Bot size={15} />}
            />
            <SelectMenu
              className="cc-composer-select is-effort"
              value={selectedReasoningEffort}
              options={reasoningEfforts.map((effort) => ({
                value: effort,
                label: reasoningEffortLabel(effort, thread.providerId),
                description: reasoningEffortDescription(effort, thread.providerId),
              }))}
              onChange={(value) => onReasoningEffortChange(value as ReasoningEffort)}
              ariaLabel={`Глубина рассуждений: ${reasoningEffortLabel(selectedReasoningEffort, thread.providerId)} для «${threadTitle(thread)}»`}
              menuLabel="Глубина рассуждений"
              title={modelDisabledReason ?? (reasoningEfforts.length > 1 ? "Изменить глубину рассуждений" : "Эта модель не предлагает настройку глубины")}
              disabled={settingsDisabled || reasoningEfforts.length < 2}
              icon={<Gauge size={14} />}
              compactLabel={reasoningEffortCompactLabel(selectedReasoningEffort, thread.providerId)}
            />
            <SelectMenu
              className={`cc-composer-select is-permission ${thread.permissionMode === "auto" ? "is-auto" : ""}`}
              value={projectless ? "read_only" : thread.permissionMode}
              options={projectless ? [{ value: "read_only", label: "Без доступа к файлам", description: "Обычный чат не использует локальную папку" }] : [
                { value: "read_only", label: "Только чтение", description: "Без изменений файлов и запуска команд" },
                { value: "ask", label: "Спрашивать", description: "Подтверждать каждый запрос инструмента" },
                { value: "accept_edits", label: "Принимать правки", description: "Файлы — сразу, команды — с подтверждением" },
                { value: "auto", label: "Полный доступ", description: "Файлы и команды без подтверждений" },
              ]}
              onChange={(value) => onPermissionModeChange(value as PermissionMode)}
              ariaLabel={`Режим доступа: ${permissionModeLabel(thread.permissionMode)} для «${threadTitle(thread)}»`}
              menuLabel="Режим доступа агента"
              title={permissionDisabledReason ?? "Выберите, когда агент должен запрашивать разрешение"}
              disabled={projectless || settingsDisabled}
              icon={thread.permissionMode === "auto" ? <Zap size={14} /> : <LockKeyhole size={14} />}
              compactLabel={permissionModeCompactLabel(thread.permissionMode)}
            />
          </div>
          <div className="cc-composer-actions">
            {canChooseDelivery ? <SelectMenu
              className="cc-composer-select is-delivery"
              value={dispatchState.action === "queue" ? "queue" : "send_now"}
              options={[
                { value: "send_now", label: "Сейчас", description: "Прервать текущий ответ и начать новый. Очередь сохранится." },
                { value: "queue", label: "В очередь", description: "Не прерывать агента; выполнить после уже добавленных заданий." },
              ]}
              onChange={(value) => setDeliveryChoice({ threadId: thread.id, value: value as "send_now" | "queue" })}
              ariaLabel="Способ отправки сообщения"
              menuLabel="Когда доставить сообщение"
              title={deliveryCapabilities.busyExplanation}
              disabled={!detailReady || offline || sending || queueing || stopping || Boolean(submittedIntent) || Boolean(externalDispatchBlockedReason)}
              icon={<CornerDownLeft size={14} />}
            /> : null}
            <button type="button" className="cc-composer-expand" onClick={() => setExpandedComposer(true)} disabled={archived} aria-label="Развернуть редактор сообщения" title="Большой редактор сообщения"><Maximize2 size={16} /></button>
            {dispatchState.showQueueStatusChip ? <span className="cc-composer-queue-chip" role="status" aria-label={`${dispatchState.statusChipLabel}. ${dispatchState.queueSummary ?? "Запуск автоматический"}`} title={dispatchState.queueSummary}><Clock3 size={14} aria-hidden="true" /><span>{dispatchState.statusChipLabel}</span></span> : <button type="button" className={`cc-composer-action is-${dispatchState.action} ${dispatchState.action === "send_now" ? "is-send" : ""} ${signedAction ? "has-label" : ""} ${dispatchState.retry ? "is-retry" : ""}`} onClick={dispatch} disabled={!dispatchState.enabled} aria-label={dispatchState.actionAriaLabel} title={dispatchState.enabled ? `${dispatchState.actionLabel} (Enter)` : dispatchState.disabledReason}>{actionInFlight ? <LoaderCircle className="cc-spin" size={17} /> : dispatchState.retry ? <RefreshCw size={16} /> : dispatchState.action === "queue" ? <CirclePlus size={17} /> : <CornerDownLeft size={20} />}{signedAction ? <><span className="cc-composer-action-label">{dispatchState.actionLabel}</span><span className="cc-composer-action-label is-compact">{dispatchState.compactActionLabel}</span></> : null}</button>}
            {busy ? <button type="button" className="cc-composer-action is-stop" onClick={onStop} disabled={offline || stopping || sending || queueing || Boolean(submittedIntent)} aria-label="Остановить агента" title="Остановить агента">{stopping ? <LoaderCircle className="cc-spin" size={17} /> : <Square size={14} fill="currentColor" />}</button> : null}
          </div>
        </div>
      </div>
      <div className="cc-composer-context" aria-label="Контекст агента">
        {projectless ? <span className="cc-composer-project"><MessagesSquare size={12} />Чат без папки</span> : <><span className="cc-composer-project" title={project?.path}><FolderGit2 size={12} />{project?.name ?? "Проект"}</span>
        <span className="cc-composer-environment" title={environment?.path}><GitBranch size={12} />{environment ? (environment.kind === "worktree" ? "Worktree" : "Рабочая копия") : "Среда недоступна"}{environment?.branch ? ` · ${environment.branch}` : ""}</span></>}
        <span className="ff-composer-key-hint">Enter — {queueMode ? "в очередь" : "отправить"} · Shift + Enter — строка</span>
        <span className={`cc-composer-activity is-${activity.tone}`} aria-live="polite"><i />{activity.label}</span>
      </div>
      {expandedComposer && !archived ? <ExpandedTextEditor
        title={queueMode ? "Следующее сообщение агенту" : "Сообщение агенту"}
        context={`${threadTitle(thread)} · ${providerLabel(thread.providerId)} · ${selectedModel?.name ?? thread.model}`}
        value={draft}
        placeholder={dispatchState.placeholder}
        limit={API_LIMITS.messageChars}
        attachments={attachments}
        readOnly={dispatchState.readOnly}
        busy={sending || queueing}
        submitDisabled={!dispatchState.enabled}
        submitLabel={dispatchState.actionLabel}
        note={dispatchState.inlineStatus ?? (offline ? "Нет связи с ядром. Можно продолжать писать; отправка станет доступна после подключения." : undefined)}
        onChange={(next) => onDraft(boundedInputForValidation(next, API_LIMITS.messageChars))}
        onSubmit={(event) => { event.preventDefault(); if (dispatchState.enabled) { dispatch(); setExpandedComposer(false); } }}
        onClose={() => setExpandedComposer(false)}
      /> : null}
    </div>
  );
}

function Inspector({ tab, onTab, project, thread, environment, provider, detail, detailLoading, detailError, diffScope, diffAvailability, diffBaseRevision, rawDiff, diffRoot, diffTruncated, loading, error, reviewState, reviewStorageFailed, deleting, hasChildren, deleteDisabledReason, onClose, onRefresh, onDiffScope, onReviewState, onReviewPrompt, onPreviewFile, previewFileDisabledReason, onRevealFile, revealFileDisabledReason, onRefreshDetail, onDelete, onError }: {
  tab: InspectorTab;
  onTab: (tab: InspectorTab) => void;
  project?: Project;
  thread?: Thread;
  environment?: Environment;
  provider?: ProviderInfo;
  detail?: ThreadDetail;
  detailLoading: boolean;
  detailError?: string;
  diffScope: ThreadDiffScope;
  diffAvailability?: ThreadDiffAvailability;
  diffBaseRevision?: string;
  rawDiff: string;
  diffRoot: string;
  diffTruncated: boolean;
  loading: boolean;
  error?: string;
  reviewState: ReviewThreadState;
  reviewStorageFailed: boolean;
  deleting: boolean;
  hasChildren: boolean;
  deleteDisabledReason?: string;
  onClose: () => void;
  onRefresh: () => void;
  onDiffScope: (scope: ThreadDiffScope) => void;
  onReviewState: (updater: (current: ReviewThreadState) => ReviewThreadState) => boolean;
  onReviewPrompt: (value: string) => boolean;
  onPreviewFile?: (path: string) => Promise<EnvironmentFilePreviewResponse>;
  previewFileDisabledReason?: string;
  onRevealFile: (path: string) => void;
  revealFileDisabledReason?: string;
  onRefreshDetail: () => void;
  onDelete: () => void;
  onError: (message: string, kind?: Notice["kind"]) => void;
}): ReactNode {
  const tabs: InspectorTab[] = ["changes", "run", "context"];
  const inspectorRef = useRef<HTMLElement>(null);
  const overlayTokenRef = useRef(Symbol("mobile-inspector"));
  const closeRef = useRef(onClose);
  const previousFocusRef = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const [modalInspector, setModalInspector] = useState(() => window.matchMedia("(max-width: 620px)").matches);
  closeRef.current = onClose;
  useEffect(() => {
    const media = window.matchMedia("(max-width: 620px)");
    const sync = (): void => setModalInspector(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  useEffect(() => {
    if (!modalInspector) return;
    const token = overlayTokenRef.current;
    const unregisterOverlay = registerOverlay(token);
    const frame = window.requestAnimationFrame(() => inspectorRef.current?.querySelector<HTMLButtonElement>(".cc-inspector-close")?.focus());
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || !isTopmostOverlay(token)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab" || !inspectorRef.current) return;
      const focusable = [...inspectorRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [href], [tabindex]:not([tabindex="-1"])')]
        .filter((element) => !element.hidden && getComputedStyle(element).display !== "none" && getComputedStyle(element).visibility !== "hidden");
      const first = focusable[0];
      const last = focusable.at(-1);
      if (first && last && event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (first && last && !event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      const restoreFocus = unregisterOverlay();
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown);
      if (restoreFocus && previousFocusRef.current?.isConnected) previousFocusRef.current.focus();
    };
  }, [modalInspector]);
  function moveTab(event: ReactKeyboardEvent<HTMLElement>): void {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const current = tabs.indexOf(tab);
    const next = event.key === "Home"
      ? 0
      : event.key === "End"
        ? tabs.length - 1
        : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    const nextTab = tabs[next]!;
    onTab(nextTab);
    window.requestAnimationFrame(() => document.getElementById(`ff-inspector-tab-${nextTab}`)?.focus());
  }
  return (
    <aside ref={inspectorRef} className="cc-inspector" role={modalInspector ? "dialog" : undefined} aria-modal={modalInspector || undefined} aria-label="Инспектор">
      <header className="cc-inspector-header">
        <nav role="tablist" aria-label="Разделы инспектора" onKeyDown={moveTab}>
          {tabs.map((item) => <button type="button" role="tab" id={`ff-inspector-tab-${item}`} aria-controls="ff-inspector-panel" aria-selected={tab === item} tabIndex={tab === item ? 0 : -1} className={tab === item ? "is-active" : ""} onClick={() => onTab(item)} key={item}>{item === "changes" ? "Изменения" : item === "run" ? "Запуск" : "Контекст"}</button>)}
        </nav>
        <button type="button" className="cc-icon-button cc-inspector-close" onClick={onClose} aria-label="Закрыть инспектор"><ChevronRight size={17} /></button>
      </header>
      <div className="cc-inspector-body" id="ff-inspector-panel" role="tabpanel" aria-labelledby={`ff-inspector-tab-${tab}`}>
        {tab === "changes" ? <ChangesTab thread={thread} environment={environment} scope={diffScope} availability={diffAvailability} baseRevision={diffBaseRevision} rawDiff={rawDiff} root={diffRoot} serverTruncated={diffTruncated} loading={loading} error={error} reviewState={reviewState} storageFailed={reviewStorageFailed} onScope={onDiffScope} onRefresh={onRefresh} onReviewState={onReviewState} onReviewPrompt={onReviewPrompt} onPreviewFile={onPreviewFile} previewFileDisabledReason={previewFileDisabledReason} onRevealFile={onRevealFile} revealFileDisabledReason={revealFileDisabledReason} /> : null}
        {tab === "run" ? <RunTab thread={thread} provider={provider} detail={detail} loading={detailLoading} error={detailError} deleting={deleting} hasChildren={hasChildren} deleteDisabledReason={deleteDisabledReason} onRetry={onRefreshDetail} onDelete={onDelete} /> : null}
        {tab === "context" ? <ContextTab project={project} thread={thread} environment={environment} provider={provider} onError={onError} /> : null}
      </div>
    </aside>
  );
}

const REVIEW_SCOPE_OPTIONS: ReadonlyArray<{ value: ThreadDiffScope; label: string; description: string }> = [
  { value: "last_turn", label: "Последний ответ", description: "Текущие изменения в путях, затронутых последним завершённым ответом" },
  { value: "unstaged", label: "Неиндексированные", description: "Working tree и новые файлы" },
  { value: "staged", label: "Индекс", description: "Подготовленные изменения" },
  { value: "branch", label: "Ветка", description: "Коммиты относительно базовой ветки" },
];

function reviewScopeLabel(scope: ThreadDiffScope): string {
  return REVIEW_SCOPE_OPTIONS.find((option) => option.value === scope)?.label ?? scope;
}

function reviewCommentCount(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  const form = mod10 === 1 && mod100 !== 11
    ? "замечание"
    : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)
      ? "замечания"
      : "замечаний";
  return `${count} ${form}`;
}

function reviewLineLabel(comment: Pick<ReviewComment, "oldLine" | "newLine">): string {
  if (comment.oldLine !== undefined && comment.newLine !== undefined) {
    return comment.oldLine === comment.newLine
      ? `строка ${comment.newLine}`
      : `старая ${comment.oldLine} / новая ${comment.newLine}`;
  }
  if (comment.newLine !== undefined) return `новая строка ${comment.newLine}`;
  if (comment.oldLine !== undefined) return `старая строка ${comment.oldLine}`;
  return "служебная строка diff";
}

/** Git paths are data from a diff, never a path authority. The server repeats this containment check. */
export function changedFileRevealDisabledReason(path: string, environment?: Environment, unavailableReason?: string): string | undefined {
  if (unavailableReason) return unavailableReason;
  if (!environment?.id) return "Рабочая среда файла не выбрана.";
  if (!path || path.length > API_LIMITS.pathChars || path.includes("\0") || path.includes("\\") || path.startsWith("/")) {
    return "Некорректный путь файла из diff.";
  }
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return "Некорректный путь файла из diff.";
  return undefined;
}

export function ChangesTab({ thread, environment, scope, availability, baseRevision, rawDiff, root, serverTruncated, loading, error, reviewState, storageFailed, onScope, onRefresh, onReviewState, onReviewPrompt, onPreviewFile, previewFileDisabledReason, onRevealFile, revealFileDisabledReason }: {
  thread?: Thread;
  environment?: Environment;
  scope: ThreadDiffScope;
  availability?: ThreadDiffAvailability;
  baseRevision?: string;
  rawDiff: string;
  root: string;
  serverTruncated: boolean;
  loading: boolean;
  error?: string;
  reviewState: ReviewThreadState;
  storageFailed: boolean;
  onScope: (scope: ThreadDiffScope) => void;
  onRefresh: () => void;
  onReviewState: (updater: (current: ReviewThreadState) => ReviewThreadState) => boolean;
  onReviewPrompt: (value: string) => boolean;
  onPreviewFile?: (path: string) => Promise<EnvironmentFilePreviewResponse>;
  previewFileDisabledReason?: string;
  onRevealFile?: (path: string) => void;
  revealFileDisabledReason?: string;
}): ReactNode {
  const previewTruncated = rawDiff.length > DIFF_PARSE_LIMIT;
  const files = useMemo(() => parseUnifiedDiff(rawDiff.slice(0, DIFF_PARSE_LIMIT)), [rawDiff]);
  const [selectedPath, setSelectedPath] = useState<string>();
  const [activeDiffLine, setActiveDiffLine] = useState(0);
  const [commentSwitchBlocked, setCommentSwitchBlocked] = useState(false);
  const { commentTarget, commentDraft, comments } = reviewState;
  useEffect(() => {
    setSelectedPath((current) => files.some((file) => file.path === current) ? current : files[0]?.path);
    setActiveDiffLine(0);
  }, [files]);
  const selected = files.find((file) => file.path === selectedPath) ?? files[0];
  const totals = diffTotals(files);
  const currentAnchors = useMemo(() => new Set(
    files.flatMap((file) => file.lines.map((line) => `${file.path}\u0000${line.anchor}`)),
  ), [files]);
  const canValidateAnchors = !loading && !error && availability !== undefined && availability !== "unavailable";
  const refreshStatusFor = (comment: ReviewComment) => canValidateAnchors
    ? reviewRefreshStatus(comment, scope, currentAnchors, !serverTruncated && !previewTruncated)
    : "unverified" as const;
  const staleCount = comments.filter((comment) => refreshStatusFor(comment) === "stale").length;
  const existingTargetComment = commentTarget
    ? comments.find((comment) => sameReviewTarget(comment, commentTarget))
    : undefined;
  const commentLimitReached = comments.length >= REVIEW_COMMENT_LIMIT && !existingTargetComment;
  if (!thread) return <InspectorEmpty icon={<FileCode2 size={20} />} title="Запуск не выбран" body="Выберите чат, чтобы увидеть изменения в его рабочей копии." />;

  function saveComment(event: FormEvent): void {
    event.preventDefault();
    const text = commentDraft.trim();
    if (!commentTarget || !text || commentLimitReached || !withinLimit(text, REVIEW_TEXT_CHARS)) return;
    onReviewState((current) => {
      const result = upsertReviewComment(current.comments, commentTarget, text);
      if (!result.accepted) return current;
      return {
        comments: result.comments,
        commentDraft: "",
      };
    });
    setCommentSwitchBlocked(false);
  }

  function selectCommentTarget(target: ReviewCommentTarget, text: string): void {
    if (commentTarget && sameReviewTarget(commentTarget, target)) return;
    if (commentTarget && !sameReviewTarget(commentTarget, target) && commentDraft.trim()) {
      setCommentSwitchBlocked(true);
      return;
    }
    setCommentSwitchBlocked(false);
    onReviewState((current) => ({ ...current, commentTarget: target, commentDraft: text }));
  }

  function selectFile(path: string): void {
    if (path !== selectedPath && commentTarget?.scope === scope && commentTarget.path !== path && commentDraft.trim()) {
      setCommentSwitchBlocked(true);
      return;
    }
    setCommentSwitchBlocked(false);
    setSelectedPath(path);
    setActiveDiffLine(0);
  }

  function selectScope(nextScope: ThreadDiffScope): boolean {
    if (nextScope !== scope && commentTarget?.scope === scope && commentDraft.trim()) {
      setCommentSwitchBlocked(true);
      return false;
    }
    setCommentSwitchBlocked(false);
    onScope(nextScope);
    return true;
  }

  function moveDiffLineFocus(event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void {
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const lineButtons = event.currentTarget.closest("pre")?.querySelectorAll<HTMLButtonElement>(".cc-review-diff-line");
    if (!lineButtons?.length) return;
    event.preventDefault();
    const next = event.key === "Home"
      ? 0
      : event.key === "End"
        ? lineButtons.length - 1
        : Math.max(0, Math.min(lineButtons.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
    setActiveDiffLine(next);
    lineButtons[next]?.focus();
  }

  function moveCommentsToComposer(): void {
    if (!comments.length) return;
    const prompt = [
      "Проверь и исправь замечания из Git review:",
      ...comments.map((comment) => {
        const refreshStatus = refreshStatusFor(comment);
        const stale = refreshStatus === "stale";
        const unverifiedScope = refreshStatus === "unverified";
        return `- ${stale ? "[ТРЕБУЕТ ПЕРЕПРОВЕРКИ: diff изменился] " : unverifiedScope ? "[ПРОВЕРИТЬ ПО АКТУАЛЬНОМУ DIFF] " : ""}[${reviewScopeLabel(comment.scope)}] ${comment.path}, ${reviewLineLabel(comment)} (${comment.source.slice(0, 140)}): ${comment.text}`;
      }),
      "Сначала проверь каждое замечание по коду, затем внеси только обоснованные исправления и кратко отчитайся по каждому пункту.",
    ].join("\n");
    if (!onReviewPrompt(prompt)) return;
    // The composer is only a draft until the user sends it. Keep the saved
    // review notes available for retry, editing, or a later transfer.
  }

  function moveScopeFocus(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tabList = event.currentTarget;
    const current = REVIEW_SCOPE_OPTIONS.findIndex((option) => option.value === scope);
    const offset = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
    const next = event.key === "Home"
      ? 0
      : event.key === "End"
        ? REVIEW_SCOPE_OPTIONS.length - 1
        : (current + offset + REVIEW_SCOPE_OPTIONS.length) % REVIEW_SCOPE_OPTIONS.length;
    const nextScope = REVIEW_SCOPE_OPTIONS[next]?.value;
    if (!nextScope) return;
    if (!selectScope(nextScope)) return;
    window.requestAnimationFrame(() => tabList.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus());
  }

  const scopePicker = (
    <><div className="cc-review-scopes" role="tablist" aria-label="Область сравнения Git" onKeyDown={moveScopeFocus}>
      {REVIEW_SCOPE_OPTIONS.map((option) => (
        <button
          type="button"
          role="tab"
          aria-selected={scope === option.value}
          aria-label={`${option.label}: ${option.description}`}
          tabIndex={scope === option.value ? 0 : -1}
          className={scope === option.value ? "is-active" : ""}
          title={option.description}
          onClick={() => selectScope(option.value)}
          key={option.value}
        >{option.label}</button>
      ))}
    </div>{storageFailed ? <div className="cc-diff-limit" role="alert">Не удалось сохранить ревью на устройстве. Текст остаётся в этом окне; скопируйте его перед перезагрузкой.</div> : null}
    {commentTarget ? (
      <form className="cc-review-comment-editor" onSubmit={saveComment}>
        <span title={commentTarget.source}>{reviewScopeLabel(commentTarget.scope)} · {commentTarget.path} · {reviewLineLabel(commentTarget)}</span>
        <textarea autoFocus rows={3} value={commentDraft} onChange={(event) => {
          setCommentSwitchBlocked(false);
          const value = boundedInputForValidation(event.target.value, REVIEW_TEXT_CHARS);
          onReviewState((current) => ({ ...current, commentDraft: value }));
        }} placeholder="Что проверить или исправить?" aria-label="Замечание к строке" />
        {commentLimitReached ? <small role="alert">Лимит — {REVIEW_COMMENT_LIMIT} замечаний. Перенесите их в сообщение или отредактируйте существующее.</small>
          : !withinLimit(commentDraft, REVIEW_TEXT_CHARS) ? <small role="alert">Не более {REVIEW_TEXT_CHARS} символов в замечании.</small>
          : commentSwitchBlocked ? <small role="alert">Сначала сохраните или отмените текущее замечание — его черновик не был удалён.</small> : null}
        <div>
          <button type="button" onClick={() => {
            setCommentSwitchBlocked(false);
            onReviewState((current) => ({ ...current, commentTarget: undefined, commentDraft: "" }));
          }}>Отмена</button>
          <button type="submit" disabled={!commentDraft.trim() || !withinLimit(commentDraft, REVIEW_TEXT_CHARS) || commentLimitReached}>{existingTargetComment ? "Сохранить" : "Добавить"}</button>
        </div>
      </form>
    ) : null}</>
  );
  const commentsFooter = comments.length ? <div className="cc-review-comments"><span>{reviewCommentCount(comments.length)}{staleCount ? ` · ${staleCount} требуют перепроверки` : ""}</span><button type="button" onClick={moveCommentsToComposer}><MessageSquarePlus size={13} />Перенести в сообщение агенту</button></div> : null;
  const selectedFileRevealReason = selected
    ? changedFileRevealDisabledReason(selected.path, environment, revealFileDisabledReason)
    : "Файл не выбран.";
  const selectedFilePreviewReason = selected
    ? changedFileRevealDisabledReason(selected.path, environment, previewFileDisabledReason)
    : "Файл не выбран.";

  if (loading && !rawDiff) return <div className="cc-changes-tab">{scopePicker}<LoadingRows count={5} />{commentsFooter}</div>;
  if (error) return <div className="cc-changes-tab">{scopePicker}<InlineError message={error} retry={onRefresh} />{commentsFooter}</div>;
  if (availability === "unavailable") return <div className="cc-changes-tab">{scopePicker}<InspectorEmpty icon={<AlertTriangle size={20} />} title="Область недоступна" body={scope === "last_turn" ? "Провайдер не сохранил пути файлов последнего завершённого ответа. Выберите другую область сравнения." : "Git не смог определить надёжную базу для этой области сравнения."} action={<button type="button" onClick={onRefresh} disabled={loading}>{loading ? <LoaderCircle className="cc-spin" size={13} /> : <RefreshCw size={13} />}Повторить</button>} />{commentsFooter}</div>;
  if (rawDiff.startsWith("Diff unavailable:")) return <div className="cc-changes-tab">{scopePicker}<InlineError message="Git не смог построить сравнение для этой рабочей копии." retry={onRefresh} />{commentsFooter}</div>;
  if (files.length === 0) return <div className="cc-changes-tab">{scopePicker}<InspectorEmpty icon={<Check size={20} />} title="Нет изменений" body={`В области «${reviewScopeLabel(scope)}» изменений нет.`} action={<button type="button" onClick={onRefresh} disabled={loading}>{loading ? <LoaderCircle className="cc-spin" size={13} /> : <RefreshCw size={13} />}Обновить</button>} />{commentsFooter}</div>;
  return (
    <div className="cc-changes-tab">
      {scopePicker}
      <div className="cc-inspector-summary"><div><strong>{reviewScopeLabel(scope)}: {files.length} файлов</strong><span title={root}>{root || "Рабочая копия"}</span></div><div className="cc-diff-totals"><b>+{totals.additions}</b><i>−{totals.deletions}</i><button type="button" className="cc-diff-refresh" onClick={onRefresh} disabled={loading} title="Обновить изменения" aria-label="Обновить изменения">{loading ? <LoaderCircle className="cc-spin" size={13} /> : <RefreshCw size={13} />}</button></div></div>
      <div className={`cc-diff-trust is-${environment?.kind ?? "unknown"}`}><GitBranch size={12} /><span>{scope === "last_turn" ? "Текущие изменения в путях последнего ответа" : scope === "branch" ? "Коммиты текущей ветки" : environment?.kind === "worktree" ? "Изолированный worktree" : "Общая рабочая копия"}</span>{scope === "last_turn" ? <small>Приблизительно: это не снимок на момент ответа.</small> : availability === "best_effort" ? <small>Приблизительно: точный снимок файлов между ответами пока не сохраняется.</small> : scope === "branch" && baseRevision ? <small title={baseRevision}>База: {baseRevision.slice(0, 10)}</small> : environment?.kind !== "worktree" && scope === "unstaged" ? <small>Может включать ваши изменения и изменения других чатов.</small> : null}</div>
      {serverTruncated ? <div className="cc-diff-limit"><AlertTriangle size={13} />Git diff сокращён сервером до безопасного размера. Хвост изменений не показан.</div> : null}
      {previewTruncated ? <div className="cc-diff-limit"><AlertTriangle size={13} />Предпросмотр ограничен {tokenCount(DIFF_PARSE_LIMIT)} символами, чтобы интерфейс оставался быстрым.</div> : null}
      <div className="cc-file-list">
        {files.slice(0, DIFF_FILE_RENDER_LIMIT).map((file) => <button type="button" className={file.path === selected?.path ? "is-active" : ""} aria-pressed={file.path === selected?.path} onClick={() => selectFile(file.path)} key={file.path}><FileGlyph /><span title={file.path}>{file.path}</span>{file.untracked ? <em>новый</em> : <small><b>+{file.additions}</b><i>−{file.deletions}</i></small>}</button>)}
        {files.length > DIFF_FILE_RENDER_LIMIT ? <div className="cc-diff-limit">Показаны первые {DIFF_FILE_RENDER_LIMIT} файлов.</div> : null}
      </div>
      {selected ? (
        <div className="cc-diff-view">
          <div className="cc-diff-file-header"><FileCode2 size={14} /><span>{selected.path}</span><button type="button" className="cc-diff-refresh" onClick={() => onRevealFile?.(selected.path)} disabled={!onRevealFile || Boolean(selectedFileRevealReason)} title={selectedFileRevealReason ?? "Показать в Finder"} aria-label="Показать выбранный файл в Finder"><FolderOpen size={13} /></button></div>
          <FilePreview
            key={filePreviewSourceKey(environment?.id, selected.path)}
            path={selected.path}
            sourceKey={filePreviewSourceKey(environment?.id, selected.path)}
            load={onPreviewFile ? () => onPreviewFile(selected.path) : undefined}
            disabledReason={selectedFilePreviewReason}
          />
          {selected.lines.length ? <pre>{selected.lines.slice(0, DIFF_LINE_RENDER_LIMIT).map((line, index) => {
            const comment = comments.find((candidate) => candidate.scope === scope && candidate.path === selected.path && candidate.anchor === line.anchor);
            const target: ReviewCommentTarget = { scope, path: selected.path, anchor: line.anchor, ...(line.oldLine !== undefined ? { oldLine: line.oldLine } : {}), ...(line.newLine !== undefined ? { newLine: line.newLine } : {}), source: Array.from(line.text).slice(0, REVIEW_SOURCE_CHARS).join("") };
            const lineLabel = `${selected.path}, ${reviewLineLabel(target)}. Код: ${(line.text || "пустая строка").slice(0, 240)}${comment ? `. Есть замечание: ${comment.text.slice(0, 180)}` : ""}`;
            return <span className={`is-${line.kind} ${comment ? "has-comment" : ""}`} key={`${line.anchor}:${index}`}><button type="button" className="cc-review-diff-line" tabIndex={activeDiffLine === index ? 0 : -1} onFocus={() => setActiveDiffLine(index)} onKeyDown={(event) => moveDiffLineFocus(event, index)} onClick={() => selectCommentTarget(target, comment?.text ?? "")} aria-label={lineLabel}>{line.text || " "}</button>{comment ? <i aria-hidden="true" title={comment.text}>●</i> : null}</span>;
          })}{selected.lines.length > DIFF_LINE_RENDER_LIMIT ? <span className="is-meta">Предпросмотр ограничен {DIFF_LINE_RENDER_LIMIT} строками.</span> : null}</pre> : <div className="cc-untracked-note">Новый файл. Содержимое не показано в этом diff.</div>}
        </div>
      ) : null}
      {commentsFooter}
    </div>
  );
}

function RunTab({ thread, provider, detail, loading, error, deleting, hasChildren, deleteDisabledReason, onRetry, onDelete }: { thread?: Thread; provider?: ProviderInfo; detail?: ThreadDetail; loading: boolean; error?: string; deleting: boolean; hasChildren: boolean; deleteDisabledReason?: string; onRetry: () => void; onDelete: () => void }): ReactNode {
  if (!thread) return <InspectorEmpty icon={<Braces size={20} />} title="Запуск не выбран" body="Здесь появятся данные активного чата." />;
  if (loading && !detail) return <LoadingRows count={5} />;
  if (error && !detail) return <InlineError message={error} retry={onRetry} />;
  const usage = thread.usage;
  const total = usage.inputTokens + usage.outputTokens;
  const inputPercent = total ? Math.round((usage.inputTokens / total) * 100) : 0;
  const toolCalls = detail?.messages.reduce((count, message) => count + message.blocks.filter((block) => block.type === "tool_call").length, 0) ?? 0;
  return (
    <div className="cc-run-tab">
      {error ? <InlineError title="Данные запуска могли устареть" message={error} retry={onRetry} /> : null}
      <InspectorSection title="Запуск">
        <KeyValue label="Состояние" value={<span className={`cc-inline-status is-${thread.status}`}><StatusMark status={thread.status} />{statusLabel(thread)}</span>} />
        <KeyValue label="Провайдер" value={provider?.name ?? providerLabel(thread.providerId)} />
        <KeyValue label="Модель" value={thread.model} mono />
        <KeyValue label="Глубина рассуждений" value={reasoningEffortLabel(thread.reasoningEffort ?? "default", thread.providerId)} />
        <KeyValue label="Доступ" value={permissionModeLabel(thread.permissionMode)} />
        {thread.providerSessionId ? <KeyValue label="Сессия" value={thread.providerSessionId} mono /> : null}
      </InspectorSection>
      <InspectorSection title="Использование">
        <div className="cc-token-total"><strong>{tokenCount(total)}</strong><span>токенов всего</span></div>
        <div className="cc-token-bar"><i style={{ width: `${inputPercent}%` }} /></div>
        <div className="cc-token-legend"><span><i className="is-input" />Вход <b>{tokenCount(usage.inputTokens)}</b></span><span><i className="is-output" />Выход <b>{tokenCount(usage.outputTokens)}</b></span></div>
        {usage.cacheReadTokens !== undefined ? <KeyValue label="Из кэша" value={tokenCount(usage.cacheReadTokens)} /> : null}
        {usage.cacheWriteTokens !== undefined ? <KeyValue label="В кэш" value={tokenCount(usage.cacheWriteTokens)} /> : null}
      </InspectorSection>
      <InspectorSection title="Активность">
        <KeyValue label="Загружено сообщений" value={String(detail?.messages.length ?? 0)} />
        <KeyValue label="Вызовы инструментов (загружено)" value={String(toolCalls)} />
        <KeyValue label="Обновлено" value={absoluteTime(thread.updatedAt)} />
      </InspectorSection>
      {thread.lastError ? <div className="cc-run-error"><AlertTriangle size={15} /><div><strong>Последний запуск завершился ошибкой</strong><span>{thread.lastError}</span></div></div> : null}
      <div className="cc-danger-zone">
        {hasChildren ? <span>Сначала удалите дочерних агентов этой команды.</span> : null}
        <button type="button" onClick={onDelete} disabled={Boolean(deleteDisabledReason)} title={deleteDisabledReason}>{deleting ? <LoaderCircle className="cc-spin" size={14} /> : <Trash2 size={14} />}{deleting ? "Удаляем…" : "Удалить чат"}</button>
      </div>
    </div>
  );
}

function ContextTab({ project, thread, environment, provider, onError }: { project?: Project; thread?: Thread; environment?: Environment; provider?: ProviderInfo; onError: (message: string, kind?: Notice["kind"]) => void }): ReactNode {
  const copy = async (value: string): Promise<void> => {
    try { await navigator.clipboard.writeText(value); onError("Путь скопирован", "success"); } catch (cause) { onError(errorText(cause)); }
  };
  if (!project) return <InspectorEmpty icon={<FolderGit2 size={20} />} title="Проект не выбран" body="Здесь появятся сведения о проекте и рабочей среде." />;
  return (
    <div className="cc-context-tab">
      <InspectorSection title="Проект">
        <KeyValue label="Название" value={project.name} />
        <PathValue label="Репозиторий" value={project.path} onCopy={() => void copy(project.path)} />
        <KeyValue label="ID проекта" value={project.id} mono />
      </InspectorSection>
      {thread ? <InspectorSection title="Рабочая среда">
        <KeyValue label="Тип" value={environment ? (environment.kind === "worktree" ? "Worktree" : "Рабочая копия") : "Неизвестно"} />
        <KeyValue label="Ветка" value={environment?.branch ?? "Текущая рабочая копия"} mono />
        {environment?.path ? <PathValue label="Рабочая папка" value={environment.path} onCopy={() => void copy(environment.path)} /> : null}
        <KeyValue label="ID среды" value={thread.environmentId} mono />
      </InspectorSection> : null}
      {thread ? <InspectorSection title="Агент">
        <KeyValue label="Провайдер" value={provider?.name ?? thread.providerId} />
        <KeyValue label="Адаптер" value={provider ? (provider.kind === "acp" ? "Agent Client Protocol" : "Нативный API") : "Недоступен"} />
        <KeyValue label="Продолжение сессии" value={provider ? (provider.capabilities.resume ? "Поддерживается" : "Только новая сессия") : "Неизвестно"} />
        <KeyValue label="Состояние" value={provider ? providerHealthDetail(provider.health.detail) : "Недоступен"} />
      </InspectorSection> : null}
    </div>
  );
}

function InspectorSection({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return <section className="cc-inspector-section"><h3>{title}</h3>{children}</section>;
}

function KeyValue({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }): ReactNode {
  return <div className="cc-key-value"><span>{label}</span><strong className={mono ? "is-mono" : ""}>{value}</strong></div>;
}

function PathValue({ label, value, onCopy }: { label: string; value: string; onCopy: () => void }): ReactNode {
  return <div className="cc-path-value"><span>{label}</span><div><code title={value}>{value}</code><button type="button" onClick={onCopy} aria-label={`Копировать: ${label}`} title="Копировать путь"><Copy size={13} /></button></div></div>;
}

function InspectorEmpty({ icon, title, body, action }: { icon: ReactNode; title: string; body: string; action?: ReactNode }): ReactNode {
  return <div className="cc-inspector-empty"><span>{icon}</span><strong>{title}</strong><p>{body}</p>{action}</div>;
}

interface PaletteItem {
  id: string;
  label: string;
  detail: string;
  icon: ReactNode;
  keywords?: string;
  disabledReason?: string;
  run: () => void;
}

function CommandPalette({ projects, threads, projectsIncomplete, selectedProject, selectedThread, offline, createChatDisabledReason, forkDisabledReason, attentionAvailable, onClose, onProject, onSearchThread, onNextAttention, onCreateProject, onCreateChat, onCreateWorktreeChat, onCreateChief, onFork, onAppearance, onSettings, onInspector, onRefresh }: {
  projects: Project[];
  threads: Thread[];
  projectsIncomplete?: boolean;
  selectedProject?: Project;
  selectedThread?: Thread;
  offline: boolean;
  createChatDisabledReason?: string;
  forkDisabledReason?: string;
  attentionAvailable: boolean;
  onClose: () => void;
  onProject: (id: string) => void;
  onSearchThread: (thread: Thread, history?: { source: "title" | "message"; messageSequence?: number }) => void;
  onNextAttention: () => void;
  onCreateProject: () => void;
  onCreateChat: () => void;
  onCreateWorktreeChat: () => void;
  onCreateChief: () => void;
  onFork: () => void;
  onAppearance: () => void;
  onSettings: () => void;
  onInspector: () => void;
  onRefresh: () => void;
}): ReactNode {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [searchResult, setSearchResult] = useState<GlobalThreadSearchResult & { scope: string; query: string }>();
  const searchQuery = query.trim();
  const searchScope = JSON.stringify(projects.map((project) => project.id).sort());
  const queryTooLong = Array.from(searchQuery).length > API_LIMITS.threadSearchQueryChars;
  const serverSearchEnabled = Boolean(projects.length && searchQuery && !queryTooLong && !offline);
  const currentSearch = serverSearchEnabled && searchResult && searchResult.scope === searchScope && searchResult.query === searchQuery
    ? searchResult
    : undefined;
  const searchLoading = serverSearchEnabled && !currentSearch;
  useEffect(() => {
    setSearchResult(undefined);
    if (!serverSearchEnabled) return;
    return scheduleGlobalThreadSearch(JSON.parse(searchScope) as string[], searchQuery, api.searchThreadHistory, (result) => {
      setSearchResult({ ...result, scope: searchScope, query: searchQuery });
    });
  }, [searchScope, searchQuery, serverSearchEnabled]);
  const paletteRef = useRef<HTMLElement>(null);
  const overlayTokenRef = useRef(Symbol("command-palette"));
  const closeRef = useRef(onClose);
  const previousFocusRef = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  closeRef.current = onClose;
  const invoke = (action: () => void): void => {
    if (previousFocusRef.current?.isConnected) previousFocusRef.current.focus();
    onClose();
    action();
  };
  const items: PaletteItem[] = [
    { id: "new-chat", label: "Новый чат", detail: "Выбрать папку внутри чата", icon: <MessageSquarePlus size={16} />, keywords: "создать разговор create conversation", run: () => invoke(onCreateChat) },
    { id: "new-worktree-chat", label: "Новый чат в worktree", detail: "Отдельная ветка и рабочая папка", icon: <GitBranch size={16} />, keywords: "создать изолированный worktree branch", run: () => invoke(onCreateWorktreeChat) },
    ...(selectedProject ? [
      { id: "new-team", label: "Новая команда агентов", detail: createChatDisabledReason ?? "Руководитель и дочерние агенты", disabledReason: createChatDisabledReason, icon: <UsersRound size={16} />, keywords: "создать руководитель делегировать chief lead agents orchestration", run: () => invoke(onCreateChief) },
      ...(selectedThread ? [{ id: "fork-thread", label: "Создать ветку текущего чата", detail: forkDisabledReason ?? `Продолжить историю «${threadTitle(selectedThread)}» отдельно`, disabledReason: forkDisabledReason, icon: <GitFork size={16} />, keywords: "fork branch ответвить копировать разговор", run: () => invoke(onFork) }] : []),
      { id: "settings", label: "Настройки проекта", detail: selectedProject.name, icon: <Settings2 size={16} />, keywords: "переименовать модель провайдер rename model provider", run: () => invoke(onSettings) },
    ] : []),
    { id: "appearance", label: "Оформление", detail: "Тема, шрифт, размер, плотность и анимация", icon: <Palette size={16} />, keywords: "типографика font compact светлая темная", run: () => invoke(onAppearance) },
    ...(attentionAvailable ? [{ id: "next-attention", label: "Следующий чат, требующий внимания", detail: "⌘⇧J · запрос, ошибка или готовый результат", icon: <ArrowDown size={16} />, keywords: "внимание ошибка permission review unread", run: () => invoke(onNextAttention) }] : []),
    ...(!offline ? [{ id: "new-project", label: "Добавить проект", detail: "Подключить локальный репозиторий", icon: <FolderGit2 size={16} />, keywords: "создать repository папка", run: () => invoke(onCreateProject) }] : []),
    { id: "inspector", label: "Показать или скрыть инспектор", detail: "Изменения, запуск и контекст", icon: <PanelRight size={16} />, keywords: "панель diff", run: () => invoke(onInspector) },
    { id: "refresh", label: "Обновить рабочее пространство", detail: "Заново загрузить данные ядра", icon: <RefreshCw size={16} />, keywords: "перезагрузить reload", run: () => invoke(onRefresh) },
    ...projects.map((project) => ({ id: `project-${project.id}`, label: project.name, detail: "Переключить проект", icon: <FolderGit2 size={16} />, keywords: project.path, run: () => invoke(() => onProject(project.id)) })),
  ];
  const normalized = query.trim().toLowerCase();
  const commandItems = items
    .filter((item) => !normalized || `${item.label} ${item.detail} ${item.keywords ?? ""}`.toLowerCase().includes(normalized))
    .slice(0, 50);
  const threadItems: PaletteItem[] = currentSearch
    // Server hits are authoritative (including Unicode normalization); do not
    // run them through the command/local substring filter a second time.
    ? currentSearch.matches.map((match) => {
      const thread = match.thread;
      const historyDetail = match.source === "title"
        ? "Совпадение в названии"
        : `${match.role === "user" ? "Вы" : "Агент"}: ${match.snippet}`;
      return {
        id: `thread-${thread.id}`,
        label: threadTitle(thread),
        detail: `${projects.find((project) => project.id === thread.projectId)?.name ?? "Папка"} · ${historyDetail}`,
        icon: <StatusMark status={thread.status} />,
        run: () => invoke(() => onSearchThread(thread, {
          source: match.source,
          ...(match.messageSequence === undefined ? {} : { messageSequence: match.messageSequence }),
        })),
      };
    })
    : threads
      .filter((thread) => !normalized || `${threadTitle(thread)} ${thread.model} ${providerLabel(thread.providerId)} ${statusLabel(thread)}`.toLowerCase().includes(normalized))
      .slice(0, 50)
      .map((thread) => ({
        id: `thread-${thread.id}`,
        label: threadTitle(thread),
        detail: `${projects.find((project) => project.id === thread.projectId)?.name ?? "Папка"} · ${statusLabel(thread)}`,
        icon: <StatusMark status={thread.status} />,
        run: () => invoke(() => onSearchThread(thread)),
      }));
  const visible: PaletteItem[] = [...commandItems, ...threadItems];
  const searchStatus = !searchQuery ? undefined
    : offline ? "Нет соединения. Поиск только среди загруженных чатов; результаты могут быть неполными."
      : !projects.length ? "Добавьте папку для поиска по истории чатов."
        : queryTooLong ? `Для поиска по всей истории сократите запрос до ${API_LIMITS.threadSearchQueryChars} символов. Пока показаны только загруженные чаты.`
          : searchLoading ? "Ищем чаты во всех папках… Пока показаны загруженные совпадения."
            : currentSearch?.failedProjectIds.length ? `Не удалось проверить папок: ${currentSearch.failedProjectIds.length}. Результаты неполные; повторите поиск.`
              : currentSearch?.hasMore ? `Показаны первые ${currentSearch.matches.length} чатов. Уточните запрос, чтобы найти остальные.`
                : projectsIncomplete ? `Найдено: ${currentSearch?.matches.length ?? 0}. История найдена в загруженных папках — остальные можно загрузить в сайдбаре.`
                  : `Найдено по истории: ${currentSearch?.matches.length ?? 0}.`;
  const visibleSignature = visible.map((item) => `${item.id}:${item.disabledReason ? "0" : "1"}`).join("|");
  useEffect(() => { setActiveIndex(firstEnabledIndex(visible)); }, [query, visibleSignature]);
  useEffect(() => {
    visible[activeIndex] && document.getElementById(`command-${visible[activeIndex].id}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, visible]);
  useEffect(() => {
    const token = overlayTokenRef.current;
    const unregisterOverlay = registerOverlay(token);
    const trapFocus = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || !isTopmostOverlay(token)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeRef.current();
      }
      if (event.key !== "Tab" || !paletteRef.current) return;
      const focusable = [...paletteRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])')];
      const first = focusable[0];
      const last = focusable.at(-1);
      if (first && last && event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (first && last && !event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", trapFocus);
    return () => {
      const restoreFocus = unregisterOverlay();
      window.removeEventListener("keydown", trapFocus);
      if (restoreFocus && previousFocusRef.current?.isConnected) previousFocusRef.current.focus();
    };
  }, []);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "ArrowDown" && visible.length) { event.preventDefault(); setActiveIndex((index) => moveEnabledIndex(visible, index, 1)); }
    if (event.key === "ArrowUp" && visible.length) { event.preventDefault(); setActiveIndex((index) => moveEnabledIndex(visible, index, -1)); }
    if (event.key === "Enter" && visible[activeIndex] && !visible[activeIndex].disabledReason) {
      event.preventDefault();
      visible[activeIndex].run();
    }
  };
  return (
    <div className="cc-palette-backdrop" onMouseDown={(event) => event.target === event.currentTarget && isTopmostOverlay(overlayTokenRef.current) && onClose()} role="presentation">
      <section ref={paletteRef} className="cc-palette" role="dialog" aria-modal="true" aria-label="Палитра команд">
        <label><Search size={18} /><input autoFocus value={query} role="combobox" aria-label="Поиск команд и чатов" aria-autocomplete="list" aria-expanded="true" aria-controls="ff-command-results" aria-activedescendant={visible[activeIndex] ? `command-${visible[activeIndex].id}` : undefined} onChange={(event) => setQuery(event.target.value)} onKeyDown={onKeyDown} placeholder="Введите команду или найдите чат…" /><kbd>esc</kbd></label>
        {searchStatus && <p role="status" aria-live="polite" style={{ margin: 0, padding: "9px 16px", fontSize: "0.75rem", color: "var(--cc-text-faint)", borderBottom: "1px solid var(--cc-line)", overflowWrap: "anywhere" }}>{searchStatus}</p>}
        <div className="cc-palette-results" id="ff-command-results" role="listbox" aria-label="Команды и чаты" aria-busy={searchLoading}>
          {visible.length ? visible.map((item, index) => <button type="button" role="option" aria-selected={index === activeIndex} aria-disabled={Boolean(item.disabledReason)} disabled={Boolean(item.disabledReason)} title={item.disabledReason} id={`command-${item.id}`} className={index === activeIndex ? "is-active" : ""} onMouseEnter={() => { if (!item.disabledReason) setActiveIndex(index); }} onClick={item.run} key={item.id}><span>{item.icon}</span><div><strong>{item.label}</strong><small>{item.detail}</small></div><ArrowRight size={14} /></button>) : <div className="cc-palette-empty">Подходящих команд нет</div>}
        </div>
        <footer><span><kbd>↵</kbd> открыть</span><span><kbd>esc</kbd> закрыть</span></footer>
      </section>
    </div>
  );
}

function RenameThreadDialog({ thread, offline, updating, onClose, onRename }: {
  thread: Thread;
  offline: boolean;
  updating: boolean;
  onClose: () => void;
  onRename: (title: string) => Promise<boolean>;
}): ReactNode {
  const [title, setTitle] = useState(thread.title);
  const [saving, setSaving] = useState(false);
  const mounted = useMountedRef();
  const normalized = title.trim();
  const length = Array.from(normalized).length;
  const busy = saving || updating;

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (offline || busy || length < 1 || length > API_LIMITS.threadTitleChars) return;
    setSaving(true);
    try {
      await onRename(normalized);
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  return (
    <Modal title="Переименовать чат" description="Название отображается в боковой панели и палитре команд." closeDisabled={busy} onClose={onClose}>
      <form className="cc-dialog-form" onSubmit={(event) => void submit(event)}>
        <label>
          <span>Название <small>{length}/{API_LIMITS.threadTitleChars}</small></span>
          <input value={title} onChange={(event) => setTitle(boundedInputForValidation(event.target.value, API_LIMITS.threadTitleChars))} autoFocus required disabled={busy} placeholder="Например, исправить авторизацию" />
        </label>
        <footer>
          <button type="button" className="cc-secondary-button" onClick={onClose} disabled={busy}>Отмена</button>
          <button type="submit" className="cc-primary-button" disabled={offline || busy || length < 1 || length > API_LIMITS.threadTitleChars}>{saving || updating ? <LoaderCircle className="cc-spin" size={14} /> : <Check size={14} />}Сохранить</button>
        </footer>
      </form>
    </Modal>
  );
}

function NewProjectDialog({ offline, onClose, onCreated, onError }: { offline: boolean; onClose: () => void; onCreated: (project: Project) => void; onError: (message: string) => void }): ReactNode {
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const mounted = useMountedRef();
  const nameLength = characterCount(name.trim());
  const pathLength = characterCount(path.trim());
  async function chooseFolder(): Promise<void> {
    if (picking || saving || offline) return;
    setPicking(true);
    try {
      const result = await api.pickDirectory();
      if (result.status === "selected" && mounted.current) {
        setPath(result.path);
        setName((current) => current || Array.from(fileName(result.path)).slice(0, API_LIMITS.projectNameChars).join(""));
      }
    } catch (cause) {
      if (mounted.current) onError(errorText(cause));
    } finally {
      if (mounted.current) setPicking(false);
    }
  }
  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!path.trim() || saving || offline || pathLength > API_LIMITS.pathChars || nameLength > API_LIMITS.projectNameChars) return;
    setSaving(true);
    try {
      const result = await api.createProject({ path: path.trim(), name: name.trim() || undefined });
      if (mounted.current) onCreated(result.project);
    } catch (cause) {
      if (mounted.current) onError(errorText(cause));
    } finally {
      if (mounted.current) setSaving(false);
    }
  }
  return (
    <Modal title="Добавить проект" description="Подключите ff к существующему локальному репозиторию." closeDisabled={saving || picking} onClose={onClose}>
      <form className="cc-dialog-form" onSubmit={(event) => void submit(event)}>
        <button type="button" className={`cc-folder-picker ${path ? "has-selection" : ""}`} onClick={() => void chooseFolder()} disabled={saving || picking || offline} autoFocus>
          <span className="cc-folder-picker-icon">{picking ? <LoaderCircle className="cc-spin" size={20} /> : <FolderGit2 size={20} />}</span>
          <span><strong>{picking ? "Открываем выбор папки…" : path ? fileName(path) : "Выбрать папку проекта"}</strong><small>{path || "Откроется системное окно Finder"}</small></span>
          <ArrowRight size={16} aria-hidden="true" />
        </button>
        <div className="cc-form-separator"><span>или укажите путь вручную</span></div>
        <label><span>Путь к репозиторию <small>{pathLength}/{API_LIMITS.pathChars}</small></span><input value={path} onChange={(event) => setPath(boundedInputForValidation(event.target.value, API_LIMITS.pathChars))} placeholder="/Users/you/code/payments" required disabled={saving || picking} /></label>
        <label><span>Название проекта <small>необязательно · {nameLength}/{API_LIMITS.projectNameChars}</small></span><input value={name} onChange={(event) => setName(boundedInputForValidation(event.target.value, API_LIMITS.projectNameChars))} placeholder="Сервис платежей" disabled={saving || picking} /></label>
        <div className="cc-dialog-note"><FolderGit2 size={15} /><span>ff работает прямо с этой рабочей копией. Для параллельных задач можно создавать отдельные Git worktree.</span></div>
        <footer><button type="button" className="cc-secondary-button" onClick={onClose} disabled={saving || picking}>Отмена</button><button type="submit" className="cc-primary-button" disabled={!path.trim() || saving || picking || offline || pathLength > API_LIMITS.pathChars || nameLength > API_LIMITS.projectNameChars}>{saving ? <LoaderCircle className="cc-spin" size={14} /> : <Plus size={14} />}Добавить проект</button></footer>
      </form>
    </Modal>
  );
}

function NewThreadDialog({ project, parentThread, providers, environments, threads, createThreadIntents, offline, onClose, onCreated, onError }: { project: Project; parentThread?: Thread; providers: ProviderInfo[]; environments: Environment[]; threads: Thread[]; createThreadIntents: ThreadCreateIntentRegistry; offline: boolean; onClose: () => void; onCreated: (result: CreateThreadResponse) => void; onError: (message: string) => void }): ReactNode {
  const { requestConfirmation, confirmationDialog } = useConfirmationDialog();
  const inheritedProvider = parentThread ? providers.find((item) => item.id === parentThread.providerId) : undefined;
  const initialProvider = inheritedProvider ?? healthyProvider(providers, project.defaultProviderId);
  const [providerId, setProviderId] = useState(initialProvider?.id ?? "");
  const provider = providers.find((item) => item.id === providerId);
  const defaultModel = provider?.models.find((item) => item.id === parentThread?.model)?.id
    ?? (provider && provider.id === project.defaultProviderId
      ? provider.models.find((item) => item.id === project.defaultModel)?.id
      : undefined)
    ?? provider?.models.find((item) => item.isDefault)?.id
    ?? provider?.models[0]?.id
    ?? "";
  const [model, setModel] = useState(defaultModel);
  const initialModelInfo = initialProvider?.models.find((item) => item.id === defaultModel);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
    initialModelInfo?.defaultReasoningEffort ?? "default",
  );
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("read_only");
  const [isolate, setIsolate] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mounted = useMountedRef();
  const titleLength = characterCount(title.trim());
  const promptLength = characterCount(prompt);
  const checkout = environments.find((environment) => environment.kind === "checkout");
  const inheritedEnvironment = parentThread ? environments.find((environment) => environment.id === parentThread.environmentId) : undefined;
  const sharedEnvironment = inheritedEnvironment ?? checkout;
  const modelInfo = provider?.models.find((item) => item.id === model);
  const supportedReasoningEfforts = modelInfo
    ? modelInfo.reasoningEfforts?.length ? modelInfo.reasoningEfforts : ["default" as const]
    : [];
  const providerReady = Boolean(provider?.health.ok && provider.models.length > 0);
  const modelValid = Boolean(modelInfo);
  const effortValid = Boolean(modelInfo && supportedReasoningEfforts.includes(reasoningEffort));
  const parentAvailable = !parentThread || parentThread.status !== "archived";
  const catalogError = !providerReady
    ? "Выбранный провайдер сейчас недоступен. Выберите другой."
    : !modelValid
      ? "Выбранная модель исчезла из каталога. Выберите доступную модель."
      : !effortValid
        ? "Выбранная глубина рассуждений больше не поддерживается этой моделью."
        : !parentAvailable
          ? "Родительская команда перемещена в архив. Восстановите её перед делегированием."
          : undefined;
  const sharedEnvironmentBusy = Boolean(!isolate && prompt.trim() && sharedEnvironment && threads.some((thread) =>
    thread.environmentId === sharedEnvironment.id
      && (thread.status === "running" || thread.status === "waiting_permission")
      && (permissionMode !== "read_only" || thread.permissionMode !== "read_only"),
  ));

  function chooseProvider(id: string): void {
    const next = providers.find((item) => item.id === id);
    if (!next?.health.ok) return;
    setProviderId(id);
    const nextModel = next.models.find((item) => item.isDefault) ?? next.models[0];
    setModel(nextModel?.id ?? "");
    setReasoningEffort(nextModel?.defaultReasoningEffort ?? "default");
  }

  function chooseModel(nextModelId: string): void {
    const nextModel = provider?.models.find((item) => item.id === nextModelId);
    if (!nextModel) return;
    setModel(nextModelId);
    setReasoningEffort(nextModel?.defaultReasoningEffort ?? "default");
  }

  async function choosePermission(next: PermissionMode): Promise<void> {
    if (next === "auto") {
      const confirmed = await requestConfirmation({
        title: "Включить полный доступ?",
        message: "Агент сможет без подтверждения изменять файлы и запускать команды внутри выбранной рабочей среды.",
        confirmLabel: "Включить полный доступ",
        tone: "warning",
      });
      if (!confirmed || !mounted.current) return;
    }
    setPermissionMode(next);
    if (next !== "read_only") setIsolate(true);
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!providerId || !model || savingRef.current || offline || sharedEnvironmentBusy || catalogError
      || titleLength > API_LIMITS.threadTitleChars || promptLength > API_LIMITS.messageChars) return;
    savingRef.current = true;
    setSaving(true);
    let lease: ThreadCreateIntentLease | undefined;
    try {
      const input: CreateThreadBody = {
        projectId: project.id,
        providerId,
        model,
        permissionMode,
        reasoningEffort,
        mode: parentThread ? undefined : "chief",
        isolate,
        parentId: parentThread?.id,
        title: title.trim() || undefined,
        prompt: prompt.trim() || undefined,
      };
      lease = await createThreadIntents.claim(input);
      const result = await api.createThread(withThreadCreateClientRequestId(input, lease));
      createThreadIntents.forget(lease);
      if (mounted.current) onCreated(result);
    } catch (cause) {
      if (lease) settleThreadCreateFailure(createThreadIntents, lease, cause);
      if (mounted.current) onError(errorText(cause));
    } finally {
      savingRef.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  return (
    <>
    <Modal
      title={parentThread ? "Делегировать дочернему агенту" : "Создать команду агентов"}
      description={parentThread ? `Создать отдельного исполнителя внутри команды «${threadTitle(parentThread)}».` : `Создать постоянного руководителя и дерево дочерних агентов для ${project.name}.`}
      wide
      closeDisabled={saving}
      onClose={onClose}
    >
      <form className="cc-dialog-form" onSubmit={(event) => void submit(event)}>
        <div className="cc-delegation-banner">
          {parentThread ? <GitFork size={17} /> : <Orbit size={18} />}
          <div>
            <strong>{parentThread ? "Отдельный параллельный исполнитель" : "Руководитель с делегированием"}</strong>
            <span>{parentThread ? "Дочерний агент связан с этой командой, использует выбранную рабочую среду и может иметь собственную модель." : providerId === "glm" ? "Руководитель GLM умеет сам создавать дочерних агентов и ждать их результаты. Делегировать можно и из шапки команды." : "Для Grok дочерние агенты создаются вручную из шапки команды; их состояние и результаты остаются в дереве команды."}</span>
          </div>
        </div>
        <fieldset className="cc-provider-picker"><legend>Провайдер</legend>{providers.map((item) => <button type="button" className={item.id === providerId ? "is-selected" : ""} aria-pressed={item.id === providerId} disabled={saving || !item.health.ok || item.models.length === 0} onClick={() => chooseProvider(item.id)} key={item.id}><span className="cc-provider-logo">{item.kind === "native" ? "GL" : "x"}</span><div><strong>{item.name}</strong><small title={providerHealthDetail(item.health.detail)}>{item.models.length ? providerConnectionSummary(item) : "Нет доступных моделей"}</small></div><i className={item.models.length ? providerHealthTone(item) : "is-down"}>{providerHealthLabel(item)}</i>{item.id === providerId ? <Check size={15} /> : null}</button>)}</fieldset>
        {catalogError ? <div className="cc-dialog-note is-warning" role="status"><AlertTriangle size={15} /><span>{catalogError}</span></div> : null}
        <div className="cc-form-grid cc-form-grid-three">
          <label><span>Модель</span><SelectMenu placement="down" className="cc-form-select-menu" value={model} options={(provider?.models ?? []).map((item) => ({ value: item.id, label: item.name, description: item.isDefault ? "По умолчанию" : undefined }))} onChange={chooseModel} ariaLabel="Модель агента" disabled={saving} icon={<Bot size={15} />} /></label>
          <label><span>Глубина рассуждений</span><SelectMenu placement="down" className="cc-form-select-menu" value={reasoningEffort} options={supportedReasoningEfforts.map((effort) => ({ value: effort, label: reasoningEffortLabel(effort, providerId), description: reasoningEffortDescription(effort, providerId) }))} onChange={(value) => setReasoningEffort(value as ReasoningEffort)} ariaLabel="Глубина рассуждений агента" disabled={saving || (supportedReasoningEfforts.length < 2 && effortValid)} icon={<Gauge size={15} />} /></label>
          <label><span>Режим доступа</span><SelectMenu placement="down" className="cc-form-select-menu" value={permissionMode} options={[{ value: "read_only", label: "Только чтение", description: "Безопасно для параллельной работы" }, { value: "ask", label: "Спрашивать", description: "Подтверждать каждое изменение" }, { value: "accept_edits", label: "Принимать правки", description: "Изменения файлов без запроса" }, { value: "auto", label: "Полный доступ", description: "Без подтверждений" }]} onChange={(value) => void choosePermission(value as PermissionMode)} ariaLabel="Режим доступа агента" disabled={saving} icon={permissionMode === "auto" ? <Zap size={14} /> : <LockKeyhole size={14} />} /></label>
        </div>
        <label><span>{parentThread ? "Название дочерней задачи" : "Цель команды"} <small>необязательно · {titleLength}/{API_LIMITS.threadTitleChars}</small></span><input value={title} onChange={(event) => setTitle(boundedInputForValidation(event.target.value, API_LIMITS.threadTitleChars))} placeholder={parentThread ? "Проверить тесты аутентификации" : "Организовать рефакторинг аутентификации"} disabled={saving} /></label>
        <label><span>{parentThread ? "Поручение" : "Первая инструкция"} <small>необязательно · {promptLength}/{API_LIMITS.messageChars}</small></span><textarea value={prompt} onChange={(event) => setPrompt(boundedInputForValidation(event.target.value, API_LIMITS.messageChars))} rows={4} placeholder={parentThread ? "Опишите одну ограниченную задачу, условия и ожидаемый результат…" : "Опишите результат, ограничения и как руководителю координировать работу…"} disabled={saving} /></label>
        <div className="cc-switch-row"><button type="button" role="switch" aria-label="Использовать изолированный worktree" aria-checked={isolate} className={isolate ? "is-on" : ""} onClick={() => setIsolate((value) => !value)} disabled={saving}><i /></button><span><strong>Изолированный worktree</strong><small>{isolate ? "Агент получит собственную ветку и рабочую папку. В репозитории должен быть хотя бы один коммит." : parentThread ? "Выключено: дочерний агент использует рабочую среду родителя. Модель и глубина выбираются независимо." : "Выключено: руководитель использует основную рабочую копию. Для изменений кода лучше включить изоляцию."}</small></span></div>
        {permissionMode !== "read_only" && !isolate ? <div className="cc-dialog-note is-warning"><AlertTriangle size={15} /><span>Агенту, изменяющему файлы, нужен эксклюзивный доступ к общей рабочей копии. Изолированный worktree безопаснее и работает независимо.</span></div> : null}
        {permissionMode === "auto" ? <div className="cc-dialog-note is-warning"><Zap size={15} /><span>Полный доступ автономен: агент изменяет файлы и запускает команды без подтверждений внутри своей рабочей среды.</span></div> : null}
        {sharedEnvironmentBusy ? <div className="cc-dialog-note is-warning"><AlertTriangle size={15} /><span>Общая рабочая копия занята другим изменяющим запуском. Дождитесь его завершения или включите изолированный worktree.</span></div> : null}
        <footer><button type="button" className="cc-secondary-button" onClick={onClose} disabled={saving}>Отмена</button><button type="submit" className="cc-primary-button" disabled={!providerId || !model || saving || offline || sharedEnvironmentBusy || Boolean(catalogError) || titleLength > API_LIMITS.threadTitleChars || promptLength > API_LIMITS.messageChars} title={catalogError}>{saving ? <LoaderCircle className="cc-spin" size={14} /> : parentThread ? <GitFork size={14} /> : <CirclePlus size={14} />}{parentThread ? (prompt.trim() ? "Делегировать и запустить" : "Создать дочернего агента") : (prompt.trim() ? "Создать и запустить команду" : "Создать команду")}</button></footer>
      </form>
    </Modal>
    {confirmationDialog}
    </>
  );
}

function ProjectSettingsDialog({ project, providers, environments, threads, offline, onClose, onSaved, onEnvironmentDeleted, onCreateChat, onDeleted, onError }: {
  project: Project;
  providers: ProviderInfo[];
  environments: Environment[];
  threads: Thread[];
  offline: boolean;
  onClose: () => void;
  onSaved: (project: Project) => void;
  onEnvironmentDeleted: (environmentId: string) => void;
  onCreateChat: (environmentId: string) => void;
  onDeleted: (projectId: string) => void;
  onError: (message: string, kind?: Notice["kind"]) => void;
}): ReactNode {
  const { requestConfirmation, confirmationDialog } = useConfirmationDialog();
  const initial = healthyProvider(providers, project.defaultProviderId);
  const [name, setName] = useState(project.name);
  const [providerId, setProviderId] = useState(project.defaultProviderId ?? initial?.id ?? "");
  const currentProvider = providers.find((provider) => provider.id === providerId);
  const [model, setModel] = useState(project.defaultModel ?? currentProvider?.models.find((item) => item.isDefault)?.id ?? currentProvider?.models[0]?.id ?? "");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [removingEnvironment, setRemovingEnvironment] = useState<string>();
  const [revealingPath, setRevealingPath] = useState<string>();
  const mounted = useMountedRef();
  const busy = saving || deleting || Boolean(removingEnvironment);
  const nameLength = characterCount(name.trim());
  const worktrees = environments.filter((environment) => environment.kind === "worktree");
  const providerReady = Boolean(currentProvider?.health.ok && currentProvider.models.some((item) => item.id === model));
  const defaultsChanged = providerId !== (project.defaultProviderId ?? "") || model !== (project.defaultModel ?? "");
  const defaultsValid = !defaultsChanged || providerReady;
  const hasActiveThreads = threads.some((thread) => thread.status === "running" || thread.status === "waiting_permission");
  function changeProvider(id: string): void {
    setProviderId(id);
    const next = providers.find((provider) => provider.id === id);
    setModel(next?.models.find((item) => item.isDefault)?.id ?? next?.models[0]?.id ?? "");
  }
  async function reveal(path: string): Promise<void> {
    if (offline || revealingPath) return;
    setRevealingPath(path);
    try {
      await api.revealPath(path);
      if (mounted.current) onError("Папка показана в Finder", "success");
    } catch (cause) {
      if (mounted.current) onError(errorText(cause));
    } finally {
      if (mounted.current) setRevealingPath(undefined);
    }
  }
  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!name.trim() || nameLength > API_LIMITS.projectNameChars || busy || offline || !defaultsValid) return;
    setSaving(true);
    try {
      const updated = await api.updateProject(project.id, {
        name: name.trim(),
        ...(defaultsChanged && providerReady ? { defaultProviderId: providerId, defaultModel: model } : {}),
      });
      if (mounted.current) onSaved(updated);
    } catch (cause) {
      if (mounted.current) onError(errorText(cause));
    } finally {
      if (mounted.current) setSaving(false);
    }
  }
  async function remove(): Promise<void> {
    if (busy || offline || worktrees.length > 0 || hasActiveThreads) return;
    const confirmed = await requestConfirmation({
      title: "Удалить проект из ff?",
      message: `Проект «${project.name}», его чаты и метаданные будут удалены из ff. Файлы репозитория останутся на диске.`,
      confirmLabel: "Удалить проект",
      tone: "danger",
    });
    if (!confirmed || !mounted.current) return;
    setDeleting(true);
    try {
      await api.deleteProject(project.id);
      if (mounted.current) onDeleted(project.id);
    } catch (cause) {
      if (mounted.current) onError(errorText(cause));
    } finally {
      if (mounted.current) setDeleting(false);
    }
  }
  async function removeWorktree(environment: Environment): Promise<void> {
    const references = threads.filter((thread) => thread.environmentId === environment.id);
    if (references.length || busy || offline) return;
    const confirmed = await requestConfirmation({
      title: "Удалить worktree?",
      message: `Worktree «${environment.branch ?? environment.path}» будет удалён. Если в папке есть незакоммиченные изменения, Git безопасно отклонит операцию.`,
      confirmLabel: "Удалить worktree",
      tone: "danger",
    });
    if (!confirmed || !mounted.current) return;
    setRemovingEnvironment(environment.id);
    try {
      await api.deleteEnvironment(environment.id);
      if (mounted.current) onEnvironmentDeleted(environment.id);
    } catch (cause) {
      if (mounted.current) onError(errorText(cause));
    } finally {
      if (mounted.current) setRemovingEnvironment(undefined);
    }
  }
  return (
    <>
    <Modal title="Настройки проекта" description={project.path} closeDisabled={busy} onClose={onClose}>
      <form className="cc-dialog-form" onSubmit={(event) => void submit(event)}>
        <div className="cc-settings-path"><FolderGit2 size={16} /><code title={project.path}>{project.path}</code><button type="button" onClick={() => void reveal(project.path)} disabled={offline || Boolean(revealingPath)}>{revealingPath === project.path ? <LoaderCircle className="cc-spin" size={14} /> : <FolderOpen size={14} />}Показать в Finder</button></div>
        <label><span>Название <small>{nameLength}/{API_LIMITS.projectNameChars}</small></span><input value={name} onChange={(event) => setName(boundedInputForValidation(event.target.value, API_LIMITS.projectNameChars))} autoFocus required disabled={busy} /></label>
        <div className="cc-form-grid">
          <label><span>Провайдер по умолчанию</span><SelectMenu placement="down" className="cc-form-select-menu" value={providerId} options={providers.map((provider) => ({ value: provider.id, label: provider.name, description: !provider.health.ok ? "Недоступен" : provider.models.length === 0 ? "Нет моделей" : providerHealthDetail(provider.health.detail), disabled: !provider.health.ok || provider.models.length === 0 }))} onChange={changeProvider} ariaLabel="Провайдер по умолчанию" disabled={busy} icon={<Bot size={15} />} /></label>
          <label><span>Модель по умолчанию</span><SelectMenu placement="down" className="cc-form-select-menu" value={model} options={(currentProvider?.models ?? []).map((item) => ({ value: item.id, label: item.name, description: item.isDefault ? "По умолчанию провайдера" : undefined }))} onChange={setModel} ariaLabel="Модель по умолчанию" disabled={busy} icon={<Bot size={15} />} /></label>
        </div>
        {!providerReady ? <div className="cc-dialog-note is-warning"><AlertTriangle size={15} /><span>{defaultsChanged ? "Чтобы изменить модель по умолчанию, выберите доступного провайдера и модель." : "Провайдер по умолчанию сейчас недоступен. Название проекта всё равно можно сохранить."}</span></div> : null}
        <section className="cc-worktree-settings">
          <header><div><strong>Управляемые worktree</strong><span>Сначала удалите связанные чаты. Папки с изменениями никогда не удаляются принудительно.</span></div><b>{worktrees.length}</b></header>
          {worktrees.length ? worktrees.map((environment) => {
            const references = threads.filter((thread) => thread.environmentId === environment.id);
            return <div className="cc-worktree-row" key={environment.id}><GitBranch size={14} /><div><strong>{environment.branch ?? "Отсоединённый worktree"}</strong><code title={environment.path}>{environment.path}</code></div><span className="cc-worktree-actions"><button type="button" onClick={() => onCreateChat(environment.id)} disabled={busy || offline} title="Создать обычный чат в этом worktree"><MessageSquarePlus size={13} />Новый чат</button><button type="button" onClick={() => void reveal(environment.path)} disabled={offline || Boolean(revealingPath)}>{revealingPath === environment.path ? <LoaderCircle className="cc-spin" size={13} /> : <FolderOpen size={13} />}Открыть</button>{references.length ? <em>{references.length} чат.</em> : <button type="button" className="is-danger" onClick={() => void removeWorktree(environment)} disabled={busy || offline}>{removingEnvironment === environment.id ? <LoaderCircle className="cc-spin" size={13} /> : <Trash2 size={13} />}Удалить</button>}</span></div>;
          }) : <p>Управляемых worktree пока нет. Чаты используют основную рабочую копию.</p>}
        </section>
        <div className="cc-settings-danger"><div><strong>Удалить проект</strong><span>{worktrees.length ? `Сначала удалите управляемые worktree: ${worktrees.length}.` : hasActiveThreads ? "Остановите активные чаты перед удалением проекта." : "Чаты и метаданные ff будут удалены. Файлы репозитория останутся на диске."}</span></div><button type="button" onClick={() => void remove()} disabled={busy || offline || worktrees.length > 0 || hasActiveThreads}>{deleting ? <LoaderCircle className="cc-spin" size={13} /> : <Trash2 size={13} />}Удалить</button></div>
        <footer><button type="button" className="cc-secondary-button" onClick={onClose} disabled={busy}>Отмена</button><button type="submit" className="cc-primary-button" disabled={!name.trim() || nameLength > API_LIMITS.projectNameChars || busy || offline || !defaultsValid} title={!defaultsValid ? "Выберите доступную модель либо верните прежние настройки по умолчанию" : undefined}>{saving ? <LoaderCircle className="cc-spin" size={14} /> : <Check size={14} />}Сохранить изменения</button></footer>
      </form>
    </Modal>
    {confirmationDialog}
    </>
  );
}

function ProviderConnectionsDialog({ offline, onClose, onRefreshProviders }: { offline: boolean; onClose: () => void; onRefreshProviders: () => Promise<unknown> }): ReactNode {
  const mounted = useMountedRef();
  const [connections, setConnections] = useState<ProviderConnectionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string>();
  const refresh = useCallback(async (): Promise<void> => {
    const result = await api.providerConnections();
    if (!mounted.current) return;
    setConnections(result.connections);
    setLoading(false);
    setLoadError(undefined);
  }, [mounted]);
  const retry = useCallback((): void => {
    setLoading(true);
    setLoadError(undefined);
    void refresh().catch(() => {
      if (!mounted.current) return;
      setLoading(false);
      setLoadError("Не удалось получить состояние подключений. Повторите попытку.");
    });
  }, [mounted, refresh]);
  useEffect(() => {
    retry();
  }, [retry]);
  const changed = useCallback(async (): Promise<void> => {
    await Promise.all([refresh(), onRefreshProviders()]);
  }, [onRefreshProviders, refresh]);
  return <Modal title="Подключения провайдеров" description="Ключи хранятся отдельно от проекта и никогда не показываются снова." onClose={onClose}>
    {loading ? <LoadingRows count={2} /> : loadError ? <div className="cc-dialog-note is-warning"><AlertTriangle size={15} /><span>{loadError}</span><button type="button" className="cc-secondary-button" onClick={retry}>Повторить</button></div> : <ProviderConnections offline={offline} connections={connections} onChanged={changed} />}
  </Modal>;
}
