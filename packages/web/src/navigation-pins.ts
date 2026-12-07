import type { StorageLike } from "./safe-storage.js";
import { storageIsPersistent } from "./safe-storage.js";

export interface NavigationPin {
  id: string;
  /** A navigation label only; never a snapshot of an agent's live status. */
  title: string;
}

export const NAVIGATION_PIN_LIMIT = 100;
const MAX_STORED_CHARS = 80_000;
type PinChangeListener = (projectId: string, durable: boolean) => void;
const changeListeners = new Set<PinChangeListener>();

/** Native storage events do not reach the tab that performed the mutation. */
export function subscribeNavigationPins(listener: PinChangeListener): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

function notifyPinsChanged(projectId: string, durable: boolean): void {
  for (const listener of changeListeners) {
    try { listener(projectId, durable); } catch { /* observers cannot fail cleanup */ }
  }
}

export function navigationPinsKey(projectId: string): string {
  return `ff.sidebar.pins.v1.${projectId}`;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function readNavigationPins(storage: StorageLike, projectId: string): NavigationPin[] {
  try {
    const raw = storage.getItem(navigationPinsKey(projectId));
    if (!raw || raw.length > MAX_STORED_CHARS) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || !Array.isArray(record.pins)) return [];
    const seen = new Set<string>();
    const pins: NavigationPin[] = [];
    for (const candidate of record.pins) {
      if (pins.length >= NAVIGATION_PIN_LIMIT) break;
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
      const pin = candidate as Record<string, unknown>;
      if (!validId(pin.id) || seen.has(pin.id) || typeof pin.title !== "string") continue;
      seen.add(pin.id);
      pins.push({ id: pin.id, title: pin.title.slice(0, 400) || "Новый чат" });
    }
    return pins;
  } catch {
    return [];
  }
}

export function writeNavigationPins(storage: StorageLike, projectId: string, pins: NavigationPin[]): boolean {
  let durable = false;
  try {
    if (!validId(projectId) || pins.length > NAVIGATION_PIN_LIMIT) return false;
    const value = JSON.stringify({ version: 1, pins });
    if (value.length > MAX_STORED_CHARS) return false;
    storage.setItem(navigationPinsKey(projectId), value);
    durable = storageIsPersistent(storage) && storage.getItem(navigationPinsKey(projectId)) === value;
  } catch {
    // Safe storage retains the new session value; callers still see non-durability.
  }
  notifyPinsChanged(projectId, durable);
  return durable;
}

/** Only confirmed deleted IDs are removed, never IDs absent from a paginated list. */
export function removeNavigationPins(storage: StorageLike, projectId: string, threadIds: Iterable<string>): boolean {
  if (!validId(projectId)) return false;
  const deleted = new Set(threadIds);
  if (!deleted.size) return true;
  try {
    const raw = storage.getItem(navigationPinsKey(projectId));
    if (raw !== null) {
      if (raw.length > MAX_STORED_CHARS) return false;
      const record: unknown = JSON.parse(raw);
      if (!record || typeof record !== "object" || Array.isArray(record)
        || (record as { version?: unknown }).version !== 1
        || !Array.isArray((record as { pins?: unknown }).pins)) return false;
    }
    const current = readNavigationPins(storage, projectId);
    const next = current.filter((pin) => !deleted.has(pin.id));
    if (next.length !== current.length) return writeNavigationPins(storage, projectId, next);
    return storageIsPersistent(storage);
  } catch {
    return false;
  }
}

export function removeProjectNavigationPins(storage: StorageLike, projectId: string): boolean {
  if (!validId(projectId)) return false;
  let durable = false;
  try {
    storage.removeItem(navigationPinsKey(projectId));
    durable = storageIsPersistent(storage) && storage.getItem(navigationPinsKey(projectId)) === null;
  } catch {
    // Keep cleanup failures visible; never clear another project's key.
  }
  notifyPinsChanged(projectId, durable);
  return durable;
}
