import type { LyricLine } from "@grace/contracts";
import { Languages } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { gracePlayerStore as player, type GracePlayerState } from "../audio/GracePlayerStore.ts";

const cjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;
function Line({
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
            const next = line.words[j + 1]?.text;
            return (
              <span key={j} className={active ? "word" : undefined} data-word-start={word.startMs}>
                {word.text}
                {next && !(cjk.test(word.text) && cjk.test(next)) ? " " : ""}
              </span>
            );
          })
        : line.text}
      {prefs.showRomanization && line.romanization && <small>{line.romanization}</small>}
      {prefs.showTranslation && line.translation && <small>{line.translation}</small>}
    </>
  );
}
export function KaraokeLyrics({ state }: { state: GracePlayerState }) {
  const {
    activeLyric: { lineIndex, wordIndex, wordProgress },
  } = useSyncExternalStore(player.lyricsClock, player.getClockSnapshot);
  const { lyricsPrefs: prefs, lyrics, lyricsStatus, currentTrack: track, audio } = state;
  const [follow, setFollow] = useState(prefs.autoScroll);
  const ref = useRef<HTMLButtonElement>(null);
  const timed = !!lyrics && lyrics.format !== "plain";
  const words = lyrics?.lines[lineIndex]?.words;
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- request the current track's lyrics from the audio store on demand
  useEffect(() => {
    if (track) player.ensureLyricsLoaded();
  }, [track]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- align the active cue with the browser's lyrics viewport until the listener scrolls
  useEffect(() => {
    if (timed && follow)
      ref.current?.scrollIntoView({
        block: "center",
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
  }, [timed, lineIndex, follow, lyrics, prefs.showRomanization, prefs.showTranslation]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- interpolate between audio clock word cues with the Web Animations API, including after pauses and seeks
  useEffect(() => {
    const nodes = ref.current?.querySelectorAll<HTMLElement>(".word");
    if (!nodes || !words) return;
    nodes.forEach((node, i) => {
      node.style.backgroundSize =
        (i < wordIndex ? 100 : i === wordIndex ? wordProgress * 100 : 0) + "% 100%";
    });
    const word = words[wordIndex],
      node = nodes[wordIndex];
    if (!word || !node || !audio.isPlaying) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      node.style.backgroundSize = "100% 100%";
      return;
    }
    const remaining = ((word.endMs - word.startMs) * (1 - wordProgress)) / audio.playbackRate;
    const animation = node.animate(
      [{ backgroundSize: node.style.backgroundSize }, { backgroundSize: "100% 100%" }],
      { duration: Math.max(0, remaining), fill: "forwards" },
    );
    return () => animation.cancel();
  }, [words, wordIndex, wordProgress, audio.isPlaying, audio.playbackRate]);
  return (
    <>
      <div className="page-head">
        <h2>Lyrics</h2>
        <div className="choices">
          {timed && !follow && <button onClick={() => setFollow(true)}>Sync</button>}
          {lyrics?.lines.some((l) => l.translation) && (
            <button
              aria-pressed={prefs.showTranslation}
              onClick={() => player.updateLyricsPrefs({ showTranslation: !prefs.showTranslation })}
            >
              <Languages />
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
              Romanize
            </button>
          )}
        </div>
      </div>
      {!track ? (
        <p className="empty">Play a song to see its lyrics.</p>
      ) : !lyrics?.lines.length ? (
        <div className="empty" role="status">
          {lyricsStatus === "loading" ? (
            "Loading lyrics…"
          ) : lyricsStatus === "error" ? (
            <>
              Lyrics unavailable
              <button className="button" onClick={() => player.retryLyrics()}>
                Retry
              </button>
            </>
          ) : (
            "No lyrics for this song."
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
        </div>
      )}
    </>
  );
}
