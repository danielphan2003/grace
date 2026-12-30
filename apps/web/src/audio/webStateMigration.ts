import {
  parseSyncDeltaResponse,
  scopedStorageKey,
  scopedTrackIdForEnvironment,
  type GraceStorageHost,
} from "@grace/client-runtime";
import * as Predicate from "effect/Predicate";
import type { Track, TrackId } from "@grace/contracts";

const object = Predicate.isObject;
const read = (storage: GraceStorageHost, key: string): unknown => {
  try {
    return JSON.parse(storage.getItem(key) ?? "null") as unknown;
  } catch {
    return null;
  }
};

/** Imports existing browser data into the shared store without removing the source data. */
export async function migrateWebState(
  storage: GraceStorageHost,
  environments: ReadonlyArray<{ readonly id: string }>,
  cache?: Cache,
): Promise<void> {
  const sessions = environments.length ? environments : [{ id: "__grace_cookie__" }];
  const pending: Record<string, boolean> = {};
  const importPending = storage.getItem("grace.web.pendingFavoritesImported.v1") !== "true";
  for (const [index, environment] of sessions.entries()) {
    const primary = index === 0;
    const key = (suffix: string) =>
      primary ? "grace." + suffix : scopedStorageKey(environment.id, suffix);
    const favorites = read(storage, key("pendingFavorites.v1"));
    if (importPending && object(favorites))
      for (const [id, value] of Object.entries(favorites)) {
        const favorited =
          typeof value === "boolean"
            ? value
            : object(value) && typeof value.favorited === "boolean"
              ? value.favorited
              : undefined;
        if (favorited !== undefined)
          pending[scopedTrackIdForEnvironment(environment.id, id as TrackId, sessions[0]!.id)] =
            favorited;
      }
    const sync = read(storage, key("syncState.v1"));
    if (
      primary &&
      storage.getItem("grace.recent.v1") === null &&
      object(sync) &&
      Array.isArray(sync.recentHistory)
    ) {
      storage.setItem(
        "grace.recent.v1",
        JSON.stringify(
          sync.recentHistory
            .filter(object)
            .map((entry) => entry.trackId)
            .filter((id) => typeof id === "string"),
        ),
      );
    }
    if (!cache || storage.getItem(key("catalog.v1")) !== null) continue;
    const path = primary
      ? "/.grace/catalog"
      : "/.grace/catalog/" + encodeURIComponent(environment.id);
    try {
      const response = await cache.match(path);
      if (!response) continue;
      const raw: unknown = await response.json();
      const snapshot = parseSyncDeltaResponse(raw);
      const tracks = new Map<TrackId, Track>(
        snapshot.upsertedTracks.map((track) => [track.id, track]),
      );
      let cursor = snapshot.cursor;
      const generation =
        object(raw) && typeof raw.snapshotGeneration === "string" ? raw.snapshotGeneration : null;
      const deltaResponse = generation ? await cache.match(path + ".delta") : undefined;
      if (deltaResponse) {
        const manifest: unknown = await deltaResponse.json();
        const groups: unknown[] = [];
        if (object(manifest) && manifest.generation === generation) {
          if (Array.isArray(manifest.deltas)) groups.push(manifest);
          else if (manifest.version === 2 && Array.isArray(manifest.segments)) {
            for (const segment of manifest.segments) {
              if (!object(segment) || !Number.isInteger(segment.index)) break;
              const part = await cache.match(
                path +
                  ".delta.seg." +
                  encodeURIComponent(generation!) +
                  "." +
                  String(segment.index),
              );
              if (!part) break;
              groups.push(await part.json());
            }
          }
        }
        for (const group of groups) {
          if (!object(group) || group.generation !== generation || !Array.isArray(group.deltas))
            break;
          for (const item of group.deltas) {
            const delta = parseSyncDeltaResponse({
              ...(object(item) ? item : {}),
              fromCursor: cursor,
              hasMore: false,
            });
            if (delta.cursor <= cursor) continue;
            for (const id of delta.removedTrackIds) tracks.delete(id);
            for (const track of delta.upsertedTracks) tracks.set(track.id, track);
            cursor = delta.cursor;
          }
        }
      }
      storage.setItem(key("catalog.v1"), JSON.stringify([...tracks.values()]));
      storage.setItem(key("cursor.v1"), String(cursor));
    } catch {
      /* Original Cache Storage data remains available if conversion fails. */
    }
  }
  if (importPending && Object.keys(pending).length)
    storage.setItem("grace.pendingFavorites.v1", JSON.stringify(pending));
  storage.setItem("grace.web.pendingFavoritesImported.v1", "true");
  if (storage.getItem("grace.cellular.lossless.v1") === null) {
    const old = storage.getItem("grace.cellularLossless.v1");
    if (old === "true" || old === "false") storage.setItem("grace.cellular.lossless.v1", old);
  }
}
