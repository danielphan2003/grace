import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import {
  readStoredAacOffloadEnabled,
  readStoredAppearance,
  readStoredArtworkStyle,
  readStoredAudioOffloadEnabled,
  readStoredFilter,
  readStoredIgnoreAudioFocus,
  readStoredOfflinePolicy,
  readStoredSeekbarStyle,
  readStoredSort,
  readStoredSpeed,
  readStoredTapArtworkSideToSeek,
  readStoredVolumeLongPressSkip,
  reconcileOfflinePolicy,
  writeStoredAacOffloadEnabled,
  writeStoredAppearance,
  writeStoredArtworkStyle,
  writeStoredAudioOffloadEnabled,
  writeStoredFilter,
  writeStoredIgnoreAudioFocus,
  writeStoredOfflinePolicy,
  writeStoredSeekbarStyle,
  writeStoredSort,
  writeStoredSpeed,
  writeStoredTapArtworkSideToSeek,
  writeStoredVolumeLongPressSkip,
  type ArtworkStylePref,
  type LibraryFilter,
  type LibrarySort,
  type OfflinePolicyId,
  type SeekbarStylePref,
} from "./graceStore.ts";
import type { GraceAppearancePref } from "../ui/theme.ts";
import { applyAppearanceMode } from "../ui/uikit.ts";

export interface AppPrefsValue {
  readonly filter: LibraryFilter;
  readonly sort: LibrarySort;
  readonly appearance: GraceAppearancePref;
  readonly offlinePolicy: OfflinePolicyId;
  readonly speed: number;
  readonly audioOffloadEnabled: boolean;
  readonly aacOffloadEnabled: boolean;
  readonly ignoreAudioFocus: boolean;
  readonly volumeLongPressSkip: boolean;
  readonly artworkStyle: ArtworkStylePref;
  readonly seekbarStyle: SeekbarStylePref;
  readonly tapArtworkSideToSeek: boolean;
  readonly setFilter: (next: LibraryFilter) => void;
  readonly setSort: (next: LibrarySort) => void;
  readonly setAppearance: (next: GraceAppearancePref) => void;
  readonly setOfflinePolicy: (next: OfflinePolicyId) => void;
  readonly setSpeed: (next: number) => void;
  readonly setAudioOffloadEnabled: (next: boolean) => void;
  readonly setAacOffloadEnabled: (next: boolean) => void;
  readonly setIgnoreAudioFocus: (next: boolean) => void;
  readonly setVolumeLongPressSkip: (next: boolean) => void;
  readonly setArtworkStyle: (next: ArtworkStylePref) => void;
  readonly setSeekbarStyle: (next: SeekbarStylePref) => void;
  readonly setTapArtworkSideToSeek: (next: boolean) => void;
}

const AppPrefsContext = createContext<AppPrefsValue | null>(null);

function useStoredPref<T>(
  read: () => T,
  write: (next: T) => void,
  after?: (next: T) => void,
): readonly [T, (next: T) => void] {
  const [value, setValue] = useState<T>(read);
  const set = useCallback(
    (next: T) => {
      setValue(next);
      write(next);
      after?.(next);
    },
    [write, after],
  );
  return [value, set];
}

function reconcilePolicyAfterChange(policy: OfflinePolicyId): void {
  void reconcileOfflinePolicy(policy);
}

export function AppPrefsProvider(props: { readonly children: ReactNode }) {
  const [filter, setFilter] = useStoredPref(readStoredFilter, writeStoredFilter);
  const [sort, setSort] = useStoredPref(readStoredSort, writeStoredSort);
  const [appearance, setAppearance] = useStoredPref(
    readStoredAppearance,
    writeStoredAppearance,
    applyAppearanceMode,
  );
  const [offlinePolicy, setOfflinePolicy] = useStoredPref(
    readStoredOfflinePolicy,
    writeStoredOfflinePolicy,
    reconcilePolicyAfterChange,
  );
  const [speed, setSpeed] = useStoredPref(readStoredSpeed, writeStoredSpeed);
  const [audioOffloadEnabled, setAudioOffloadEnabled] = useStoredPref(
    readStoredAudioOffloadEnabled,
    writeStoredAudioOffloadEnabled,
  );
  const [aacOffloadEnabled, setAacOffloadEnabled] = useStoredPref(
    readStoredAacOffloadEnabled,
    writeStoredAacOffloadEnabled,
  );
  const [ignoreAudioFocus, setIgnoreAudioFocus] = useStoredPref(
    readStoredIgnoreAudioFocus,
    writeStoredIgnoreAudioFocus,
  );
  const [volumeLongPressSkip, setVolumeLongPressSkip] = useStoredPref(
    readStoredVolumeLongPressSkip,
    writeStoredVolumeLongPressSkip,
  );
  const [artworkStyle, setArtworkStyle] = useStoredPref(
    readStoredArtworkStyle,
    writeStoredArtworkStyle,
  );
  const [seekbarStyle, setSeekbarStyle] = useStoredPref(
    readStoredSeekbarStyle,
    writeStoredSeekbarStyle,
  );
  const [tapArtworkSideToSeek, setTapArtworkSideToSeek] = useStoredPref(
    readStoredTapArtworkSideToSeek,
    writeStoredTapArtworkSideToSeek,
  );

  const value = useMemo<AppPrefsValue>(
    () => ({
      filter,
      sort,
      appearance,
      offlinePolicy,
      speed,
      audioOffloadEnabled,
      aacOffloadEnabled,
      ignoreAudioFocus,
      volumeLongPressSkip,
      artworkStyle,
      seekbarStyle,
      tapArtworkSideToSeek,
      setFilter,
      setSort,
      setAppearance,
      setOfflinePolicy,
      setSpeed,
      setAudioOffloadEnabled,
      setAacOffloadEnabled,
      setIgnoreAudioFocus,
      setVolumeLongPressSkip,
      setArtworkStyle,
      setSeekbarStyle,
      setTapArtworkSideToSeek,
    }),
    [
      filter,
      sort,
      appearance,
      offlinePolicy,
      speed,
      audioOffloadEnabled,
      aacOffloadEnabled,
      ignoreAudioFocus,
      volumeLongPressSkip,
      artworkStyle,
      seekbarStyle,
      tapArtworkSideToSeek,
      setFilter,
      setSort,
      setAppearance,
      setOfflinePolicy,
      setSpeed,
      setAudioOffloadEnabled,
      setAacOffloadEnabled,
      setIgnoreAudioFocus,
      setVolumeLongPressSkip,
      setArtworkStyle,
      setSeekbarStyle,
      setTapArtworkSideToSeek,
    ],
  );

  return <AppPrefsContext.Provider value={value}>{props.children}</AppPrefsContext.Provider>;
}

export function useAppPrefs(): AppPrefsValue {
  const ctx = useContext(AppPrefsContext);
  if (ctx === null) {
    throw new Error("useAppPrefs must be used inside AppPrefsProvider");
  }
  return ctx;
}
