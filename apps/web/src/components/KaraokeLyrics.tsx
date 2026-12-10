import type { ActiveLyricPosition } from "@grace/client-runtime";
import type { LyricsDocument } from "@grace/contracts";
import { useEffect, useRef } from "react";

import type { LyricsDisplayPrefs } from "../audio/GracePlayerStore.ts";
import { cn } from "../lib/cn.ts";

export interface KaraokeLyricsProps {
  readonly trackId: string | null;
  readonly lyrics: LyricsDocument | null;
  readonly activeLyric: ActiveLyricPosition;
  readonly prefs: LyricsDisplayPrefs;
  readonly onSeekToMs: (positionMs: number) => void;
  readonly compact?: boolean;
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

const needsWordSpace = (current: string, next: string | undefined): boolean => {
  if (next === undefined) return false;
  if (CJK_CHAR_RE.test(current) && CJK_CHAR_RE.test(next)) return false;
  return true;
};

export function KaraokeLyrics({
  trackId,
  lyrics,
  activeLyric,
  prefs,
  onSeekToMs,
  compact = false,
}: KaraokeLyricsProps) {
  const activeLineRef = useRef<HTMLButtonElement | null>(null);
  const activeLineIndex = activeLyric.lineIndex;
  const activeWordIndex = activeLyric.wordIndex;
  const wordPct = Math.max(0, Math.min(100, Math.round(activeLyric.wordProgress * 100)));

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- imperatively centers the active karaoke lyric DOM node when the active line changes
  useEffect(() => {
    if (!prefs.autoScroll) return;
    const node = activeLineRef.current;
    if (node === null) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    node.scrollIntoView({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "center",
    });
  }, [activeLineIndex, trackId, prefs.autoScroll]);

  const lines = (lyrics?.lines ?? []).filter(
    (line) => prefs.showBackgroundVoices || line.voice !== "background",
  );

  if (lines.length === 0) {
    return (
      <div className="flex h-full min-h-[160px] flex-col items-center justify-center px-6 text-center">
        <p className="m-0 text-sm text-white/55">No synced lyrics found for this track.</p>
      </div>
    );
  }

  const baseActiveFontPx = compact
    ? Math.max(20, Math.min(30, prefs.fontSizePx - 2))
    : Math.max(22, Math.min(38, prefs.fontSizePx));
  const baseInactiveFontPx = Math.round(baseActiveFontPx * 0.82);

  const hasDuet = lines.some((line) => line.voice === "duet");

  return (
    <div
      className="grace-scroll-fade min-h-0 flex-1 overflow-y-auto pt-3 pb-24 pr-1"
      aria-label="Lyrics"
    >
      <div className={cn("flex flex-col", compact ? "gap-4" : "gap-5")}>
        {lines.map((line, lineIdx) => {
          const isActive = lineIdx === activeLineIndex;
          const isPast = activeLineIndex >= 0 && lineIdx < activeLineIndex;
          const isDuet = line.voice === "duet";
          const isBackground = line.voice === "background";
          const prevNonBgVoice = (() => {
            for (let i = lineIdx - 1; i >= 0; i -= 1) {
              const prev = lines[i];
              if (prev !== undefined && prev.voice !== "background") return prev.voice;
            }
            return null;
          })();
          const showVoiceTag = hasDuet && !isBackground && prevNonBgVoice !== line.voice;

          return (
            <button
              key={`${line.startMs}-${lineIdx}`}
              ref={isActive ? activeLineRef : undefined}
              type="button"
              data-active={isActive ? "true" : "false"}
              data-past={isPast ? "true" : "false"}
              data-voice={line.voice}
              onClick={() => onSeekToMs(line.startMs)}
              className={cn(
                "group relative flex min-h-[44px] w-full cursor-pointer flex-col justify-center rounded-xl px-2 py-1.5 transition-colors duration-150 hover:bg-white/[0.05]",
                prefs.centerText ? "items-center text-center" : "items-start text-left",
              )}
            >
              {/* Explicit singer labels on voice transitions for duet tracks */}
              {showVoiceTag ? (
                <span
                  className={cn(
                    "mb-0.5 inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.14em]",
                    isDuet
                      ? isActive
                        ? "text-amber-300"
                        : "text-amber-300/75"
                      : isActive
                        ? "text-[rgb(var(--grace-accent-rgb))]"
                        : "text-[rgb(var(--grace-accent-rgb))]/75",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      isDuet ? "bg-amber-300" : "bg-[rgb(var(--grace-accent-rgb))]",
                    )}
                  />
                  {isDuet ? "Vocal 2" : "Vocal 1"}
                </span>
              ) : null}

              <p
                style={
                  isBackground
                    ? undefined
                    : { fontSize: `${isActive ? baseActiveFontPx : baseInactiveFontPx}px` }
                }
                className={cn(
                  "m-0 tracking-[-0.015em] transition-colors",
                  isBackground
                    ? "text-[14px] font-normal italic leading-[1.45] text-white/60"
                    : isActive
                      ? "font-bold leading-[1.26]"
                      : "font-semibold leading-[1.35]",
                  !isBackground &&
                    !isActive &&
                    (isDuet
                      ? "text-amber-100/66 group-hover:text-amber-100/92"
                      : isPast
                        ? "text-white/50 group-hover:text-white/85"
                        : "text-white/68 group-hover:text-white/92"),
                )}
              >
                {line.words.length > 0
                  ? line.words.map((word, wordIdx) => {
                      const nextWord = line.words[wordIdx + 1]?.text;
                      const addSpace = needsWordSpace(word.text, nextWord);
                      const wordState = isActive
                        ? wordIdx < activeWordIndex
                          ? "sung"
                          : wordIdx === activeWordIndex
                            ? "singing"
                            : "upcoming"
                        : isPast
                          ? "sung"
                          : "upcoming";
                      if (!isBackground && wordState === "singing") {
                        return (
                          <span
                            key={`${word.startMs}-${wordIdx}`}
                            data-word-state="singing"
                            className={cn(
                              "relative inline-block align-baseline",
                              !addSpace && nextWord !== undefined ? "mr-[0.03em]" : "",
                            )}
                          >
                            <span className={isDuet ? "text-amber-100/52" : "text-white/48"}>
                              {word.text}
                            </span>
                            <span
                              aria-hidden="true"
                              className={cn(
                                "pointer-events-none absolute inset-y-0 left-0 overflow-hidden whitespace-nowrap",
                                isDuet ? "text-amber-200" : "text-white",
                              )}
                              style={{ width: `${wordPct}%` }}
                            >
                              {word.text}
                            </span>
                            {addSpace ? " " : ""}
                          </span>
                        );
                      }
                      return (
                        <span
                          key={`${word.startMs}-${wordIdx}`}
                          data-word-state={wordState}
                          className={cn(
                            "inline",
                            !addSpace && nextWord !== undefined ? "mr-[0.03em]" : "",
                            isBackground
                              ? isActive
                                ? "text-white/85"
                                : "text-white/58"
                              : wordState === "sung"
                                ? isActive
                                  ? isDuet
                                    ? "text-amber-200"
                                    : "text-white"
                                  : isDuet
                                    ? "text-amber-100/54"
                                    : "text-white/50"
                                : isActive
                                  ? "text-white/55"
                                  : isDuet
                                    ? "text-amber-100/66 group-hover:text-amber-100/92"
                                    : "text-white/68 group-hover:text-white/92",
                          )}
                        >
                          {word.text}
                          {addSpace ? " " : ""}
                        </span>
                      );
                    })
                  : line.text}
              </p>

              {prefs.showRomanization && line.romanization !== undefined ? (
                <p
                  className={cn(
                    "m-0 mt-1 text-[13.5px] font-medium leading-snug tracking-[0.01em]",
                    isActive ? "text-white/88" : "text-white/58 group-hover:text-white/82",
                  )}
                >
                  {line.romanization}
                </p>
              ) : null}

              {prefs.showTranslation && line.translation !== undefined ? (
                <p
                  className={cn(
                    "m-0 mt-0.5 text-[12.5px] italic leading-relaxed",
                    isActive ? "text-white/76" : "text-white/50 group-hover:text-white/72",
                  )}
                >
                  {line.translation}
                </p>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
