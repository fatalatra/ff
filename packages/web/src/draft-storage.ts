import { API_LIMITS } from "@ff/shared";
import { storageIsPersistent, type StorageLike } from "./safe-storage.js";

const DRAFT_STORAGE_PREFIX = "ff.draft.v1.";
const DRAFT_INDEX_KEY = "ff.draft-index.v2";
const STORED_COMPOSER_VERSION = 2;
const MAX_INDEX_ENTRIES = 512;
const MAX_JSON_ESCAPE_EXPANSION = 6;
const MAX_INDEX_CHARS = MAX_INDEX_ENTRIES
  * (API_LIMITS.idempotencyKeyChars * 2 * MAX_JSON_ESCAPE_EXPANSION + 64);
/** Bounds JSON before parsing while admitting worst-case JSON escape expansion. */
export const MAX_STORED_COMPOSER_CHARS = API_LIMITS.messageChars * MAX_JSON_ESCAPE_EXPANSION
  + API_LIMITS.attachmentCount * (API_LIMITS.pathChars * MAX_JSON_ESCAPE_EXPANSION + 8)
  + 1_024;

export interface ComposerDraft {
  text: string;
  files: string[];
}

export interface LoadedComposerDraft extends ComposerDraft {
  /** Browser-backed storage is still available in this runtime. */
  durable: boolean;
  /** A bounded v2 record existed but failed structural validation. */
  corrupted: boolean;
}

interface StoredComposerDraft {
  version: typeof STORED_COMPOSER_VERSION;
  text: string;
  files: string[];
}

interface DraftIndexEntry {
  projectId: string;
  threadId: string;
}

interface DraftIndexPayload {
  version: 2;
  entries: DraftIndexEntry[];
}

interface LoadedDraftIndex {
  entries: DraftIndexEntry[];
  valid: boolean;
}

export interface RemovedProjectDrafts {
  threadIds: string[];
  durable: boolean;
}

export function draftStorageKey(threadId: string): string {
  return `${DRAFT_STORAGE_PREFIX}${threadId}`;
}

export function normalizeStoredDraft(value: string | null): string {
  if (!value) return "";
  // Two UTF-16 code units are enough for every Unicode code point. Bound the
  // intermediate value before Array.from so hostile storage cannot force an
  // unbounded allocation during application startup.
  const bounded = value.slice(0, API_LIMITS.messageChars * 2 + 2);
  // Preserve one code point past the contract so a reloaded invalid draft is
  // visibly rejected instead of being silently changed into a valid message.
  return Array.from(bounded).slice(0, API_LIMITS.messageChars + 1).join("");
}

function normalizeStoredFiles(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > API_LIMITS.attachmentCount) return undefined;
  const files: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !entry || Array.from(entry).length > API_LIMITS.pathChars) return undefined;
    files.push(entry);
  }
  return files;
}

function encodedComposerDraft(value: ComposerDraft): string | undefined {
  const text = normalizeStoredDraft(value.text);
  const files = normalizeStoredFiles(value.files);
  if (!files) return undefined;
  const raw = JSON.stringify({ version: STORED_COMPOSER_VERSION, text, files } satisfies StoredComposerDraft);
  return raw.length <= MAX_STORED_COMPOSER_CHARS ? raw : undefined;
}

function validScopeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= API_LIMITS.idempotencyKeyChars;
}

function loadDraftIndex(storage: StorageLike): LoadedDraftIndex {
  let raw: string | null;
  try { raw = storage.getItem(DRAFT_INDEX_KEY); } catch { return { entries: [], valid: false }; }
  if (!raw) return { entries: [], valid: true };
  if (raw.length > MAX_INDEX_CHARS) return { entries: [], valid: false };
  try {
    const parsed = JSON.parse(raw) as Partial<DraftIndexPayload>;
    if (parsed.version !== 2 || !Array.isArray(parsed.entries) || parsed.entries.length > MAX_INDEX_ENTRIES) {
      return { entries: [], valid: false };
    }
    const entries: DraftIndexEntry[] = [];
    const seen = new Set<string>();
    for (const entry of parsed.entries) {
      if (!entry || typeof entry !== "object") return { entries: [], valid: false };
      const candidate = entry as Partial<DraftIndexEntry>;
      if (!validScopeId(candidate.projectId) || !validScopeId(candidate.threadId) || seen.has(candidate.threadId)) {
        return { entries: [], valid: false };
      }
      seen.add(candidate.threadId);
      entries.push({ projectId: candidate.projectId, threadId: candidate.threadId });
    }
    return { entries, valid: true };
  } catch {
    return { entries: [], valid: false };
  }
}

function persistDraftIndex(storage: StorageLike, entries: DraftIndexEntry[]): boolean {
  if (entries.length > MAX_INDEX_ENTRIES) return false;
  const normalized = entries;
  const raw = JSON.stringify({ version: 2, entries: normalized } satisfies DraftIndexPayload);
  if (raw.length > MAX_INDEX_CHARS) return false;
  try {
    if (!normalized.length) storage.removeItem(DRAFT_INDEX_KEY);
    else storage.setItem(DRAFT_INDEX_KEY, raw);
    return storageIsPersistent(storage)
      && storage.getItem(DRAFT_INDEX_KEY) === (normalized.length ? raw : null);
  } catch {
    return false;
  }
}

/**
 * Loads one thread-scoped text + attachment snapshot. Legacy plain-text v1
 * values remain readable and are upgraded by the next editor persistence.
 */
export function loadStoredComposerDraft(storage: StorageLike, threadId: string): LoadedComposerDraft {
  let raw: string | null;
  try {
    raw = storage.getItem(draftStorageKey(threadId));
  } catch {
    return { text: "", files: [], durable: false, corrupted: false };
  }
  const durable = storageIsPersistent(storage);
  if (!raw) return { text: "", files: [], durable, corrupted: false };
  if (raw.length > MAX_STORED_COMPOSER_CHARS) {
    try { storage.removeItem(draftStorageKey(threadId)); } catch { /* fail closed in memory */ }
    return { text: "", files: [], durable: storageIsPersistent(storage), corrupted: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // v1 stored the draft as plain text, which may itself be malformed JSON.
    return { text: normalizeStoredDraft(raw), files: [], durable, corrupted: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
    || (parsed as { version?: unknown }).version !== STORED_COMPOSER_VERSION) {
    // Valid JSON was also a legal v1 text draft.
    return { text: normalizeStoredDraft(raw), files: [], durable, corrupted: false };
  }
  const candidate = parsed as Partial<StoredComposerDraft> & Record<string, unknown>;
  const files = normalizeStoredFiles(candidate.files);
  if (Object.keys(candidate).sort().join(",") !== "files,text,version"
    || typeof candidate.text !== "string"
    || !files) {
    try { storage.removeItem(draftStorageKey(threadId)); } catch { /* fail closed in memory */ }
    return { text: "", files: [], durable: storageIsPersistent(storage), corrupted: true };
  }
  return {
    text: normalizeStoredDraft(candidate.text),
    files,
    durable,
    corrupted: false,
  };
}

/** Returns true only when the exact combined snapshot is browser-durable. */
export function persistStoredComposerDraft(
  storage: StorageLike,
  threadId: string,
  value: ComposerDraft,
  projectId?: string,
): boolean {
  if (!validScopeId(threadId) || (projectId !== undefined && !validScopeId(projectId))) return false;
  const raw = encodedComposerDraft(value);
  if (!raw) return false;
  const key = draftStorageKey(threadId);
  const empty = !value.text && value.files.length === 0;
  try {
    const previousRaw = storage.getItem(key);
    const restorePrevious = (): void => {
      try {
        if (previousRaw === null) storage.removeItem(key);
        else storage.setItem(key, previousRaw);
      } catch { /* caller observes the failed transaction */ }
    };
    if (empty) storage.removeItem(key);
    else storage.setItem(key, raw);
    const expected = empty ? null : raw;
    if (!storageIsPersistent(storage) || storage.getItem(key) !== expected) {
      restorePrevious();
      return false;
    }
    if (projectId !== undefined) {
      const index = loadDraftIndex(storage);
      if (!index.valid) {
        restorePrevious();
        return false;
      }
      const current = index.entries.filter((entry) => entry.threadId !== threadId);
      if (!empty) current.push({ projectId, threadId });
      if (!persistDraftIndex(storage, current)) {
        // A draft that cannot be indexed cannot be guaranteed removable when a
        // paginated project is deleted, so do not call it durable.
        restorePrevious();
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function removeStoredDrafts(storage: StorageLike, threadIds: Iterable<string>): boolean {
  const ids = new Set(threadIds);
  try {
    for (const threadId of ids) storage.removeItem(draftStorageKey(threadId));
    const index = loadDraftIndex(storage);
    if (!index.valid || !persistDraftIndex(storage, index.entries.filter((entry) => !ids.has(entry.threadId)))) return false;
    return storageIsPersistent(storage)
      && [...ids].every((threadId) => storage.getItem(draftStorageKey(threadId)) === null);
  } catch {
    return false;
  }
}

/** Removes drafts for unloaded as well as currently materialized project threads. */
export function removeStoredProjectDrafts(storage: StorageLike, projectId: string): RemovedProjectDrafts {
  const index = loadDraftIndex(storage);
  if (!index.valid) return { threadIds: [], durable: false };
  const threadIds = index.entries.filter((entry) => entry.projectId === projectId).map((entry) => entry.threadId);
  try {
    for (const threadId of threadIds) storage.removeItem(draftStorageKey(threadId));
    const durable = persistDraftIndex(storage, index.entries.filter((entry) => entry.projectId !== projectId))
      && storageIsPersistent(storage)
      && threadIds.every((threadId) => storage.getItem(draftStorageKey(threadId)) === null);
    return { threadIds, durable };
  } catch {
    return { threadIds, durable: false };
  }
}
