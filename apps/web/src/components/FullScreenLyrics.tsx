import { Dialog } from "@base-ui/react/dialog";
import { Lock, LockOpen, Minus, Plus, Settings2, X } from "lucide-react";
import { useState } from "react";

import type { GracePlayerState, LyricsDisplayPrefs } from "../audio/GracePlayerStore.ts";
import { cn } from "../lib/cn.ts";
import { KaraokeLyrics } from "./KaraokeLyrics.tsx";
import { Button } from "./ui/Button.tsx";

export interface FullScreenLyricsProps {
  readonly state: GracePlayerState;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onSeekToMs: (positionMs: number) => void;
  readonly onAdjustOffset: (deltaMs: number) => void;
  readonly onUpdatePrefs: (patch: Partial<LyricsDisplayPrefs>) => void;
}

export function FullScreenLyrics({
  state,
  open,
  onClose,
  onSeekToMs,
  onAdjustOffset,
  onUpdatePrefs,
}: FullScreenLyricsProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const track = state.currentTrack;

  return (
    <Dialog.Root open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/92" />
        <Dialog.Popup className="fixed inset-0 z-50 flex h-dvh w-full flex-col bg-[#080a08] text-white outline-none">
          {/* Symfonium-style clean top bar: subtle track context + circular X close */}
          <div className="flex shrink-0 items-center justify-between px-5 pt-[max(1rem,env(safe-area-inset-top))] pb-2">
            <div className="min-w-0">
              <Dialog.Title className="m-0 truncate text-sm font-semibold text-white/85">
                {track?.title ?? "Lyrics"}
              </Dialog.Title>
              {track !== null ? (
                <p className="m-0 truncate text-xs text-white/50">{track.artist}</p>
              ) : null}
            </div>

            <Button
              variant="secondary"
              size="icon-lg"
              aria-label="Close full-screen lyrics"
              onClick={onClose}
              className="border-white/15 bg-white/[0.06] text-white hover:bg-white/[0.12]"
            >
              <X className="h-5 w-5" />
            </Button>
          </div>

          {/* Live Settings Drawer (Symfonium Lyrics Settings) */}
          {settingsOpen ? (
            <div className="mx-5 mb-2 shrink-0 rounded-2xl border border-white/[0.1] bg-[#141714] p-4">
              <div className="mb-3 flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-[0.1em] text-white/65">
                  Lyrics display
                </span>
                <span className="text-xs tabular-nums text-white/60">
                  {state.lyricsPrefs.fontSizePx}px
                </span>
              </div>

              <div className="mb-3 flex items-center gap-3">
                <span className="text-xs text-white/70">Size</span>
                <input
                  type="range"
                  aria-label="Lyrics font size"
                  min={20}
                  max={36}
                  step={2}
                  value={state.lyricsPrefs.fontSizePx}
                  onChange={(event) =>
                    onUpdatePrefs({ fontSizePx: Number.parseInt(event.target.value, 10) })
                  }
                  className="flex-1 accent-[rgb(var(--grace-accent-rgb))]"
                />
              </div>

              <div className="flex flex-wrap gap-2">
                {(
                  [
                    { key: "showRomanization", label: "Romanization" },
                    { key: "showTranslation", label: "Translation" },
                    { key: "showBackgroundVoices", label: "Background voices" },
                    { key: "centerText", label: "Center text" },
                  ] as const
                ).map((item) => {
                  const enabled = state.lyricsPrefs[item.key];
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => onUpdatePrefs({ [item.key]: !enabled })}
                      className={cn(
                        "h-9 cursor-pointer rounded-full border px-3.5 text-xs font-medium transition-colors",
                        enabled
                          ? "border-[rgb(var(--grace-accent-rgb))] bg-[rgb(var(--grace-accent-rgb))]/20 text-white"
                          : "border-white/10 bg-white/[0.04] text-white/60 hover:text-white",
                      )}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Distraction-Free Full-Screen Lyrics */}
          <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col px-5 sm:px-8">
            <KaraokeLyrics
              trackId={track?.id ?? null}
              lyrics={state.lyrics}
              activeLyric={state.activeLyric}
              prefs={state.lyricsPrefs}
              onSeekToMs={onSeekToMs}
            />
          </div>

          {/* Symfonium Bottom Control Strip: Auto-scroll lock | - 0 ms + Sync Offset | Settings */}
          <div className="flex shrink-0 items-center justify-between border-t border-white/[0.08] px-5 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
            <Button
              variant="secondary"
              size="icon-lg"
              aria-label={state.lyricsPrefs.autoScroll ? "Pause auto-scroll" : "Resume auto-scroll"}
              title={state.lyricsPrefs.autoScroll ? "Auto-scroll on" : "Auto-scroll paused"}
              onClick={() => onUpdatePrefs({ autoScroll: !state.lyricsPrefs.autoScroll })}
              className={cn(
                "border-white/15 bg-white/[0.06]",
                state.lyricsPrefs.autoScroll
                  ? "text-[rgb(var(--grace-accent-rgb))]"
                  : "text-white/60",
              )}
            >
              {state.lyricsPrefs.autoScroll ? (
                <Lock className="h-4.5 w-4.5" />
              ) : (
                <LockOpen className="h-4.5 w-4.5" />
              )}
            </Button>

            <div className="flex items-center gap-1 rounded-full border border-white/15 bg-white/[0.06] p-1">
              <button
                type="button"
                aria-label="Delay lyrics by 100 ms"
                onClick={() => onAdjustOffset(-100)}
                className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-white/85 hover:bg-white/[0.1]"
              >
                <Minus className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="Reset lyrics timing offset"
                onClick={() => onAdjustOffset(0)}
                className="min-w-[68px] cursor-pointer px-2 text-center text-xs font-medium tabular-nums text-white/90"
              >
                {state.lyricsOffsetMs > 0 ? `+${state.lyricsOffsetMs}` : state.lyricsOffsetMs} ms
              </button>
              <button
                type="button"
                aria-label="Advance lyrics by 100 ms"
                onClick={() => onAdjustOffset(100)}
                className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-white/85 hover:bg-white/[0.1]"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>

            <Button
              variant="secondary"
              size="icon-lg"
              aria-label="Lyrics display settings"
              aria-pressed={settingsOpen}
              onClick={() => setSettingsOpen((prev) => !prev)}
              className={cn(
                "border-white/15 bg-white/[0.06]",
                settingsOpen ? "text-[rgb(var(--grace-accent-rgb))]" : "text-white/85",
              )}
            >
              <Settings2 className="h-4.5 w-4.5" />
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
