import { STORAGE_KEY_LINKED_ENVIRONMENTS } from "@grace/client-runtime";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getRemoteConnections, renameRemoteConnection } from "./webAuth.ts";

const linkedPayload = (id: string, name: string): string =>
  JSON.stringify([
    {
      id,
      name,
      serverUrl: `https://${id}.c-137.me`,
      authKind: "bearer",
      token: "tok",
      addedAtMs: 1,
    },
  ]);

const stubStorage = (initial?: Record<string, string>) => {
  const store = new Map(Object.entries(initial ?? {}));
  const getItem = vi.fn((key: string) => store.get(key) ?? null);
  const setItem = vi.fn((key: string, value: string) => {
    store.set(key, value);
  });
  const removeItem = vi.fn((key: string) => {
    store.delete(key);
  });
  const storage = { getItem, setItem, removeItem };
  vi.stubGlobal("localStorage", storage);
  return { store, getItem, setItem, removeItem, storage };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("webAuth remote connection cache", () => {
  it("caches getRemoteConnections reads and refreshes on helper mutations", () => {
    const { getItem, storage } = stubStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: linkedPayload("env_alpha", "Alpha"),
    });

    const first = getRemoteConnections();
    expect(first).toHaveLength(1);
    expect(first[0]?.name).toBe("Alpha");
    const readsAfterFirst = getItem.mock.calls.length;
    expect(readsAfterFirst).toBeGreaterThan(0);
    for (let i = 0; i < 1000; i += 1) {
      expect(getRemoteConnections()).toHaveLength(1);
    }
    expect(getItem).toHaveBeenCalledTimes(readsAfterFirst);

    renameRemoteConnection("env_alpha", "Renamed Alpha");
    const readsAfterRename = getItem.mock.calls.length;
    expect(getRemoteConnections()[0]?.name).toBe("Renamed Alpha");
    expect(getItem).toHaveBeenCalledTimes(readsAfterRename);

    const replacement = stubStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: linkedPayload("env_beta", "Beta"),
    });
    expect(getRemoteConnections()[0]?.environmentId).toBe("env_beta");
    expect(replacement.getItem).toHaveBeenCalled();
    expect(replacement.storage).not.toBe(storage);
  });

  it("invalidates cached connections on storage events", () => {
    const listeners: Array<(event: { key: string | null }) => void> = [];
    vi.stubGlobal("window", {
      addEventListener: (type: string, listener: (event: { key: string | null }) => void) => {
        if (type === "storage") listeners.push(listener);
      },
    });
    const { store, getItem } = stubStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: linkedPayload("env_alpha", "Alpha"),
    });

    expect(getRemoteConnections()[0]?.name).toBe("Alpha");
    const reads = getItem.mock.calls.length;
    store.set(STORAGE_KEY_LINKED_ENVIRONMENTS, linkedPayload("env_beta", "Beta"));
    expect(getRemoteConnections()[0]?.name).toBe("Alpha");
    expect(getItem).toHaveBeenCalledTimes(reads);

    expect(listeners).toHaveLength(1);
    listeners[0]!({ key: "unrelated.key" });
    expect(getRemoteConnections()[0]?.name).toBe("Alpha");
    listeners[0]!({ key: STORAGE_KEY_LINKED_ENVIRONMENTS });
    expect(getRemoteConnections()[0]?.name).toBe("Beta");
  });
});
