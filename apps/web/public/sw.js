const CACHE_NAME = "grace-shell-v10";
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

const trimCoverCache = async (coverCache) => {
  const keys = await coverCache.keys();
  if (keys.length <= MAX_COVER_ENTRIES) return;
  const excess = keys.length - MAX_COVER_ENTRIES;
  for (let i = 0; i < excess; i += 1) {
    await coverCache.delete(keys[i]);
  }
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
        try {
          const response = await fetch(request);
          const cacheControl = response.headers.get("cache-control") ?? "";
          if (isCacheableResponse(response) && cacheControl.toLowerCase().includes("immutable")) {
            await coverCache.put(request, response.clone()).catch(() => undefined);
            await trimCoverCache(coverCache).catch(() => undefined);
          }
          return response;
        } catch {
          return Response.error();
        }
      })(),
    );
    return;
  }

  if (
    url.pathname.startsWith("/assets/") ||
    url.pathname === "/manifest.webmanifest" ||
    url.pathname === "/icon.svg"
  ) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const response = await fetch(request);
          if (isCacheableResponse(response)) {
            await cache.put(request, response.clone()).catch(() => undefined);
          }
          return response;
        } catch {
          return Response.error();
        }
      })(),
    );
    return;
  }

  if (url.pathname !== "/") return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const response = await fetch(request);
        if (isCacheableResponse(response)) {
          await cache.put("/", response.clone()).catch(() => undefined);
        }
        return response;
      } catch {
        const cached = await cache.match("/", { ignoreSearch: true });
        return cached ?? Response.error();
      }
    })(),
  );
});
