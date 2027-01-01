import { useLayoutEffect, useMemo, useRef, useState } from "react";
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
      historyPreview: () => true,
      heading: (a, b) =>
        a.data.title === b.data.title &&
        a.data.icon === b.data.icon &&
        a.data.loading === b.data.loading,
      albumsStrip: (a, b) => a.data.albums === b.data.albums,
      track: (a, b) => a.data.track === b.data.track && a.data.index === b.data.index,
      onDemand: (a, b) => a.data.result === b.data.result,
      empty: (a, b) => a.data.message === b.data.message,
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
}): {
  readonly items: ReadonlyArray<ListItem<SearchRowTypes>>;
  readonly dataSource: ListDataSource<SearchRowTypes>;
} {
  const { state, trimmed, matchingTracks, matchingAlbums, bottomSpacerHeight } = params;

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
    ],
  );

  const [dataSource] = useState(() => {
    const ds = createSearchListDataSource();
    ds.replaceData(items, false);
    return ds;
  });
  const appliedItemsRef = useRef(items);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- updates virtualized Search results list before paint when query or results change
  useLayoutEffect(() => {
    if (appliedItemsRef.current === items) return;
    appliedItemsRef.current = items;
    dataSource.replaceData(items, false);
  }, [dataSource, items]);

  return { items, dataSource };
}
