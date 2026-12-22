// @effect-diagnostics globalFetch:off globalTimers:off globalDate:off -- binds Nitro runtime fetch, offline policy reconciliation, and sleep timer into GraceClientStore.
import { useSyncExternalStore } from "react";
import {
  GraceClientStore,
  type GraceClientSnapshot,
  type GraceHttpResponse,
  type PlaybackClockSnapshot,
} from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import type { ClockSubscriberDemand } from "@grace/domain";
import type { ImageLoader } from "nitro-ui-renderer/hybrids";
import { platformFetch } from "../platform/globals.ts";
import {
  createNativeAudioHost,
  createNativeOfflineHost,
  createNativeStorageHost,
  createNitroWebSocket,
  graceAudio,
  gracePlatform,
} from "../platform/native.ts";
import { coverArtHue, DEFAULT_GRACE_HUE } from "../ui/materialYou.logic.ts";
import { useBlurredCoverLoader } from "../ui/RemoteImage.tsx";
import type { GraceAppearancePref } from "../ui/theme.ts";
import { applyAppearanceMode } from "../ui/uikit.ts";
import {
  computeDesiredOfflineTrackIds,
  computeOfflinePolicySignature,
  FAILED_PIN_COOLDOWN_MS,
  filterPendingPinsByCooldown,
  OFFLINE_DOWNLOAD_CONCURRENCY,
  type OfflinePolicyId,
  planOfflinePolicyReconcile,
  runBoundedPool,
} from "./offlinePolicy.logic.ts";

export type { OfflinePolicyId };

declare function setTimeout(callback: () => void, ms: number): unknown;
declare function clearTimeout(handle: unknown): void;

export type LibraryFilter = "Favorites" | "Albums" | "Songs" | "Offline" | "Memories";
export type LibrarySort = "Newest" | "Oldest" | "Title" | "Artist";
export type ArtworkStylePref = "normal" | "immersive" | "auto";
export type SeekbarStylePref = "waveform" | "normal" | "standard" | "wavy" | "slim" | "liquid";

export interface OfflinePolicyOption {
  readonly id: OfflinePolicyId;
  readonly label: string;
  readonly summary: string;
}

export const OFFLINE_POLICIES: ReadonlyArray<OfflinePolicyOption> = [
  { id: "custom", label: "Custom", summary: "Only songs you pin manually" },
  { id: "favorites", label: "Favorites", summary: "Keep every favorite saved offline" },
  { id: "recent", label: "Recent", summary: "Keep your 25 most recent plays offline" },
  {
    id: "favorites_and_recent",
    label: "Favorites & recent",
    summary: "Keep favorites and recent plays offline",
  },
];

export const LIBRARY_FILTERS: ReadonlyArray<LibraryFilter> = [
  "Favorites",
  "Albums",
  "Songs",
  "Offline",
  "Memories",
];

export const LIBRARY_SORTS: ReadonlyArray<LibrarySort> = ["Newest", "Oldest", "Title", "Artist"];

const PREF_FILTER_KEY = "grace.library.filter.v1";
const PREF_SORT_KEY = "grace.library.sort.v1";
const PREF_APPEARANCE_KEY = "grace.appearance.v1";
const PREF_OFFLINE_POLICY_KEY = "grace.offline.policy.v1";
const PREF_POLICY_PINS_KEY = "grace.offline.policy_pins.v1";
const PREF_SPEED_KEY = "grace.playback.speed.v1";
const PREF_IGNORE_AUDIO_FOCUS_KEY = "grace.playback.ignore_audio_focus.v1";
const PREF_ARTWORK_STYLE_KEY = "grace.player.artwork_style.v1";
const PREF_SEEKBAR_STYLE_KEY = "grace.player.seekbar_style.v1";
const PREF_TAP_ARTWORK_SEEK_KEY = "grace.player.tap_artwork_seek.v1";

export const DEFAULT_SERVER_URL = "https://grace.c-137.me";

let storeInstance: GraceClientStore | null = null;

// Match Jetpack Compose Collection.kt default tab: Favorites.
export function readStoredFilter(): LibraryFilter {
  const saved = gracePlatform().getItem(PREF_FILTER_KEY);
  return LIBRARY_FILTERS.find((f) => f === saved) ?? "Favorites";
}

export function writeStoredFilter(filter: LibraryFilter): void {
  gracePlatform().setItem(PREF_FILTER_KEY, filter);
}

export function readStoredSort(): LibrarySort {
  const saved = gracePlatform().getItem(PREF_SORT_KEY);
  return LIBRARY_SORTS.find((s) => s === saved) ?? "Newest";
}

export function writeStoredSort(sort: LibrarySort): void {
  gracePlatform().setItem(PREF_SORT_KEY, sort);
}

export function readStoredAppearance(): GraceAppearancePref {
  const saved = gracePlatform().getItem(PREF_APPEARANCE_KEY);
  return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
}

export function writeStoredAppearance(appearance: GraceAppearancePref): void {
  gracePlatform().setItem(PREF_APPEARANCE_KEY, appearance);
}

export function readStoredOfflinePolicy(): OfflinePolicyId {
  const saved = gracePlatform().getItem(PREF_OFFLINE_POLICY_KEY);
  return OFFLINE_POLICIES.find((p) => p.id === saved)?.id ?? "custom";
}

export function writeStoredOfflinePolicy(policy: OfflinePolicyId): void {
  gracePlatform().setItem(PREF_OFFLINE_POLICY_KEY, policy);
}

export function readStoredSpeed(): number {
  const raw = gracePlatform().getItem(PREF_SPEED_KEY);
  const parsed = raw ? Number.parseFloat(raw) : 1;
  return Number.isFinite(parsed) ? Math.max(0.5, Math.min(2, parsed)) : 1;
}

export function writeStoredSpeed(speed: number): void {
  const clamped = Math.round(Math.max(0.5, Math.min(2, speed)) * 20) / 20;
  gracePlatform().setItem(PREF_SPEED_KEY, String(clamped));
  graceAudio().setPlaybackSpeed(clamped);
}

export function readStoredIgnoreAudioFocus(): boolean {
  return gracePlatform().getItem(PREF_IGNORE_AUDIO_FOCUS_KEY) === "1";
}

export function writeStoredIgnoreAudioFocus(ignore: boolean): void {
  gracePlatform().setItem(PREF_IGNORE_AUDIO_FOCUS_KEY, ignore ? "1" : "0");
  graceAudio().setIgnoreAudioFocus(ignore);
}

export function readStoredArtworkStyle(): ArtworkStylePref {
  const saved = gracePlatform().getItem(PREF_ARTWORK_STYLE_KEY);
  if (saved === "auto" || saved === "random") return "auto";
  return saved === "immersive" ? "immersive" : "normal";
}

export function writeStoredArtworkStyle(style: ArtworkStylePref): void {
  gracePlatform().setItem(PREF_ARTWORK_STYLE_KEY, style);
}

export function readStoredSeekbarStyle(): SeekbarStylePref {
  const saved = gracePlatform().getItem(PREF_SEEKBAR_STYLE_KEY);
  return saved === "waveform" ||
    saved === "normal" ||
    saved === "standard" ||
    saved === "wavy" ||
    saved === "slim" ||
    saved === "liquid"
    ? saved
    : "waveform";
}

export function writeStoredSeekbarStyle(style: SeekbarStylePref): void {
  gracePlatform().setItem(PREF_SEEKBAR_STYLE_KEY, style);
}

export function readStoredTapArtworkSideToSeek(): boolean {
  const saved = gracePlatform().getItem(PREF_TAP_ARTWORK_SEEK_KEY);
  return saved === null || saved === undefined ? true : saved === "1";
}

export function writeStoredTapArtworkSideToSeek(enabled: boolean): void {
  gracePlatform().setItem(PREF_TAP_ARTWORK_SEEK_KEY, enabled ? "1" : "0");
}

function readPolicyManagedPins(): Set<string> {
  const raw = gracePlatform().getItem(PREF_POLICY_PINS_KEY);
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? new Set(parsed.filter((item): item is string => typeof item === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

function writePolicyManagedPins(ids: ReadonlySet<string>): void {
  gracePlatform().setItem(PREF_POLICY_PINS_KEY, JSON.stringify([...ids]));
}

export interface OfflineReconcileProgress {
  readonly active: boolean;
  readonly completed: number;
  readonly total: number;
  readonly failed: number;
  readonly currentTitle: string;
}

let offlineProgressState: OfflineReconcileProgress = {
  active: false,
  completed: 0,
  total: 0,
  failed: 0,
  currentTitle: "",
};
const offlineProgressListeners = new Set<() => void>();
let reconcileEpoch = 0;
let reconcileInFlight = false;
let activeReconcilePolicy: OfflinePolicyId | null = null;
let reconcileRerunRequested = false;
const failedPinCooldownUntil = new Map<string, number>();

function formatActiveDownloadTitle(activeDownloads: ReadonlyMap<TrackId, string>): string {
  const iter = activeDownloads.values();
  const first = iter.next().value;
  if (!first) return "";
  const extra = activeDownloads.size - 1;
  return extra > 0 ? `${first} (+${extra})` : first;
}

function setOfflineProgress(next: OfflineReconcileProgress): void {
  offlineProgressState = next;
  for (const listener of offlineProgressListeners) listener();
}

export function useOfflineReconcileProgress(): OfflineReconcileProgress {
  return useSyncExternalStore(
    (cb) => {
      offlineProgressListeners.add(cb);
      return () => offlineProgressListeners.delete(cb);
    },
    () => offlineProgressState,
  );
}

/**
 * Reconciles automatic offline downloads for the active OfflinePolicy
 * (Favorites, Recent, Favorites & recent). Supports both local library tracks
 * and saved YouTube on-demand (`od_*`) tracks without rejecting sizeBytes === 0,
 * and continues past single-track failures instead of aborting the batch.
 */
export async function reconcileOfflinePolicy(
  policy: OfflinePolicyId,
  storeOverride?: GraceClientStore,
): Promise<void> {
  if (reconcileInFlight && policy === activeReconcilePolicy && policy !== "custom") {
    reconcileRerunRequested = true;
    return;
  }

  if (policy !== activeReconcilePolicy) {
    failedPinCooldownUntil.clear();
  }

  const epoch = ++reconcileEpoch;
  activeReconcilePolicy = policy;
  reconcileRerunRequested = false;

  if (policy === "custom") {
    reconcileInFlight = false;
    failedPinCooldownUntil.clear();
    setOfflineProgress({ active: false, completed: 0, total: 0, failed: 0, currentTitle: "" });
    return;
  }

  const store = storeOverride ?? getGraceStore();
  reconcileInFlight = true;
  try {
    do {
      reconcileRerunRequested = false;
      const snap = store.getSnapshot();
      if (!snap.connected) return;

      const byId = new Map<TrackId, Track>(snap.tracks.map((t) => [t.id, t]));
      const desiredIds = computeDesiredOfflineTrackIds(
        policy,
        snap.tracks,
        snap.favoriteIds,
        snap.recentTrackIds,
      );
      const managed = readPolicyManagedPins();
      const plan = planOfflinePolicyReconcile({
        desiredIds,
        pinnedTrackIds: snap.pinnedTrackIds,
        pinningTrackIds: snap.pinningTrackIds,
        managedPins: managed,
      });

      let managedChanged = false;
      for (const staleId of plan.staleManagedIds) {
        managed.delete(staleId);
        failedPinCooldownUntil.delete(staleId);
        managedChanged = true;
      }
      if (managedChanged) writePolicyManagedPins(managed);

      for (const unpinId of plan.unpinIds) {
        if (epoch !== reconcileEpoch) return;
        await store.unpinTrack(unpinId).catch(() => {});
      }

      const nowMs = Date.now();
      for (const [id, until] of failedPinCooldownUntil) {
        if (until <= nowMs || snap.pinnedTrackIds.has(id as TrackId)) {
          failedPinCooldownUntil.delete(id);
        }
      }
      const { runnableIds, deferredFailedCount } = filterPendingPinsByCooldown(
        plan.pendingPinIds,
        failedPinCooldownUntil,
        nowMs,
      );

      const total = plan.total;
      let completed = plan.completedCount;
      let failed = deferredFailedCount;

      if (runnableIds.length === 0) {
        setOfflineProgress({ active: false, completed, total, failed, currentTitle: "" });
        continue;
      }

      const activeDownloads = new Map<TrackId, string>();
      const emitActiveProgress = () => {
        if (epoch !== reconcileEpoch) return;
        setOfflineProgress({
          active: activeDownloads.size > 0,
          completed,
          total,
          failed,
          currentTitle: formatActiveDownloadTitle(activeDownloads),
        });
      };

      await runBoundedPool(
        runnableIds,
        OFFLINE_DOWNLOAD_CONCURRENCY,
        () => epoch === reconcileEpoch,
        async (id) => {
          const track = byId.get(id);
          if (!track) return;
          if (store.getSnapshot().pinnedTrackIds.has(track.id)) {
            failedPinCooldownUntil.delete(id);
            managed.add(id);
            writePolicyManagedPins(managed);
            completed += 1;
            emitActiveProgress();
            return;
          }
          activeDownloads.set(id, track.title);
          emitActiveProgress();
          try {
            await store.pinTrack(track);
            if (epoch !== reconcileEpoch) return;
            if (store.getSnapshot().pinnedTrackIds.has(track.id)) {
              failedPinCooldownUntil.delete(id);
              managed.add(id);
              writePolicyManagedPins(managed);
              completed += 1;
            } else {
              failedPinCooldownUntil.set(id, Date.now() + FAILED_PIN_COOLDOWN_MS);
              failed += 1;
            }
          } catch {
            if (epoch !== reconcileEpoch) return;
            failedPinCooldownUntil.set(id, Date.now() + FAILED_PIN_COOLDOWN_MS);
            failed += 1;
          } finally {
            activeDownloads.delete(id);
            emitActiveProgress();
          }
        },
      );

      if (epoch !== reconcileEpoch) return;
      setOfflineProgress({ active: false, completed, total, failed, currentTitle: "" });
    } while (reconcileRerunRequested);
  } finally {
    if (epoch === reconcileEpoch) {
      reconcileInFlight = false;
      activeReconcilePolicy = null;
    }
  }
}

// Sleep timer controller (0 = off, >0 = minutes, -1 = end of current song).
let sleepMinutesState = 0;
let sleepTimeoutHandle: unknown = null;
let sleepEndOfTrackId: string | null = null;
const sleepListeners = new Set<() => void>();

function notifySleep(): void {
  for (const l of sleepListeners) l();
}

export function setSleepTimer(minutes: number): void {
  if (sleepTimeoutHandle !== null) {
    clearTimeout(sleepTimeoutHandle);
    sleepTimeoutHandle = null;
  }
  sleepEndOfTrackId = null;
  sleepMinutesState = minutes;
  if (minutes > 0) {
    sleepTimeoutHandle = setTimeout(() => {
      sleepTimeoutHandle = null;
      sleepMinutesState = 0;
      const store = getGraceStore();
      if (store.getSnapshot().audio.isPlaying) store.togglePlayPause();
      notifySleep();
    }, minutes * 60_000);
  } else if (minutes < 0) {
    sleepEndOfTrackId = getGraceStore().getSnapshot().currentTrack?.id ?? null;
  }
  notifySleep();
}

export function useSleepTimer(): number {
  return useSyncExternalStore(
    (cb) => {
      sleepListeners.add(cb);
      return () => sleepListeners.delete(cb);
    },
    () => sleepMinutesState,
  );
}

export function getGraceStore(): GraceClientStore {
  if (storeInstance !== null) return storeInstance;

  const store = new GraceClientStore({
    storage: createNativeStorageHost(),
    audio: createNativeAudioHost(),
    offline: createNativeOfflineHost(),
    isNetworkMetered: () => gracePlatform().isNetworkMetered(),
    defaultServerUrl: DEFAULT_SERVER_URL,
    fetch: async (input, init): Promise<GraceHttpResponse> => {
      const response = await platformFetch(input, {
        ...(init?.method ? { method: init.method } : {}),
        ...(init?.headers ? { headers: init.headers } : {}),
        ...(init?.body !== undefined ? { body: init.body } : {}),
      });
      return {
        ok: response.ok,
        status: response.status,
        json: () => response.json(),
        text: () => response.text(),
      };
    },
    createWebSocket: createNitroWebSocket,
  });

  // Publish singleton before subscribing or triggering syncAll() so re-entrant
  // callers (such as offline policy reconciliation) never recurse into construction.
  storeInstance = store;

  // Apply saved playback speed, audio focus preference, and native appearance mode on startup.
  graceAudio().setPlaybackSpeed(readStoredSpeed());
  graceAudio().setIgnoreAudioFocus(readStoredIgnoreAudioFocus());
  applyAppearanceMode(readStoredAppearance());

  // Watch for end-of-song sleep timer, offline policy updates, and active artwork hue.
  let lastOfflinePolicySig = "";
  let prevConnected = false;
  let prevPolicy: OfflinePolicyId = "custom";
  let prevTracks: ReadonlyArray<Track> | null = null;
  let prevFavoriteIds: ReadonlySet<TrackId> | null = null;
  let prevRecentTrackIds: ReadonlyArray<TrackId> | null = null;
  let prevSyncCursor: number | undefined;
  let lastArtworkKey = "";
  let lastArtworkSeed = DEFAULT_GRACE_HUE;
  const syncArtworkHueFromSnapshot = () => {
    const snap = store.getSnapshot();
    const track = snap.currentTrack;
    const seed = track
      ? coverArtHue(track.album || track.id, track.artist, track.title)
      : DEFAULT_GRACE_HUE;
    const coverUrl = track ? (store.getTrackCoverUrl(track, 128) ?? "") : "";
    const auth = store.api.getAuthHeader() ?? "";
    const cacheKey = coverUrl ? `${coverUrl}|${auth}` : "";
    if (cacheKey === lastArtworkKey && seed === lastArtworkSeed) return;
    lastArtworkKey = cacheKey;
    lastArtworkSeed = seed;
    syncActiveArtworkHue(cacheKey, coverUrl, auth, seed);
  };
  syncArtworkHueFromSnapshot();

  store.subscribe(() => {
    const snap = store.getSnapshot();
    if (sleepMinutesState < 0 && sleepEndOfTrackId !== null) {
      const activeId = snap.currentTrack?.id ?? null;
      if (activeId !== null && activeId !== sleepEndOfTrackId) {
        sleepEndOfTrackId = null;
        sleepMinutesState = 0;
        if (snap.audio.isPlaying) store.togglePlayPause();
        notifySleep();
      }
    }
    const policy = readStoredOfflinePolicy();
    const syncCursor = snap.stats?.syncCursor;
    if (snap.connected && policy !== "custom") {
      const inputsChanged =
        snap.connected !== prevConnected ||
        policy !== prevPolicy ||
        snap.tracks !== prevTracks ||
        snap.favoriteIds !== prevFavoriteIds ||
        snap.recentTrackIds !== prevRecentTrackIds ||
        syncCursor !== prevSyncCursor;
      if (inputsChanged) {
        const cursorAdvanced = syncCursor !== undefined && syncCursor !== prevSyncCursor;
        prevConnected = snap.connected;
        prevPolicy = policy;
        prevTracks = snap.tracks;
        prevFavoriteIds = snap.favoriteIds;
        prevRecentTrackIds = snap.recentTrackIds;
        prevSyncCursor = syncCursor;
        const desiredIds = computeDesiredOfflineTrackIds(
          policy,
          snap.tracks,
          snap.favoriteIds,
          snap.recentTrackIds,
        );
        const sig = computeOfflinePolicySignature(policy, desiredIds);
        const hasMissingDesired =
          cursorAdvanced &&
          desiredIds.some((id) => !snap.pinnedTrackIds.has(id) && !snap.pinningTrackIds.has(id));
        if (sig !== lastOfflinePolicySig || hasMissingDesired) {
          lastOfflinePolicySig = sig;
          void Promise.resolve().then(() => reconcileOfflinePolicy(policy, store));
        }
      }
    } else {
      lastOfflinePolicySig = "";
      prevConnected = snap.connected;
      prevPolicy = policy;
      prevTracks = null;
      prevFavoriteIds = null;
      prevRecentTrackIds = null;
      prevSyncCursor = syncCursor;
    }
    syncArtworkHueFromSnapshot();
  });

  // Handle grace://pair and grace://auth/callback deep links from Android intents.
  gracePlatform().setOpenUrlListener((url) => {
    const codeMatch = /[?&]code=([^&]+)/u.exec(url);
    const tokenMatch = /[?&]token=([^&]+)/u.exec(url);
    const serverMatch = /[?&]server=([^&]+)/u.exec(url);
    const stateMatch = /[?&]state=([^&]+)/u.exec(url);
    const server = serverMatch?.[1]
      ? decodeURIComponent(serverMatch[1])
      : store.getSnapshot().serverUrl;
    if (tokenMatch?.[1]) {
      const token = decodeURIComponent(tokenMatch[1]);
      void store.connectWithToken(server, token).catch(() => {});
      return;
    }
    if (codeMatch?.[1]) {
      const code = decodeURIComponent(codeMatch[1]);
      const state = stateMatch?.[1] ? decodeURIComponent(stateMatch[1]) : undefined;
      void store
        .pairWithCode(
          server,
          code,
          gracePlatform().getDeviceName() || "Android",
          state ? { state } : undefined,
        )
        .catch(() => {});
    }
  });

  if (store.getSnapshot().connected) {
    void store.syncAll().then(() => {
      const policy = readStoredOfflinePolicy();
      if (policy !== "custom") void reconcileOfflinePolicy(policy, store);
    });
    void store.connectLive();
  }

  return store;
}

export function useGraceState(): GraceClientSnapshot {
  const store = getGraceStore();
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export function useGraceClock(demand: ClockSubscriberDemand): PlaybackClockSnapshot {
  const store = getGraceStore();
  return useSyncExternalStore(store.clock.subscribeClock(demand), store.getClockSnapshot);
}

const hueCache = new Map<string, number>();
let activeArtworkHue = DEFAULT_GRACE_HUE;
let artworkHueReqSeq = 0;
const artworkHueListeners = new Set<() => void>();

function setActiveArtworkHue(next: number): void {
  if (next === activeArtworkHue) return;
  activeArtworkHue = next;
  for (const listener of artworkHueListeners) {
    listener();
  }
}

function syncActiveArtworkHue(
  cacheKey: string,
  coverUrl: string,
  auth: string,
  seed: number,
): void {
  const seq = ++artworkHueReqSeq;
  if (!cacheKey) {
    setActiveArtworkHue(seed);
    return;
  }
  const cached = hueCache.get(cacheKey);
  if (cached !== undefined) {
    setActiveArtworkHue(cached);
    return;
  }
  setActiveArtworkHue(seed);
  void gracePlatform()
    .extractImageHue(coverUrl, auth)
    .then((hue) => {
      if (seq !== artworkHueReqSeq) return;
      const resolved = Number.isFinite(hue) && hue >= 0 ? hue : seed;
      hueCache.set(cacheKey, resolved);
      setActiveArtworkHue(resolved);
    })
    .catch(() => {
      if (seq === artworkHueReqSeq) setActiveArtworkHue(seed);
    });
}

function subscribeArtworkHue(listener: () => void): () => void {
  getGraceStore();
  artworkHueListeners.add(listener);
  return () => {
    artworkHueListeners.delete(listener);
  };
}

function getArtworkHueSnapshot(): number {
  return activeArtworkHue;
}

export function useActiveArtworkHue(): number {
  return useSyncExternalStore(subscribeArtworkHue, getArtworkHueSnapshot);
}

export function useActiveBlurredCover(): ImageLoader | null {
  const store = getGraceStore();
  const state = useGraceState();
  const track = state.currentTrack;
  const coverUrl = track ? (store.getTrackCoverUrl(track, 128) ?? "") : "";
  const auth = store.api.getAuthHeader() ?? "";
  const key = track
    ? `${coverUrl}|${track.album}|${track.artist}|${track.album ? "" : track.title}`
    : null;
  return useBlurredCoverLoader(key, () =>
    gracePlatform().renderBlurredCover(
      coverUrl,
      auth,
      track?.album ?? "",
      track?.artist ?? "",
      track?.title ?? "",
    ),
  );
}
