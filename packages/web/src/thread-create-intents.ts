import type { CreateThreadBody } from "@ff/shared";
import { safeSessionStorage, type StorageLike } from "./safe-storage.js";

const STORAGE_KEY = "ff.thread-create-intents.v1";
const DEFAULT_MAX_ENTRIES = 32;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;

interface StoredIntent {
  fingerprint: string;
  clientRequestId: string;
  projectId: string;
  touchedAt: number;
}

interface StoredPayload {
  version: 1;
  intents: StoredIntent[];
}

export interface ThreadCreateIntentLease {
  fingerprint: string;
  clientRequestId: string;
}

export interface ThreadCreateIntentRegistryOptions {
  storage?: StorageLike;
  createId?: () => string;
  now?: () => number;
  digest?: (canonical: string) => Promise<string | undefined>;
  maxEntries?: number;
  ttlMs?: number;
}

function createClientRequestId(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  if (typeof crypto?.getRandomValues === "function") {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return `create-${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  }
  // This key protects retry semantics rather than authorization. Keep thread
  // creation functional in restricted/legacy webviews that expose no WebCrypto.
  return `create-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function normalizeIntentText(value: string | undefined): string {
  return (value ?? "").normalize("NFC").replace(/\r\n?/gu, "\n").trim();
}

/** Canonical semantic identity. Object property order is deliberately fixed. */
export function canonicalThreadCreateIntent(input: CreateThreadBody): string {
  return JSON.stringify({
    version: 1,
    // The API treats an omitted ID and an empty ID identically for a personal
    // chat, so their retry fingerprint must be identical too.
    projectId: input.projectId ?? "",
    environmentId: input.environmentId ?? null,
    parentId: input.parentId ?? null,
    mode: input.parentId ? "child" : input.mode ?? "chat",
    providerId: input.providerId ?? null,
    model: input.model ?? null,
    reasoningEffort: input.reasoningEffort ?? "default",
    permissionMode: input.permissionMode ?? "ask",
    isolate: input.isolate === true,
    title: normalizeIntentText(input.title),
    prompt: normalizeIntentText(input.prompt),
  });
}

async function sha256(canonical: string): Promise<string | undefined> {
  try {
    if (!globalThis.crypto?.subtle) return undefined;
    const bytes = new TextEncoder().encode(canonical);
    const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    // Keep the retry identity in memory when WebCrypto is unavailable. Never
    // fall back to persisting the raw prompt in sessionStorage.
    return undefined;
  }
}

function isStoredIntent(value: unknown): value is StoredIntent {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<StoredIntent>;
  return typeof candidate.fingerprint === "string"
    && candidate.fingerprint.startsWith("sha256:")
    && typeof candidate.clientRequestId === "string"
    && candidate.clientRequestId.length > 0
    && candidate.clientRequestId.length <= 128
    // The empty scope is the intentional projectless-chat namespace. It must
    // survive a reload so a lost response can be retried with the same key.
    && typeof candidate.projectId === "string"
    && candidate.projectId.length <= 128
    && typeof candidate.touchedAt === "number"
    && Number.isFinite(candidate.touchedAt);
}

/**
 * Owns retry identities above modal lifetimes. Persisted records contain only
 * SHA-256 fingerprints, never the title or first prompt themselves.
 */
export class ThreadCreateIntentRegistry {
  private readonly entries = new Map<string, StoredIntent>();
  private readonly storage: StorageLike | undefined;
  private readonly createId: () => string;
  private readonly now: () => number;
  private readonly digest: (canonical: string) => Promise<string | undefined>;
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(options: ThreadCreateIntentRegistryOptions = {}) {
    this.storage = options.storage;
    this.createId = options.createId ?? createClientRequestId;
    this.now = options.now ?? Date.now;
    this.digest = options.digest ?? sha256;
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.ttlMs = Math.max(1, Math.floor(options.ttlMs ?? DEFAULT_TTL_MS));
    this.restore();
  }

  async claim(input: CreateThreadBody): Promise<ThreadCreateIntentLease> {
    const canonical = canonicalThreadCreateIntent(input);
    const digest = await this.digest(canonical);
    // A raw canonical key is memory-only. This preserves correct retries in an
    // older browser without writing potentially sensitive prompts to storage.
    const fingerprint = digest ? `sha256:${digest}` : `memory:${canonical}`;
    const now = this.now();
    this.expire(now);
    const existing = this.entries.get(fingerprint);
    if (existing) {
      const touched = { ...existing, touchedAt: now };
      this.entries.delete(fingerprint);
      this.entries.set(fingerprint, touched);
      this.persist();
      return { fingerprint, clientRequestId: touched.clientRequestId };
    }

    const entry = { fingerprint, clientRequestId: this.createId(), projectId: input.projectId ?? "", touchedAt: now };
    this.entries.set(fingerprint, entry);
    this.prune();
    this.persist();
    return { fingerprint, clientRequestId: entry.clientRequestId };
  }

  forget(lease: ThreadCreateIntentLease): void {
    const current = this.entries.get(lease.fingerprint);
    if (!current || current.clientRequestId !== lease.clientRequestId) return;
    this.entries.delete(lease.fingerprint);
    this.persist();
  }

  forgetProject(projectId: string): void {
    let changed = false;
    for (const [fingerprint, intent] of this.entries) {
      if (intent.projectId !== projectId) continue;
      this.entries.delete(fingerprint);
      changed = true;
    }
    if (changed) this.persist();
  }

  private restore(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<StoredPayload>;
      if (parsed.version !== 1 || !Array.isArray(parsed.intents)) {
        this.storage.removeItem(STORAGE_KEY);
        return;
      }
      for (const intent of parsed.intents) {
        if (isStoredIntent(intent)) this.entries.set(intent.fingerprint, intent);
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
      if (now - intent.touchedAt > this.ttlMs || intent.touchedAt > now + this.ttlMs) {
        this.entries.delete(fingerprint);
      }
    }
  }

  private prune(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
  }

  private persist(): void {
    if (!this.storage) return;
    const intents = [...this.entries.values()].filter((intent) => intent.fingerprint.startsWith("sha256:"));
    try {
      if (!intents.length) this.storage.removeItem(STORAGE_KEY);
      else this.storage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, intents } satisfies StoredPayload));
    } catch {
      // A disabled/full sessionStorage must never prevent thread creation.
    }
  }
}

export function createBrowserThreadCreateIntentRegistry(): ThreadCreateIntentRegistry {
  return new ThreadCreateIntentRegistry({ storage: safeSessionStorage });
}

export function settleThreadCreateFailure(
  _registry: ThreadCreateIntentRegistry,
  _lease: ThreadCreateIntentLease,
  _cause: unknown,
): "retained" {
  // Reusing the same request id is safe for every failed response: if the
  // server committed before the response was lost it replays that object, and
  // if it did not commit the same id can be attempted again. Forget only after
  // a confirmed success, never by guessing from an HTTP status.
  return "retained";
}

export function withThreadCreateClientRequestId(
  input: CreateThreadBody,
  lease: ThreadCreateIntentLease,
): CreateThreadBody {
  return { ...input, clientRequestId: lease.clientRequestId };
}
