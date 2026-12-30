import {
  IDLE_OFFLINE_PROGRESS,
  OFFLINE_POLICIES,
  type GraceStorageHost,
  type OfflinePolicy,
  type OfflineProgress,
} from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import { isLocalTrackId } from "./LocalLibrary.ts";

export function computeDesiredPolicyPins(
  policy: OfflinePolicy,
  tracks: ReadonlyArray<Track>,
  favorites: ReadonlySet<TrackId>,
  recent: ReadonlyArray<TrackId>,
  recentLimit = 25,
  lookup?: ReadonlyMap<TrackId, unknown>,
): Set<TrackId> {
  const available = lookup ?? new Map(tracks.map((track) => [track.id, track]));
  const desired = new Set<TrackId>();
  const include = (id: TrackId) => {
    if (!isLocalTrackId(id) && available.has(id)) desired.add(id);
  };
  if (policy === "favorites" || policy === "favorites_recent")
    for (const id of favorites) include(id);
  if (policy === "recent" || policy === "favorites_recent") {
    let count = 0;
    for (const id of recent) {
      if (count >= recentLimit) break;
      if (!isLocalTrackId(id) && available.has(id)) {
        include(id);
        count++;
      }
    }
  }
  return desired;
}

interface PolicyLibrary {
  readonly tracks: ReadonlyArray<Track>;
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly recentTrackIds: ReadonlyArray<TrackId>;
  readonly pinnedTrackIds: ReadonlySet<TrackId>;
}

export class WebOfflinePolicy {
  private policy: OfflinePolicy;
  private automatic = new Set<TrackId>();
  private progress: OfflineProgress = IDLE_OFFLINE_PROGRESS;
  private requested = false;
  private running = false;
  private previous: PolicyLibrary | undefined;
  private readonly storage: GraceStorageHost;
  private readonly library: () => PolicyLibrary;
  private readonly pin: (track: Track) => Promise<void>;
  private readonly unpin: (id: TrackId) => Promise<void>;
  private readonly changed: () => void;
  constructor(
    storage: GraceStorageHost,
    library: () => PolicyLibrary,
    pin: (track: Track) => Promise<void>,
    unpin: (id: TrackId) => Promise<void>,
    changed: () => void,
  ) {
    this.storage = storage;
    this.library = library;
    this.pin = pin;
    this.unpin = unpin;
    this.changed = changed;
    const saved = storage.getItem("grace.offlinePolicy.v1");
    this.policy = OFFLINE_POLICIES.some((item) => item.id === saved)
      ? (saved as OfflinePolicy)
      : "custom";
    try {
      const ids: unknown = JSON.parse(storage.getItem("grace.policyPins.v1") ?? "[]");
      if (Array.isArray(ids))
        this.automatic = new Set(ids.filter((id): id is TrackId => typeof id === "string"));
    } catch {
      /* Corrupt optional preferences use defaults. */
    }
  }
  getSnapshot() {
    return { policy: this.policy, progress: this.progress };
  }
  setPolicy(policy: OfflinePolicy) {
    this.policy = policy;
    this.storage.setItem("grace.offlinePolicy.v1", policy);
    this.previous = undefined;
    this.changed();
    this.reconcile();
  }
  userPin(id: TrackId) {
    this.automatic.delete(id);
    this.persist();
  }
  private persist() {
    this.storage.setItem("grace.policyPins.v1", JSON.stringify([...this.automatic]));
  }
  reconcile(force = false) {
    if (force) this.previous = undefined;
    const next = this.library();
    const previous = this.previous;
    if (
      previous?.tracks === next.tracks &&
      previous.favoriteIds === next.favoriteIds &&
      previous.recentTrackIds === next.recentTrackIds
    )
      return;
    this.previous = next;
    if (this.policy === "custom") return;
    this.requested = true;
    if (!this.running) void this.run();
  }
  private async run() {
    this.running = true;
    try {
      while (this.requested) {
        this.requested = false;
        if (
          this.policy === "custom" ||
          (typeof navigator !== "undefined" && navigator.onLine === false)
        )
          break;
        const snapshot = this.library();
        const byId = new Map(snapshot.tracks.map((track) => [track.id, track]));
        const desired = computeDesiredPolicyPins(
          this.policy,
          snapshot.tracks,
          snapshot.favoriteIds,
          snapshot.recentTrackIds,
          25,
          byId,
        );
        const additions = [...desired].filter((id) => !snapshot.pinnedTrackIds.has(id));
        this.progress = {
          active: true,
          completed: 0,
          total: additions.length,
          failed: 0,
          currentTitle: "",
        };
        this.changed();
        for (const id of this.automatic) {
          if (desired.has(id)) continue;
          try {
            await this.unpin(id);
            this.automatic.delete(id);
            this.persist();
          } catch {
            this.progress = { ...this.progress, failed: this.progress.failed + 1 };
          }
        }
        for (const id of additions) {
          if (this.requested) break;
          const track = byId.get(id);
          if (!track) continue;
          this.progress = { ...this.progress, currentTitle: track.title };
          this.changed();
          try {
            await this.pin(track);
            this.automatic.add(id);
            this.persist();
          } catch {
            this.progress = { ...this.progress, failed: this.progress.failed + 1 };
          }
          this.progress = { ...this.progress, completed: this.progress.completed + 1 };
          this.changed();
        }
      }
    } finally {
      this.running = false;
      this.progress = { ...this.progress, active: false, currentTitle: "" };
      this.changed();
    }
  }
}
