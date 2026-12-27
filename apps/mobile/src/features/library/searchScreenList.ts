import { useEffect, useMemo, useState } from "react";
import type { Track } from "@grace/contracts";
import { ListDataSource, type ListItem } from "nitro-ui-renderer";
import {
  type AlbumSummary,
  buildSearchListItems,
  type SearchRowTypes,
  type SearchScreenState,
} from "./libraryList.logic.ts";

function createSearchListDataSource(): ListDataSource<SearchRowTypes> {
  return new ListDataSource<SearchRowTypes>({
    isContentEqualByType: {
      heading: (a, b) =>
        a.data.title === b.data.title &&
        a.data.icon === b.data.icon &&
        a.data.loading === b.data.loading &&
        a.data.themeKey === b.data.themeKey,
      albumsStrip: (a, b) => a.data.albums === b.data.albums && a.data.themeKey === b.data.themeKey,
      track: (a, b) =>
        a.data.track === b.data.track &&
        a.data.index === b.data.index &&
        a.data.themeKey === b.data.themeKey,
      onDemand: (a, b) => a.data.result === b.data.result && a.data.themeKey === b.data.themeKey,
      empty: (a, b) => a.data.message === b.data.message && a.data.themeKey === b.data.themeKey,
      spacer: (a, b) => a.data.height === b.data.height,
    },
  });
}

export function useSearchScreenList(params: {
  readonly state: SearchScreenState;
  readonly trimmed: string;
  readonly matchingTracks: ReadonlyArray<Track>;
  readonly matchingAlbums: ReadonlyArray<AlbumSummary>;
  readonly bottomSpacerHeight: number;
  readonly themeKey: string;
}): {
  readonly items: ReadonlyArray<ListItem<SearchRowTypes>>;
  readonly dataSource: ListDataSource<SearchRowTypes>;
} {
  const { state, trimmed, matchingTracks, matchingAlbums, bottomSpacerHeight, themeKey } = params;

  const items = useMemo(
    () =>
      buildSearchListItems({
        trimmed,
        matchingTracks,
        matchingAlbums,
        canAcquisition: state.canAcquisition,
        onDemandQuery: state.onDemandQuery,
        onDemandSearching: state.onDemandSearching,
        onDemandResults: state.onDemandResults,
        bottomSpacerHeight,
        themeKey,
      }),
    [
      trimmed,
      matchingTracks,
      matchingAlbums,
      state.canAcquisition,
      state.onDemandQuery,
      state.onDemandSearching,
      state.onDemandResults,
      bottomSpacerHeight,
      themeKey,
    ],
  );

  const [dataSource] = useState(() => {
    const ds = createSearchListDataSource();
    ds.replaceData(items, false);
    return ds;
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- updates virtualized Search results list when query or results change
  useEffect(() => {
    dataSource.replaceData(items, false);
  }, [dataSource, items]);

  return { items, dataSource };
}
