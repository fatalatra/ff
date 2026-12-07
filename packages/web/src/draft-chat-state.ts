import type { PermissionMode, ReasoningEffort } from "@ff/shared";
import { ApiError } from "./api.js";
import type { StorageLike } from "./safe-storage.js";

/** A registry, rather than one global draft, keeps an in-flight request from
 * being mistaken for the next explicit "New chat" action. */
export const DRAFT_CHAT_STATE_KEY = "ff:new-chat-context:v2";
const LEGACY_DRAFT_CHAT_STATE_KEY = "ff:new-chat-context:v1";
const REGISTRY_VERSION: 2 = 2;
/** Guard parsing and writes without silently dropping a saved pending request. */
const MAX_DRAFT_REGISTRY_CHARS = 1_000_000;

export interface DraftChatCreateOptions {
  clientRequestId?: string;
  /** Empty deliberately means a personal chat without a local project. */
  projectId: string;
  isolate?: boolean;
  environmentId?: string;
  prompt: string;
  providerId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  permissionMode: PermissionMode;
}

export interface DraftChatState {
  /** Stable local identity. It never doubles as the API request ID. */
  id: string;
  prompt: string;
  projectId: string;
  environmentValue: string;
  modelChoice?: string;
  effort?: ReasoningEffort;
  permissionMode: PermissionMode;
  pending?: DraftChatCreateOptions;
}

export interface DraftChatRegistry {
  version: typeof REGISTRY_VERSION;
  /** Undefined means the user is viewing a saved chat, not a draft screen. */
  activeId?: string;
  drafts: Record<string, DraftChatState>;
}

export interface StartDraftChatOptions {
  projectId?: string;
  environmentValue?: string;
}

const permissions: readonly string[] = ["ask", "accept_edits", "auto", "read_only"];
const efforts: readonly string[] = ["default", "none", "low", "medium", "high", "xhigh"];

function draftId(): string {
  return globalThis.crypto?.randomUUID?.()
    ?? `draft-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function validPending(value: unknown): value is DraftChatCreateOptions {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  // `projectId: ""` is an intentional, durable identity for an ordinary
  // chat. Do not turn it into a missing/corrupt pending request on reload.
  return typeof item.projectId === "string"
    && ["prompt", "providerId", "model"].every((key) => typeof item[key] === "string" && item[key] !== "")
    && typeof item.reasoningEffort === "string" && efforts.includes(item.reasoningEffort)
    && typeof item.permissionMode === "string" && permissions.includes(item.permissionMode)
    && (item.environmentId === undefined || typeof item.environmentId === "string")
    && (item.isolate === undefined || typeof item.isolate === "boolean")
    && (item.clientRequestId === undefined || (typeof item.clientRequestId === "string" && item.clientRequestId.length > 0 && item.clientRequestId.length <= 128))
    && !(item.isolate && item.environmentId);
}

function validDraft(value: unknown, expectedId?: string): value is DraftChatState {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === "string" && item.id.length > 0 && (expectedId === undefined || item.id === expectedId)
    && typeof item.prompt === "string" && typeof item.projectId === "string" && typeof item.environmentValue === "string"
    && typeof item.permissionMode === "string" && permissions.includes(item.permissionMode)
    && (item.modelChoice === undefined || typeof item.modelChoice === "string")
    && (item.effort === undefined || (typeof item.effort === "string" && efforts.includes(item.effort)))
    && (item.pending === undefined || validPending(item.pending));
}

function parseRegistry(value: string): DraftChatRegistry | undefined {
  try {
    const parsed = JSON.parse(value) as Partial<DraftChatRegistry> | null;
    if (!parsed || parsed.version !== REGISTRY_VERSION || !parsed.drafts || typeof parsed.drafts !== "object"
      || (parsed.activeId !== undefined && typeof parsed.activeId !== "string")) return undefined;
    const drafts = parsed.drafts as Record<string, unknown>;
    if (!Object.entries(drafts).every(([id, draft]) => validDraft(draft, id))) return undefined;
    if (parsed.activeId && !drafts[parsed.activeId]) return undefined;
    return { version: REGISTRY_VERSION, activeId: parsed.activeId, drafts: drafts as Record<string, DraftChatState> };
  } catch { return undefined; }
}

type StoredRegistry = { kind: "missing" } | { kind: "ready"; registry: DraftChatRegistry } | { kind: "corrupt"; raw: string };

function readStoredRegistry(storage: StorageLike): StoredRegistry {
  const raw = storage.getItem(DRAFT_CHAT_STATE_KEY);
  if (raw === null) return { kind: "missing" };
  // Do not parse a potentially hostile, unbounded value. Leave it intact so
  // the recovery screen can copy it before an explicit reset.
  if (raw.length > MAX_DRAFT_REGISTRY_CHARS) return { kind: "corrupt", raw };
  const registry = parseRegistry(raw);
  return registry ? { kind: "ready", registry } : { kind: "corrupt", raw };
}

function legacyDraft(storage: StorageLike): DraftChatState | undefined {
  try {
    const legacy = JSON.parse(storage.getItem(LEGACY_DRAFT_CHAT_STATE_KEY) ?? "null") as Record<string, unknown> | null;
    if (!legacy || typeof legacy !== "object") return undefined;
    const draft: DraftChatState = { ...legacy, id: draftId() } as DraftChatState;
    return validDraft(draft) ? draft : undefined;
  } catch { return undefined; }
}

/** Read a registry without creating a draft as a side effect. */
export function loadDraftChatRegistry(storage: StorageLike): DraftChatRegistry {
  const stored = readStoredRegistry(storage);
  if (stored.kind === "ready") return stored.registry;
  // A corrupt v2 entry must never be replaced implicitly: it may contain a
  // pending request whose client ID is the only safe recovery key.
  if (stored.kind === "corrupt") return { version: REGISTRY_VERSION, drafts: {} };
  // Migrate the old singleton only when it is valid. A malformed old value
  // must never turn into a dispatchable request.
  const draft = legacyDraft(storage);
  if (!draft) return { version: REGISTRY_VERSION, drafts: {} };
  const migrated = { version: REGISTRY_VERSION, activeId: draft.id, drafts: { [draft.id]: draft } };
  storage.setItem(DRAFT_CHAT_STATE_KEY, JSON.stringify(migrated));
  return migrated;
}

function saveRegistry(storage: StorageLike, registry: DraftChatRegistry): boolean {
  if (readStoredRegistry(storage).kind === "corrupt") return false;
  const encoded = JSON.stringify(registry);
  // Never prune a draft, especially an in-flight one, to make the registry
  // fit. The caller retains in-memory text and reports the persistence limit.
  if (encoded.length > MAX_DRAFT_REGISTRY_CHARS) return false;
  storage.setItem(DRAFT_CHAT_STATE_KEY, encoded);
  return true;
}

export function draftChatStorageRecovery(storage: StorageLike): string | undefined {
  const stored = readStoredRegistry(storage);
  return stored.kind === "corrupt" ? stored.raw : undefined;
}

/** Explicit only: callers show the raw value first, then let the user reset. */
export function resetDraftChatStorage(storage: StorageLike): void {
  storage.removeItem(DRAFT_CHAT_STATE_KEY);
}

export function startDraftChat(storage: StorageLike, options: StartDraftChatOptions = {}): DraftChatState | undefined {
  if (draftChatStorageRecovery(storage) !== undefined) return undefined;
  const registry = loadDraftChatRegistry(storage);
  const state: DraftChatState = {
    id: draftId(),
    prompt: "",
    // An unscoped command is deliberately unbound. It must not inherit the
    // project/worktree of a previous saved chat or draft.
    projectId: options.projectId ?? "",
    environmentValue: options.environmentValue ?? "__project_checkout__",
    permissionMode: "ask",
  };
  if (!saveRegistry(storage, { ...registry, activeId: state.id, drafts: { ...registry.drafts, [state.id]: state } })) return undefined;
  return state;
}

export function activateDraftChat(storage: StorageLike, id: string): DraftChatState | undefined {
  if (draftChatStorageRecovery(storage) !== undefined) return undefined;
  const registry = loadDraftChatRegistry(storage);
  const draft = registry.drafts[id];
  if (!draft) return undefined;
  saveRegistry(storage, { ...registry, activeId: id });
  return draft;
}

export function deactivateDraftChat(storage: StorageLike, id?: string): void {
  const registry = loadDraftChatRegistry(storage);
  if (id && registry.activeId !== id) return;
  if (!registry.activeId) return;
  saveRegistry(storage, { ...registry, activeId: undefined });
}

export function listDraftChatStates(storage: StorageLike, exceptId?: string): DraftChatState[] {
  return Object.values(loadDraftChatRegistry(storage).drafts)
    .filter((draft) => draft.id !== exceptId)
    // Pending recovery deserves the first, most visible position.
    .sort((left, right) => Number(Boolean(right.pending)) - Number(Boolean(left.pending)));
}

export function loadDraftChatState(storage: StorageLike, id?: string): DraftChatState | undefined {
  const registry = loadDraftChatRegistry(storage);
  return registry.drafts[id ?? registry.activeId ?? ""];
}

export function saveDraftChatState(storage: StorageLike, value: DraftChatState): boolean {
  if (!validDraft(value) || draftChatStorageRecovery(storage) !== undefined) return false;
  const registry = loadDraftChatRegistry(storage);
  return saveRegistry(storage, { ...registry, activeId: registry.activeId ?? value.id, drafts: { ...registry.drafts, [value.id]: value } });
}

/** Never clear a different/newer request that was entered after navigation. */
export function settleDraftChatRequest(storage: StorageLike, draftId: string, request: DraftChatCreateOptions, success: boolean): void {
  if (draftChatStorageRecovery(storage) !== undefined) return;
  const registry = loadDraftChatRegistry(storage);
  const state = registry.drafts[draftId];
  if (!state?.pending || JSON.stringify(state.pending) !== JSON.stringify(request)) return;
  const drafts = { ...registry.drafts };
  if (success) delete drafts[draftId];
  else drafts[draftId] = { ...state, pending: undefined };
  saveRegistry(storage, { ...registry, activeId: success && registry.activeId === draftId ? undefined : registry.activeId, drafts });
}

/** Only proven pre-admission rejections of a first attempt permit changing its payload. */
export function canEditAfterDraftFailure(cause: unknown, wasPending: boolean): boolean {
  if (wasPending || !(cause instanceof ApiError) || cause.status < 400 || cause.status >= 500) return false;
  const code = cause.code ?? "";
  if (cause.status === 404 && code === "not_found" && cause.path === "/api/threads") return true;
  return [
    "invalid_request", "invalid_json", "invalid_workspace", "invalid_thread_title", "invalid_provider", "invalid_model", "invalid_reasoning_effort",
    "invalid_parent", "invalid_thread_mode", "invalid_permission_mode", "invalid_environment", "invalid_files", "invalid_file",
    "workspace_busy", "environment_in_use", "environment_deleting", "environment_unavailable",
    "project_not_found", "environment_not_found", "provider_not_found", "provider_unavailable",
    "unknown_provider", "model_not_found", "model_unavailable", "unsupported_model", "body_too_large",
  ].includes(code);
}
