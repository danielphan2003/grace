import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { gracePlayerStore as player, type GracePlayerState } from "../audio/GracePlayerStore.ts";

const cjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

export function KaraokeLyrics({ state }: { state: GracePlayerState }) {
  const {
    activeLyric: { lineIndex, wordIndex },
  } = useSyncExternalStore(player.lyricsClock, player.getClockSnapshot);
  const [follow, setFollow] = useState(true);
  const ref = useRef<HTMLButtonElement>(null);
  const { lyricsPrefs: prefs, lyrics } = state;
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- center the active line in the lyrics scroll container
  useEffect(() => {
    if (follow)
      ref.current?.scrollIntoView({
        block: "center",
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
  }, [lineIndex, follow, lyrics]);
  if (!lyrics?.lines.length)
    return (
      <p className="empty">
        {state.currentTrack ? "No lyrics for this song." : "Play a song to see its lyrics."}
      </p>
    );
  return (
    <>
      <div className="choices">
        <button
          aria-pressed={prefs.showRomanization}
          onClick={() => player.updateLyricsPrefs({ showRomanization: !prefs.showRomanization })}
        >
          Romanization
        </button>
        <button
          aria-pressed={prefs.showTranslation}
          onClick={() => player.updateLyricsPrefs({ showTranslation: !prefs.showTranslation })}
        >
          Translation
        </button>
        {!follow && (
          <button className="iris" onClick={() => setFollow(true)}>
            Resume sync
          </button>
        )}
      </div>
      <div
        className="verses"
        onWheel={() => setFollow(false)}
        onTouchMove={() => setFollow(false)}
        onKeyDown={(e) => {
          if (["PageDown", "PageUp", "ArrowDown", "ArrowUp", "End", "Home"].includes(e.key))
            setFollow(false);
        }}
      >
        {lyrics.lines.map((line, i) => {
          if (!prefs.showBackgroundVoices && line.voice === "background") return null;
          const active = i === lineIndex;
          return (
            <button
              key={i}
              ref={active ? ref : undefined}
              data-voice={line.voice}
              aria-current={active}
              style={{
                fontSize: (prefs.fontSizePx + (active ? 4 : -3)) / 16 + "rem",
                textAlign: prefs.centerText ? "center" : line.voice === "duet" ? "right" : "left",
              }}
              onClick={() => {
                player.seekTo(Math.max(0, line.startMs - state.lyricsOffsetMs));
                setFollow(true);
              }}
            >
              {line.words.length ? (
                line.words.map((word, j) => {
                  const next = line.words[j + 1]?.text;
                  return (
                    <span key={j} className={active && j <= wordIndex ? "iris" : ""}>
                      {word.text}
                      {next && !(cjk.test(word.text) && cjk.test(next)) ? " " : ""}
                    </span>
                  );
                })
              ) : (
                <span className={active ? "iris" : ""}>{line.text}</span>
              )}
              {prefs.showRomanization && line.romanization && <small>{line.romanization}</small>}
              {prefs.showTranslation && line.translation && (
                <small>
                  <i>{line.translation}</i>
                </small>
              )}
            </button>
          );
        })}
      </div>
    </>
  );
}
