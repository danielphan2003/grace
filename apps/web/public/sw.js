const CACHE_NAME = "grace-shell-v11";
const PIN_META_STORE = "grace-pins-meta-v1";
const COVER_CACHE = "grace-covers-v1";
const MAX_COVER_ENTRIES = 200;
const COVER_TRIM_MARGIN = 20;

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await cache.addAll(["/", "/manifest.webmanifest", "/icon.svg"]);
      const rootResponse = await cache.match("/");
      if (rootResponse) {
        const html = await rootResponse.text();
        const assets = [...html.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/gu)].map(
          (match) => match[1],
        );
        if (assets.length > 0) {
          await cache.addAll(assets);
        }
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith("grace-shell-") && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

const isCacheableResponse = (response) =>
  response.ok && (response.type === "basic" || response.type === "default") && !response.redirected;

const isImmutableResponse = (response) =>
  isCacheableResponse(response) &&
  (response.headers.get("cache-control") ?? "").toLowerCase().includes("immutable");

const writeCache = async (cache, key, response) => {
  try {
    await cache.put(key, response);
  } catch (error) {
    console.warn("Grace service worker could not cache a response", error);
  }
};

let coverEntryEstimate = null;

const trimCoverCache = async (coverCache) => {
  const keys = await coverCache.keys();
  if (keys.length <= MAX_COVER_ENTRIES) {
    coverEntryEstimate = keys.length;
    return;
  }
  const excess = keys.length - MAX_COVER_ENTRIES;
  await Promise.all(keys.slice(0, excess).map((key) => coverCache.delete(key)));
  coverEntryEstimate = keys.length - excess;
};

const trimCoverCacheBestEffort = async (coverCache) => {
  try {
    await trimCoverCache(coverCache);
  } catch (error) {
    console.warn("Grace service worker could not trim the cover cache", error);
  }
};

const noteCoverCacheWrite = async (coverCache) => {
  if (coverEntryEstimate === null) {
    await trimCoverCacheBestEffort(coverCache);
    return;
  }
  coverEntryEstimate += 1;
  if (coverEntryEstimate <= MAX_COVER_ENTRIES + COVER_TRIM_MARGIN) return;
  await trimCoverCacheBestEffort(coverCache);
};

const scheduleBackground = (event, work) => {
  event.waitUntil(
    (async () => {
      try {
        await work();
      } catch (error) {
        console.warn("Grace service worker background task failed", error);
      }
    })(),
  );
};

const fetchAndCache = async (event, request, cache, key, shouldCache, afterCache) => {
  let response;
  try {
    response = await fetch(request);
  } catch {
    return null;
  }
  if (shouldCache(response)) {
    const copy = response.clone();
    scheduleBackground(event, async () => {
      await writeCache(cache, key, copy);
      if (afterCache) await afterCache();
    });
  }
  return response;
};

const cacheFirst = async (event, cacheName, request) => {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  return (
    (await fetchAndCache(event, request, cache, request, isCacheableResponse)) ?? Response.error()
  );
};

const staleWhileRevalidate = (event, cacheName, request, key, matchOptions) => {
  const networkResponse = fetch(request).then(
    (response) => {
      const copy = isCacheableResponse(response) ? response.clone() : null;
      return { response, copy };
    },
    () => null,
  );
  scheduleBackground(event, async () => {
    const result = await networkResponse;
    if (result?.copy) {
      const cache = await caches.open(cacheName);
      await writeCache(cache, key, result.copy);
    }
  });
  return (async () => {
    const cache = await caches.open(cacheName);
    const cached = await cache.match(key, matchOptions);
    if (cached) return cached;
    const result = await networkResponse;
    return result?.response ?? Response.error();
  })();
};

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/api/covers/")) {
    event.respondWith(
      (async () => {
        const pinMeta = await caches.open(PIN_META_STORE);
        const pinned = await pinMeta.match(request, { ignoreSearch: true });
        if (pinned) return pinned;
        const coverCache = await caches.open(COVER_CACHE);
        const cached = await coverCache.match(request);
        if (cached) return cached;
        const response = await fetchAndCache(
          event,
          request,
          coverCache,
          request,
          isImmutableResponse,
          () => noteCoverCacheWrite(coverCache),
        );
        return response ?? Response.error();
      })(),
    );
    return;
  }

  if (
    url.pathname.startsWith("/assets/") ||
    url.pathname === "/manifest.webmanifest" ||
    url.pathname === "/icon.svg"
  ) {
    event.respondWith(cacheFirst(event, CACHE_NAME, request));
    return;
  }

  if (url.pathname !== "/") return;
  event.respondWith(staleWhileRevalidate(event, CACHE_NAME, request, "/", { ignoreSearch: true }));
});
