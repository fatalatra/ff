export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PersistenceAwareStorage extends StorageLike {
  /** True only while writes still reach browser-backed storage. */
  isPersistent(): boolean;
}

type StorageResolver = () => StorageLike | undefined;

function resolveBrowserLocalStorage(): StorageLike | undefined {
  if (typeof window === "undefined") return undefined;
  return window.localStorage;
}

function resolveBrowserSessionStorage(): StorageLike | undefined {
  if (typeof window === "undefined") return undefined;
  return window.sessionStorage;
}

/**
 * Keeps selection state usable when browser storage is disabled, full, or
 * denied. Once persistence fails, this instance stays memory-backed so a
 * stale value in localStorage cannot overwrite a newer in-session value.
 */
export function createSafeStorage(resolveStorage: StorageResolver = resolveBrowserLocalStorage): PersistenceAwareStorage {
  const memory = new Map<string, string>();
  let persistent: StorageLike | undefined;
  let resolved = false;
  let memoryOnly = false;

  const backing = (): StorageLike | undefined => {
    if (memoryOnly) return undefined;
    if (resolved) return persistent;
    resolved = true;
    try {
      persistent = resolveStorage();
      if (!persistent) memoryOnly = true;
    } catch {
      memoryOnly = true;
    }
    return persistent;
  };

  const fallBackToMemory = (): void => {
    persistent = undefined;
    memoryOnly = true;
  };

  return {
    getItem(key) {
      const storage = backing();
      if (storage) {
        try {
          const value = storage.getItem(key);
          if (value === null) memory.delete(key);
          else memory.set(key, value);
          return value;
        } catch {
          fallBackToMemory();
        }
      }
      return memory.get(key) ?? null;
    },
    setItem(key, value) {
      memory.set(key, value);
      const storage = backing();
      if (!storage) return;
      try {
        storage.setItem(key, value);
      } catch {
        fallBackToMemory();
      }
    },
    removeItem(key) {
      memory.delete(key);
      const storage = backing();
      if (!storage) return;
      try {
        storage.removeItem(key);
      } catch {
        fallBackToMemory();
      }
    },
    isPersistent() {
      return Boolean(backing());
    },
  };
}

/** Plain injected test stores are durable by contract; safe stores report their live state. */
export function storageIsPersistent(storage: StorageLike): boolean {
  const candidate = storage as Partial<PersistenceAwareStorage>;
  try {
    return typeof candidate.isPersistent !== "function" || candidate.isPersistent();
  } catch {
    return false;
  }
}

/** One coherent fallback cache for every selection read/write in App. */
export const safeLocalStorage = createSafeStorage();
/** Reload-scoped persistence with the same denied/quota-safe fallback. */
export const safeSessionStorage = createSafeStorage(resolveBrowserSessionStorage);
