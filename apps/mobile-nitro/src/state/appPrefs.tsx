import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  readStoredAppearance,
  readStoredCellularLossless,
  readStoredFilter,
  readStoredOfflinePolicy,
  readStoredSort,
  readStoredSpeed,
  reconcileOfflinePolicy,
  useGraceState,
  writeStoredAppearance,
  writeStoredCellularLossless,
  writeStoredFilter,
  writeStoredOfflinePolicy,
  writeStoredSort,
  writeStoredSpeed,
  type LibraryFilter,
  type LibrarySort,
  type OfflinePolicyId,
} from "./graceStore.ts";
import type { GraceAppearancePref } from "../ui/theme.ts";

export interface AppPrefsValue {
  readonly filter: LibraryFilter;
  readonly sort: LibrarySort;
  readonly appearance: GraceAppearancePref;
  readonly offlinePolicy: OfflinePolicyId;
  readonly speed: number;
  readonly cellularLossless: boolean;
  readonly setFilter: (next: LibraryFilter) => void;
  readonly setSort: (next: LibrarySort) => void;
  readonly setAppearance: (next: GraceAppearancePref) => void;
  readonly setOfflinePolicy: (next: OfflinePolicyId) => void;
  readonly setSpeed: (next: number) => void;
  readonly setCellularLossless: (next: boolean) => void;
}

const AppPrefsContext = createContext<AppPrefsValue | null>(null);

export function AppPrefsProvider(props: { readonly children: ReactNode }) {
  const state = useGraceState();
  const [filter, setFilterState] = useState<LibraryFilter>(readStoredFilter);
  const [sort, setSortState] = useState<LibrarySort>(readStoredSort);
  const [appearance, setAppearanceState] = useState<GraceAppearancePref>(readStoredAppearance);
  const [offlinePolicy, setOfflinePolicyState] = useState<OfflinePolicyId>(readStoredOfflinePolicy);
  const [speed, setSpeedState] = useState<number>(readStoredSpeed);
  const [cellularLossless, setCellularLosslessState] = useState<boolean>(
    readStoredCellularLossless,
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

  const setCellularLossless = useCallback((next: boolean) => {
    setCellularLosslessState(next);
    writeStoredCellularLossless(next);
  }, []);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- auto-reconciles offline policy whenever favorites, recent plays, or tracks update
  useEffect(() => {
    if (state.connected && offlinePolicy !== "custom") {
      void reconcileOfflinePolicy(offlinePolicy);
    }
  }, [
    state.connected,
    offlinePolicy,
    state.tracks.length,
    state.favoriteIds.size,
    state.recentTrackIds.length,
  ]);

  const value = useMemo<AppPrefsValue>(
    () => ({
      filter,
      sort,
      appearance,
      offlinePolicy,
      speed,
      cellularLossless,
      setFilter,
      setSort,
      setAppearance,
      setOfflinePolicy,
      setSpeed,
      setCellularLossless,
    }),
    [
      filter,
      sort,
      appearance,
      offlinePolicy,
      speed,
      cellularLossless,
      setFilter,
      setSort,
      setAppearance,
      setOfflinePolicy,
      setSpeed,
      setCellularLossless,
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
