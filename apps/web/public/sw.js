const CACHE_NAME = "grace-shell-v11";
const PIN_META_STORE = "grace-pins-meta-v1";
const COVER_CACHE = "grace-covers-v1";
const MAX_COVER_ENTRIES = 200;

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

const trimCoverCache = async (coverCache) => {
  const keys = await coverCache.keys();
  if (keys.length <= MAX_COVER_ENTRIES) return;
  const excess = keys.length - MAX_COVER_ENTRIES;
  for (let i = 0; i < excess; i += 1) {
    await coverCache.delete(keys[i]);
  }
};

const trimCoverCacheBestEffort = async (coverCache) => {
  try {
    await trimCoverCache(coverCache);
  } catch (error) {
    console.warn("Grace service worker could not trim the cover cache", error);
  }
};

const fetchAndCache = async (request, cache, key, shouldCache, afterCache) => {
  let response;
  try {
    response = await fetch(request);
  } catch {
    return null;
  }
  if (shouldCache(response)) {
    await writeCache(cache, key, response.clone());
    if (afterCache) await afterCache();
  }
  return response;
};

const cacheFirst = async (cacheName, request) => {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  return (await fetchAndCache(request, cache, request, isCacheableResponse)) ?? Response.error();
};

const networkFirst = async (cacheName, request, key, matchOptions) => {
  const cache = await caches.open(cacheName);
  const response = await fetchAndCache(request, cache, key, isCacheableResponse);
  if (response) return response;
  const cached = await cache.match(key, matchOptions);
  return cached ?? Response.error();
};

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/api/covers/")) {
    event.respondWith(
      (async () => {
        const pinMeta = await caches.open(PIN_META_STORE);
        const pinned =
          (await pinMeta.match(request)) ?? (await pinMeta.match(request, { ignoreSearch: true }));
        if (pinned) return pinned;
        const coverCache = await caches.open(COVER_CACHE);
        const cached = await coverCache.match(request);
        if (cached) return cached;
        const response = await fetchAndCache(
          request,
          coverCache,
          request,
          isImmutableResponse,
          () => trimCoverCacheBestEffort(coverCache),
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
    event.respondWith(cacheFirst(CACHE_NAME, request));
    return;
  }

  if (url.pathname !== "/") return;
  event.respondWith(networkFirst(CACHE_NAME, request, "/", { ignoreSearch: true }));
});
