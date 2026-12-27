// @effect-diagnostics nodeBuiltinImport:off -- service worker unit harness reads public/sw.js from disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { describe, expect, it } from "vite-plus/test";

const ORIGIN = "https://grace.test";
const SHELL_CACHE = "grace-shell-v11";
const PIN_META_STORE = "grace-pins-meta-v1";
const COVER_CACHE = "grace-covers-v1";
const MAX_COVER_ENTRIES = 200;
const COVER_TRIM_MARGIN = 20;

const swSource = NodeFS.readFileSync(
  NodePath.resolve(import.meta.dirname, "../public/sw.js"),
  "utf8",
);

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const cacheKeyHref = (key: string | { readonly url: string }): string => {
  const raw = typeof key === "string" ? key : key.url;
  return new URL(raw, ORIGIN).href;
};

class FakeCache {
  readonly entries = new Map<string, Response>();
  readonly matchCalls: Array<{ readonly href: string; readonly ignoreSearch: boolean }> = [];
  keysCalls = 0;
  deleteCalls = 0;
  putCalls = 0;
  activeDeletes = 0;
  maxConcurrentDeletes = 0;
  putDelay: Promise<void> | undefined;
  onPut: (() => void) | undefined;

  async match(
    key: string | { readonly url: string },
    options: { readonly ignoreSearch?: boolean } = {},
  ): Promise<Response | undefined> {
    const href = cacheKeyHref(key);
    const ignoreSearch = options.ignoreSearch === true;
    this.matchCalls.push({ href, ignoreSearch });
    if (ignoreSearch) {
      const target = new URL(href);
      for (const [storedHref, response] of this.entries) {
        const stored = new URL(storedHref);
        if (stored.origin === target.origin && stored.pathname === target.pathname) {
          return response.clone();
        }
      }
      return undefined;
    }
    return this.entries.get(href)?.clone();
  }

  async put(key: string | { readonly url: string }, response: Response): Promise<void> {
    this.putCalls += 1;
    this.onPut?.();
    if (this.putDelay !== undefined) await this.putDelay;
    this.entries.set(cacheKeyHref(key), response.clone());
  }

  async delete(key: string | { readonly url: string }): Promise<boolean> {
    this.deleteCalls += 1;
    this.activeDeletes += 1;
    this.maxConcurrentDeletes = Math.max(this.maxConcurrentDeletes, this.activeDeletes);
    await Promise.resolve();
    const removed = this.entries.delete(cacheKeyHref(key));
    this.activeDeletes -= 1;
    return removed;
  }

  async keys(): Promise<Array<{ readonly url: string }>> {
    this.keysCalls += 1;
    return [...this.entries.keys()].map((href) => ({ url: href }));
  }
}

class FakeCacheStorage {
  readonly caches = new Map<string, FakeCache>();

  async open(name: string): Promise<FakeCache> {
    let cache = this.caches.get(name);
    if (cache === undefined) {
      cache = new FakeCache();
      this.caches.set(name, cache);
    }
    return cache;
  }

  async keys(): Promise<Array<string>> {
    return [...this.caches.keys()];
  }

  async delete(name: string): Promise<boolean> {
    return this.caches.delete(name);
  }

  async match(): Promise<Response | undefined> {
    return undefined;
  }
}

class FakeFetchEvent {
  readonly request: Request;
  responsePromise: Promise<Response> | undefined;
  readonly waitUntilPromises: Array<Promise<unknown>> = [];
  waitUntilCallsAtDispatch = 0;
  settled = false;

  constructor(request: Request) {
    this.request = request;
  }

  respondWith(response: Response | Promise<Response>): void {
    this.responsePromise = Promise.resolve(response);
    void this.responsePromise.then(
      () => {
        this.settled = true;
      },
      () => {
        this.settled = true;
      },
    );
  }

  waitUntil(promise: Promise<unknown>): void {
    if (this.settled) throw new Error("InvalidStateError: event finished before waitUntil");
    this.waitUntilPromises.push(Promise.resolve(promise));
  }
}

type FetchImpl = (request: Request) => Promise<Response>;
type FetchListener = (event: FakeFetchEvent) => void;

const createHarness = (fetchImpl: FetchImpl) => {
  const storage = new FakeCacheStorage();
  let fetchListener: FetchListener | undefined;
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: FetchListener) => {
      if (type === "fetch") fetchListener = listener;
    },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  NodeVM.runInNewContext(
    swSource,
    {
      self,
      caches: storage,
      fetch: fetchImpl,
      Response,
      URL,
      console: { warn: () => {} },
    },
    { filename: "sw.js" },
  );
  const listener = fetchListener;
  if (listener === undefined) throw new Error("service worker did not register fetch");

  const dispatchFetch = async (path: string, init?: RequestInit) => {
    const request = new Request(new URL(path, ORIGIN), init);
    const event = new FakeFetchEvent(request);
    listener(event);
    event.waitUntilCallsAtDispatch = event.waitUntilPromises.length;
    if (event.responsePromise === undefined) throw new Error(`fetch was not handled: ${path}`);
    const response = await event.responsePromise;
    return {
      response,
      event,
      waitForBackground: async () => {
        await Promise.all(event.waitUntilPromises);
      },
    };
  };

  return { storage, dispatchFetch };
};

const htmlResponse = (body: string) =>
  new Response(body, { status: 200, headers: { "content-type": "text/html" } });

const coverResponse = (body: string) =>
  new Response(body, {
    status: 200,
    headers: {
      "content-type": "image/webp",
      "cache-control": "public, max-age=31536000, immutable",
    },
  });

describe("Grace web service worker", () => {
  it("serves the cached shell immediately while a delayed root request refreshes the cache", async () => {
    const pendingRoots: Array<ReturnType<typeof deferred<Response>>> = [];
    const harness = createHarness((request) => {
      if (new URL(request.url).pathname !== "/") {
        return Promise.reject(new Error(`unexpected fetch: ${request.url}`));
      }
      const gate = deferred<Response>();
      pendingRoots.push(gate);
      return gate.promise;
    });
    const shellCache = await harness.storage.open(SHELL_CACHE);
    await shellCache.put("/", htmlResponse("<html>shell v1</html>"));

    const first = await harness.dispatchFetch("/");
    expect(first.event.waitUntilCallsAtDispatch).toBe(1);
    expect(await first.response.text()).toBe("<html>shell v1</html>");
    expect(pendingRoots).toHaveLength(1);
    expect(first.event.waitUntilPromises).toHaveLength(1);

    pendingRoots[0]?.resolve(htmlResponse("<html>shell v2</html>"));
    await first.waitForBackground();
    expect(await (await shellCache.match("/"))?.text()).toBe("<html>shell v2</html>");

    const second = await harness.dispatchFetch("/");
    expect(await second.response.text()).toBe("<html>shell v2</html>");
    expect(pendingRoots).toHaveLength(2);
    pendingRoots[1]?.resolve(htmlResponse("<html>shell v3</html>"));
    await second.waitForBackground();
    expect(await (await shellCache.match("/"))?.text()).toBe("<html>shell v3</html>");
  });

  it("fetches the shell on first install with no cache and caches it in the background", async () => {
    const putGate = deferred<void>();
    const putStarted = deferred<void>();
    const harness = createHarness((request) => {
      if (new URL(request.url).pathname !== "/") {
        return Promise.reject(new Error(`unexpected fetch: ${request.url}`));
      }
      return Promise.resolve(htmlResponse("<html>first install</html>"));
    });
    const shellCache = await harness.storage.open(SHELL_CACHE);
    shellCache.putDelay = putGate.promise;
    shellCache.onPut = () => putStarted.resolve();

    const result = await harness.dispatchFetch("/");
    expect(result.event.waitUntilCallsAtDispatch).toBe(1);
    expect(await result.response.text()).toBe("<html>first install</html>");
    await putStarted.promise;
    expect(await shellCache.match("/")).toBeUndefined();

    putGate.resolve();
    await result.waitForBackground();
    expect(await (await shellCache.match("/"))?.text()).toBe("<html>first install</html>");
  });

  it("returns a cache-first network response before its background cache write completes", async () => {
    const putGate = deferred<void>();
    const putStarted = deferred<void>();
    const harness = createHarness((request) => {
      if (new URL(request.url).pathname !== "/assets/app.js") {
        return Promise.reject(new Error(`unexpected fetch: ${request.url}`));
      }
      return Promise.resolve(
        new Response("console.log(1);", {
          status: 200,
          headers: { "content-type": "text/javascript" },
        }),
      );
    });
    const shellCache = await harness.storage.open(SHELL_CACHE);
    shellCache.putDelay = putGate.promise;
    shellCache.onPut = () => putStarted.resolve();

    const result = await harness.dispatchFetch("/assets/app.js");
    expect(await result.response.text()).toBe("console.log(1);");
    await putStarted.promise;
    expect(await shellCache.match("/assets/app.js")).toBeUndefined();

    putGate.resolve();
    await result.waitForBackground();
    expect(await (await shellCache.match("/assets/app.js"))?.text()).toBe("console.log(1);");
  });

  it("serves the cached shell offline and keeps the cache intact when refresh fails", async () => {
    const harness = createHarness(() => Promise.reject(new Error("offline")));
    const shellCache = await harness.storage.open(SHELL_CACHE);
    await shellCache.put("/", htmlResponse("<html>offline shell</html>"));

    const result = await harness.dispatchFetch("/?source=pwa");
    expect(result.event.waitUntilCallsAtDispatch).toBe(1);
    expect(await result.response.text()).toBe("<html>offline shell</html>");
    await result.waitForBackground();
    expect(await (await shellCache.match("/"))?.text()).toBe("<html>offline shell</html>");
  });

  it("batches cover cache trimming and keeps the cover cache bounded", async () => {
    const harness = createHarness((request) => {
      const url = new URL(request.url);
      if (!url.pathname.startsWith("/api/covers/")) {
        return Promise.reject(new Error(`unexpected fetch: ${request.url}`));
      }
      return Promise.resolve(coverResponse(`cover:${url.pathname}`));
    });
    const coverCache = await harness.storage.open(COVER_CACHE);
    const total = MAX_COVER_ENTRIES + COVER_TRIM_MARGIN + 10;

    for (let index = 0; index < total; index += 1) {
      const result = await harness.dispatchFetch(`/api/covers/${index}?size=300`);
      expect(result.response.ok).toBe(true);
      await result.waitForBackground();
    }

    expect(coverCache.entries.size).toBe(
      MAX_COVER_ENTRIES + total - (MAX_COVER_ENTRIES + COVER_TRIM_MARGIN + 1),
    );
    expect(coverCache.entries.size).toBeLessThanOrEqual(MAX_COVER_ENTRIES + COVER_TRIM_MARGIN);
    expect(coverCache.keysCalls).toBe(2);
    expect(coverCache.deleteCalls).toBe(
      MAX_COVER_ENTRIES + COVER_TRIM_MARGIN + 1 - MAX_COVER_ENTRIES,
    );
    expect(coverCache.maxConcurrentDeletes).toBeGreaterThan(1);
  });

  it("trims a pre-existing oversized cover cache and matches pins ignoring search once", async () => {
    let fetches = 0;
    const harness = createHarness((request) => {
      fetches += 1;
      const url = new URL(request.url);
      if (!url.pathname.startsWith("/api/covers/")) {
        return Promise.reject(new Error(`unexpected fetch: ${request.url}`));
      }
      return Promise.resolve(coverResponse(`cover:${url.pathname}`));
    });
    const pinMeta = await harness.storage.open(PIN_META_STORE);
    await pinMeta.put("/api/covers/pinned", coverResponse("pinned cover"));
    const coverCache = await harness.storage.open(COVER_CACHE);
    await coverCache.put("/api/covers/cached?size=300", coverResponse("cached cover"));
    for (let index = 0; index < MAX_COVER_ENTRIES + 30; index += 1) {
      await coverCache.put(`/api/covers/old-${index}`, coverResponse(`old:${index}`));
    }

    const pinned = await harness.dispatchFetch("/api/covers/pinned?size=300");
    expect(await pinned.response.text()).toBe("pinned cover");
    expect(pinMeta.matchCalls).toEqual([
      { href: new URL("/api/covers/pinned?size=300", ORIGIN).href, ignoreSearch: true },
    ]);
    expect(fetches).toBe(0);

    const cached = await harness.dispatchFetch("/api/covers/cached?size=300");
    expect(await cached.response.text()).toBe("cached cover");
    expect(fetches).toBe(0);

    const fresh = await harness.dispatchFetch("/api/covers/fresh?size=300");
    expect(await fresh.response.text()).toBe("cover:/api/covers/fresh");
    await fresh.waitForBackground();
    expect(fetches).toBe(1);
    expect(coverCache.entries.size).toBe(MAX_COVER_ENTRIES);
    expect(coverCache.keysCalls).toBe(1);
    expect(coverCache.deleteCalls).toBe(MAX_COVER_ENTRIES + 30 + 2 - MAX_COVER_ENTRIES);
  });
});
