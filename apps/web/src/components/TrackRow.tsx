import type { Track } from "@grace/contracts";
import { CheckCircle2, Pause, Play } from "lucide-react";

import { cn } from "../lib/cn.ts";
import { formatDuration } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";

export interface TrackRowProps {
  readonly track: Track;
  readonly isActive: boolean;
  readonly isPlaying: boolean;
  readonly isCached: boolean;
  readonly onSelect: () => void;
}

export function TrackRow({ track, isActive, isPlaying, isCached, onSelect }: TrackRowProps) {
  return (
    <button
      type="button"
      data-active={isActive ? "true" : "false"}
      onClick={onSelect}
      className={cn(
        "group grid min-h-[62px] w-full grid-cols-[44px_minmax(0,1fr)_20px_42px] items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors duration-150",
        "cursor-pointer",
        isActive
          ? "bg-amber-accent/[0.12] ring-1 ring-inset ring-amber-accent/25"
          : "hover:bg-white/[0.045]",
      )}
    >
      <span className="relative h-11 w-11 shrink-0 overflow-hidden rounded-lg bg-elevated ring-1 ring-white/[0.12] shadow-[0_4px_12px_rgba(0,0,0,0.4)]">
        <CoverArt
          coverHash={track.coverHash}
          seedText={track.album || track.title}
          sizes={44}
          imgClassName="grace-thumb transition-transform duration-300 group-hover:scale-[1.04]"
          className="text-base"
        />

        <span
          aria-hidden="true"
          className={cn(
            "absolute inset-0 flex items-center justify-center bg-black/48 transition-opacity duration-150",
            isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100",
          )}
        >
          {isActive && isPlaying ? (
            <span className="flex h-3.5 items-end gap-[2.5px]">
              <span className="h-2 w-[2.5px] animate-[grace-eq_0.9s_ease-in-out_infinite] rounded-full bg-amber-accent" />
              <span className="h-3.5 w-[2.5px] animate-[grace-eq_0.7s_ease-in-out_0.18s_infinite] rounded-full bg-amber-accent" />
              <span className="h-2.5 w-[2.5px] animate-[grace-eq_0.82s_ease-in-out_0.34s_infinite] rounded-full bg-amber-accent" />
            </span>
          ) : isActive ? (
            <Pause className="h-4 w-4 fill-amber-accent text-amber-accent" />
          ) : (
            <Play className="h-4 w-4 translate-x-[0.5px] fill-ink text-ink" />
          )}
        </span>
      </span>

      <span className="min-w-0">
        <span
          className={cn(
            "block truncate text-[14.5px] font-medium leading-snug tracking-[-0.01em]",
            isActive ? "text-amber-accent" : "text-ink",
          )}
        >
          {track.title}
        </span>
        <span className="mt-0.5 block truncate text-xs">
          <span className="text-[#d4cbbe]">{track.artist}</span>
          <span className="hidden sm:inline">
            <span className="mx-1.5 text-ink-muted/60" aria-hidden="true">
              ·
            </span>
            <span className="text-ink-muted">{track.album}</span>
          </span>
        </span>
      </span>

      <span className="flex w-5 items-center justify-center">
        {isCached ? (
          <span title="Cached offline" aria-label="Cached offline" className="text-live/85">
            <CheckCircle2 className="h-3.5 w-3.5" />
          </span>
        ) : null}
      </span>

      <span className="w-[42px] text-right text-xs tabular-nums text-ink-muted">
        {formatDuration(track.durationMs)}
      </span>
    </button>
  );
}
