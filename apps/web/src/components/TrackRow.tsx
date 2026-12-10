import type { Track } from "@grace/contracts";
import { Check, CheckCircle2, Heart, MoreVertical, Pause, Play } from "lucide-react";

import { cn } from "../lib/cn.ts";
import { formatDuration } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";

export interface TrackRowProps {
  readonly index: number;
  readonly track: Track;
  readonly isActive: boolean;
  readonly isPlaying: boolean;
  readonly isCached: boolean;
  readonly isFavorite: boolean;
  readonly selectionMode?: boolean;
  readonly isSelected?: boolean;
  readonly showAlbumColumn?: boolean;
  readonly onSelect: () => void;
  readonly onOpenActions: () => void;
}

export function TrackRow({
  index,
  track,
  isActive,
  isPlaying,
  isCached,
  isFavorite,
  selectionMode = false,
  isSelected = false,
  showAlbumColumn = true,
  onSelect,
  onOpenActions,
}: TrackRowProps) {
  return (
    <div
      data-active={isActive ? "true" : "false"}
      className={cn(
        "group flex min-h-[56px] w-full items-center gap-1 rounded-xl pr-1 transition-colors duration-150",
        isSelected
          ? "bg-[rgb(var(--grace-accent-rgb))]/16 ring-1 ring-inset ring-[rgb(var(--grace-accent-rgb))]/35"
          : isActive
            ? "bg-white/[0.08]"
            : "hover:bg-white/[0.045]",
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        className={cn(
          "grid min-h-[56px] min-w-0 flex-1 cursor-pointer items-center gap-3 border-0 bg-transparent px-2.5 py-1.5 text-left",
          showAlbumColumn
            ? "grid-cols-[42px_minmax(0,1fr)_auto] md:grid-cols-[24px_42px_minmax(0,1.4fr)_minmax(0,1fr)_auto]"
            : "grid-cols-[42px_minmax(0,1fr)_auto]",
        )}
      >
        {/* Desktop track number / hover play / active equalizer */}
        {showAlbumColumn ? (
          <span className="hidden w-6 items-center justify-center text-xs tabular-nums text-ink-muted md:flex">
            {isActive && isPlaying ? (
              <span className="flex h-3.5 items-end gap-[2px]">
                <span className="h-2 w-[2.5px] animate-[grace-eq_0.85s_ease-in-out_infinite] rounded-full bg-[rgb(var(--grace-accent-rgb))]" />
                <span className="h-3.5 w-[2.5px] animate-[grace-eq_0.68s_ease-in-out_0.16s_infinite] rounded-full bg-[rgb(var(--grace-accent-rgb))]" />
                <span className="h-2.5 w-[2.5px] animate-[grace-eq_0.78s_ease-in-out_0.3s_infinite] rounded-full bg-[rgb(var(--grace-accent-rgb))]" />
              </span>
            ) : (
              <>
                <span className="group-hover:hidden">{index + 1}</span>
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

        {/* 42px artwork thumbnail */}
        <span className="relative h-[42px] w-[42px] shrink-0 overflow-hidden rounded-lg bg-elevated ring-1 ring-white/[0.08]">
          <CoverArt
            coverHash={track.coverHash}
            seedText={track.album || track.title}
            sizes={42}
            imgClassName="grace-thumb"
            className="text-sm"
          />

          <span
            aria-hidden="true"
            className={cn(
              "absolute inset-0 flex items-center justify-center bg-black/50 transition-opacity duration-150",
              showAlbumColumn ? "md:hidden" : "",
              isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100",
            )}
          >
            {isActive && isPlaying ? (
              <span className="flex h-3 items-end gap-[2px]">
                <span className="h-1.5 w-[2px] animate-[grace-eq_0.85s_ease-in-out_infinite] rounded-full bg-white" />
                <span className="h-3 w-[2px] animate-[grace-eq_0.68s_ease-in-out_0.16s_infinite] rounded-full bg-white" />
                <span className="h-2 w-[2px] animate-[grace-eq_0.78s_ease-in-out_0.3s_infinite] rounded-full bg-white" />
              </span>
            ) : isActive ? (
              <Pause className="h-3.5 w-3.5 fill-white text-white" />
            ) : (
              <Play className="h-3.5 w-3.5 translate-x-[0.5px] fill-white text-white" />
            )}
          </span>
        </span>

        {/* Title + Artist (on mobile, duration & badges fold cleanly into secondary line so titles breathe!) */}
        <span className="min-w-0">
          <span
            className={cn(
              "block truncate text-[14px] leading-snug tracking-[-0.01em]",
              isActive
                ? "font-semibold text-[rgb(var(--grace-accent-rgb))]"
                : "font-medium text-ink",
            )}
          >
            {track.title}
          </span>
          <span className="mt-0.5 flex items-center gap-1.5 text-xs text-ink-secondary">
            <span className="truncate">{track.artist}</span>
            <span className="shrink-0 tabular-nums text-ink-muted sm:hidden">
              · {formatDuration(track.durationMs)}
            </span>
            {isFavorite ? (
              <Heart
                aria-hidden="true"
                className="h-3 w-3 shrink-0 fill-[rgb(var(--grace-accent-rgb))] text-[rgb(var(--grace-accent-rgb))] sm:hidden"
              />
            ) : null}
            {isCached ? (
              <CheckCircle2
                aria-hidden="true"
                className="h-3 w-3 shrink-0 text-live/70 sm:hidden"
              />
            ) : null}
          </span>
        </span>

        {/* Desktop Album column */}
        {showAlbumColumn ? (
          <span className="hidden min-w-0 truncate text-xs text-ink-secondary md:block">
            {track.album}
          </span>
        ) : null}

        {/* Desktop right indicators + Duration */}
        <span className="hidden shrink-0 items-center gap-2 sm:flex">
          {isFavorite ? (
            <Heart
              aria-label="Favorite"
              className="h-3.5 w-3.5 fill-[rgb(var(--grace-accent-rgb))] text-[rgb(var(--grace-accent-rgb))]"
            />
          ) : null}
          {isCached ? (
            <span title="Cached offline" aria-label="Cached offline" className="text-live/70">
              <CheckCircle2 className="h-3.5 w-3.5" />
            </span>
          ) : null}
          <span className="w-10 text-right text-xs tabular-nums text-ink-muted">
            {formatDuration(track.durationMs)}
          </span>
        </span>
      </button>

      {/* Symfonium multi-select checkbox OR per-track More Actions (⋮) */}
      {selectionMode ? (
        <button
          type="button"
          aria-label={isSelected ? `Deselect ${track.title}` : `Select ${track.title}`}
          onClick={onSelect}
          className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-ink-secondary"
        >
          <span
            className={cn(
              "flex h-5 w-5 items-center justify-center rounded-full border transition-colors",
              isSelected
                ? "border-transparent bg-[rgb(var(--grace-accent-rgb))] text-black"
                : "border-white/30",
            )}
          >
            {isSelected ? <Check className="h-3.5 w-3.5 stroke-[2.5]" /> : null}
          </span>
        </button>
      ) : (
        <button
          type="button"
          aria-label={`More actions for ${track.title}`}
          onClick={onOpenActions}
          className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-ink-muted transition-colors hover:bg-white/[0.08] hover:text-ink"
        >
          <MoreVertical className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}
