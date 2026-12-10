import { Dialog } from "@base-ui/react/dialog";
import type { Track } from "@grace/contracts";
import {
  Disc3,
  ListMusic,
  Pause,
  Play,
  RefreshCw,
  Search,
  Settings,
  Shuffle,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useState } from "react";

import type { GracePlayerState } from "../audio/GracePlayerStore.ts";
import { cn } from "../lib/cn.ts";
import { formatDuration } from "../lib/format.ts";
import type { AlbumSummary } from "./AlbumCard.tsx";
import { CoverArt } from "./CoverArt.tsx";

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
  readonly group: "Songs" | "Albums" | "Actions";
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly trailing?: string | undefined;
  readonly coverHash?: string | undefined;
  readonly seedText?: string | undefined;
  readonly icon?: typeof Shuffle | undefined;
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

  const normalized = query.trim().toLowerCase();

  const matchingTracks = (
    normalized.length === 0
      ? state.tracks.slice(0, 5)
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
      subtitle: state.currentTrack?.title ?? "Start playing",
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
      subtitle: `${state.queue.length} queued`,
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
      icon: SlidersHorizontal,
      onSelect: () => {
        onClose();
        onOpenAudioDsp();
      },
    },
    {
      id: "action-settings",
      group: "Actions",
      title: "Open Settings",
      trailing: "Ctrl ,",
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
      subtitle: "Index new FLAC files, covers, and lyrics",
      icon: RefreshCw,
      onSelect: () => {
        onTriggerScan();
        onClose();
      },
    },
  ];

  const matchingActions =
    normalized.length === 0
      ? allActions.slice(0, 4)
      : allActions.filter(
          (item) =>
            item.title.toLowerCase().includes(normalized) ||
            (item.subtitle?.toLowerCase().includes(normalized) ?? false),
        );

  const entries: ReadonlyArray<PaletteEntry> = [
    ...matchingTracks.map<PaletteEntry>((track) => ({
      id: `track-${track.id}`,
      group: "Songs",
      title: track.title,
      subtitle: `${track.artist} · ${track.album}`,
      trailing: formatDuration(track.durationMs),
      coverHash: track.coverHash,
      seedText: track.album || track.title,
      onSelect: () => {
        onPlayTrack(track);
        onClose();
      },
    })),
    ...matchingAlbums.map<PaletteEntry>((album) => ({
      id: `album-${album.key}`,
      group: "Albums",
      title: album.album,
      subtitle: `${album.artist} · ${album.trackCount} ${album.trackCount === 1 ? "song" : "songs"}`,
      coverHash: album.coverHash,
      seedText: album.album,
      icon: Disc3,
      onSelect: () => {
        onOpenAlbum(album.key);
        onClose();
      },
    })),
    ...matchingActions,
  ];

  const clampedIndex = entries.length > 0 ? Math.min(activeIndex, entries.length - 1) : 0;

  const groups: ReadonlyArray<"Songs" | "Albums" | "Actions"> = ["Songs", "Albums", "Actions"];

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
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs" />
        <Dialog.Popup
          aria-label="Command palette"
          className="fixed top-[14vh] left-1/2 z-50 flex max-h-[70dvh] w-[min(580px,92vw)] -translate-x-1/2 flex-col overflow-hidden rounded-2xl border border-white/[0.1] bg-[#131318] text-ink shadow-[0_28px_90px_rgba(0,0,0,0.8)] outline-none"
        >
          <Dialog.Title className="sr-only">Search library and commands</Dialog.Title>

          {/* Search Header */}
          <div className="flex items-center gap-2.5 border-b border-white/[0.07] px-4 py-3">
            <Search className="h-4 w-4 shrink-0 text-ink-muted" />
            <input
              type="text"
              autoFocus
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setActiveIndex((prev) => (entries.length > 0 ? (prev + 1) % entries.length : 0));
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setActiveIndex((prev) =>
                    entries.length > 0 ? (prev - 1 + entries.length) % entries.length : 0,
                  );
                } else if (event.key === "Enter") {
                  const chosen = entries[clampedIndex];
                  if (chosen !== undefined) {
                    event.preventDefault();
                    chosen.onSelect();
                  }
                }
              }}
              placeholder="Search songs, albums, artists, or actions..."
              className="w-full border-0 bg-transparent text-sm text-ink placeholder:text-ink-muted focus:outline-none"
            />
            {query.length > 0 ? (
              <button
                type="button"
                aria-label="Clear search query"
                onClick={() => {
                  setQuery("");
                  setActiveIndex(0);
                }}
                className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-ink-muted hover:bg-white/[0.07] hover:text-ink"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : (
              <kbd className="rounded border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                Esc
              </kbd>
            )}
          </div>

          {/* Results List */}
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {entries.length === 0 ? (
              <div className="px-4 py-10 text-center text-sm text-ink-muted">
                No matching songs, albums, or commands.
              </div>
            ) : (
              groups.map((group) => {
                const groupItems = entries
                  .map((entry, flatIndex) => ({ entry, flatIndex }))
                  .filter(({ entry }) => entry.group === group);
                if (groupItems.length === 0) return null;

                return (
                  <div key={group} className="mb-2 last:mb-0">
                    <div className="px-2.5 py-1.5 text-[11px] font-medium text-ink-muted">
                      {group}
                    </div>
                    <div className="flex flex-col gap-0.5">
                      {groupItems.map(({ entry, flatIndex }) => {
                        const isSelected = flatIndex === clampedIndex;
                        const Icon = entry.icon;
                        return (
                          <button
                            key={entry.id}
                            type="button"
                            onMouseEnter={() => setActiveIndex(flatIndex)}
                            onClick={entry.onSelect}
                            className={cn(
                              "flex min-h-[44px] w-full cursor-pointer items-center gap-3 rounded-xl border-0 px-2.5 py-2 text-left transition-colors",
                              isSelected
                                ? "bg-white/[0.09] text-white"
                                : "bg-transparent text-ink hover:bg-white/[0.05]",
                            )}
                          >
                            {entry.seedText !== undefined ? (
                              <span className="h-8 w-8 shrink-0 overflow-hidden rounded-md bg-elevated ring-1 ring-white/[0.08]">
                                <CoverArt
                                  coverHash={entry.coverHash}
                                  seedText={entry.seedText}
                                  sizes={32}
                                  className="text-xs"
                                />
                              </span>
                            ) : Icon !== undefined ? (
                              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-white/[0.05] text-ink-secondary">
                                <Icon className="h-4 w-4" />
                              </span>
                            ) : null}

                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[13px] font-medium text-ink">
                                {entry.title}
                              </span>
                              {entry.subtitle !== undefined ? (
                                <span className="block truncate text-xs text-ink-muted">
                                  {entry.subtitle}
                                </span>
                              ) : null}
                            </span>

                            {entry.trailing !== undefined ? (
                              <span className="shrink-0 text-xs tabular-nums text-ink-muted">
                                {entry.trailing}
                              </span>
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

          {/* Footer Hints */}
          <div className="flex items-center justify-between border-t border-white/[0.06] bg-[#101015] px-4 py-2 text-[11px] text-ink-muted">
            <span>↑↓ Navigate · ↵ Select</span>
            <span>Ctrl K</span>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
