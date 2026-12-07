import { API_LIMITS } from "@ff/shared";
import { safeSessionStorage, storageIsPersistent, type StorageLike } from "./safe-storage.js";

const STORAGE_KEY = "ff.operation-intents.v1"; // gitleaks:allow (storage key name, not a secret)
const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_STORAGE_CHARS = 64 * 1024;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;

export type OperationIntentKind = "send" | "send_now" | "queue" | "fork" | "edit";

export interface OperationIntentInput {
  kind: OperationIntentKind;
  projectId: string;
  threadId: string;
  text?: string;
  files?: readonly string[];
  /** The immutable user-message identity being replaced. Required for edit. */
  messageId?: string;
  /** Durable ordering guard returned with that message. Required for edit. */
  expectedSequence?: number;
}

export interface OperationIntentLease {
  fingerprint: string;
  clientRequestId: string;
  /** False means a full reload cannot safely reproduce this request id. */
  durable: boolean;
}

interface StoredOperationIntent {
  fingerprint: string;
  clientRequestId: string;
  kind: OperationIntentKind;
  projectId: string;
  threadId: string;
  state: "prepared" | "submitted";
  touchedAt: number;
}

interface StoredPayload {
  version: 2;
  intents: StoredOperationIntent[];
}

export class OperationIntentRecoveryError extends Error {
  override readonly name = "OperationIntentRecoveryError";
}

export interface OperationIntentRegistryOptions {
  storage?: StorageLike;
  createId?: () => string;
  now?: () => number;
  digest?: (canonical: string) => Promise<string | undefined>;
  maxEntries?: number;
  maxStorageChars?: number;
  ttlMs?: number;
}

function createClientRequestId(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  if (typeof crypto?.getRandomValues === "function") {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return `operation-${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  }
  return `operation-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

async function sha256(canonical: string): Promise<string | undefined> {
  try {
    if (!globalThis.crypto?.subtle) return undefined;
    const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
    return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    // Never persist raw prompts or attachment paths when hashing is absent.
    return undefined;
  }
}

function boundedCanonicalInput(input: OperationIntentInput): OperationIntentInput {
  if (!input.projectId || input.projectId.length > API_LIMITS.idempotencyKeyChars) throw new Error("Invalid project intent id");
  if (!input.threadId || input.threadId.length > API_LIMITS.idempotencyKeyChars) throw new Error("Invalid thread intent id");
  if ((input.text?.length ?? 0) > API_LIMITS.messageChars * 2) throw new Error("Operation intent text is too large");
  if ((input.files?.length ?? 0) > API_LIMITS.attachmentCount) throw new Error("Operation intent has too many files");
  if (input.files?.some((path) => !path || path.length > API_LIMITS.pathChars)) throw new Error("Invalid operation intent path");
  if (input.kind === "edit") {
    if (!input.messageId || input.messageId.length > API_LIMITS.idempotencyKeyChars) throw new Error("Invalid edited message id");
    if (!Number.isSafeInteger(input.expectedSequence) || input.expectedSequence === undefined || input.expectedSequence < 1) throw new Error("Invalid edited message sequence");
  }
  return input;
}

export function canonicalOperationIntent(raw: OperationIntentInput): string {
  const input = boundedCanonicalInput(raw);
  return JSON.stringify({
    version: 1,
    kind: input.kind,
    projectId: input.projectId,
    threadId: input.threadId,
    text: input.kind === "fork" ? null : input.text ?? "",
    files: input.kind === "fork" ? [] : [...(input.files ?? [])],
    messageId: input.kind === "edit" ? input.messageId ?? "" : null,
    expectedSequence: input.kind === "edit" ? input.expectedSequence ?? null : null,
  });
}

function isStoredIntent(value: unknown): value is StoredOperationIntent {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<StoredOperationIntent>;
  return (candidate.kind === "send" || candidate.kind === "send_now" || candidate.kind === "queue" || candidate.kind === "fork" || candidate.kind === "edit")
    && typeof candidate.fingerprint === "string"
    && /^sha256:[0-9a-f]{64}$/u.test(candidate.fingerprint)
    && typeof candidate.projectId === "string"
    && candidate.projectId.length > 0
    && candidate.projectId.length <= API_LIMITS.idempotencyKeyChars
    && typeof candidate.threadId === "string"
    && candidate.threadId.length > 0
    && candidate.threadId.length <= API_LIMITS.idempotencyKeyChars
    && typeof candidate.clientRequestId === "string"
    && candidate.clientRequestId.length > 0
    && candidate.clientRequestId.length <= API_LIMITS.idempotencyKeyChars
    && (candidate.state === "prepared" || candidate.state === "submitted")
    && typeof candidate.touchedAt === "number"
    && Number.isFinite(candidate.touchedAt);
}

function legacyStoredIntent(value: unknown): StoredOperationIntent | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<StoredOperationIntent>;
  const migrated = { ...candidate, state: "submitted" };
  return isStoredIntent(migrated) ? migrated : undefined;
}

/**
 * Bounded reload-safe identities for mutating thread operations. Only SHA-256
 * fingerprints and opaque ids enter sessionStorage; prompts and paths remain
 * in the in-memory editor state.
 */
export class OperationIntentRegistry {
  private readonly entries = new Map<string, StoredOperationIntent>();
  private readonly durableFingerprints = new Set<string>();
  private readonly storage: StorageLike | undefined;
  private readonly createId: () => string;
  private readonly now: () => number;
  private readonly digest: (canonical: string) => Promise<string | undefined>;
  private readonly maxEntries: number;
  private readonly maxStorageChars: number;
  private readonly ttlMs: number;

  constructor(options: OperationIntentRegistryOptions = {}) {
    this.storage = options.storage;
    this.createId = options.createId ?? createClientRequestId;
    this.now = options.now ?? Date.now;
    this.digest = options.digest ?? sha256;
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.maxStorageChars = Math.max(512, Math.floor(options.maxStorageChars ?? DEFAULT_MAX_STORAGE_CHARS));
    this.ttlMs = Math.max(1, Math.floor(options.ttlMs ?? DEFAULT_TTL_MS));
    this.restore();
  }

  async claim(input: OperationIntentInput): Promise<OperationIntentLease> {
    const canonical = canonicalOperationIntent(input);
    const digest = await this.digest(canonical);
    const fingerprint = digest ? `sha256:${digest}` : `memory:${canonical}`;
    const now = this.now();
    this.expire(now);
    const existing = this.entries.get(fingerprint);
    if (existing) {
      const touched = { ...existing, touchedAt: now };
      this.entries.delete(fingerprint);
      this.entries.set(fingerprint, touched);
      this.persist();
      return {
        fingerprint,
        clientRequestId: touched.clientRequestId,
        durable: this.durableFingerprints.has(fingerprint),
      };
    }
    const conflictingSubmitted = [...this.entries.values()].find((entry) => (
      entry.kind === input.kind
      && entry.projectId === input.projectId
      && entry.threadId === input.threadId
      && entry.state === "submitted"
    ));
    if (conflictingSubmitted) {
      throw new OperationIntentRecoveryError(
        "Нельзя восстановить точный ранее отправленный запрос. Верните исходный текст и вложения или удалите чат.",
      );
    }
    for (const [candidateFingerprint, entry] of this.entries) {
      if (entry.kind === input.kind && entry.projectId === input.projectId && entry.threadId === input.threadId) {
        this.entries.delete(candidateFingerprint);
        this.durableFingerprints.delete(candidateFingerprint);
      }
    }
    const entry: StoredOperationIntent = {
      fingerprint,
      clientRequestId: this.createId(),
      kind: input.kind,
      projectId: input.projectId,
      threadId: input.threadId,
      state: "prepared",
      touchedAt: now,
    };
    this.entries.set(fingerprint, entry);
    this.prune();
    if (!this.entries.has(fingerprint)) {
      throw new OperationIntentRecoveryError(
        "Хранилище безопасных повторов заполнено незавершёнными операциями. Завершите их перед новой отправкой.",
      );
    }
    this.persist();
    if (!this.entries.has(fingerprint)) {
      throw new OperationIntentRecoveryError(
        "Хранилище безопасных повторов заполнено незавершёнными операциями. Завершите их перед новой отправкой.",
      );
    }
    return {
      fingerprint,
      clientRequestId: entry.clientRequestId,
      durable: this.durableFingerprints.has(fingerprint),
    };
  }

  /** Marks the exact body as potentially accepted before transport begins. */
  markSubmitted(lease: OperationIntentLease): OperationIntentLease {
    const current = this.entries.get(lease.fingerprint);
    if (!current || current.clientRequestId !== lease.clientRequestId) {
      throw new OperationIntentRecoveryError("Идентификатор безопасного повтора больше недоступен.");
    }
    const submitted = { ...current, state: "submitted" as const, touchedAt: this.now() };
    this.entries.set(lease.fingerprint, submitted);
    this.persist();
    return { ...lease, durable: this.durableFingerprints.has(lease.fingerprint) };
  }

  /** Cancel pre-transport work without ever deleting an already-submitted id. */
  discardPrepared(lease: OperationIntentLease): boolean {
    const current = this.entries.get(lease.fingerprint);
    if (!current || current.clientRequestId !== lease.clientRequestId) return true;
    if (current.state !== "prepared") return false;
    return this.forget(lease);
  }

  forget(lease: OperationIntentLease): boolean {
    const current = this.entries.get(lease.fingerprint);
    if (!current || current.clientRequestId !== lease.clientRequestId) return true;
    const wasDurable = this.durableFingerprints.has(lease.fingerprint);
    this.entries.delete(lease.fingerprint);
    this.durableFingerprints.delete(lease.fingerprint);
    const persisted = this.persist();
    if (!persisted && wasDurable) {
      this.entries.set(lease.fingerprint, current);
      this.durableFingerprints.add(lease.fingerprint);
      return false;
    }
    return true;
  }

  forgetThread(threadId: string): boolean {
    return this.forgetWhere((intent) => intent.threadId === threadId);
  }

  forgetProject(projectId: string): boolean {
    return this.forgetWhere((intent) => intent.projectId === projectId);
  }

  hasSubmittedIntent(threadId: string, kind?: "send" | "send_now" | "queue" | "edit"): boolean {
    return [...this.entries.values()].some((intent) => intent.threadId === threadId
      && intent.state === "submitted"
      && (kind === undefined || intent.kind === kind));
  }

  private forgetWhere(predicate: (intent: StoredOperationIntent) => boolean): boolean {
    const removed: Array<{ fingerprint: string; intent: StoredOperationIntent; durable: boolean }> = [];
    let removedDurable = false;
    for (const [fingerprint, intent] of this.entries) {
      if (!predicate(intent)) continue;
      const durable = this.durableFingerprints.has(fingerprint);
      removed.push({ fingerprint, intent, durable });
      removedDurable ||= durable;
      this.entries.delete(fingerprint);
      this.durableFingerprints.delete(fingerprint);
    }
    if (!removed.length) return true;
    const persisted = this.persist();
    if (persisted || !removedDurable) return true;
    for (const removedIntent of removed) {
      this.entries.set(removedIntent.fingerprint, removedIntent.intent);
      if (removedIntent.durable) this.durableFingerprints.add(removedIntent.fingerprint);
    }
    return false;
  }

  private restore(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      if (!raw) return;
      if (raw.length > this.maxStorageChars) {
        this.storage.removeItem(STORAGE_KEY);
        return;
      }
      const parsed = JSON.parse(raw) as { version?: unknown; intents?: unknown };
      if ((parsed.version !== 1 && parsed.version !== 2) || !Array.isArray(parsed.intents)) {
        this.storage.removeItem(STORAGE_KEY);
        return;
      }
      // Persistence is ordered from least to most recently touched. If storage
      // came from a build with a larger cap, retain the newest identities so a
      // reload cannot resurrect stale requests at the expense of active ones.
      for (const rawIntent of parsed.intents.slice(-this.maxEntries)) {
        const intent = parsed.version === 1 ? legacyStoredIntent(rawIntent) : (isStoredIntent(rawIntent) ? rawIntent : undefined);
        if (!intent) continue;
        this.entries.set(intent.fingerprint, intent);
        if (storageIsPersistent(this.storage)) this.durableFingerprints.add(intent.fingerprint);
      }
      this.expire(this.now());
      this.prune();
      this.persist();
    } catch {
      try { this.storage.removeItem(STORAGE_KEY); } catch { /* unavailable storage */ }
    }
  }

  private expire(now: number): void {
    for (const [fingerprint, intent] of this.entries) {
      // Submitted means the server may already have accepted the mutation.
      // Never turn that uncertainty into a fresh id merely because a timer
      // elapsed; explicit acknowledgement or scope deletion must settle it.
      if (intent.state === "prepared"
        && (now - intent.touchedAt > this.ttlMs || intent.touchedAt > now + this.ttlMs)) {
        this.entries.delete(fingerprint);
      }
      if (!this.entries.has(fingerprint)) this.durableFingerprints.delete(fingerprint);
    }
  }

  private prune(): void {
    while (this.entries.size > this.maxEntries) {
      const removable = [...this.entries].find(([, intent]) => intent.state === "prepared");
      if (!removable) break;
      this.entries.delete(removable[0]);
      this.durableFingerprints.delete(removable[0]);
    }
  }

  private persist(): boolean {
    if (!this.storage) return this.durableFingerprints.size === 0;
    const persisted = [...this.entries.values()].filter((intent) => intent.fingerprint.startsWith("sha256:"));
    let raw = JSON.stringify({ version: 2, intents: persisted } satisfies StoredPayload);
    while (raw.length > this.maxStorageChars && persisted.length) {
      const removableIndex = persisted.findIndex((intent) => intent.state === "prepared");
      if (removableIndex < 0) {
        this.durableFingerprints.clear();
        return false;
      }
      const [removed] = persisted.splice(removableIndex, 1);
      if (!removed) break;
      this.entries.delete(removed.fingerprint);
      this.durableFingerprints.delete(removed.fingerprint);
      raw = JSON.stringify({ version: 2, intents: persisted } satisfies StoredPayload);
    }
    try {
      if (!persisted.length) this.storage.removeItem(STORAGE_KEY);
      else this.storage.setItem(STORAGE_KEY, raw);
      const expected = persisted.length ? raw : null;
      if (!storageIsPersistent(this.storage) || this.storage.getItem(STORAGE_KEY) !== expected) {
        this.durableFingerprints.clear();
        return false;
      }
      this.durableFingerprints.clear();
      for (const intent of persisted) this.durableFingerprints.add(intent.fingerprint);
      return true;
    } catch {
      // Persistence is best-effort; the in-memory retry identity remains live.
      this.durableFingerprints.clear();
      return false;
    }
  }
}

export function createBrowserOperationIntentRegistry(): OperationIntentRegistry {
  return new OperationIntentRegistry({ storage: safeSessionStorage });
}
