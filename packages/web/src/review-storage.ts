import { API_LIMITS } from "@ff/shared";
import { emptyReviewState, REVIEW_COMMENT_LIMIT } from "./review-state.js";
import type { ReviewComment, ReviewCommentTarget, ReviewThreadState } from "./review-state.js";
import { storageIsPersistent, type StorageLike } from "./safe-storage.js";

const REVIEW_STORAGE_PREFIX = "ff.review.v1.";
const REVIEW_INDEX_KEY = "ff.review-index.v1";
const REVIEW_STORAGE_VERSION = 1;
const MAX_INDEX_ENTRIES = 512;
const MAX_INDEX_CHARS = MAX_INDEX_ENTRIES * (API_LIMITS.idempotencyKeyChars * 2 * 6 + 64);
export const REVIEW_SOURCE_CHARS = 500;
export const REVIEW_TEXT_CHARS = 1_000;
export const MAX_STORED_REVIEW_CHARS = REVIEW_COMMENT_LIMIT
  * ((API_LIMITS.pathChars + REVIEW_SOURCE_CHARS + REVIEW_TEXT_CHARS + 256) * 6 + 160)
  + REVIEW_TEXT_CHARS * 6
  + 2_048;

interface ReviewIndexEntry {
  projectId: string;
  threadId: string;
}

interface StoredReviewState extends ReviewThreadState {
  version: typeof REVIEW_STORAGE_VERSION;
}

export interface LoadedReviewState {
  state: ReviewThreadState;
  durable: boolean;
  corrupted: boolean;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= API_LIMITS.idempotencyKeyChars;
}

function bounded(value: unknown, limit: number, allowEmpty = false): string | undefined {
  if (typeof value !== "string") return undefined;
  const result = Array.from(value.slice(0, limit * 2 + 2)).slice(0, limit + 1).join("");
  if ((!allowEmpty && !result) || Array.from(result).length > limit) return undefined;
  return result;
}

function validScope(value: unknown): value is ReviewComment["scope"] {
  return value === "last_turn" || value === "unstaged" || value === "staged" || value === "branch";
}

function validLine(value: unknown): value is number | undefined {
  return value === undefined || (Number.isSafeInteger(value) && Number(value) >= 0);
}

function normalizeTarget(value: unknown): ReviewCommentTarget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Partial<ReviewCommentTarget>;
  const path = bounded(candidate.path, API_LIMITS.pathChars);
  const anchor = bounded(candidate.anchor, 256);
  const source = bounded(candidate.source, REVIEW_SOURCE_CHARS, true);
  if (!validScope(candidate.scope) || !path || !anchor || source === undefined
    || !validLine(candidate.oldLine) || !validLine(candidate.newLine)) return undefined;
  return {
    scope: candidate.scope,
    path,
    anchor,
    ...(candidate.oldLine !== undefined ? { oldLine: candidate.oldLine } : {}),
    ...(candidate.newLine !== undefined ? { newLine: candidate.newLine } : {}),
    source,
  };
}

function normalizeComment(value: unknown): ReviewComment | undefined {
  const target = normalizeTarget(value);
  if (!target || !value || typeof value !== "object") return undefined;
  const text = bounded((value as Partial<ReviewComment>).text, REVIEW_TEXT_CHARS);
  return text ? { ...target, text } : undefined;
}

function normalizeState(value: unknown): ReviewThreadState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Partial<StoredReviewState>;
  if (candidate.version !== REVIEW_STORAGE_VERSION || !Array.isArray(candidate.comments)
    || candidate.comments.length > REVIEW_COMMENT_LIMIT) return undefined;
  const comments = candidate.comments.map(normalizeComment);
  if (comments.some((comment) => !comment)) return undefined;
  const commentDraft = bounded(candidate.commentDraft, REVIEW_TEXT_CHARS + 1, true);
  if (commentDraft === undefined) return undefined;
  const commentTarget = candidate.commentTarget === undefined ? undefined : normalizeTarget(candidate.commentTarget);
  if (candidate.commentTarget !== undefined && !commentTarget) return undefined;
  return {
    comments: comments as ReviewComment[],
    ...(commentTarget ? { commentTarget } : {}),
    commentDraft,
  };
}

function encodedState(state: ReviewThreadState): string | undefined {
  const normalized = normalizeState({ ...state, version: REVIEW_STORAGE_VERSION });
  if (!normalized) return undefined;
  const raw = JSON.stringify({ version: REVIEW_STORAGE_VERSION, ...normalized } satisfies StoredReviewState);
  return raw.length <= MAX_STORED_REVIEW_CHARS ? raw : undefined;
}

function loadIndex(storage: StorageLike): { entries: ReviewIndexEntry[]; valid: boolean } {
  let raw: string | null;
  try { raw = storage.getItem(REVIEW_INDEX_KEY); } catch { return { entries: [], valid: false }; }
  if (!raw) return { entries: [], valid: true };
  if (raw.length > MAX_INDEX_CHARS) return { entries: [], valid: false };
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; entries?: unknown };
    if (parsed.version !== 1 || !Array.isArray(parsed.entries) || parsed.entries.length > MAX_INDEX_ENTRIES) {
      return { entries: [], valid: false };
    }
    const entries: ReviewIndexEntry[] = [];
    const seen = new Set<string>();
    for (const value of parsed.entries) {
      if (!value || typeof value !== "object") return { entries: [], valid: false };
      const entry = value as Partial<ReviewIndexEntry>;
      if (!validId(entry.projectId) || !validId(entry.threadId) || seen.has(entry.threadId)) return { entries: [], valid: false };
      seen.add(entry.threadId);
      entries.push({ projectId: entry.projectId, threadId: entry.threadId });
    }
    return { entries, valid: true };
  } catch {
    return { entries: [], valid: false };
  }
}

function persistIndex(storage: StorageLike, entries: ReviewIndexEntry[]): boolean {
  if (entries.length > MAX_INDEX_ENTRIES) return false;
  const raw = JSON.stringify({ version: 1, entries });
  if (raw.length > MAX_INDEX_CHARS) return false;
  try {
    if (entries.length) storage.setItem(REVIEW_INDEX_KEY, raw);
    else storage.removeItem(REVIEW_INDEX_KEY);
    return storageIsPersistent(storage) && storage.getItem(REVIEW_INDEX_KEY) === (entries.length ? raw : null);
  } catch {
    return false;
  }
}

export function reviewStorageKey(threadId: string): string {
  return `${REVIEW_STORAGE_PREFIX}${threadId}`;
}

export function loadStoredReviewState(storage: StorageLike, threadId: string): LoadedReviewState {
  let raw: string | null;
  try { raw = storage.getItem(reviewStorageKey(threadId)); } catch {
    return { state: emptyReviewState(), durable: false, corrupted: false };
  }
  const durable = storageIsPersistent(storage);
  if (!raw) return { state: emptyReviewState(), durable, corrupted: false };
  if (raw.length > MAX_STORED_REVIEW_CHARS) {
    return { state: emptyReviewState(), durable, corrupted: true };
  }
  try {
    const state = normalizeState(JSON.parse(raw));
    if (state) return { state, durable, corrupted: false };
  } catch { /* handled below */ }
  // Hydration is a read: React may run initializers twice. Deleting here would
  // hide corruption on the second read before the user ever saw the warning.
  // A subsequent durable save or explicit thread cleanup replaces this record.
  return { state: emptyReviewState(), durable, corrupted: true };
}

/** Returns true only after both the state and its project cleanup index are durable. */
export function persistStoredReviewState(
  storage: StorageLike,
  threadId: string,
  projectId: string,
  state: ReviewThreadState,
): boolean {
  if (!validId(threadId) || !validId(projectId)) return false;
  const raw = encodedState(state);
  if (!raw) return false;
  const empty = state.comments.length === 0 && !state.commentDraft && !state.commentTarget;
  const key = reviewStorageKey(threadId);
  try {
    const previousRaw = storage.getItem(key);
    const restore = (): void => {
      try {
        if (previousRaw === null) storage.removeItem(key);
        else storage.setItem(key, previousRaw);
      } catch { /* caller observes failure */ }
    };
    if (empty) storage.removeItem(key);
    else storage.setItem(key, raw);
    if (!storageIsPersistent(storage) || storage.getItem(key) !== (empty ? null : raw)) {
      restore();
      return false;
    }
    const index = loadIndex(storage);
    if (!index.valid) {
      restore();
      return false;
    }
    const entries = index.entries.filter((entry) => entry.threadId !== threadId);
    if (!empty) entries.push({ projectId, threadId });
    if (!persistIndex(storage, entries)) {
      restore();
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Keep persistence evidence beside its thread state, including initial hydration. */
export function updateStoredReviewState(
  storage: StorageLike,
  threadId: string,
  projectId: string,
  previous: LoadedReviewState,
  updater: (current: ReviewThreadState) => ReviewThreadState,
): LoadedReviewState {
  const next = updater(previous.state);
  if (next === previous.state) return previous;
  const durable = persistStoredReviewState(storage, threadId, projectId, next);
  // Preserve typed input on a failed write, but do not drop saved comments or
  // clear an editor until the replacement has reached persistent storage.
  const destructive = next.comments.length < previous.state.comments.length
    || (!next.commentDraft && Boolean(previous.state.commentDraft));
  return {
    state: !durable && destructive ? previous.state : next,
    durable,
    corrupted: !durable && previous.corrupted,
  };
}

export function removeStoredReviewStates(storage: StorageLike, threadIds: Iterable<string>): boolean {
  const ids = new Set(threadIds);
  try {
    for (const threadId of ids) storage.removeItem(reviewStorageKey(threadId));
    const index = loadIndex(storage);
    if (!index.valid || !persistIndex(storage, index.entries.filter((entry) => !ids.has(entry.threadId)))) return false;
    return storageIsPersistent(storage)
      && [...ids].every((threadId) => storage.getItem(reviewStorageKey(threadId)) === null);
  } catch {
    return false;
  }
}

export function removeStoredProjectReviewStates(storage: StorageLike, projectId: string): boolean {
  const index = loadIndex(storage);
  if (!index.valid) return false;
  const ids = index.entries.filter((entry) => entry.projectId === projectId).map((entry) => entry.threadId);
  try {
    for (const threadId of ids) storage.removeItem(reviewStorageKey(threadId));
    return persistIndex(storage, index.entries.filter((entry) => entry.projectId !== projectId))
      && storageIsPersistent(storage)
      && ids.every((threadId) => storage.getItem(reviewStorageKey(threadId)) === null);
  } catch {
    return false;
  }
}
