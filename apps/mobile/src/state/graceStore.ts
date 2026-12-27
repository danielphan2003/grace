// @effect-diagnostics globalFetch:off globalTimers:off globalDate:off globalConsole:off -- binds Nitro runtime fetch, offline policy reconciliation, and sleep timer into GraceClientStore.
import { useRef, useSyncExternalStore } from "react";
import {
  coverArtHue,
  GraceClientStore,
  LOCAL_ENVIRONMENT_ID,
  parseArtworkStylePref,
  parseSeekbarStylePref,
  STORAGE_ARTWORK_STYLE,
  STORAGE_SEEKBAR_STYLE,
  STORAGE_TAP_ARTWORK_SEEK,
  type ArtworkStylePref,
  type EnvironmentId,
  type GraceClientSnapshot,
  type GraceHttpResponse,
  type PlaybackClockSnapshot,
  type RelayConfig,
  type SeekbarStylePref,
} from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import type { ClockSubscriberDemand } from "@grace/domain";
import type { ImageLoader } from "nitro-ui-renderer/hybrids";
import { parseGracePairingUri } from "../features/pairing/pairing.logic.ts";
import { parseGraceDeepLink, type GraceDeepLink } from "../navigation/deepLink.logic.ts";
import { platformFetch } from "../platform/globals.ts";
import {
  createNativeAudioHost,
  createNativeOfflineHost,
  createNativeStorageHost,
  createNitroWebSocket,
  graceAudio,
  gracePlatform,
} from "../platform/native.ts";
import { DEFAULT_GRACE_HUE, NEUTRAL_ARTWORK_HUE } from "../ui/materialYou.logic.ts";
import { useBlurredCoverLoader } from "../ui/RemoteImage.tsx";
import type { GraceAppearancePref } from "../ui/theme.ts";
import { applyAppearanceMode } from "../ui/uikit.ts";
import {
  parseLocalScanFullRevision,
  parseLocalScanRevision,
  parseScannedLocalTracksJson,
  planLocalScanRefresh,
  resolveLocalScanForceFull,
  shouldSkipLocalTrackRefresh,
  type ScannedLocalTrackRecord,
} from "./localLibrary.logic.ts";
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

export type { ArtworkStylePref, OfflinePolicyId, SeekbarStylePref };

export type LibraryFilter = "Favorites" | "Albums" | "Songs" | "Offline" | "Memories";
export type LibrarySort = "Newest" | "Oldest" | "Title" | "Artist";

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
const PREF_AUDIO_OFFLOAD_KEY = "grace.playback.audio_offload.v1";
const PREF_AAC_OFFLOAD_KEY = "grace.playback.aac_offload.v1";
const PREF_IGNORE_AUDIO_FOCUS_KEY = "grace.playback.ignore_audio_focus.v1";
const PREF_VOLUME_LONG_PRESS_SKIP_KEY = "grace.playback.volume_long_press_skip.v1";
const STORAGE_LOCAL_TRACKS_V1 = "grace.mobile.localTracks.v1";
const STORAGE_LOCAL_SCAN_REVISION_V1 = "grace.mobile.localTracks.revision.v1";
const STORAGE_LOCAL_SCAN_BYPASS_SENTINEL_V1 = "grace.mobile.localTracks.bypassSentinel.v1";

export const DEFAULT_SERVER_URL = "https://grace.c-137.me";

let storeInstance: GraceClientStore | null = null;
const localAudioUris = new Map<TrackId, string>();
const localCoverUris = new Map<TrackId, string>();
let localScanSeq = 0;
let localScanTail: Promise<void> = Promise.resolve();
let lastAppliedLocalTrackRecords: ReadonlyArray<ScannedLocalTrackRecord> | null = null;
let lastAppliedLocalScanRevision: string | null = null;

let localModeDismissedState = false;
const localModeDismissedListeners = new Set<() => void>();

export function useLocalModeDismissed(): boolean {
  return useSyncExternalStore(
    (cb) => {
      localModeDismissedListeners.add(cb);
      return () => localModeDismissedListeners.delete(cb);
    },
    () => localModeDismissedState,
  );
}

export function setLocalModeDismissed(dismissed: boolean): void {
  if (dismissed === localModeDismissedState) return;
  localModeDismissedState = dismissed;
  for (const listener of localModeDismissedListeners) listener();
}

function applyLocalTrackRecords(
  store: GraceClientStore,
  records: ReadonlyArray<ScannedLocalTrackRecord>,
): void {
  localAudioUris.clear();
  localCoverUris.clear();
  const tracks: Track[] = [];
  for (const record of records) {
    const id = record.id as TrackId;
    localAudioUris.set(id, record.audioUri);
    if (record.coverUri) {
      localCoverUris.set(id, record.coverUri);
    }
    tracks.push({
      id,
      title: record.title,
      artist: record.artist,
      album: record.album,
      ...(record.trackNumber !== undefined ? { trackNumber: record.trackNumber } : {}),
      durationMs: record.durationMs,
      codec: record.codec,
      sizeBytes: record.sizeBytes,
      hasLyrics: false,
      updatedAtMs: record.updatedAtMs,
    });
  }
  store.setLocalCoverResolver((id) => localCoverUris.get(id) ?? null);
  store.setLocalTracks(tracks, (id) => localAudioUris.get(id) ?? null);
  lastAppliedLocalTrackRecords = records;
}

export interface RefreshLocalAudioLibraryOptions {
  readonly forceFull?: boolean;
}

export function refreshLocalAudioLibrary(
  options: RefreshLocalAudioLibraryOptions = {},
): Promise<number> {
  const forceFull = options.forceFull === true;
  const run = localScanTail.then(() => runLocalAudioLibraryScan(forceFull));
  localScanTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function runLocalAudioLibraryScan(forceFull: boolean): Promise<number> {
  const store = getGraceStore();
  const seq = ++localScanSeq;
  const platform = gracePlatform();
  const bypassSentinel = resolveLocalScanForceFull(
    forceFull,
    platform.getItem(STORAGE_LOCAL_SCAN_BYPASS_SENTINEL_V1),
  );
  if (platform.listLocalAudioFolders().length === 0) {
    platform.removeItem(STORAGE_LOCAL_TRACKS_V1);
    platform.removeItem(STORAGE_LOCAL_SCAN_REVISION_V1);
    lastAppliedLocalScanRevision = null;
    if (!shouldSkipLocalTrackRefresh(lastAppliedLocalTrackRecords, [])) {
      applyLocalTrackRecords(store, []);
    }
    return 0;
  }
  let rawJson = await platform.scanLocalAudioFolders(
    bypassSentinel ||
      lastAppliedLocalTrackRecords === null ||
      lastAppliedLocalScanRevision === null,
  );
  if (seq !== localScanSeq) {
    return store.getSnapshot().localTrackCount;
  }
  let plan = planLocalScanRefresh(
    rawJson,
    lastAppliedLocalTrackRecords,
    lastAppliedLocalScanRevision,
  );
  if (plan.kind === "retry-full") {
    rawJson = await platform.scanLocalAudioFolders(true);
    if (seq !== localScanSeq) {
      return store.getSnapshot().localTrackCount;
    }
    plan = planLocalScanRefresh(
      rawJson,
      lastAppliedLocalTrackRecords,
      lastAppliedLocalScanRevision,
    );
  }
  if (plan.kind === "unchanged") {
    return plan.count;
  }
  if (plan.kind === "retry-full") {
    return lastAppliedLocalTrackRecords?.length ?? store.getSnapshot().localTrackCount;
  }
  const records = parseScannedLocalTracksJson(plan.rawJson);
  const fullRevision = parseLocalScanFullRevision(plan.rawJson);
  lastAppliedLocalScanRevision = fullRevision;
  if (fullRevision !== null) {
    platform.setItem(STORAGE_LOCAL_SCAN_REVISION_V1, fullRevision);
  } else {
    platform.removeItem(STORAGE_LOCAL_SCAN_REVISION_V1);
  }
  if (shouldSkipLocalTrackRefresh(lastAppliedLocalTrackRecords, records)) {
    return records.length;
  }
  platform.setItem(STORAGE_LOCAL_TRACKS_V1, JSON.stringify(records));
  applyLocalTrackRecords(store, records);
  return records.length;
}

export async function pickAndScanLocalAudioFolder(): Promise<{
  readonly treeUri: string;
  readonly trackCount: number;
} | null> {
  const treeUri = await gracePlatform().pickLocalAudioFolder();
  if (!treeUri) return null;
  const trackCount = await refreshLocalAudioLibrary();
  return { treeUri, trackCount };
}

export async function removeLocalAudioFolderAndRescan(treeUri: string): Promise<number> {
  gracePlatform().removeLocalAudioFolder(treeUri);
  return refreshLocalAudioLibrary();
}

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

let cachedOfflinePolicy: OfflinePolicyId | null = null;

export function readStoredOfflinePolicy(): OfflinePolicyId {
  if (cachedOfflinePolicy !== null) return cachedOfflinePolicy;
  const saved = gracePlatform().getItem(PREF_OFFLINE_POLICY_KEY);
  cachedOfflinePolicy = OFFLINE_POLICIES.find((p) => p.id === saved)?.id ?? "custom";
  return cachedOfflinePolicy;
}

export function writeStoredOfflinePolicy(policy: OfflinePolicyId): void {
  cachedOfflinePolicy = policy;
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
  storeInstance?.setPlaybackRate(clamped);
}

export function readStoredAudioOffloadEnabled(): boolean {
  return gracePlatform().getItem(PREF_AUDIO_OFFLOAD_KEY) === "1";
}

export function writeStoredAudioOffloadEnabled(enabled: boolean): void {
  gracePlatform().setItem(PREF_AUDIO_OFFLOAD_KEY, enabled ? "1" : "0");
  graceAudio().setAudioOffloadEnabled(enabled);
}

export function readStoredAacOffloadEnabled(): boolean {
  return gracePlatform().getItem(PREF_AAC_OFFLOAD_KEY) === "1";
}

export function writeStoredAacOffloadEnabled(enabled: boolean): void {
  gracePlatform().setItem(PREF_AAC_OFFLOAD_KEY, enabled ? "1" : "0");
  graceAudio().setAacOffloadEnabled(enabled);
}

export function readStoredIgnoreAudioFocus(): boolean {
  return gracePlatform().getItem(PREF_IGNORE_AUDIO_FOCUS_KEY) === "1";
}

export function writeStoredIgnoreAudioFocus(ignore: boolean): void {
  gracePlatform().setItem(PREF_IGNORE_AUDIO_FOCUS_KEY, ignore ? "1" : "0");
  graceAudio().setIgnoreAudioFocus(ignore);
}

export function readStoredVolumeLongPressSkip(): boolean {
  const saved = gracePlatform().getItem(PREF_VOLUME_LONG_PRESS_SKIP_KEY);
  return saved === null || saved === undefined ? true : saved === "1";
}

export function writeStoredVolumeLongPressSkip(enabled: boolean): void {
  gracePlatform().setItem(PREF_VOLUME_LONG_PRESS_SKIP_KEY, enabled ? "1" : "0");
  graceAudio().setVolumeLongPressSkip(enabled);
}

export function readStoredArtworkStyle(): ArtworkStylePref {
  return parseArtworkStylePref(gracePlatform().getItem(STORAGE_ARTWORK_STYLE));
}

export function writeStoredArtworkStyle(style: ArtworkStylePref): void {
  gracePlatform().setItem(STORAGE_ARTWORK_STYLE, style);
}

export function readStoredSeekbarStyle(): SeekbarStylePref {
  return parseSeekbarStylePref(gracePlatform().getItem(STORAGE_SEEKBAR_STYLE));
}

export function writeStoredSeekbarStyle(style: SeekbarStylePref): void {
  gracePlatform().setItem(STORAGE_SEEKBAR_STYLE, style);
}

export function readStoredTapArtworkSideToSeek(): boolean {
  const saved = gracePlatform().getItem(STORAGE_TAP_ARTWORK_SEEK);
  return saved === null || saved === undefined ? true : saved === "1";
}

export function writeStoredTapArtworkSideToSeek(enabled: boolean): void {
  gracePlatform().setItem(STORAGE_TAP_ARTWORK_SEEK, enabled ? "1" : "0");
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

interface RemoteTracksCacheEntry {
  readonly ids: ReadonlySet<TrackId>;
  readonly tracks: ReadonlyArray<Track>;
}

const remoteTracksCache = new WeakMap<
  ReadonlyArray<Track>,
  WeakMap<ReadonlyMap<TrackId, EnvironmentId>, RemoteTracksCacheEntry>
>();

function remoteTracksEntryFor(snap: GraceClientSnapshot): RemoteTracksCacheEntry {
  let cacheForTracks = remoteTracksCache.get(snap.tracks);
  if (cacheForTracks === undefined) {
    cacheForTracks = new WeakMap();
    remoteTracksCache.set(snap.tracks, cacheForTracks);
  }
  const cached = cacheForTracks.get(snap.trackEnvironments);
  if (cached !== undefined) return cached;
  const ids = new Set<TrackId>();
  const tracks: Track[] = [];
  for (let i = 0; i < snap.tracks.length; i += 1) {
    const track = snap.tracks[i]!;
    if (snap.trackEnvironments.get(track.id) !== LOCAL_ENVIRONMENT_ID) {
      ids.add(track.id);
      tracks.push(track);
    }
  }
  const entry: RemoteTracksCacheEntry = { ids, tracks };
  cacheForTracks.set(snap.trackEnvironments, entry);
  return entry;
}

function remoteTracksFor(snap: GraceClientSnapshot): ReadonlyArray<Track> {
  if (snap.localTrackCount === 0) return snap.tracks;
  return remoteTracksEntryFor(snap).tracks;
}

function computeRemoteDesiredOfflineIds(
  snap: GraceClientSnapshot,
  policy: OfflinePolicyId,
): ReadonlyArray<TrackId> {
  if (snap.localTrackCount > 0 && remoteTracksEntryFor(snap).ids.size === 0) return [];
  const remoteTracks = remoteTracksFor(snap);
  return computeDesiredOfflineTrackIds(policy, remoteTracks, snap.favoriteIds, snap.recentTrackIds);
}

const reconcileTracksByIdCache = new WeakMap<ReadonlyArray<Track>, Map<TrackId, Track>>();

function reconcileTracksByIdFor(tracks: ReadonlyArray<Track>): ReadonlyMap<TrackId, Track> {
  const cached = reconcileTracksByIdCache.get(tracks);
  if (cached !== undefined) return cached;
  const byId = new Map<TrackId, Track>();
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!;
    byId.set(track.id, track);
  }
  reconcileTracksByIdCache.set(tracks, byId);
  return byId;
}

/**
 * Reconciles automatic offline downloads for the active OfflinePolicy
 * (Favorites, Recent, Favorites & recent). Skips unupgraded YouTube on-demand
 * (`od_*`) tracks until they upgrade to library tracks, and continues past
 * single-track failures instead of aborting the batch.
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

      const desiredIds = computeRemoteDesiredOfflineIds(snap, policy);
      const managed = readPolicyManagedPins();
      const plan = planOfflinePolicyReconcile({
        desiredIds,
        pinnedTrackIds: snap.pinnedTrackIds,
        pinningTrackIds: snap.pinningTrackIds,
        managedPins: managed,
      });

      const unpinIdSet = new Set<string>(plan.unpinIds);
      let managedChanged = false;
      for (const staleId of plan.staleManagedIds) {
        if (unpinIdSet.has(staleId)) continue;
        managed.delete(staleId);
        failedPinCooldownUntil.delete(staleId);
        managedChanged = true;
      }

      let unpinFailures = 0;
      if (plan.unpinIds.length > 0) {
        const result = await store.unpinTracks(plan.unpinIds, () => epoch === reconcileEpoch);
        unpinFailures = result.failedIds.length;
        for (const id of result.unpinnedIds) {
          managed.delete(id);
          failedPinCooldownUntil.delete(id);
          managedChanged = true;
        }
        for (const id of result.skippedIds) {
          managed.delete(id);
          failedPinCooldownUntil.delete(id);
          managedChanged = true;
        }
        if (result.cancelled || epoch !== reconcileEpoch) {
          if (managedChanged) {
            writePolicyManagedPins(managed);
          }
          return;
        }
      }
      if (managedChanged) {
        writePolicyManagedPins(managed);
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
      let failed = deferredFailedCount + unpinFailures;

      if (runnableIds.length === 0) {
        setOfflineProgress({ active: false, completed, total, failed, currentTitle: "" });
        continue;
      }

      const byId = reconcileTracksByIdFor(snap.tracks);
      const activeDownloads = new Map<TrackId, string>();
      let managedDirtyCount = 0;
      let lastProgressEmitMs = 0;
      let pendingProgressTimer: ReturnType<typeof setTimeout> | null = null;
      const markManaged = (id: TrackId) => {
        failedPinCooldownUntil.delete(id);
        if (managed.has(id)) return;
        managed.add(id);
        managedDirtyCount += 1;
        if (managedDirtyCount >= 10) {
          managedDirtyCount = 0;
          writePolicyManagedPins(managed);
        }
      };
      const flushActiveProgress = () => {
        if (pendingProgressTimer !== null) {
          clearTimeout(pendingProgressTimer);
          pendingProgressTimer = null;
        }
        if (epoch !== reconcileEpoch) return;
        lastProgressEmitMs = Date.now();
        setOfflineProgress({
          active: activeDownloads.size > 0,
          completed,
          total,
          failed,
          currentTitle: formatActiveDownloadTitle(activeDownloads),
        });
      };
      const emitActiveProgress = (force = false) => {
        if (epoch !== reconcileEpoch) return;
        const now = Date.now();
        if (force || lastProgressEmitMs === 0 || now - lastProgressEmitMs >= 250) {
          flushActiveProgress();
        } else if (pendingProgressTimer === null) {
          pendingProgressTimer = setTimeout(flushActiveProgress, 250 - (now - lastProgressEmitMs));
        }
      };

      try {
        await runBoundedPool(
          runnableIds,
          OFFLINE_DOWNLOAD_CONCURRENCY,
          () => epoch === reconcileEpoch,
          async (id) => {
            const track = byId.get(id);
            if (!track) return;
            if (store.getSnapshot().pinnedTrackIds.has(track.id)) {
              markManaged(id);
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
                markManaged(id);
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
              emitActiveProgress(activeDownloads.size === 0);
            }
          },
        );
      } finally {
        if (pendingProgressTimer !== null) {
          clearTimeout(pendingProgressTimer);
          pendingProgressTimer = null;
        }
        if (epoch === reconcileEpoch && managedDirtyCount > 0) {
          managedDirtyCount = 0;
          writePolicyManagedPins(managed);
        }
      }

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
let sleepTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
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

const responseHeadersToRecord = (
  headers: Headers | undefined,
): Record<string, string> | undefined => {
  if (headers === undefined || headers === null || typeof headers.forEach !== "function") {
    return undefined;
  }
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
};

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
      const headers = responseHeadersToRecord(response.headers);
      return {
        ok: response.ok,
        status: response.status,
        ...(headers !== undefined ? { headers } : {}),
        json: () => response.json(),
        text: () => response.text(),
        arrayBuffer: () => response.arrayBuffer(),
      };
    },
    createWebSocket: createNitroWebSocket,
  });

  // Publish singleton before subscribing or triggering syncAll() so re-entrant
  // callers (such as offline policy reconciliation) never recurse into construction.
  storeInstance = store;

  let lastSyncedRelayJson = "";
  const syncNativeRelayConfigs = () => {
    const relayConfigs: Array<RelayConfig> = [];
    for (const env of store.getLinkedEnvironments()) {
      if (env.relay) relayConfigs.push(env.relay);
    }
    const json = JSON.stringify(relayConfigs);
    if (json === lastSyncedRelayJson) return;
    lastSyncedRelayJson = json;
    gracePlatform().setRelayConfigs(json);
  };
  syncNativeRelayConfigs();

  // Apply saved playback speed, audio focus preference, and native appearance mode on startup.
  const initialSpeed = readStoredSpeed();
  graceAudio().setPlaybackSpeed(initialSpeed);
  store.setPlaybackRate(initialSpeed);
  graceAudio().setAudioOffloadEnabled(readStoredAudioOffloadEnabled());
  graceAudio().setAacOffloadEnabled(readStoredAacOffloadEnabled());
  graceAudio().setIgnoreAudioFocus(readStoredIgnoreAudioFocus());
  graceAudio().setVolumeLongPressSkip(readStoredVolumeLongPressSkip());
  applyAppearanceMode(readStoredAppearance());

  const initialVisible = gracePlatform().isAppVisible();
  setAppVisibleState(initialVisible);
  store.setAppVisible(initialVisible);

  const initialVol = gracePlatform().getMediaVolume();
  if (Number.isFinite(initialVol) && initialVol >= 0) {
    store.recordVolumeSample(initialVol);
  }
  gracePlatform().setMediaVolumeListener((volume) => {
    store.recordVolumeSample(volume);
  });

  const cachedLocalJson = gracePlatform().getItem(STORAGE_LOCAL_TRACKS_V1);
  const cachedRevision = parseLocalScanRevision(
    gracePlatform().getItem(STORAGE_LOCAL_SCAN_REVISION_V1),
  );
  if (cachedLocalJson) {
    const cachedRecords = parseScannedLocalTracksJson(cachedLocalJson);
    if (cachedRecords.length > 0) {
      applyLocalTrackRecords(store, cachedRecords);
      lastAppliedLocalScanRevision = cachedRevision;
      if (cachedRevision === null) {
        gracePlatform().removeItem(STORAGE_LOCAL_SCAN_REVISION_V1);
      }
    } else {
      gracePlatform().removeItem(STORAGE_LOCAL_TRACKS_V1);
      gracePlatform().removeItem(STORAGE_LOCAL_SCAN_REVISION_V1);
      lastAppliedLocalScanRevision = null;
    }
  } else if (cachedRevision !== null) {
    gracePlatform().removeItem(STORAGE_LOCAL_SCAN_REVISION_V1);
  }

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
    if (!appVisibleState) return;
    const snap = store.getSnapshot();
    const track = snap.currentTrack;
    const seed = track
      ? coverArtHue(track.album || track.id, track.artist, track.title)
      : DEFAULT_GRACE_HUE;
    const coverUrl = track ? (store.getCoverUrlForTrack(track, 128) ?? "") : "";
    const auth = track ? (store.getAuthHeaderForTrack(track) ?? "") : "";
    const cacheKey = coverUrl ? `${coverUrl}|${auth}` : "";
    if (cacheKey === lastArtworkKey && seed === lastArtworkSeed) return;
    lastArtworkKey = cacheKey;
    lastArtworkSeed = seed;
    syncActiveArtworkHue(cacheKey, coverUrl, auth, seed);
  };
  syncArtworkHueFromSnapshot();

  gracePlatform().setAppVisibilityListener((visible) => {
    setAppVisibleState(visible);
    store.setAppVisible(visible);
    if (visible) {
      syncArtworkHueFromSnapshot();
    }
  });

  store.subscribe(() => {
    syncNativeRelayConfigs();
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
        const desiredIds = computeRemoteDesiredOfflineIds(snap, policy);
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

  // Handle grace:// deep links (song recognition results, pairing, and web #pair= links).
  gracePlatform().setOpenUrlListener((url) => {
    const deepLink = parseGraceDeepLink(url);
    if (deepLink) {
      if (
        deepLink.kind === "memory" &&
        store.getSnapshot().connected &&
        !store.getSnapshot().memories.some((m) => m.id === deepLink.memoryId)
      ) {
        void store.loadMemories();
      }
      enqueuePendingDeepLink(deepLink);
      return;
    }

    const parsed = parseGracePairingUri(url, store.getSnapshot().serverUrl);
    if (!parsed) return;
    const deviceName = gracePlatform().getDeviceName() || "Android";
    if (parsed.relay || store.getSnapshot().connected) {
      void store
        .addEnvironmentWithPairCode(parsed.serverUrl, parsed.code, deviceName, parsed.relay)
        .catch((error) => {
          console.error("Failed to add environment from pairing link", error);
        });
    } else {
      void store
        .pairWithCode(
          parsed.serverUrl,
          parsed.code,
          deviceName,
          parsed.state ? { state: parsed.state } : undefined,
        )
        .catch((error) => {
          console.error("Failed to pair from pairing link", error);
        });
    }
  });

  if (gracePlatform().listLocalAudioFolders().length > 0) {
    void refreshLocalAudioLibrary().catch((error) => {
      console.error("Failed to refresh local audio library on startup", error);
    });
  }

  if (store.getSnapshot().connected) {
    void store.syncAll().then(() => {
      const policy = readStoredOfflinePolicy();
      if (policy !== "custom") void reconcileOfflinePolicy(policy, store);
    });
    void store.connectLive();
  }

  return store;
}

export function shallowEqualRecord<T extends object>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  const keysA = Object.keys(a) as Array<keyof T>;
  const keysB = Object.keys(b) as Array<keyof T>;
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]!;
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}

export function useGraceSelector<T>(
  selector: (snapshot: GraceClientSnapshot) => T,
  isEqual: (prev: T, next: T) => boolean = Object.is,
): T {
  const store = getGraceStore();
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;

  const cacheRef = useRef<{ snapshot: GraceClientSnapshot; selected: T } | null>(null);
  const getSelected = (): T => {
    const snap = store.getSnapshot();
    const cached = cacheRef.current;
    if (cached !== null && cached.snapshot === snap) {
      return cached.selected;
    }
    const next = selectorRef.current(snap);
    if (cached !== null && isEqualRef.current(cached.selected, next)) {
      cached.snapshot = snap;
      return cached.selected;
    }
    cacheRef.current = { snapshot: snap, selected: next };
    return next;
  };
  return useSyncExternalStore(store.subscribe, getSelected);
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

let appVisibleState = true;
const appVisibleListeners = new Set<() => void>();

function setAppVisibleState(visible: boolean): void {
  if (visible === appVisibleState) return;
  appVisibleState = visible;
  for (const listener of appVisibleListeners) {
    listener();
  }
}

export function useAppVisible(): boolean {
  return useSyncExternalStore(
    (cb) => {
      appVisibleListeners.add(cb);
      return () => {
        appVisibleListeners.delete(cb);
      };
    },
    () => appVisibleState,
  );
}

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
      const valid = Number.isFinite(hue) && (hue >= 0 || hue === NEUTRAL_ARTWORK_HUE);
      if (valid) {
        hueCache.set(cacheKey, hue);
        setActiveArtworkHue(hue);
      } else {
        setActiveArtworkHue(seed);
      }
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

let pendingDeepLink: GraceDeepLink | null = null;
const pendingDeepLinkListeners = new Set<() => void>();

function emitPendingDeepLink(): void {
  for (const listener of pendingDeepLinkListeners) listener();
}

export function enqueuePendingDeepLink(link: GraceDeepLink): void {
  pendingDeepLink = link;
  emitPendingDeepLink();
}

export function consumePendingDeepLink(expected: GraceDeepLink): void {
  if (pendingDeepLink !== expected) return;
  pendingDeepLink = null;
  emitPendingDeepLink();
}

function subscribePendingDeepLink(listener: () => void): () => void {
  getGraceStore();
  pendingDeepLinkListeners.add(listener);
  return () => {
    pendingDeepLinkListeners.delete(listener);
  };
}

function getPendingDeepLinkSnapshot(): GraceDeepLink | null {
  return pendingDeepLink;
}

export function usePendingDeepLink(): GraceDeepLink | null {
  return useSyncExternalStore(subscribePendingDeepLink, getPendingDeepLinkSnapshot);
}

export function useActiveBlurredCover(): ImageLoader | null {
  const store = getGraceStore();
  const track = useGraceSelector((s) => s.currentTrack);
  const appVisible = useAppVisible();
  const coverUrl = track ? (store.getCoverUrlForTrack(track, 128) ?? "") : "";
  const auth = track ? (store.getAuthHeaderForTrack(track) ?? "") : "";
  const liveKey = track
    ? `${coverUrl}|${track.album}|${track.artist}|${track.album ? "" : track.title}`
    : null;
  const lastVisibleKeyRef = useRef<string | null>(liveKey);
  if (appVisible) {
    lastVisibleKeyRef.current = liveKey;
  }
  const effectiveKey = appVisible ? liveKey : lastVisibleKeyRef.current;
  return useBlurredCoverLoader(effectiveKey, () =>
    gracePlatform().renderBlurredCover(
      coverUrl,
      auth,
      track?.album ?? "",
      track?.artist ?? "",
      track?.title ?? "",
    ),
  );
}
