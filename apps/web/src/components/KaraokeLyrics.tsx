import {
  isLikelyInstrumentalTrack,
  LOCAL_ENVIRONMENT_ID,
  resolveLyricTranslation,
} from "@grace/client-runtime";
import type { LyricLine, LyricWord } from "@grace/contracts";
import { Check, Languages, Music2, RefreshCw, Search } from "lucide-react";
import { Fragment, memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { gracePlayerStore as player, type GracePlayerState } from "../audio/GracePlayerStore.ts";
import { LyricsSearchModal } from "./LyricsSearchModal.tsx";
import type { MenuAnchor } from "./Menu.tsx";

const cjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;
const legacyGap = (previous: LyricWord, next: LyricWord): string =>
  !(cjk.test(previous.text) && cjk.test(next.text)) ? " " : "";
const wordGap = (previous: LyricWord, next: LyricWord): string => {
  if (next.spaceBefore !== undefined) return next.spaceBefore ? " " : "";
  return legacyGap(previous, next);
};
const Line = memo(function Line({
  line,
  prefs,
  active,
}: {
  line: LyricLine;
  prefs: GracePlayerState["lyricsPrefs"];
  active: boolean;
}) {
  return (
    <>
      {line.words.length
        ? line.words.map((word, j) => {
            const previous = line.words[j - 1];
            const gap = previous ? wordGap(previous, word) : "";
            const parts =
              prefs.syllableSync && word.parts && word.parts.length > 1 ? word.parts : null;
            return (
              <Fragment key={j}>
                {gap}
                {parts ? (
                  parts.map((part, partIndex) => (
                    <span
                      key={partIndex}
                      className={active ? "word" : undefined}
                      data-word-start={part.startMs}
                    >
                      {part.text}
                    </span>
                  ))
                ) : (
                  <span className={active ? "word" : undefined} data-word-start={word.startMs}>
                    {word.text}
                  </span>
                )}
              </Fragment>
            );
          })
        : line.text}
      {prefs.showRomanization && line.romanization && <small>{line.romanization}</small>}
      {prefs.showTranslation &&
        (() => {
          const translation = resolveLyricTranslation(line);
          return translation ? <small>{translation}</small> : null;
        })()}
    </>
  );
});
export function KaraokeLyrics({ state }: { state: GracePlayerState }) {
  const lyricClock = useSyncExternalStore(player.lyricsClock, player.getClockSnapshot);
  const {
    activeLyric: { lineIndex, wordIndex, wordProgress },
    positionMs,
  } = lyricClock;
  const { lyricsPrefs: prefs, lyrics: rawLyrics, lyricsStatus, currentTrack: track, audio } = state;
  const lyrics = track && rawLyrics?.trackId === track.id ? rawLyrics : null;
  const [follow, setFollow] = useState(prefs.autoScroll);
  const [searchAnchor, setSearchAnchor] = useState<MenuAnchor | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  const instrumental = track ? isLikelyInstrumentalTrack(track) : false;
  const canRefetchLyrics =
    Boolean(track) &&
    state.remoteStatus === "connected" &&
    player.getTrackEnvironmentId(track!.id) !== LOCAL_ENVIRONMENT_ID;
  const canSearchLyrics = canRefetchLyrics && !instrumental;
  const timed = !!lyrics && lyrics.format !== "plain";
  const words = lyrics?.lines[lineIndex]?.words;
  const hasSyllableParts = !!lyrics?.lines.some((line) =>
    line.words.some((word) => word.parts !== undefined && word.parts.length > 1),
  );
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- align the active cue with the browser's lyrics viewport until the listener scrolls
  useEffect(() => {
    if (timed && follow)
      ref.current?.scrollIntoView({
        block: "center",
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
  }, [
    timed,
    lineIndex,
    follow,
    lyrics,
    prefs.showRomanization,
    prefs.showTranslation,
    prefs.syllableSync,
  ]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- interpolate between audio clock word cues with the Web Animations API, including after pauses and seeks
  useEffect(() => {
    const nodes = ref.current?.querySelectorAll<HTMLElement>(".word");
    if (!nodes || !words) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!prefs.syllableSync) {
      nodes.forEach((node, i) => {
        node.style.backgroundSize =
          (i < wordIndex ? 100 : i === wordIndex ? wordProgress * 100 : 0) + "% 100%";
      });
      const word = words[wordIndex],
        node = nodes[wordIndex];
      if (!word || !node || !audio.isPlaying) return;
      if (reduced) {
        node.style.backgroundSize = "100% 100%";
        return;
      }
      const remaining = ((word.endMs - word.startMs) * (1 - wordProgress)) / audio.playbackRate;
      const animation = node.animate(
        [{ backgroundSize: node.style.backgroundSize }, { backgroundSize: "100% 100%" }],
        { duration: Math.max(0, remaining), fill: "forwards" },
      );
      return () => animation.cancel();
    }
    const units = words.flatMap((word, wordIdx) =>
      word.parts && word.parts.length > 1
        ? word.parts.map((part) => ({ ...part, wordIndex: wordIdx }))
        : [{ startMs: word.startMs, endMs: word.endMs, text: word.text, wordIndex: wordIdx }],
    );
    const effectiveNow = Math.max(0, positionMs + state.lyricsOffsetMs);
    units.forEach((unit, i) => {
      const node = nodes[i];
      if (!node) return;
      let size = 0;
      if (unit.wordIndex < wordIndex) size = 100;
      else if (unit.wordIndex > wordIndex) size = 0;
      else if (effectiveNow >= unit.endMs) size = 100;
      else if (effectiveNow > unit.startMs && unit.endMs > unit.startMs) {
        size = ((effectiveNow - unit.startMs) / (unit.endMs - unit.startMs)) * 100;
      }
      node.style.backgroundSize = size + "% 100%";
    });
    if (!audio.isPlaying || reduced || wordIndex < 0) return;
    const animations: Array<Animation> = [];
    units.forEach((unit, i) => {
      const node = nodes[i];
      if (!node || unit.wordIndex !== wordIndex || effectiveNow >= unit.endMs) return;
      const delay = Math.max(0, (unit.startMs - effectiveNow) / audio.playbackRate);
      const startAt = Math.max(effectiveNow, unit.startMs);
      const duration = Math.max(0, (unit.endMs - startAt) / audio.playbackRate);
      if (duration <= 0) return;
      const initial =
        unit.endMs > unit.startMs && effectiveNow > unit.startMs
          ? ((effectiveNow - unit.startMs) / (unit.endMs - unit.startMs)) * 100
          : 0;
      node.style.backgroundSize = initial + "% 100%";
      animations.push(
        node.animate([{ backgroundSize: initial + "% 100%" }, { backgroundSize: "100% 100%" }], {
          delay,
          duration,
          fill: "forwards",
        }),
      );
    });
    return () => {
      for (const animation of animations) animation.cancel();
    };
  }, [
    words,
    wordIndex,
    wordProgress,
    positionMs,
    audio.isPlaying,
    audio.playbackRate,
    prefs.syllableSync,
    state.lyricsOffsetMs,
  ]);
  return (
    <>
      <div className="page-head">
        <h2>Lyrics</h2>
        <div className="choices">
          {timed && !follow && <button onClick={() => setFollow(true)}>Sync</button>}
          {lyrics?.lines.some((l) => resolveLyricTranslation(l)) && (
            <button
              aria-pressed={prefs.showTranslation}
              onClick={() => player.updateLyricsPrefs({ showTranslation: !prefs.showTranslation })}
            >
              {prefs.showTranslation ? <Check size={14} /> : <Languages />}
              Translation
            </button>
          )}
          {lyrics?.lines.some((l) => l.romanization) && (
            <button
              aria-label="Romanization"
              aria-pressed={prefs.showRomanization}
              onClick={() =>
                player.updateLyricsPrefs({ showRomanization: !prefs.showRomanization })
              }
            >
              {prefs.showRomanization && <Check size={14} />}
              Romanize
            </button>
          )}
          {hasSyllableParts && (
            <button
              aria-label="Word-by-word syllables"
              aria-pressed={prefs.syllableSync}
              onClick={() => player.updateLyricsPrefs({ syllableSync: !prefs.syllableSync })}
            >
              {prefs.syllableSync && <Check size={14} />}
              Syllables
            </button>
          )}
          {canRefetchLyrics && (
            <button aria-haspopup="dialog" onClick={(e) => setSearchAnchor(e.currentTarget)}>
              <RefreshCw size={14} />
              Refetch
            </button>
          )}
        </div>
      </div>
      {!track ? (
        <div className="empty lyrics-empty">
          <Music2 className="lyrics-empty-icon" size={28} aria-hidden="true" />
          <p>Play a song to see its lyrics.</p>
        </div>
      ) : !lyrics?.lines.length ? (
        <div className="empty lyrics-empty" role="status">
          {lyricsStatus === "loading" ? (
            <p>Loading lyrics…</p>
          ) : lyricsStatus === "error" ? (
            <>
              <p>Lyrics unavailable</p>
              <button className="button" onClick={() => player.retryLyrics()}>
                <RefreshCw size={14} />
                Retry
              </button>
            </>
          ) : instrumental ? (
            <>
              <Music2 className="lyrics-empty-icon" size={28} aria-hidden="true" />
              <p>Instrumental track</p>
            </>
          ) : (
            <>
              <Music2 className="lyrics-empty-icon" size={28} aria-hidden="true" />
              <p>No lyrics found</p>
              {canSearchLyrics && (
                <button
                  className="button lyrics-empty-btn"
                  aria-haspopup="dialog"
                  onClick={(e) => setSearchAnchor(e.currentTarget)}
                >
                  <Search size={14} />
                  Search lyrics
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <div
          className="verses scroll"
          aria-label="Lyrics"
          style={{
            fontSize: prefs.fontSizePx / 16 + "rem",
            textAlign: prefs.centerText ? "center" : "left",
          }}
          onWheel={() => setFollow(false)}
          onTouchMove={() => setFollow(false)}
          onKeyDown={(e) => {
            if (
              !e.nativeEvent.isComposing &&
              ["PageDown", "PageUp", "ArrowDown", "ArrowUp", "End", "Home"].includes(e.key)
            )
              setFollow(false);
          }}
        >
          {lyrics.lines.map((line, i) => {
            if (!prefs.showBackgroundVoices && line.voice === "background") return null;
            const active = timed && lineIndex === i;
            const body = <Line line={line} prefs={prefs} active={active} />;
            const style = {
              textAlign:
                !prefs.centerText && line.voice === "duet"
                  ? ("right" as const)
                  : ("inherit" as const),
            };
            return timed ? (
              <button
                key={i}
                ref={active ? ref : undefined}
                aria-current={active || undefined}
                style={style}
                onClick={(e) => {
                  const tapped =
                    e.target instanceof Element
                      ? e.target.closest<HTMLElement>("[data-word-start]")?.dataset.wordStart
                      : undefined;
                  const parsed = tapped !== undefined ? Number(tapped) : Number.NaN;
                  const targetMs = Number.isFinite(parsed) ? parsed : line.startMs;
                  player.seekTo(Math.max(0, targetMs - state.lyricsOffsetMs));
                  setFollow(true);
                }}
              >
                {body}
              </button>
            ) : (
              <p key={i} style={style}>
                {body}
              </p>
            );
          })}
          {lyrics.timingSource === "aligned" && (
            <div className="lyrics-attribution">Word timing aligned by Grace</div>
          )}
        </div>
      )}
      {searchAnchor && track && (
        <LyricsSearchModal
          track={track}
          anchor={searchAnchor}
          currentLyrics={lyrics}
          close={() => setSearchAnchor(null)}
        />
      )}
    </>
  );
}
