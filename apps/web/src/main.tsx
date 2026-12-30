import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { migrateWebState } from "./audio/webStateMigration.ts";
import { getRemoteConnections } from "./audio/webAuth.ts";
import { webRuntimeStorage } from "./audio/webRuntimeStorage.ts";
import { initAppearance } from "./lib/appearance.ts";
import "./styles.css";

initAppearance();

if ("serviceWorker" in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });
  window.addEventListener("load", () => {
    void navigator.serviceWorker
      .register("/sw.js", { updateViaCache: "none" })
      .then((registration) => registration.update())
      .catch(() => {
        // Offline shell registration is best-effort during dev and insecure origins.
      });
  });
}

void webRuntimeStorage.hydrate().then(async () => {
  let cache: Cache | undefined;
  try {
    cache = await caches.open("grace-catalog-v1");
  } catch {
    /* Cache Storage can be disabled. */
  }
  await migrateWebState(
    webRuntimeStorage,
    getRemoteConnections().map((connection) => ({
      id: connection.environmentId ?? "remote_primary",
    })),
    cache,
  );
  const { App } = await import("./App.tsx");
  const root = document.getElementById("root");
  if (root !== null)
    createRoot(root).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
});
