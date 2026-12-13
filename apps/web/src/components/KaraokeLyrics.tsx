import type { LyricLine } from "@grace/contracts";
import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { gracePlayerStore as player, type GracePlayerState } from "../audio/GracePlayerStore.ts";

const cjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

interface LyricLineRowProps {
  readonly line: LyricLine;
  readonly isTimed: boolean;
  readonly isActive: boolean;
  readonly activeWordIndex: number;
  readonly fontSizePx: number;
  readonly centerText: boolean;
  readonly showRomanization: boolean;
  readonly showTranslation: boolean;
  readonly lyricsOffsetMs: number;
  readonly activeRef: React.RefObject<HTMLButtonElement | null> | undefined;
  readonly onFollow: (follow: boolean) => void;
}

const LyricLineRow = memo(function LyricLineRow({
  line,
  isTimed,
  isActive,
  activeWordIndex,
  fontSizePx,
  centerText,
  showRomanization,
  showTranslation,
  lyricsOffsetMs,
  activeRef,
  onFollow,
}: LyricLineRowProps) {
  if (!isTimed) {
    return (
      <p
        data-voice={line.voice}
        style={{
          fontSize: fontSizePx / 16 + "rem",
          textAlign: centerText ? "center" : line.voice === "duet" ? "right" : "left",
          color: "var(--ink)",
          lineHeight: 1.5,
          fontWeight: 500,
          marginBottom: "24px",
          overflowWrap: "anywhere",
        }}
      >
        {line.words.length ? (
          line.words.map((word, j) => {
            const next = line.words[j + 1]?.text;
            return (
              <span key={j}>
                {word.text}
                {next && !(cjk.test(word.text) && cjk.test(next)) ? " " : ""}
              </span>
            );
          })
        ) : (
          <span>{line.text}</span>
        )}
        {showRomanization && line.romanization && <small>{line.romanization}</small>}
        {showTranslation && line.translation && (
          <small>
            <i>{line.translation}</i>
          </small>
        )}
      </p>
    );
  }
  return (
    <button
      ref={activeRef}
      data-voice={line.voice}
      aria-current={isActive ? "true" : undefined}
      style={{
        fontSize: (fontSizePx + (isActive ? 4 : -3)) / 16 + "rem",
        textAlign: centerText ? "center" : line.voice === "duet" ? "right" : "left",
      }}
      onClick={() => {
        player.seekTo(Math.max(0, line.startMs - lyricsOffsetMs));
        onFollow(true);
      }}
    >
      {line.words.length ? (
        line.words.map((word, j) => {
          const next = line.words[j + 1]?.text;
          return (
            <span key={j} className={isActive && j <= activeWordIndex ? "sung iris" : ""}>
              {word.text}
              {next && !(cjk.test(word.text) && cjk.test(next)) ? " " : ""}
            </span>
          );
        })
      ) : (
        <span className={isActive ? "sung iris" : ""}>{line.text}</span>
      )}
      {showRomanization && line.romanization && <small>{line.romanization}</small>}
      {showTranslation && line.translation && (
        <small>
          <i>{line.translation}</i>
        </small>
      )}
    </button>
  );
});

export function KaraokeLyrics({ state }: { state: GracePlayerState }) {
  const {
    activeLyric: { lineIndex, wordIndex },
  } = useSyncExternalStore(player.lyricsClock, player.getClockSnapshot);
  const [follow, setFollow] = useState(true);
  const ref = useRef<HTMLButtonElement>(null);
  const { lyricsPrefs: prefs, lyrics, lyricsStatus } = state;
  const isTimed = lyrics !== null && lyrics.format !== "plain";
  const currentTrackId = state.currentTrack?.id;
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- load lyrics on demand when Lyrics opens or the current track changes
  useEffect(() => {
    if (currentTrackId !== undefined) {
      player.ensureLyricsLoaded();
    }
  }, [currentTrackId]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- center the active line in the lyrics scroll container
  useEffect(() => {
    if (isTimed && follow)
      ref.current?.scrollIntoView({
        block: "center",
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
  }, [isTimed, lineIndex, follow, lyrics]);
  if (!state.currentTrack) {
    return <p className="empty">Play a song to see its lyrics.</p>;
  }
  if (lyricsStatus === "loading" && !lyrics?.lines.length) {
    return (
      <p className="empty" aria-live="polite">
        Loading lyrics...
      </p>
    );
  }
  if (lyricsStatus === "error" && !lyrics?.lines.length) {
    return (
      <div className="empty">
        <p>Lyrics unavailable</p>
        <button className="iris" onClick={() => player.retryLyrics()}>
          Retry
        </button>
      </div>
    );
  }
  if (lyricsStatus === "absent" || !lyrics?.lines.length) {
    return <p className="empty">No lyrics for this song.</p>;
  }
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
        <button
          aria-pressed={prefs.showBackgroundVoices}
          onClick={() =>
            player.updateLyricsPrefs({ showBackgroundVoices: !prefs.showBackgroundVoices })
          }
        >
          Background
        </button>
        {isTimed && !follow && (
          <button className="iris" onClick={() => setFollow(true)}>
            Resume sync
          </button>
        )}
      </div>
      <div
        className="verses"
        onWheel={isTimed ? () => setFollow(false) : undefined}
        onTouchMove={isTimed ? () => setFollow(false) : undefined}
        onKeyDown={
          isTimed
            ? (e) => {
                if (["PageDown", "PageUp", "ArrowDown", "ArrowUp", "End", "Home"].includes(e.key))
                  setFollow(false);
              }
            : undefined
        }
      >
        {lyrics.lines.map((line, i) => {
          if (!prefs.showBackgroundVoices && line.voice === "background") return null;
          const active = isTimed && i === lineIndex;
          return (
            <LyricLineRow
              key={i}
              line={line}
              isTimed={isTimed}
              isActive={active}
              activeWordIndex={active ? wordIndex : -1}
              fontSizePx={prefs.fontSizePx}
              centerText={prefs.centerText}
              showRomanization={prefs.showRomanization}
              showTranslation={prefs.showTranslation}
              lyricsOffsetMs={state.lyricsOffsetMs}
              activeRef={active ? ref : undefined}
              onFollow={setFollow}
            />
          );
        })}
      </div>
    </>
  );
}
