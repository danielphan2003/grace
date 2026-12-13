const shell = "grace-shell-v3";

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(shell);
      await cache.addAll(["/", "/manifest.webmanifest", "/icon.svg"]);
      const html = await (await cache.match("/")).text();
      const assets = [...html.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/gu)].map(
        (match) => match[1],
      );
      await cache.addAll(assets);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      caches.delete("grace-shell-v1"),
      caches.delete("grace-shell-v2"),
      self.clients.claim(),
    ]),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (
    url.pathname !== "/" &&
    !url.pathname.startsWith("/assets/") &&
    !["/manifest.webmanifest", "/icon.svg"].includes(url.pathname)
  )
    return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(shell);
      try {
        const response = await fetch(request);
        if (response.ok && response.type === "basic" && !response.redirected)
          await cache.put(request, response.clone()).catch(() => undefined);
        return response;
      } catch {
        return (await cache.match(request)) ?? Response.error();
      }
    })(),
  );
});
