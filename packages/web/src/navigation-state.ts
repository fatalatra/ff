import type { Environment, Thread } from "@ff/shared";
import type { ThreadTreeNode } from "./thread-tree.js";

export const SIDEBAR_MIN_WIDTH = 240;
export const SIDEBAR_MAX_WIDTH = 460;
export const SIDEBAR_DEFAULT_WIDTH = 260;

const COLLAPSED_STATE_VERSION = 1;
const MAX_COLLAPSED_IDS_PER_KIND = 5_000;
const MAX_NAVIGATION_ID_LENGTH = 256;

/** Keep a persisted or pointer-derived sidebar width inside the supported rail. */
export function clampSidebarWidth(value: unknown, fallback = SIDEBAR_DEFAULT_WIDTH): number {
  const safeFallback = typeof fallback === "number" && Number.isFinite(fallback)
    ? Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(fallback)))
    : SIDEBAR_DEFAULT_WIDTH;
  if (typeof value !== "number" || !Number.isFinite(value)) return safeFallback;
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(value)));
}

/** Parse the intentionally simple localStorage representation without coercing junk. */
export function parsePersistedSidebarWidth(
  raw: string | null | undefined,
  fallback = SIDEBAR_DEFAULT_WIDTH,
): number {
  if (raw === null || raw === undefined) return clampSidebarWidth(fallback);
  const trimmed = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/u.test(trimmed)) return clampSidebarWidth(fallback);
  return clampSidebarWidth(Number(trimmed), fallback);
}

export function serializeSidebarWidth(value: unknown): string {
  return String(clampSidebarWidth(value));
}

export function parsePersistedSidebarOpen(
  raw: string | null | undefined,
  fallback = true,
): boolean {
  if (raw === null || raw === undefined) return fallback;
  switch (raw.trim().toLowerCase()) {
    case "true":
    case "1":
    case "open":
      return true;
    case "false":
    case "0":
    case "closed":
      return false;
    default:
      return fallback;
  }
}

export function serializeSidebarOpen(open: boolean): string {
  return open ? "true" : "false";
}

export interface CollapsedNavigationState {
  projectIds: Set<string>;
  environmentIds: Set<string>;
  threadIds: Set<string>;
}

interface StoredCollapsedNavigationState {
  version: typeof COLLAPSED_STATE_VERSION;
  projectIds: string[];
  environmentIds: string[];
  threadIds: string[];
}

export function emptyCollapsedNavigationState(): CollapsedNavigationState {
  return {
    projectIds: new Set(),
    environmentIds: new Set(),
    threadIds: new Set(),
  };
}

function validNavigationId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_NAVIGATION_ID_LENGTH
    && value === value.trim()
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function parseIdSet(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set();
  const result = new Set<string>();
  for (const candidate of value) {
    if (result.size >= MAX_COLLAPSED_IDS_PER_KIND) break;
    if (validNavigationId(candidate)) result.add(candidate);
  }
  return result;
}

/**
 * Decode collapsed rows defensively. Unsupported future versions fail closed to
 * the empty state, so a bad preference can never make navigation disappear.
 */
export function parseCollapsedNavigationState(
  raw: string | null | undefined,
): CollapsedNavigationState {
  if (!raw) return emptyCollapsedNavigationState();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return emptyCollapsedNavigationState();
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== undefined && record.version !== COLLAPSED_STATE_VERSION) {
      return emptyCollapsedNavigationState();
    }
    return {
      projectIds: parseIdSet(record.projectIds),
      environmentIds: parseIdSet(record.environmentIds),
      threadIds: parseIdSet(record.threadIds),
    };
  } catch {
    return emptyCollapsedNavigationState();
  }
}

function sortedPersistableIds(values: ReadonlySet<string>): string[] {
  const result: string[] = [];
  for (const value of values) {
    if (result.length >= MAX_COLLAPSED_IDS_PER_KIND) break;
    if (validNavigationId(value)) result.push(value);
  }
  return result.sort((first, second) => first.localeCompare(second));
}

export function serializeCollapsedNavigationState(state: CollapsedNavigationState): string {
  const stored: StoredCollapsedNavigationState = {
    version: COLLAPSED_STATE_VERSION,
    projectIds: sortedPersistableIds(state.projectIds),
    environmentIds: sortedPersistableIds(state.environmentIds),
    threadIds: sortedPersistableIds(state.threadIds),
  };
  return JSON.stringify(stored);
}

export interface NavigationEnvironmentItem {
  kind: "environment";
  environmentId: string;
  /** Missing environments remain navigable under their opaque id. */
  environment?: Environment;
  nodes: ThreadTreeNode[];
}

/**
 * Keep the environment level stable when filtering or adding a second chat.
 * Children remain under their parent team, even when they use another worktree.
 */
export function groupThreadForestByEnvironment(
  forest: readonly ThreadTreeNode[],
  environments: readonly Environment[],
): NavigationEnvironmentItem[] {
  const environmentById = new Map<string, Environment>();
  for (const environment of environments) {
    if (!environmentById.has(environment.id)) environmentById.set(environment.id, environment);
  }

  const nodesByEnvironment = new Map<string, ThreadTreeNode[]>();
  for (const node of forest) {
    const environmentId = node.thread.environmentId;
    const siblings = nodesByEnvironment.get(environmentId);
    if (siblings) siblings.push(node);
    else nodesByEnvironment.set(environmentId, [node]);
  }

  const emitted = new Set<string>();
  const result: NavigationEnvironmentItem[] = [];
  for (const node of forest) {
    const environmentId = node.thread.environmentId;
    if (emitted.has(environmentId)) continue;
    emitted.add(environmentId);
    const nodes = nodesByEnvironment.get(environmentId) ?? [node];
    const candidate = environmentById.get(environmentId);
    const environment = candidate?.projectId === node.thread.projectId ? candidate : undefined;
    result.push({ kind: "environment", environmentId, ...(environment ? { environment } : {}), nodes });
  }
  return result;
}

export interface NavigationExpansionPath {
  /** Ordered from the outermost reachable ancestor to the selected thread. */
  projectIds: string[];
  /** Ordered from the outermost reachable ancestor to the selected thread. */
  environmentIds: string[];
  /** Thread ancestors only, root first; the selected thread itself is omitted. */
  threadIds: string[];
}

function uniqueInOrder(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/** Resolve ancestors without trusting parentId data to be acyclic or complete. */
export function navigationExpansionPath(
  threads: readonly Thread[],
  selectedThreadId: string | null | undefined,
): NavigationExpansionPath {
  if (!selectedThreadId) return { projectIds: [], environmentIds: [], threadIds: [] };
  const byId = new Map<string, Thread>();
  for (const thread of threads) {
    if (!byId.has(thread.id)) byId.set(thread.id, thread);
  }
  const selected = byId.get(selectedThreadId);
  if (!selected) return { projectIds: [], environmentIds: [], threadIds: [] };

  const lineage: Thread[] = [selected];
  const visited = new Set([selected.id]);
  let parentId = selected.parentId;
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    lineage.push(parent);
    parentId = parent.parentId;
  }
  lineage.reverse();

  return {
    projectIds: uniqueInOrder(lineage.map((thread) => thread.projectId)),
    environmentIds: uniqueInOrder(lineage.map((thread) => thread.environmentId)),
    threadIds: lineage.slice(0, -1).map((thread) => thread.id),
  };
}

/** Return a new state; callers may safely keep the previous state in React history. */
export function expandNavigationForSelectedThread(
  state: CollapsedNavigationState,
  threads: readonly Thread[],
  selectedThreadId: string | null | undefined,
): CollapsedNavigationState {
  const path = navigationExpansionPath(threads, selectedThreadId);
  const expanded: CollapsedNavigationState = {
    projectIds: new Set(state.projectIds),
    environmentIds: new Set(state.environmentIds),
    threadIds: new Set(state.threadIds),
  };
  for (const id of path.projectIds) expanded.projectIds.delete(id);
  for (const id of path.environmentIds) expanded.environmentIds.delete(id);
  for (const id of path.threadIds) expanded.threadIds.delete(id);
  return expanded;
}

export type AttentionBucket =
  | "needs_input"
  | "error"
  | "ready_for_review"
  | "working"
  | "recent";

export interface AttentionBuckets {
  needsInput: Thread[];
  errors: Thread[];
  readyForReview: Thread[];
  working: Thread[];
  recent: Thread[];
}

export interface AttentionOptions {
  unreadThreadIds?: ReadonlySet<string>;
  includeArchived?: boolean;
}

export function threadAttentionBucket(thread: Thread, unread = false): AttentionBucket {
  if (thread.status === "waiting_permission") return "needs_input";
  if (thread.status === "error") return "error";
  if (thread.status === "running") return "working";
  if (unread && thread.status === "idle") return "ready_for_review";
  return "recent";
}

function compareThreadActivity(first: Thread, second: Thread): number {
  return second.updatedAt.localeCompare(first.updatedAt)
    || first.title.localeCompare(second.title)
    || first.id.localeCompare(second.id);
}

/** Partition once for badges, filters, counts, and keyboard attention traversal. */
export function bucketThreadsByAttention(
  threads: readonly Thread[],
  options: AttentionOptions = {},
): AttentionBuckets {
  const buckets: AttentionBuckets = {
    needsInput: [],
    errors: [],
    readyForReview: [],
    working: [],
    recent: [],
  };
  const unread = options.unreadThreadIds ?? new Set<string>();
  const seen = new Set<string>();
  for (const thread of threads) {
    if (seen.has(thread.id)) continue;
    seen.add(thread.id);
    if (!options.includeArchived && thread.status === "archived") continue;
    switch (threadAttentionBucket(thread, unread.has(thread.id))) {
      case "needs_input":
        buckets.needsInput.push(thread);
        break;
      case "error":
        buckets.errors.push(thread);
        break;
      case "ready_for_review":
        buckets.readyForReview.push(thread);
        break;
      case "working":
        buckets.working.push(thread);
        break;
      case "recent":
        buckets.recent.push(thread);
        break;
    }
  }
  buckets.needsInput.sort(compareThreadActivity);
  buckets.errors.sort(compareThreadActivity);
  buckets.readyForReview.sort(compareThreadActivity);
  buckets.working.sort(compareThreadActivity);
  buckets.recent.sort(compareThreadActivity);
  return buckets;
}

export interface NextAttentionOptions extends AttentionOptions {
  direction?: "next" | "previous";
  wrap?: boolean;
}

/**
 * Traverse only actionable rows: permission requests, failures, then unread
 * finished work. Running and ordinary recent threads are intentionally skipped.
 */
export function nextAttentionThreadId(
  threads: readonly Thread[],
  currentThreadId: string | null | undefined,
  options: NextAttentionOptions = {},
): string | undefined {
  const buckets = bucketThreadsByAttention(threads, options);
  const actionable = [
    ...buckets.needsInput,
    ...buckets.errors,
    ...buckets.readyForReview,
  ];
  if (actionable.length === 0) return undefined;

  const currentIndex = currentThreadId
    ? actionable.findIndex((thread) => thread.id === currentThreadId)
    : -1;
  const direction = options.direction ?? "next";
  if (currentIndex < 0) {
    return direction === "previous"
      ? actionable.at(-1)?.id
      : actionable[0]?.id;
  }

  const offset = direction === "previous" ? -1 : 1;
  const targetIndex = currentIndex + offset;
  if (targetIndex >= 0 && targetIndex < actionable.length) return actionable[targetIndex]?.id;
  if (options.wrap === false) return undefined;
  return direction === "previous" ? actionable.at(-1)?.id : actionable[0]?.id;
}
