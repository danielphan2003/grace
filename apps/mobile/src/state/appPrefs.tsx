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

export function AppPrefsProvider(props: { readonly children: ReactNode }) {
  const [filter, setFilterState] = useState<LibraryFilter>(readStoredFilter);
  const [sort, setSortState] = useState<LibrarySort>(readStoredSort);
  const [appearance, setAppearanceState] = useState<GraceAppearancePref>(readStoredAppearance);
  const [offlinePolicy, setOfflinePolicyState] = useState<OfflinePolicyId>(readStoredOfflinePolicy);
  const [speed, setSpeedState] = useState<number>(readStoredSpeed);
  const [audioOffloadEnabled, setAudioOffloadEnabledState] = useState<boolean>(
    readStoredAudioOffloadEnabled,
  );
  const [aacOffloadEnabled, setAacOffloadEnabledState] = useState<boolean>(
    readStoredAacOffloadEnabled,
  );
  const [ignoreAudioFocus, setIgnoreAudioFocusState] = useState<boolean>(
    readStoredIgnoreAudioFocus,
  );
  const [volumeLongPressSkip, setVolumeLongPressSkipState] = useState<boolean>(
    readStoredVolumeLongPressSkip,
  );
  const [artworkStyle, setArtworkStyleState] = useState<ArtworkStylePref>(readStoredArtworkStyle);
  const [seekbarStyle, setSeekbarStyleState] = useState<SeekbarStylePref>(readStoredSeekbarStyle);
  const [tapArtworkSideToSeek, setTapArtworkSideToSeekState] = useState<boolean>(
    readStoredTapArtworkSideToSeek,
  );

  const setFilter = useCallback((next: LibraryFilter) => {
    setFilterState(next);
    writeStoredFilter(next);
  }, []);

  const setSort = useCallback((next: LibrarySort) => {
    setSortState(next);
    writeStoredSort(next);
  }, []);

  const setAppearance = useCallback((next: GraceAppearancePref) => {
    setAppearanceState(next);
    writeStoredAppearance(next);
    applyAppearanceMode(next);
  }, []);

  const setOfflinePolicy = useCallback((next: OfflinePolicyId) => {
    setOfflinePolicyState(next);
    writeStoredOfflinePolicy(next);
    void reconcileOfflinePolicy(next);
  }, []);

  const setSpeed = useCallback((next: number) => {
    setSpeedState(next);
    writeStoredSpeed(next);
  }, []);

  const setAudioOffloadEnabled = useCallback((next: boolean) => {
    setAudioOffloadEnabledState(next);
    writeStoredAudioOffloadEnabled(next);
  }, []);

  const setAacOffloadEnabled = useCallback((next: boolean) => {
    setAacOffloadEnabledState(next);
    writeStoredAacOffloadEnabled(next);
  }, []);

  const setIgnoreAudioFocus = useCallback((next: boolean) => {
    setIgnoreAudioFocusState(next);
    writeStoredIgnoreAudioFocus(next);
  }, []);

  const setVolumeLongPressSkip = useCallback((next: boolean) => {
    setVolumeLongPressSkipState(next);
    writeStoredVolumeLongPressSkip(next);
  }, []);

  const setArtworkStyle = useCallback((next: ArtworkStylePref) => {
    setArtworkStyleState(next);
    writeStoredArtworkStyle(next);
  }, []);

  const setSeekbarStyle = useCallback((next: SeekbarStylePref) => {
    setSeekbarStyleState(next);
    writeStoredSeekbarStyle(next);
  }, []);

  const setTapArtworkSideToSeek = useCallback((next: boolean) => {
    setTapArtworkSideToSeekState(next);
    writeStoredTapArtworkSideToSeek(next);
  }, []);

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
