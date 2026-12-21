import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import {
  readStoredAppearance,
  readStoredCellularLossless,
  readStoredFilter,
  readStoredOfflinePolicy,
  readStoredSort,
  readStoredSpeed,
  reconcileOfflinePolicy,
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
import { applyAppearanceMode } from "../ui/uikit.ts";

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

  const setCellularLossless = useCallback((next: boolean) => {
    setCellularLosslessState(next);
    writeStoredCellularLossless(next);
  }, []);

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
