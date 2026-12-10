import type { ActiveLyricPosition } from "@grace/client-runtime";
import type { LyricsDocument, LyricVoice, Track } from "@grace/contracts";
import { CheckCircle2, Disc3, Maximize2, Minimize2 } from "lucide-react";
import { type CSSProperties, useEffect, useRef, useState } from "react";

import { cn } from "../lib/cn.ts";
import { DEFAULT_STAGE_TINT, extractCoverStageTint } from "../lib/coverTint.ts";
import { formatSampleRate } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";
import { Button } from "./ui/Button.tsx";

export interface KaraokeStageProps {
  readonly track: Track | null;
  readonly lyrics: LyricsDocument | null;
  readonly activeLyric: ActiveLyricPosition;
  readonly isCached: boolean;
  readonly stageTint?: string;
  readonly onCoverTintExtracted?: (coverHash: string, tint: string) => void;
  readonly isFocused?: boolean;
  readonly onToggleFocus?: () => void;
  readonly onSeekToMs: (positionMs: number) => void;
  readonly compact?: boolean;
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

const needsWordSpace = (current: string, next: string | undefined): boolean => {
  if (next === undefined) return false;
  if (CJK_CHAR_RE.test(current) && CJK_CHAR_RE.test(next)) return false;
  return true;
};

export function KaraokeStage({
  track,
  lyrics,
  activeLyric,
  isCached,
  stageTint: stageTintProp,
  onCoverTintExtracted,
  isFocused = false,
  onToggleFocus,
  onSeekToMs,
  compact = false,
}: KaraokeStageProps) {
  const activeLineRef = useRef<HTMLButtonElement | null>(null);
  const [tintByCover, setTintByCover] = useState<{
    readonly hash: string;
    readonly tint: string;
  } | null>(null);

  const stageTint =
    stageTintProp ??
    (track?.coverHash !== undefined && tintByCover?.hash === track.coverHash
      ? tintByCover.tint
      : DEFAULT_STAGE_TINT);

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
  }, [activeLineIndex, track?.id]);

  const stageStyle = {
    "--grace-stage-tint": stageTint,
  } as CSSProperties;

  if (track === null) {
    return (
      <div
        style={stageStyle}
        className="grace-stage-backdrop relative flex h-full flex-col items-center justify-center overflow-hidden px-8 text-center"
      >
        <div className="mb-5 flex h-16 w-16 items-center justify-center rounded-2xl border border-white/[0.1] bg-surface/80 text-amber-accent shadow-[0_16px_40px_rgba(0,0,0,0.5)]">
          <Disc3 className="h-7 w-7" />
        </div>
        <h2 className="font-serif text-2xl font-medium tracking-[-0.02em] text-ink">
          Listening Stage
        </h2>
        <p className="mt-2 max-w-xs text-sm leading-relaxed text-ink-secondary">
          Choose a track from your library to open word-synced lyrics, romanization, and lossless
          playback.
        </p>
      </div>
    );
  }

  const sampleRateLabel = formatSampleRate(track.sampleRateHz);
  const specLabel =
    sampleRateLabel !== null
      ? `${track.codec.toUpperCase()} ${sampleRateLabel}`
      : track.codec.toUpperCase();

  // Track which speaker owns each background line so echoes stay grouped with their vocalist.
  let lastPrimaryVoice: LyricVoice = "lead";
  const resolvedLines = (lyrics?.lines ?? []).map((line) => {
    const anchorVoice: LyricVoice = line.voice === "background" ? lastPrimaryVoice : line.voice;
    if (line.voice !== "background") {
      lastPrimaryVoice = line.voice;
    }
    return { line, anchorVoice };
  });

  return (
    <div
      style={stageStyle}
      className={cn(
        "grace-stage-backdrop relative flex h-full min-h-0 flex-col overflow-hidden transition-[background] duration-700",
        compact ? "px-5 pt-1 pb-2" : "px-8 pt-6 pb-4 lg:px-11",
      )}
    >
      {/* Ambient blurred cover-art wash behind the listening room */}
      {track.coverHash !== undefined ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -inset-10 z-0 bg-cover bg-center opacity-[0.26] blur-[72px] saturate-150 transition-opacity duration-700"
          style={{
            backgroundImage: `url(/api/covers/${track.coverHash})`,
            maskImage:
              "linear-gradient(180deg, rgba(0,0,0,0.9) 0%, rgba(0,0,0,0.35) 68%, transparent 100%)",
          }}
        />
      ) : null}

      {/* Track Header */}
      <div
        className={cn(
          "relative z-10 grid shrink-0 items-center",
          compact
            ? "grid-cols-[56px_minmax(0,1fr)] gap-3.5 pb-3.5 border-b border-white/[0.08]"
            : "grid-cols-[112px_minmax(0,1fr)] gap-5 pb-5 border-b border-white/[0.08]",
        )}
      >
        <div
          className={cn(
            "relative shrink-0 overflow-hidden bg-elevated ring-1 ring-white/[0.16]",
            "shadow-[0_1px_0_rgba(255,244,230,0.18)_inset,0_20px_48px_rgba(0,0,0,0.62)]",
            compact ? "h-14 w-14 rounded-xl" : "h-[112px] w-[112px] rounded-2xl",
          )}
        >
          <CoverArt
            coverHash={track.coverHash}
            seedText={track.album || track.title}
            alt={`${track.album} cover`}
            loading="eager"
            className={compact ? "text-xl" : "text-4xl"}
            onImageLoad={(img) => {
              if (track.coverHash === undefined) return;
              const extracted = extractCoverStageTint(img);
              setTintByCover({ hash: track.coverHash, tint: extracted });
              onCoverTintExtracted?.(track.coverHash, extracted);
            }}
          />
        </div>

        <div className="min-w-0">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2
                className={cn(
                  "m-0 truncate font-serif font-medium tracking-[-0.02em] text-ink",
                  compact
                    ? "text-[1.2rem] leading-tight"
                    : "text-[1.7rem] lg:text-[1.9rem] leading-[1.14]",
                )}
              >
                {track.title}
              </h2>
              <p
                className={cn(
                  "m-0 mt-1 truncate font-medium text-[#d8cfc1]",
                  compact ? "text-xs" : "text-sm",
                )}
              >
                {track.artist}
                {compact ? <span className="text-ink-muted"> · {track.album}</span> : null}
              </p>
              {!compact ? (
                <p className="m-0 mt-0.5 truncate text-xs text-ink-muted">{track.album}</p>
              ) : null}
            </div>

            {onToggleFocus !== undefined ? (
              <Button
                variant="icon"
                size="icon-sm"
                aria-label={isFocused ? "Exit focus stage" : "Expand listening stage"}
                title={isFocused ? "Exit focus stage" : "Focus stage"}
                onClick={onToggleFocus}
                className="shrink-0"
              >
                {isFocused ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              </Button>
            ) : null}
          </div>

          <p className="m-0 mt-2 flex items-center gap-2 text-2xs font-medium tracking-[0.03em] text-ink-muted">
            <span className="tabular-nums text-ink-secondary">{specLabel}</span>
            {isCached ? (
              <>
                <span aria-hidden="true" className="opacity-50">
                  ·
                </span>
                <span className="inline-flex items-center gap-1 text-live/90">
                  <CheckCircle2 className="h-3 w-3" />
                  Cached offline
                </span>
              </>
            ) : null}
          </p>
        </div>
      </div>

      {/* Interactive Karaoke Viewport */}
      <div
        className="grace-scroll-fade relative z-10 min-h-0 flex-1 overflow-y-auto pt-6 pb-14 pr-1"
        aria-label="Lyrics"
      >
        {resolvedLines.length === 0 ? (
          <div className="flex h-full min-h-[180px] flex-col items-center justify-center text-center">
            <p className="text-sm text-ink-muted">No synced lyrics found for this track.</p>
          </div>
        ) : (
          <div className="mx-auto flex max-w-2xl flex-col gap-6">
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
                    "group relative flex min-h-[44px] w-full cursor-pointer flex-col justify-center rounded-xl px-2 py-1.5 transition-[background-color,transform] duration-200 hover:bg-white/[0.03]",
                    isDuet
                      ? "ml-auto max-w-[82%] items-end text-right"
                      : "mr-auto max-w-[92%] items-start text-left",
                    isBackground && !isDuet ? "pl-5" : "",
                    isBackground && isDuet ? "pr-5" : "",
                  )}
                >
                  {showDuetCue ? (
                    <span className="mb-1 inline-flex items-center gap-1.5 text-3xs font-semibold uppercase tracking-[0.14em] text-duet/90">
                      <span className="h-1.5 w-1.5 rounded-full bg-duet" aria-hidden="true" />
                      Duet
                    </span>
                  ) : null}

                  <p
                    className={cn(
                      "m-0 tracking-[0.005em] transition-colors",
                      isBackground
                        ? "text-[0.95rem] font-normal italic leading-[1.45] text-[#9c9285]"
                        : isActive
                          ? compact
                            ? "text-[1.6rem] font-semibold leading-[1.32]"
                            : "text-[1.88rem] font-semibold leading-[1.28] lg:text-[2.1rem]"
                          : compact
                            ? "text-[1.24rem] font-medium leading-[1.38]"
                            : "text-[1.38rem] font-medium leading-[1.36]",
                      !isBackground &&
                        !isActive &&
                        (isPast ? "text-[#aba295]" : "text-[#c4bbb0] group-hover:text-ink"),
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
                                !addSpace && nextWord !== undefined ? "mr-[0.04em]" : "",
                                isBackground
                                  ? isActive
                                    ? "text-[#bfb5a8]"
                                    : "text-[#9c9285]"
                                  : wordState === "singing"
                                    ? isDuet
                                      ? "grace-word-sweep-duet"
                                      : "grace-word-sweep"
                                    : wordState === "sung"
                                      ? isActive
                                        ? isDuet
                                          ? "text-duet grace-duet-glow"
                                          : "text-amber-accent grace-sung-glow"
                                        : "text-[#b2a99c]"
                                      : isActive
                                        ? "text-[#f8f2e8]"
                                        : "text-[#c8bfb3] group-hover:text-[#f3ede2]",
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
                        "m-0 mt-1.5 text-[14px] leading-snug tracking-[0.012em] sm:text-[15px]",
                        isActive ? "text-[#e0d7c9]" : "text-[#b0a699]",
                      )}
                    >
                      {line.romanization}
                    </p>
                  ) : null}

                  {line.translation !== undefined ? (
                    <p
                      className={cn(
                        "m-0 mt-0.5 text-[13px] leading-relaxed sm:text-[13.5px]",
                        isActive ? "text-[#c4baab]" : "text-[#9a9083]",
                      )}
                    >
                      {line.translation}
                    </p>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
