import type {
  EnvironmentSummary,
  GraceClientSnapshot,
  LyricsDisplayPrefs,
} from "@grace/client-runtime";
import type { LyricsDocument, Track, TrackId } from "@grace/contracts";
import type { ListItem } from "nitro-ui-renderer";

export interface PlayerQueueListSelection {
  readonly environments: ReadonlyArray<EnvironmentSummary>;
}

export function selectPlayerQueueListState(state: GraceClientSnapshot): PlayerQueueListSelection {
  return {
    environments: state.environments,
  };
}

export function createTrackFavoriteSelector(
  trackId: TrackId,
): (state: GraceClientSnapshot) => boolean {
  return (state) => state.favoriteIds.has(trackId);
}

export type QueueRowTypes = {
  readonly header: {
    readonly count: number;
    readonly totalMs: number;
    readonly themeKey: string;
  };
  readonly empty: { readonly themeKey: string };
  readonly item: {
    readonly track: Track;
    readonly occurrence: number;
    readonly realIdx: number;
    readonly queueIndex: number;
    readonly canMoveUp: boolean;
    readonly canMoveDown: boolean;
    readonly themeKey: string;
  };
};

export const playerQueueListContentEqual: {
  readonly header: (
    a: ListItem<QueueRowTypes, "header">,
    b: ListItem<QueueRowTypes, "header">,
  ) => boolean;
  readonly empty: (
    a: ListItem<QueueRowTypes, "empty">,
    b: ListItem<QueueRowTypes, "empty">,
  ) => boolean;
  readonly item: (
    a: ListItem<QueueRowTypes, "item">,
    b: ListItem<QueueRowTypes, "item">,
  ) => boolean;
} = {
  header: (a, b) =>
    a.data.count === b.data.count &&
    a.data.totalMs === b.data.totalMs &&
    a.data.themeKey === b.data.themeKey,
  empty: (a, b) => a.data.themeKey === b.data.themeKey,
  item: (a, b) =>
    a.data.track === b.data.track &&
    a.data.occurrence === b.data.occurrence &&
    a.data.realIdx === b.data.realIdx &&
    a.data.queueIndex === b.data.queueIndex &&
    a.data.canMoveUp === b.data.canMoveUp &&
    a.data.canMoveDown === b.data.canMoveDown &&
    a.data.themeKey === b.data.themeKey,
};

export interface PlayerQueueListInputs {
  readonly upcoming: ReadonlyArray<Track>;
  readonly queueIndex: number;
  readonly queueLength: number;
  readonly themeKey: string;
}

export function buildPlayerQueueListItems(
  inputs: PlayerQueueListInputs,
): ReadonlyArray<ListItem<QueueRowTypes>> {
  const { upcoming, queueIndex, queueLength, themeKey } = inputs;
  let totalMs = 0;
  for (let offset = 0; offset < upcoming.length; offset += 1) {
    totalMs += Math.max(0, upcoming[offset]!.durationMs);
  }
  const out: Array<ListItem<QueueRowTypes>> = [
    {
      key: "header",
      type: "header",
      data: {
        count: upcoming.length,
        totalMs,
        themeKey,
      },
    },
  ];
  if (upcoming.length === 0) {
    out.push({ key: "empty", type: "empty", data: { themeKey } });
    return out;
  }
  const seen = new Map<string, number>();
  for (let offset = 0; offset < upcoming.length; offset += 1) {
    const track = upcoming[offset]!;
    const realIdx = queueIndex + 1 + offset;
    const occurrence = seen.get(track.id) ?? 0;
    seen.set(track.id, occurrence + 1);
    out.push({
      key: `${track.id}#${occurrence + 1}`,
      type: "item",
      data: {
        track,
        occurrence,
        realIdx,
        queueIndex,
        canMoveUp: offset > 0,
        canMoveDown: realIdx + 1 < queueLength,
        themeKey,
      },
    });
  }
  return out;
}

export interface PlayerQueueRowRef {
  readonly trackId: TrackId;
  readonly occurrence: number;
}

export type PlayerQueueRowAction = "up" | "down" | "play_next" | "remove" | "jump";

export type PlayerQueueRowMutation =
  | { readonly kind: "move"; readonly fromIndex: number; readonly toIndex: number }
  | { readonly kind: "remove"; readonly index: number }
  | { readonly kind: "jump"; readonly index: number };

type QueueSnapshot = Pick<GraceClientSnapshot, "queue" | "queueIndex">;

export function resolvePlayerQueueRowIndex(
  snapshot: QueueSnapshot,
  trackId: TrackId,
  occurrence: number,
): number | null {
  let seen = 0;
  for (let index = snapshot.queueIndex + 1; index < snapshot.queue.length; index += 1) {
    const track = snapshot.queue[index];
    if (track === undefined || track.id !== trackId) continue;
    if (seen === occurrence) return index;
    seen += 1;
  }
  return null;
}

export function resolvePlayerQueueRowMutation(
  snapshot: QueueSnapshot,
  row: PlayerQueueRowRef,
  action: PlayerQueueRowAction,
): PlayerQueueRowMutation | null {
  const index = resolvePlayerQueueRowIndex(snapshot, row.trackId, row.occurrence);
  if (index === null) return null;
  const upcomingStart = snapshot.queueIndex + 1;
  switch (action) {
    case "jump":
      return { kind: "jump", index };
    case "remove":
      return { kind: "remove", index };
    case "up":
      if (index <= upcomingStart) return null;
      return { kind: "move", fromIndex: index, toIndex: index - 1 };
    case "down":
      if (index + 1 >= snapshot.queue.length) return null;
      return { kind: "move", fromIndex: index, toIndex: index + 1 };
    case "play_next":
      if (index === upcomingStart) return null;
      return { kind: "move", fromIndex: index, toIndex: upcomingStart };
  }
}

export interface PlayerQueueReorderTargets {
  readonly fromIndex: number;
  readonly toIndex: number;
}

export function resolvePlayerQueueReorder(
  snapshot: QueueSnapshot,
  fromUpcomingIndex: number,
  toUpcomingIndex: number,
): PlayerQueueReorderTargets | null {
  const upcomingStart = snapshot.queueIndex + 1;
  const upcomingLength = snapshot.queue.length - upcomingStart;
  if (
    fromUpcomingIndex === toUpcomingIndex ||
    fromUpcomingIndex < 0 ||
    toUpcomingIndex < 0 ||
    fromUpcomingIndex >= upcomingLength ||
    toUpcomingIndex >= upcomingLength
  ) {
    return null;
  }
  return {
    fromIndex: upcomingStart + fromUpcomingIndex,
    toIndex: upcomingStart + toUpcomingIndex,
  };
}

export interface PlayerLyricsViewSelection {
  readonly lyrics: LyricsDocument | null;
  readonly lyricsStatus: GraceClientSnapshot["lyricsStatus"];
  readonly lyricsOffsetMs: number;
  readonly lyricsPrefs: LyricsDisplayPrefs;
  readonly isPlaying: boolean;
}

export function selectPlayerLyricsViewState(state: GraceClientSnapshot): PlayerLyricsViewSelection {
  return {
    lyrics: state.lyrics,
    lyricsStatus: state.lyricsStatus,
    lyricsOffsetMs: state.lyricsOffsetMs,
    lyricsPrefs: state.lyricsPrefs,
    isPlaying: state.audio.isPlaying,
  };
}
