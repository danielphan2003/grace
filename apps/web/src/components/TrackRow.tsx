import type { Track } from "@grace/contracts";
import { CheckCircle2, Pause, Play } from "lucide-react";

import { cn } from "../lib/cn.ts";
import { formatDuration } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";

export interface TrackRowProps {
  readonly index: number;
  readonly track: Track;
  readonly isActive: boolean;
  readonly isPlaying: boolean;
  readonly isCached: boolean;
  readonly showAlbumColumn?: boolean;
  readonly onSelect: () => void;
}

export function TrackRow({
  index,
  track,
  isActive,
  isPlaying,
  isCached,
  showAlbumColumn = true,
  onSelect,
}: TrackRowProps) {
  return (
    <button
      type="button"
      data-active={isActive ? "true" : "false"}
      onClick={onSelect}
      className={cn(
        "group grid min-h-[60px] w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors duration-150 cursor-pointer",
        showAlbumColumn
          ? "grid-cols-[44px_minmax(0,1fr)_20px_42px] md:grid-cols-[28px_44px_minmax(0,1.4fr)_minmax(0,1fr)_20px_44px]"
          : "grid-cols-[44px_minmax(0,1fr)_20px_42px]",
        isActive ? "bg-white/[0.08]" : "hover:bg-white/[0.05]",
      )}
    >
      {/* Desktop Spotify-style track number / hover play / active equalizer */}
      {showAlbumColumn ? (
        <span className="hidden w-7 items-center justify-center text-xs tabular-nums text-ink-muted md:flex">
          {isActive && isPlaying ? (
            <span className="flex h-3.5 items-end gap-[2px]">
              <span className="h-2 w-[2.5px] animate-[grace-eq_0.85s_ease-in-out_infinite] rounded-full bg-[rgb(var(--grace-accent-rgb))]" />
              <span className="h-3.5 w-[2.5px] animate-[grace-eq_0.68s_ease-in-out_0.16s_infinite] rounded-full bg-[rgb(var(--grace-accent-rgb))]" />
              <span className="h-2.5 w-[2.5px] animate-[grace-eq_0.78s_ease-in-out_0.3s_infinite] rounded-full bg-[rgb(var(--grace-accent-rgb))]" />
            </span>
          ) : (
            <>
              <span
                className={cn(
                  "group-hover:hidden",
                  isActive ? "font-semibold text-[rgb(var(--grace-accent-rgb))]" : "",
                )}
              >
                {index + 1}
              </span>
              <span className="hidden text-white group-hover:inline-flex">
                {isActive ? (
                  <Pause className="h-3.5 w-3.5 fill-current" />
                ) : (
                  <Play className="h-3.5 w-3.5 translate-x-[0.5px] fill-current" />
                )}
              </span>
            </>
          )}
        </span>
      ) : null}

      {/* 44px crisp artwork thumbnail */}
      <span className="relative h-11 w-11 shrink-0 overflow-hidden rounded-lg bg-elevated ring-1 ring-white/[0.08]">
        <CoverArt
          coverHash={track.coverHash}
          seedText={track.album || track.title}
          sizes={44}
          imgClassName="grace-thumb"
          className="text-base"
        />

        {/* Mobile / compact active equalizer overlay */}
        <span
          aria-hidden="true"
          className={cn(
            "absolute inset-0 flex items-center justify-center bg-black/50 transition-opacity duration-150",
            showAlbumColumn ? "md:hidden" : "",
            isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100",
          )}
        >
          {isActive && isPlaying ? (
            <span className="flex h-3.5 items-end gap-[2px]">
              <span className="h-2 w-[2.5px] animate-[grace-eq_0.85s_ease-in-out_infinite] rounded-full bg-white" />
              <span className="h-3.5 w-[2.5px] animate-[grace-eq_0.68s_ease-in-out_0.16s_infinite] rounded-full bg-white" />
              <span className="h-2.5 w-[2.5px] animate-[grace-eq_0.78s_ease-in-out_0.3s_infinite] rounded-full bg-white" />
            </span>
          ) : isActive ? (
            <Pause className="h-4 w-4 fill-white text-white" />
          ) : (
            <Play className="h-4 w-4 translate-x-[0.5px] fill-white text-white" />
          )}
        </span>
      </span>

      {/* Title & Artist */}
      <span className="min-w-0">
        <span
          className={cn(
            "block truncate text-[14.5px] leading-snug tracking-[-0.01em]",
            isActive ? "font-semibold text-white" : "font-medium text-ink",
          )}
        >
          {track.title}
        </span>
        <span className="mt-0.5 block truncate text-xs text-ink-secondary">{track.artist}</span>
      </span>

      {/* Desktop Album column */}
      {showAlbumColumn ? (
        <span className="hidden min-w-0 truncate text-xs text-ink-secondary md:block">
          {track.album}
        </span>
      ) : null}

      {/* Offline cached icon (fixed column) */}
      <span className="flex w-5 items-center justify-center">
        {isCached ? (
          <span title="Cached offline" aria-label="Cached offline" className="text-live/70">
            <CheckCircle2 className="h-3.5 w-3.5" />
          </span>
        ) : null}
      </span>

      {/* Duration */}
      <span className="text-right text-xs tabular-nums text-ink-muted">
        {formatDuration(track.durationMs)}
      </span>
    </button>
  );
}
