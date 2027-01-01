// @effect-diagnostics globalDate:off -- expires cached server history when users reopen it.
import { useSyncExternalStore } from "react";
import type { GraceApiClient } from "@grace/client-runtime";
import type { HistoryExportListen } from "@grace/contracts";
import { getGraceStore, useGraceSelector } from "../../state/graceStore.ts";

interface HistorySnapshot {
  readonly items: ReadonlyArray<HistoryExportListen>;
  readonly loading: boolean;
  readonly error: string | null;
}

interface HistoryResource {
  snapshot: HistorySnapshot;
  updatedAt: number;
  loading: boolean;
  readonly listeners: Set<() => void>;
}

const LOADING: HistorySnapshot = { items: [], loading: true, error: null };
const resources = new WeakMap<GraceApiClient, Map<string, HistoryResource>>();
const OFFLINE: HistorySnapshot = {
  items: [],
  loading: false,
  error: "Connect to a server to see playback history.",
};

function resourceFor(api: GraceApiClient, key: string): HistoryResource {
  let entries = resources.get(api);
  if (!entries) {
    entries = new Map();
    resources.set(api, entries);
  }
  let resource = entries.get(key);
  if (!resource) {
    if (entries.size >= 32) {
      for (const [oldKey, old] of entries) {
        if (old.listeners.size === 0 && !old.loading) {
          entries.delete(oldKey);
          break;
        }
      }
    }
    resource = { snapshot: LOADING, updatedAt: 0, loading: false, listeners: new Set() };
    entries.set(key, resource);
  }
  return resource;
}

function publish(resource: HistoryResource, snapshot: HistorySnapshot): void {
  resource.snapshot = snapshot;
  for (const listener of resource.listeners) listener();
}

function refresh(
  api: GraceApiClient,
  resource: HistoryResource,
  page: number,
  pageSize: number,
  beforeMs?: number,
): void {
  if (resource.loading || Date.now() - resource.updatedAt < 30_000) return;
  resource.loading = true;
  publish(resource, LOADING);
  void api.getPlaybackHistory(pageSize, page * pageSize, beforeMs).then(
    (result) => {
      resource.loading = false;
      resource.updatedAt = Date.now();
      publish(resource, { items: result.listens, loading: false, error: null });
    },
    () => {
      resource.loading = false;
      resource.updatedAt = Date.now();
      publish(resource, { items: [], loading: false, error: "Could not load playback history." });
    },
  );
}

export function usePlaybackHistory(
  page: number,
  pageSize: number,
  beforeMs?: number,
  enabled = true,
): HistorySnapshot {
  useGraceSelector((state) => state.environments);
  const revision = useGraceSelector((state) => state.telemetryRevision);
  const api = enabled ? getGraceStore().getApiForCapability("streaming") : null;
  const key = `${page}:${pageSize}:${beforeMs ?? `current-${revision}`}`;
  return useSyncExternalStore(
    (listener) => {
      if (!api) return () => {};
      const resource = resourceFor(api, key);
      resource.listeners.add(listener);
      refresh(api, resource, page, pageSize, beforeMs);
      return () => resource.listeners.delete(listener);
    },
    () => (api ? resourceFor(api, key).snapshot : OFFLINE),
  );
}

export function useOnDevicePlaybackHistory(): ReadonlyArray<HistoryExportListen> {
  useGraceSelector((state) => state.telemetryRevision);
  return getGraceStore()
    .getOnDevicePlaybackHistory()
    .map((event) => ({
      listened_at: Math.max(0, Math.floor(event.startedAtMs / 1_000)),
      track_metadata: {
        artist_name: event.artist,
        track_name: event.title,
        release_name: event.album,
        additional_info: {
          duration_ms: event.durationMs,
          media_player: "Grace" as const,
          grace_source: "grace" as const,
          ...(event.trackId ? { grace_track_id: event.trackId } : {}),
        },
      },
    }))
    .reverse();
}
