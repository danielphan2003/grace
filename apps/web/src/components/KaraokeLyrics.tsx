import type { ActiveLyricPosition } from "@grace/client-runtime";
import type { LyricsDocument, LyricVoice } from "@grace/contracts";
import { type CSSProperties, useEffect, useRef } from "react";

import { cn } from "../lib/cn.ts";

export interface KaraokeLyricsProps {
  readonly trackId: string | null;
  readonly lyrics: LyricsDocument | null;
  readonly activeLyric: ActiveLyricPosition;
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
  onSeekToMs,
  compact = false,
}: KaraokeLyricsProps) {
  const activeLineRef = useRef<HTMLButtonElement | null>(null);
  const activeLineIndex = activeLyric.lineIndex;
  const activeWordIndex = activeLyric.wordIndex;
  const wordPct = Math.max(0, Math.min(100, Math.round(activeLyric.wordProgress * 100)));

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- imperatively centers the active karaoke lyric DOM node when the active line changes
  useEffect(() => {
    const node = activeLineRef.current;
    if (node === null) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    node.scrollIntoView({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "center",
    });
  }, [activeLineIndex, trackId]);

  let lastPrimaryVoice: LyricVoice = "lead";
  const resolvedLines = (lyrics?.lines ?? []).map((line) => {
    const anchorVoice: LyricVoice = line.voice === "background" ? lastPrimaryVoice : line.voice;
    if (line.voice !== "background") {
      lastPrimaryVoice = line.voice;
    }
    return { line, anchorVoice };
  });

  if (resolvedLines.length === 0) {
    return (
      <div className="flex h-full min-h-[200px] flex-col items-center justify-center px-6 text-center">
        <p className="m-0 text-sm text-white/55">No synced lyrics found for this track.</p>
      </div>
    );
  }

  return (
    <div
      className="grace-scroll-fade min-h-0 flex-1 overflow-y-auto pt-4 pb-24 pr-2"
      aria-label="Lyrics"
    >
      <div className="flex flex-col gap-6">
        {resolvedLines.map(({ line, anchorVoice }, lineIdx) => {
          const isActive = lineIdx === activeLineIndex;
          const isPast = activeLineIndex >= 0 && lineIdx < activeLineIndex;
          const isDuet = anchorVoice === "duet";
          const isBackground = line.voice === "background";
          const prevAnchor = lineIdx > 0 ? resolvedLines[lineIdx - 1]?.anchorVoice : undefined;
          const showDuetCue = line.voice === "duet" && prevAnchor !== "duet";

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
                isDuet
                  ? "ml-auto max-w-[85%] items-end text-right"
                  : "mr-auto max-w-[94%] items-start text-left",
                isBackground && !isDuet ? "pl-5" : "",
                isBackground && isDuet ? "pr-5" : "",
              )}
            >
              {showDuetCue ? (
                <span className="mb-1 inline-flex items-center gap-1.5 text-3xs font-semibold uppercase tracking-[0.14em] text-[rgb(var(--grace-accent-rgb))]">
                  <span
                    className="h-1.5 w-1.5 rounded-full bg-[rgb(var(--grace-accent-rgb))]"
                    aria-hidden="true"
                  />
                  Duet
                </span>
              ) : null}

              <p
                className={cn(
                  "m-0 tracking-[-0.015em] transition-colors",
                  isBackground
                    ? "text-[0.95rem] font-normal italic leading-[1.45] text-white/48"
                    : isActive
                      ? compact
                        ? "text-[1.6rem] font-bold leading-[1.3]"
                        : "text-[2rem] font-bold leading-[1.25] lg:text-[2.25rem]"
                      : compact
                        ? "text-[1.22rem] font-semibold leading-[1.36]"
                        : "text-[1.42rem] font-semibold leading-[1.34]",
                  !isBackground &&
                    !isActive &&
                    (isPast
                      ? "text-white/42 group-hover:text-white/80"
                      : "text-white/55 group-hover:text-white/88"),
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
                      const wordStyle =
                        wordState === "singing"
                          ? ({ "--word-pct": `${wordPct}%` } as CSSProperties)
                          : undefined;
                      return (
                        <span
                          key={`${word.startMs}-${wordIdx}`}
                          data-word-state={wordState}
                          style={wordStyle}
                          className={cn(
                            "inline transition-colors duration-100",
                            !addSpace && nextWord !== undefined ? "mr-[0.03em]" : "",
                            isBackground
                              ? isActive
                                ? "text-white/75"
                                : "text-white/45"
                              : wordState === "singing"
                                ? "grace-word-sweep"
                                : wordState === "sung"
                                  ? isActive
                                    ? "grace-sung-glow"
                                    : "text-white/45"
                                  : isActive
                                    ? "text-white/55"
                                    : "text-white/58 group-hover:text-white/88",
                          )}
                        >
                          {word.text}
                          {addSpace ? " " : ""}
                        </span>
                      );
                    })
                  : line.text}
              </p>

              {line.romanization !== undefined ? (
                <p
                  className={cn(
                    "m-0 mt-1.5 text-[14px] leading-snug sm:text-[15px]",
                    isActive ? "text-white/88" : "text-white/56 group-hover:text-white/75",
                  )}
                >
                  {line.romanization}
                </p>
              ) : null}

              {line.translation !== undefined ? (
                <p
                  className={cn(
                    "m-0 mt-0.5 text-[13px] leading-relaxed sm:text-[13.5px]",
                    isActive ? "text-white/72" : "text-white/46 group-hover:text-white/65",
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
