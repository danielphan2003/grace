import type { GraceStorageHost } from "@grace/client-runtime";

const DEFAULT_DB_NAME = "grace-kv-v1";
const DEFAULT_STORE_NAME = "kv";
const META_MIGRATED_KEY = "__grace_idb_migrated_v1";

export interface LocalStorageLike {
  readonly length: number;
  readonly key: (index: number) => string | null;
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void;
}

export interface IdbKvStoreOptions {
  readonly dbName?: string;
  readonly storeName?: string;
  readonly indexedDBFactory?: IDBFactory | null;
  readonly localStorageImpl?: LocalStorageLike | null;
}

export interface IdbKvStore extends GraceStorageHost {
  readonly hydrate: () => Promise<void>;
  readonly flush: () => Promise<void>;
  readonly isHydrated: () => boolean;
  readonly isUsingIndexedDb: () => boolean;
  readonly listKeys: () => ReadonlyArray<string>;
}

const defaultLocalStorage = (): LocalStorageLike | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

const defaultIndexedDb = (): IDBFactory | null => {
  try {
    return typeof indexedDB === "undefined" ? null : indexedDB;
  } catch {
    return null;
  }
};

const openDatabase = (
  factory: IDBFactory,
  dbName: string,
  storeName: string,
): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const req = factory.open(dbName, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
    req.onblocked = () => reject(new Error("IndexedDB open blocked"));
  });

const readAllEntries = (
  db: IDBDatabase,
  storeName: string,
): Promise<Array<[string, string]>> =>
  new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const store = tx.objectStore(storeName);
    const out: Array<[string, string]> = [];
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor === null) {
        resolve(out);
        return;
      }
      if (typeof cursor.key === "string" && typeof cursor.value === "string") {
        out.push([cursor.key, cursor.value]);
      }
      cursor.continue();
    };
    req.onerror = () => reject(req.error ?? new Error("IndexedDB cursor failed"));
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB read transaction failed"));
  });

const writeBatch = (
  db: IDBDatabase,
  storeName: string,
  ops: ReadonlyArray<readonly [string, string | null]>,
): Promise<void> =>
  new Promise((resolve, reject) => {
    if (ops.length === 0) {
      resolve();
      return;
    }
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    for (const [key, value] of ops) {
      if (value === null) {
        store.delete(key);
      } else {
        store.put(value, key);
      }
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write transaction aborted"));
  });

const readLocalStorageKeys = (ls: LocalStorageLike | null): ReadonlyArray<string> => {
  if (ls === null) return [];
  const keys: Array<string> = [];
  try {
    for (let i = 0; i < ls.length; i += 1) {
      const key = ls.key(i);
      if (key !== null) keys.push(key);
    }
  } catch {
    return [];
  }
  return keys;
};

/**
 * Synchronous in-memory `GraceStorageHost` backed by IndexedDB with one-time
 * migration from `localStorage` and transparent fallback when IndexedDB is unavailable.
 */
export const createIdbKvStore = (options: IdbKvStoreOptions = {}): IdbKvStore => {
  const dbName = options.dbName ?? DEFAULT_DB_NAME;
  const storeName = options.storeName ?? DEFAULT_STORE_NAME;
  const getFactory = () =>
    options.indexedDBFactory === undefined ? defaultIndexedDb() : options.indexedDBFactory;
  const getLs = () =>
    options.localStorageImpl === undefined ? defaultLocalStorage() : options.localStorageImpl;

  const cache = new Map<string, string>();
  const pendingOps = new Map<string, string | null>();
  let db: IDBDatabase | null = null;
  let hydrated = false;
  let usingIndexedDb = false;
  let hydratePromise: Promise<void> | null = null;
  let flushScheduled = false;
  let activeFlush: Promise<void> | null = null;

  const safeLsGet = (key: string): string | null => {
    const ls = getLs();
    if (ls === null) return null;
    try {
      return ls.getItem(key);
    } catch {
      return null;
    }
  };

  const safeLsSet = (key: string, value: string): void => {
    const ls = getLs();
    if (ls === null) return;
    try {
      ls.setItem(key, value);
    } catch {
      // Ignore quota / private browsing errors; memory cache retains the value.
    }
  };

  const safeLsRemove = (key: string): void => {
    const ls = getLs();
    if (ls === null) return;
    try {
      ls.removeItem(key);
    } catch {
      // Ignore private browsing errors.
    }
  };

  const runFlush = async (): Promise<void> => {
    while (db !== null && pendingOps.size > 0) {
      const batch = Array.from(pendingOps.entries());
      pendingOps.clear();
      try {
        await writeBatch(db, storeName, batch);
      } catch {
        // Fall back to localStorage for failed writes so data is not silently lost.
        for (const [key, value] of batch) {
          if (value === null) safeLsRemove(key);
          else safeLsSet(key, value);
        }
        usingIndexedDb = false;
        db = null;
        return;
      }
    }
  };

  const flush = (): Promise<void> => {
    if (activeFlush !== null) return activeFlush;
    const promise = runFlush().finally(() => {
      activeFlush = null;
      if (db !== null && pendingOps.size > 0) {
        scheduleFlush();
      }
    });
    activeFlush = promise;
    return promise;
  };

  const scheduleFlush = (): void => {
    if (flushScheduled || db === null) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      void flush();
    });
  };

  const hydrate = (): Promise<void> => {
    if (hydratePromise !== null) return hydratePromise;
    hydratePromise = (async () => {
      const factory = getFactory();
      if (factory === null) {
        hydrated = true;
        usingIndexedDb = false;
        return;
      }
      try {
        const opened = await openDatabase(factory, dbName, storeName);
        const existingEntries = await readAllEntries(opened, storeName);
        const migrated = existingEntries.some(([k]) => k === META_MIGRATED_KEY);
        const seedOps: Array<readonly [string, string | null]> = [];

        for (const [key, value] of existingEntries) {
          if (key === META_MIGRATED_KEY) continue;
          // Preserve writes/deletes performed synchronously before hydration completed.
          if (!pendingOps.has(key)) {
            cache.set(key, value);
          }
        }

        if (!migrated) {
          const lsKeys = readLocalStorageKeys(getLs());
          for (const key of lsKeys) {
            if (key === META_MIGRATED_KEY) continue;
            if (cache.has(key) || pendingOps.has(key)) continue;
            const value = safeLsGet(key);
            if (value !== null) {
              cache.set(key, value);
              seedOps.push([key, value]);
            }
          }
          seedOps.push([META_MIGRATED_KEY, "1"]);
        }

        if (pendingOps.size > 0) {
          for (const [key, value] of pendingOps.entries()) {
            seedOps.push([key, value]);
          }
          pendingOps.clear();
        }

        if (seedOps.length > 0) {
          await writeBatch(opened, storeName, seedOps);
        }

        db = opened;
        usingIndexedDb = true;
        hydrated = true;
      } catch {
        db = null;
        usingIndexedDb = false;
        hydrated = true;
      }
    })();
    return hydratePromise;
  };

  return {
    hydrate,
    flush,
    isHydrated: () => hydrated,
    isUsingIndexedDb: () => usingIndexedDb,
    getItem(key: string): string | null {
      if (cache.has(key)) {
        return cache.get(key) ?? null;
      }
      if (pendingOps.has(key)) {
        return pendingOps.get(key) ?? null;
      }
      if (!usingIndexedDb) {
        return safeLsGet(key);
      }
      return null;
    },
    setItem(key: string, value: string): void {
      cache.set(key, value);
      if (db !== null && usingIndexedDb) {
        pendingOps.set(key, value);
        scheduleFlush();
        return;
      }
      if (!hydrated && getFactory() !== null) {
        pendingOps.set(key, value);
      }
      safeLsSet(key, value);
    },
    removeItem(key: string): void {
      cache.delete(key);
      if (db !== null && usingIndexedDb) {
        pendingOps.set(key, null);
        scheduleFlush();
        return;
      }
      if (!hydrated && getFactory() !== null) {
        pendingOps.set(key, null);
      }
      safeLsRemove(key);
    },
    listKeys(): ReadonlyArray<string> {
      if (usingIndexedDb) {
        return Array.from(cache.keys());
      }
      const merged = new Set<string>(readLocalStorageKeys(getLs()));
      for (const key of cache.keys()) merged.add(key);
      for (const [key, value] of pendingOps.entries()) {
        if (value === null) merged.delete(key);
        else merged.add(key);
      }
      return Array.from(merged);
    },
  };
};
