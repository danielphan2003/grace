import { Dialog } from "@base-ui/react/dialog";
import type { Track } from "@grace/contracts";
import {
  ChevronRight,
  Disc3,
  ListMusic,
  Music,
  Pause,
  Play,
  RefreshCw,
  Search,
  Settings,
  Shuffle,
  SlidersHorizontal,
} from "lucide-react";
import { useRef, useState } from "react";

import type { GracePlayerState } from "../audio/GracePlayerStore.ts";
import { cn } from "../lib/cn.ts";
import { formatDuration } from "../lib/format.ts";
import type { AlbumSummary } from "./AlbumCard.tsx";

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly state: GracePlayerState;
  readonly albums: ReadonlyArray<AlbumSummary>;
  readonly onClose: () => void;
  readonly onPlayTrack: (track: Track) => void;
  readonly onOpenAlbum: (albumKey: string) => void;
  readonly onShuffleAll: () => void;
  readonly onTogglePlay: () => void;
  readonly onOpenQueue: () => void;
  readonly onOpenAudioDsp: () => void;
  readonly onOpenSettings: () => void;
  readonly onTriggerScan: () => void;
}

interface PaletteEntry {
  readonly id: string;
  readonly group: "Actions" | "Songs" | "Albums";
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly trailing?: string | undefined;
  readonly hasChevron?: boolean | undefined;
  readonly icon: typeof Shuffle;
  readonly onSelect: () => void;
}

export function CommandPalette({
  open,
  state,
  albums,
  onClose,
  onPlayTrack,
  onOpenAlbum,
  onShuffleAll,
  onTogglePlay,
  onOpenQueue,
  onOpenAudioDsp,
  onOpenSettings,
  onTriggerScan,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef(new Map<string, HTMLButtonElement>());

  const isTouchDevice =
    typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
  const isApplePlatform =
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad|iPod/iu.test(navigator.platform || navigator.userAgent);

  const normalized = query.trim().toLowerCase();

  const allActions: ReadonlyArray<PaletteEntry> = [
    {
      id: "action-shuffle",
      group: "Actions",
      title: "Shuffle all songs",
      subtitle: `${state.tracks.length} songs in library`,
      icon: Shuffle,
      onSelect: () => {
        onShuffleAll();
        onClose();
      },
    },
    {
      id: "action-play-pause",
      group: "Actions",
      title: state.audio.isPlaying ? "Pause playback" : "Resume playback",
      trailing: "Space",
      icon: state.audio.isPlaying ? Pause : Play,
      onSelect: () => {
        onTogglePlay();
        onClose();
      },
    },
    {
      id: "action-queue",
      group: "Actions",
      title: "Open Up Next queue",
      hasChevron: true,
      icon: ListMusic,
      onSelect: () => {
        onClose();
        onOpenQueue();
      },
    },
    {
      id: "action-dsp",
      group: "Actions",
      title: "Audio & DSP settings",
      subtitle: `ReplayGain: ${state.audio.replayGainMode} · ${state.audio.playbackRate}x`,
      hasChevron: true,
      icon: SlidersHorizontal,
      onSelect: () => {
        onClose();
        onOpenAudioDsp();
      },
    },
    {
      id: "action-settings",
      group: "Actions",
      title: "Open settings",
      trailing: isApplePlatform ? "⌘ ," : "Ctrl+,",
      icon: Settings,
      onSelect: () => {
        onClose();
        onOpenSettings();
      },
    },
    {
      id: "action-scan",
      group: "Actions",
      title: "Scan music folder",
      subtitle: "Index new FLAC files, embedded covers, and synced lyrics",
      icon: RefreshCw,
      onSelect: () => {
        onTriggerScan();
        onClose();
      },
    },
  ];

  const matchingActions =
    normalized.length === 0
      ? allActions
      : allActions.filter(
          (item) =>
            item.title.toLowerCase().includes(normalized) ||
            (item.subtitle?.toLowerCase().includes(normalized) ?? false),
        );

  const matchingTracks = (
    normalized.length === 0
      ? state.tracks.slice(0, 4)
      : state.tracks.filter(
          (t) =>
            t.title.toLowerCase().includes(normalized) ||
            t.artist.toLowerCase().includes(normalized) ||
            t.album.toLowerCase().includes(normalized),
        )
  ).slice(0, 6);

  const matchingAlbums = (
    normalized.length === 0
      ? albums.slice(0, 3)
      : albums.filter(
          (a) =>
            a.album.toLowerCase().includes(normalized) ||
            a.artist.toLowerCase().includes(normalized),
        )
  ).slice(0, 4);

  const entries: ReadonlyArray<PaletteEntry> = [
    ...(normalized.length === 0 ? matchingActions : []),
    ...matchingTracks.map<PaletteEntry>((track) => ({
      id: `track-${track.id}`,
      group: "Songs",
      title: track.title,
      subtitle: `${track.artist} · ${track.album}`,
      trailing: formatDuration(track.durationMs),
      icon: Music,
      onSelect: () => {
        onPlayTrack(track);
        onClose();
      },
    })),
    ...matchingAlbums.map<PaletteEntry>((album) => ({
      id: `album-${album.key}`,
      group: "Albums",
      title: album.album,
      subtitle: album.artist,
      hasChevron: true,
      icon: Disc3,
      onSelect: () => {
        onOpenAlbum(album.key);
        onClose();
      },
    })),
    ...(normalized.length > 0 ? matchingActions : []),
  ];

  const clampedIndex = entries.length > 0 ? Math.min(activeIndex, entries.length - 1) : 0;
  const groups: ReadonlyArray<PaletteEntry["group"]> =
    normalized.length === 0 ? ["Actions", "Songs", "Albums"] : ["Songs", "Albums", "Actions"];

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setQuery("");
      setActiveIndex(0);
      onClose();
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="dialog-backdrop fixed inset-0 z-50 transition-opacity duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <Dialog.Popup
          ref={popupRef}
          initialFocus={isTouchDevice ? popupRef : inputRef}
          className="dialog-glass fixed top-[14vh] left-1/2 z-50 flex max-h-[70dvh] w-[min(560px,92vw)] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-edge-strong text-ink outline-none transition-[opacity,scale,translate] duration-150 ease-out data-ending-style:translate-y-1 data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:translate-y-1 data-starting-style:scale-[0.98] data-starting-style:opacity-0"
        >
          <Dialog.Title className="sr-only">Search library and commands</Dialog.Title>

          {/* Borderless search input separated from results by hairline border */}
          <div className="flex items-center gap-2.5 border-b border-edge px-4 py-3">
            <Search className="h-4 w-4 shrink-0 text-ink-muted" />
            <input
              ref={inputRef}
              type="text"
              autoFocus={!isTouchDevice}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  const nextIndex = entries.length > 0 ? (clampedIndex + 1) % entries.length : 0;
                  setActiveIndex(nextIndex);
                  const targetEntry = entries[nextIndex];
                  if (targetEntry !== undefined) {
                    itemRefs.current.get(targetEntry.id)?.scrollIntoView({ block: "nearest" });
                  }
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  const nextIndex =
                    entries.length > 0 ? (clampedIndex - 1 + entries.length) % entries.length : 0;
                  setActiveIndex(nextIndex);
                  const targetEntry = entries[nextIndex];
                  if (targetEntry !== undefined) {
                    itemRefs.current.get(targetEntry.id)?.scrollIntoView({ block: "nearest" });
                  }
                } else if (event.key === "Enter") {
                  const chosen = entries[clampedIndex];
                  if (chosen !== undefined) {
                    event.preventDefault();
                    chosen.onSelect();
                  }
                }
              }}
              placeholder="Search commands, songs, and albums..."
              className="w-full border-0 bg-transparent text-[14px] text-ink placeholder:text-ink-muted focus:outline-none"
            />
          </div>

          {/* Compact T3 Code command rows */}
          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5">
            {entries.length === 0 ? (
              <div className="px-4 py-10 text-center text-sm text-ink-muted">
                No matching commands, songs, or albums.
              </div>
            ) : (
              groups.map((group) => {
                const groupItems = entries
                  .map((entry, flatIndex) => ({ entry, flatIndex }))
                  .filter(({ entry }) => entry.group === group);
                if (groupItems.length === 0) return null;

                return (
                  <div key={group} className="mb-1.5 last:mb-0">
                    <div className="px-2.5 pt-2 pb-1 text-xs font-medium text-ink-muted">
                      {group}
                    </div>
                    <div className="flex flex-col gap-0.5">
                      {groupItems.map(({ entry, flatIndex }) => {
                        const isSelected = flatIndex === clampedIndex;
                        const Icon = entry.icon;
                        return (
                          <button
                            key={entry.id}
                            ref={(node) => {
                              if (node !== null) {
                                itemRefs.current.set(entry.id, node);
                              } else {
                                itemRefs.current.delete(entry.id);
                              }
                            }}
                            type="button"
                            onMouseEnter={() => setActiveIndex(flatIndex)}
                            onClick={entry.onSelect}
                            className={cn(
                              "flex min-h-[38px] w-full cursor-pointer items-start gap-3 rounded-lg border-0 px-2.5 py-2 text-left transition-colors",
                              isSelected ? "bg-active text-ink" : "bg-transparent text-ink",
                            )}
                          >
                            <Icon className="mt-0.5 h-4 w-4 shrink-0 text-ink-muted" />

                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[13.5px] font-medium leading-snug text-ink">
                                {entry.title}
                              </span>
                              {entry.subtitle !== undefined ? (
                                <span className="mt-0.5 block truncate text-xs leading-snug text-ink-muted">
                                  {entry.subtitle}
                                </span>
                              ) : null}
                            </span>

                            {entry.trailing !== undefined ? (
                              <span className="mt-0.5 shrink-0 text-xs tabular-nums text-ink-muted">
                                {entry.trailing}
                              </span>
                            ) : entry.hasChevron ? (
                              <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-ink-muted" />
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Exact T3 Code keycap footer */}
          <div className="flex items-center gap-4 border-t border-edge px-4 py-2.5 text-xs text-ink-muted">
            <span className="inline-flex items-center gap-1.5">
              <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-edge bg-surface px-1 text-[11px] font-medium text-ink-secondary">
                ↑
              </kbd>
              <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-edge bg-surface px-1 text-[11px] font-medium text-ink-secondary">
                ↓
              </kbd>
              <span>Navigate</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <kbd className="inline-flex h-5 items-center justify-center rounded border border-edge bg-surface px-1.5 text-[11px] font-medium text-ink-secondary">
                Enter
              </kbd>
              <span>Select</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <kbd className="inline-flex h-5 items-center justify-center rounded border border-edge bg-surface px-1.5 text-[11px] font-medium text-ink-secondary">
                Esc
              </kbd>
              <span>Close</span>
            </span>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
