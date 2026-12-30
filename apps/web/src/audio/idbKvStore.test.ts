import { describe, expect, it } from "vite-plus/test";
import { createIdbKvStore, type LocalStorageLike } from "./idbKvStore.ts";

class MemoryLocalStorage implements LocalStorageLike {
  readonly data = new Map<string, string>();
  get length(): number {
    return this.data.size;
  }
  key(index: number): string | null {
    return Array.from(this.data.keys())[index] ?? null;
  }
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

const createFakeIdbFactory = () => {
  const backing = new Map<string, string>();
  let failTransactions = false;

  const makeReq = <T>(run: () => T) => {
    const req: {
      result: T;
      error: Error | null;
      onsuccess: (() => void) | null;
      onerror: (() => void) | null;
      onupgradeneeded: (() => void) | null;
      onblocked: (() => void) | null;
    } = {
      result: undefined as T,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    };
    queueMicrotask(() => {
      try {
        req.result = run();
        req.onsuccess?.();
      } catch (err) {
        req.error = err instanceof Error ? err : new Error(String(err));
        req.onerror?.();
      }
    });
    return req;
  };

  const fakeDb = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({}),
    transaction: () => {
      const tx: {
        error: Error | null;
        oncomplete: (() => void) | null;
        onerror: (() => void) | null;
        onabort: (() => void) | null;
        objectStore: () => {
          openCursor: () => unknown;
          put: (value: string, key: string) => void;
          delete: (key: string) => void;
        };
      } = {
        error: null,
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore: () => ({
          openCursor: () => {
            const entries = Array.from(backing.entries());
            let idx = 0;
            const req: {
              result: { key: string; value: string; continue: () => void } | null;
              onsuccess: (() => void) | null;
              onerror: (() => void) | null;
            } = {
              result: null,
              onsuccess: null,
              onerror: null,
            };
            const emitNext = () => {
              queueMicrotask(() => {
                if (idx >= entries.length) {
                  req.result = null;
                  req.onsuccess?.();
                  return;
                }
                const entry = entries[idx];
                idx += 1;
                if (entry === undefined) {
                  req.result = null;
                  req.onsuccess?.();
                  return;
                }
                req.result = {
                  key: entry[0],
                  value: entry[1],
                  continue: emitNext,
                };
                req.onsuccess?.();
              });
            };
            emitNext();
            return req;
          },
          put: (value: string, key: string) => {
            if (failTransactions) {
              throw new Error("write failed");
            }
            backing.set(key, value);
          },
          delete: (key: string) => {
            if (failTransactions) {
              throw new Error("delete failed");
            }
            backing.delete(key);
          },
        }),
      };
      queueMicrotask(() => {
        if (failTransactions) {
          tx.error = new Error("tx failed");
          tx.onerror?.();
        } else {
          tx.oncomplete?.();
        }
      });
      return tx;
    },
  };

  const factory = {
    open: () => makeReq(() => fakeDb),
  } as unknown as IDBFactory;

  return {
    factory,
    backing,
    setFailTransactions: (fail: boolean) => {
      failTransactions = fail;
    },
  };
};

describe("createIdbKvStore", () => {
  it("migrates localStorage entries into IndexedDB on hydrate and batches writes/deletes", async () => {
    const ls = new MemoryLocalStorage();
    ls.setItem("grace.connection.v1", '{"serverUrl":"https://grace.c-137.me"}');
    ls.setItem("grace.catalog.v1", "large-payload");
    const fakeIdb = createFakeIdbFactory();

    const store = createIdbKvStore({
      indexedDBFactory: fakeIdb.factory,
      localStorageImpl: ls,
    });

    // Reads fall back to localStorage before hydration finishes.
    expect(store.getItem("grace.connection.v1")).toBe('{"serverUrl":"https://grace.c-137.me"}');

    await store.hydrate();
    expect(store.isHydrated()).toBe(true);
    expect(store.isUsingIndexedDb()).toBe(true);
    expect(fakeIdb.backing.get("grace.connection.v1")).toBe(
      '{"serverUrl":"https://grace.c-137.me"}',
    );
    expect(fakeIdb.backing.get("grace.catalog.v1")).toBe("large-payload");

    store.setItem("grace.queue.v1", "v1");
    store.setItem("grace.queue.v1", "v2");
    store.removeItem("grace.catalog.v1");
    expect(store.getItem("grace.queue.v1")).toBe("v2");
    expect(store.getItem("grace.catalog.v1")).toBeNull();
    expect(store.listKeys().slice().sort()).toEqual(["grace.connection.v1", "grace.queue.v1"]);

    await store.flush();
    expect(fakeIdb.backing.get("grace.queue.v1")).toBe("v2");
    expect(fakeIdb.backing.has("grace.catalog.v1")).toBe(false);
  });

  it("preserves synchronous writes made before hydrate completes", async () => {
    const ls = new MemoryLocalStorage();
    ls.setItem("k", "from-ls");
    const fakeIdb = createFakeIdbFactory();
    fakeIdb.backing.set("k", "from-idb");

    const store = createIdbKvStore({
      indexedDBFactory: fakeIdb.factory,
      localStorageImpl: ls,
    });

    store.setItem("k", "from-sync-write");
    await store.hydrate();
    expect(store.getItem("k")).toBe("from-sync-write");
    expect(fakeIdb.backing.get("k")).toBe("from-sync-write");
  });

  it("falls back to localStorage when IndexedDB is unavailable", async () => {
    const ls = new MemoryLocalStorage();
    const store = createIdbKvStore({
      indexedDBFactory: null,
      localStorageImpl: ls,
    });

    await store.hydrate();
    expect(store.isHydrated()).toBe(true);
    expect(store.isUsingIndexedDb()).toBe(false);

    store.setItem("a", "1");
    expect(ls.getItem("a")).toBe("1");
    expect(store.getItem("a")).toBe("1");
    store.removeItem("a");
    expect(ls.getItem("a")).toBeNull();
  });

  it("falls back to localStorage if an IndexedDB write transaction fails", async () => {
    const ls = new MemoryLocalStorage();
    const fakeIdb = createFakeIdbFactory();
    const store = createIdbKvStore({
      indexedDBFactory: fakeIdb.factory,
      localStorageImpl: ls,
    });
    await store.hydrate();

    fakeIdb.setFailTransactions(true);
    store.setItem("fallback-key", "saved");
    await store.flush();
    expect(store.isUsingIndexedDb()).toBe(false);
    expect(ls.getItem("fallback-key")).toBe("saved");
    expect(store.getItem("fallback-key")).toBe("saved");
  });
});
