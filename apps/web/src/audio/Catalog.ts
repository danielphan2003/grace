// @effect-diagnostics globalFetch:off -- Cache Storage holds the shared catalog and cursor together, never user data.
import { LibraryStats, SyncDeltaResponse, Track, type TrackId } from "@grace/contracts";

const storage = "grace-catalog-v1";
const key = "/.grace/catalog";

function order(a: Track, b: Track) {
  return (
    a.artist.localeCompare(b.artist) ||
    a.album.localeCompare(b.album) ||
    (a.discNumber ?? 0) - (b.discNumber ?? 0) ||
    (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
    a.title.localeCompare(b.title)
  );
}

export class Catalog {
  private cursor = 0;
  private tracks = new Map<TrackId, Track>();
  private pending = Promise.resolve();
  private readonly publish: (tracks: Track[], stats: LibraryStats | null) => void;
  constructor(publish: (tracks: Track[], stats: LibraryStats | null) => void) {
    this.publish = publish;
  }
  restore() {
    this.pending = this.pending.then(async () => {
      try {
        const saved = await (await caches.open(storage)).match(key);
        if (!saved) return;
        const snapshot = SyncDeltaResponse.make(await saved.json());
        this.tracks = new Map(snapshot.upsertedTracks.map((track) => [track.id, track]));
        this.cursor = snapshot.cursor;
        this.publish([...this.tracks.values()], null);
      } catch {
        // Private browsing may disable Cache Storage.
      }
    });
  }
  refresh() {
    const job = this.pending.then(() => this.update());
    this.pending = job.catch(() => undefined);
    return job;
  }
  private async update() {
    if (document.hidden) return;
    const res = await fetch("/api/stats");
    if (!res.ok) throw new Error("Library unavailable");
    const stats = LibraryStats.make(await res.json());
    const reset =
      stats.syncCursor < this.cursor ||
      (stats.syncCursor === this.cursor && stats.trackCount !== this.tracks.size);
    let cursor = reset ? 0 : this.cursor;
    const tracks = reset ? new Map<TrackId, Track>() : new Map(this.tracks);
    while (cursor < stats.syncCursor) {
      if (document.hidden) return;
      const response = await fetch(`/api/sync?cursor=${cursor}&limit=200`);
      if (!response.ok) throw new Error("Catalog unavailable");
      const page = SyncDeltaResponse.make(await response.json());
      if (
        page.fromCursor !== cursor ||
        page.cursor < cursor ||
        (page.hasMore && page.cursor === cursor)
      )
        throw new Error("Invalid catalog cursor");
      for (const id of page.removedTrackIds) tracks.delete(id);
      for (const track of page.upsertedTracks) tracks.set(track.id, track);
      cursor = page.cursor;
      if (!page.hasMore) {
        cursor = Math.max(cursor, stats.syncCursor);
        break;
      }
    }
    const sorted = [...tracks.values()].sort(order);
    const changed = reset || cursor !== this.cursor;
    this.cursor = cursor;
    this.tracks = tracks;
    this.publish(sorted, stats);
    if (!changed) return;
    try {
      const cache = await caches.open(storage);
      await cache.put(
        key,
        Response.json({
          fromCursor: 0,
          cursor,
          hasMore: false,
          removedTrackIds: [],
          upsertedTracks: sorted,
        }),
      );
    } catch {
      // Keep the live catalog when the browser denies persistence.
    }
  }
}
