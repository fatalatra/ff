import { API_LIMITS } from "@ff/shared";
import { storageIsPersistent, type StorageLike } from "./safe-storage.js";

const PREFIX = "ff.child-reply.v1.";
const MAX_RECORD_CHARS = (API_LIMITS.messageChars + 1) * 12 + 4_096;
export type ChildReplyDelivery = "send" | "send_now" | "queue";
export type ChildReplyResult = { delivery: "sent" | "queued" };
export type ChildReplyHandler = (threadId: string, text: string, delivery: ChildReplyDelivery, clientMessageId: string, retry: boolean) => Promise<ChildReplyResult>;

export interface ChildReplyIntent {
  clientMessageId: string;
  text: string;
  delivery: ChildReplyDelivery;
  /** Written before dispatch. Any restored intent is therefore a safe retry. */
  attempted: true;
  /** Monotonic admission count: a negative attempt cannot settle a later retry. */
  attemptGeneration?: number;
  acknowledged?: ChildReplyResult["delivery"];
  rejected?: true;
}

export interface ChildReplyRecord {
  version: 1;
  projectId: string;
  threadId: string;
  draft: string;
  intent?: ChildReplyIntent;
}

export interface ChildReplySnapshot {
  record: ChildReplyRecord;
  durable: boolean;
  corrupted: boolean;
}

export type ChildReplyLock = <T>(name: string, action: () => T | Promise<T>) => Promise<T>;

/** Serializes the short storage transaction across tabs, never the HTTP request. */
export async function withChildReplyLock<T>(
  projectId: string,
  threadId: string,
  action: () => T | Promise<T>,
  requestLock?: ChildReplyLock,
): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  const key = childReplyStorageKey(projectId, threadId);
  if (requestLock) return requestLock(key, action);
  if (!locks) throw new Error("Браузер не поддерживает безопасное согласование быстрых ответов между окнами. Скопируйте черновик и откройте полный чат.");
  return await locks.request(key, async () => await action());
}

const listeners = new Set<(key?: string) => void>();

export function childReplyStorageKey(projectId: string, threadId: string): string {
  return `${PREFIX}${encodeURIComponent(projectId)}.${encodeURIComponent(threadId)}`;
}

export function subscribeChildReplyChanges(listener: (key?: string) => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key.startsWith(PREFIX)) listener(event.key ?? undefined);
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= API_LIMITS.idempotencyKeyChars
    && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit * 2 && Array.from(value).length <= limit;
}

function validRecord(value: unknown, projectId: string, threadId: string): value is ChildReplyRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<ChildReplyRecord>;
  if (record.version !== 1 || record.projectId !== projectId || record.threadId !== threadId
    || !validId(record.projectId) || !validId(record.threadId) || !validText(record.draft, API_LIMITS.messageChars + 1)) return false;
  if (record.intent === undefined) return true;
  const intent = record.intent;
  return Boolean(intent && typeof intent === "object" && !Array.isArray(intent)
    && validId(intent.clientMessageId) && intent.attempted === true
    && (intent.attemptGeneration === undefined || (Number.isSafeInteger(intent.attemptGeneration) && intent.attemptGeneration > 0))
    && (intent.delivery === "send" || intent.delivery === "send_now" || intent.delivery === "queue")
    && validText(intent.text, API_LIMITS.messageChars) && intent.text.trim()
    && intent.text === record.draft
    && (intent.acknowledged === undefined || intent.acknowledged === (intent.delivery === "queue" ? "queued" : "sent"))
    && (intent.rejected === undefined || intent.rejected === true)
    && !(intent.rejected && intent.acknowledged));
}

export function loadChildReply(storage: StorageLike, projectId: string, threadId: string): ChildReplySnapshot {
  const empty: ChildReplyRecord = { version: 1, projectId, threadId, draft: "" };
  try {
    const raw = storage.getItem(childReplyStorageKey(projectId, threadId));
    if (!raw) return { record: empty, durable: storageIsPersistent(storage), corrupted: false };
    if (raw.length <= MAX_RECORD_CHARS) {
      const parsed: unknown = JSON.parse(raw);
      if (validRecord(parsed, projectId, threadId)) return { record: parsed, durable: storageIsPersistent(storage), corrupted: false };
    }
  } catch {
    return { record: empty, durable: false, corrupted: true };
  }
  // Never erase an unrecognised record: it may describe an accepted request.
  return { record: empty, durable: storageIsPersistent(storage), corrupted: true };
}

export function hasPendingChildReply(storage: StorageLike, projectId: string, threadId: string): boolean {
  const snapshot = loadChildReply(storage, projectId, threadId);
  return snapshot.corrupted || Boolean(snapshot.record.intent);
}

/** One record contains editor + request identity. Mutations require withChildReplyLock. */
export function persistChildReply(storage: StorageLike, next: ChildReplyRecord, expected: ChildReplyRecord): boolean {
  if (!validRecord(next, expected.projectId, expected.threadId)) return false;
  const key = childReplyStorageKey(next.projectId, next.threadId);
  try {
    const current = loadChildReply(storage, next.projectId, next.threadId);
    if (current.corrupted || JSON.stringify(current.record) !== JSON.stringify(expected)) return false;
    const previousRaw = storage.getItem(key);
    const raw = next.draft || next.intent ? JSON.stringify(next) : null;
    if (raw !== null && raw.length > MAX_RECORD_CHARS) return false;
    if (raw === null) storage.removeItem(key);
    else storage.setItem(key, raw);
    if (!storageIsPersistent(storage) || storage.getItem(key) !== raw) {
      if (previousRaw === null) storage.removeItem(key);
      else storage.setItem(key, previousRaw);
      return false;
    }
    for (const listener of listeners) {
      try { listener(key); } catch { /* UI listeners cannot change persistence evidence. */ }
    }
    return true;
  } catch {
    return false;
  }
}

/** Capture the user's confirmed body before waiting for cross-window admission. */
export function captureChildReplySubmission(record: ChildReplyRecord, expectedStored: ChildReplyRecord, delivery: ChildReplyDelivery): {
  readonly expected: ChildReplyRecord;
  readonly draft: string;
  readonly delivery: ChildReplyDelivery;
} {
  const source = record.intent ? record : expectedStored;
  const expected = Object.freeze({ ...source, ...(source.intent ? { intent: Object.freeze({ ...source.intent }) } : {}) });
  return Object.freeze({ expected, draft: record.draft, delivery });
}

/** Caller holds the record's Web Lock. Never substitute a new ID for a pending request. */
export function prepareChildReply(
  storage: StorageLike,
  expected: ChildReplyRecord,
  draft: string,
  delivery: ChildReplyDelivery,
  createId: () => string,
): { snapshot: ChildReplySnapshot; retry: boolean } {
  const stored = loadChildReply(storage, expected.projectId, expected.threadId);
  if (stored.corrupted || !stored.durable) throw new Error("Точный быстрый ответ не удалось восстановить в надёжном хранилище. Скопируйте текст и откройте полный чат.");
  if (expected.intent) {
    if (!sameChildReplyIntent(stored.record.intent, expected.intent)) throw new Error("Быстрый ответ изменился в другом окне. Загрузите сохранённую версию перед повтором.");
    if (stored.record.intent!.acknowledged || stored.record.intent!.rejected) return { snapshot: stored, retry: true };
    const attemptGeneration = (stored.record.intent!.attemptGeneration ?? 1) + 1;
    const prepared: ChildReplyRecord = { ...stored.record, intent: { ...stored.record.intent!, attemptGeneration } };
    if (!persistChildReply(storage, prepared, stored.record)) throw new Error("Не удалось сохранить идентификатор попытки. Повтор не отправлен.");
    return { snapshot: { record: prepared, durable: true, corrupted: false }, retry: true };
  }
  if (stored.record.intent || JSON.stringify(stored.record) !== JSON.stringify(expected)) {
    throw new Error("Черновик или отправка изменились в другом окне. Ваш текст не отправлен и не перезаписал сохранённую версию.");
  }
  const intent: ChildReplyIntent = { clientMessageId: createId(), text: draft, delivery, attempted: true, attemptGeneration: 1 };
  const prepared: ChildReplyRecord = { ...expected, draft, intent };
  if (!persistChildReply(storage, prepared, stored.record)) throw new Error("Не удалось надёжно сохранить быстрый ответ. Ничего не отправлено; скопируйте текст и откройте полный чат.");
  return { snapshot: { record: prepared, durable: true, corrupted: false }, retry: false };
}

function sameChildReplyIntent(left: ChildReplyIntent | undefined, right: ChildReplyIntent): boolean {
  return Boolean(left && left.clientMessageId === right.clientMessageId && left.text === right.text && left.delivery === right.delivery);
}

/** Caller holds the record's Web Lock; positive acknowledgement always wins. */
export function settleChildReply(
  storage: StorageLike,
  projectId: string,
  threadId: string,
  submitted: ChildReplyIntent,
  outcome: ChildReplyResult | "rejected",
): ChildReplySnapshot {
  let stored = loadChildReply(storage, projectId, threadId);
  if (stored.corrupted || !sameChildReplyIntent(stored.record.intent, submitted)) return stored;
  if (outcome !== "rejected" && outcome.delivery !== (submitted.delivery === "queue" ? "queued" : "sent")) {
    throw new Error("Подтверждение не соответствует способу доставки. Исходный идентификатор сохранён для безопасного повтора.");
  }
  if (outcome === "rejected" && !stored.record.intent!.acknowledged
    && !stored.record.intent!.rejected
    && ((submitted.attemptGeneration ?? 1) !== 1
      || (stored.record.intent!.attemptGeneration ?? 1) !== (submitted.attemptGeneration ?? 1))) {
    // The original attempt's 4xx cannot disprove acceptance of a later retry
    // already admitted in another tab. Keep its shared identity locked.
    return stored;
  }
  const acknowledged = stored.record.intent?.acknowledged
    ?? (outcome === "rejected" ? undefined : outcome.delivery);
  const marked: ChildReplyRecord = {
    ...stored.record,
    intent: { ...stored.record.intent!, ...(acknowledged ? { acknowledged } : { rejected: true as const }) },
  };
  // Do not carry a previous rejected marker into a positive acknowledgement.
  if (acknowledged) delete marked.intent!.rejected;
  if (persistChildReply(storage, marked, stored.record)) stored = { record: marked, durable: true, corrupted: false };
  const cleared: ChildReplyRecord = { version: 1, projectId, threadId, draft: acknowledged ? "" : submitted.text };
  if (persistChildReply(storage, cleared, stored.record)) return { record: cleared, durable: true, corrupted: false };
  return { record: marked, durable: false, corrupted: false };
}

/** Recovery copy only, never parsed into a fresh request or silently discarded. */
export function childReplyRecoveryText(storage: StorageLike, projectId: string, threadId: string): string {
  const raw = storage.getItem(childReplyStorageKey(projectId, threadId));
  if (!raw) throw new Error("Сохранённая запись недоступна. Проверьте историю в полном чате.");
  if (raw.length > MAX_RECORD_CHARS) throw new Error("Запись слишком велика для безопасного копирования. Сохраните данные сайта вручную; автоматический сброс не выполнялся.");
  return raw;
}

/** Call only after a confirmed thread deletion; never scan or remove other drafts. */
export function removeChildReply(storage: StorageLike, projectId: string, threadId: string): boolean {
  if (!validId(projectId) || !validId(threadId)) return false;
  const key = childReplyStorageKey(projectId, threadId);
  try {
    storage.removeItem(key);
    if (!storageIsPersistent(storage) || storage.getItem(key) !== null) return false;
    for (const listener of listeners) {
      try { listener(key); } catch { /* Deletion is already durably confirmed. */ }
    }
    return true;
  } catch {
    return false;
  }
}
