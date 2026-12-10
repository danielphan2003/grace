import { useSyncExternalStore } from "react";

import { gracePlayerStore } from "./audio/GracePlayerStore.ts";
import type { ReplayGainMode } from "./audio/WebAudioEngine.ts";

const formatDuration = (ms: number): string => {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
};

const formatMegabytes = (bytes: number): string => {
  if (bytes === 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  return mb < 0.1 ? `${Math.round(bytes / 1024)} KB` : `${mb.toFixed(1)} MB`;
};

const REPLAY_GAIN_CYCLE: ReadonlyArray<ReplayGainMode> = ["track", "album", "off"];

export function App() {
  const state = useSyncExternalStore(gracePlayerStore.subscribe, gracePlayerStore.getSnapshot);
  const currentTrack = state.currentTrack;
  const activeLineIndex = state.activeLyric.lineIndex;
  const activeWordIndex = state.activeLyric.wordIndex;

  const nextReplayGain = (): ReplayGainMode => {
    const idx = REPLAY_GAIN_CYCLE.indexOf(state.audio.replayGainMode);
    return REPLAY_GAIN_CYCLE[(idx + 1) % REPLAY_GAIN_CYCLE.length] ?? "track";
  };

  return (
    <div className="grace-app">
      <header className="grace-topbar">
        <div className="grace-brand">
          <span className="grace-brand-mark" aria-hidden="true" />
          <span className="grace-brand-name">Grace</span>
        </div>

        <label className="grace-search" aria-label="Search library">
          <input
            type="search"
            value={state.query}
            onChange={(event) => void gracePlayerStore.refreshLibrary(event.target.value)}
            placeholder="Search tracks, artists, albums"
          />
        </label>

        <div className="grace-topbar-actions">
          <span className="grace-pill" data-status={state.wsStatus}>
            {state.wsStatus === "live" ? "Live sync" : "Offline cache"}
          </span>
          <span className="grace-pill">
            {state.cachedTrackCount} cached ({formatMegabytes(state.cachedBytes)})
          </span>
          <button
            type="button"
            className="grace-button"
            disabled={state.isScanning}
            onClick={() => void gracePlayerStore.triggerScan()}
          >
            {state.isScanning ? "Scanning..." : "Scan library"}
          </button>
        </div>
      </header>

      <main className="grace-workspace">
        <section className="grace-library" aria-label="Library">
          <div className="grace-library-head">
            <h1 className="grace-heading">Library</h1>
            <span className="grace-count">
              {state.stats !== null
                ? `${state.stats.trackCount} tracks`
                : `${state.tracks.length} tracks`}
            </span>
          </div>

          {state.statusMessage !== null ? (
            <p className="grace-notice" role="status">
              {state.statusMessage}
            </p>
          ) : null}

          {state.tracks.length === 0 ? (
            <div className="grace-empty">
              <p>No tracks indexed yet.</p>
              <button
                type="button"
                className="grace-button grace-button-primary"
                onClick={() => void gracePlayerStore.triggerScan()}
              >
                Scan music folder
              </button>
            </div>
          ) : (
            <ul className="grace-track-list">
              {state.tracks.map((track, idx) => {
                const isSelected = currentTrack?.id === track.id;
                return (
                  <li key={track.id}>
                    <button
                      type="button"
                      className="grace-track-row"
                      data-active={isSelected ? "true" : "false"}
                      onClick={() => void gracePlayerStore.playTrackAt(idx)}
                    >
                      {track.coverHash !== undefined ? (
                        <img
                          className="grace-thumb"
                          src={`/api/covers/${track.coverHash}`}
                          alt=""
                          width={40}
                          height={40}
                        />
                      ) : (
                        <span className="grace-thumb grace-thumb-empty" aria-hidden="true" />
                      )}
                      <span className="grace-track-main">
                        <span className="grace-track-title">{track.title}</span>
                        <span className="grace-track-sub">
                          {track.artist}, {track.album}
                        </span>
                      </span>
                      <span className="grace-track-tech">
                        {track.codec.toUpperCase()}
                        {track.sampleRateHz !== undefined
                          ? ` ${Math.round(track.sampleRateHz / 100) / 10} kHz`
                          : ""}
                      </span>
                      <span className="grace-track-duration">
                        {formatDuration(track.durationMs)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <aside className="grace-stage" aria-label="Now playing and karaoke">
          {currentTrack === null ? (
            <div className="grace-stage-idle">
              <p className="grace-stage-prompt">Choose a track to open the listening stage.</p>
            </div>
          ) : (
            <>
              <div className="grace-sleeve-block">
                {currentTrack.coverHash !== undefined ? (
                  <img
                    className="grace-sleeve"
                    src={`/api/covers/${currentTrack.coverHash}`}
                    alt={`${currentTrack.album} cover`}
                    width={160}
                    height={160}
                  />
                ) : (
                  <div className="grace-sleeve grace-sleeve-placeholder" aria-hidden="true" />
                )}
                <div className="grace-now-meta">
                  <h2 className="grace-now-title">{currentTrack.title}</h2>
                  <p className="grace-now-artist">{currentTrack.artist}</p>
                  <p className="grace-now-album">{currentTrack.album}</p>
                </div>
              </div>

              <div className="grace-karaoke" aria-label="Lyrics">
                {state.lyrics === null || state.lyrics.lines.length === 0 ? (
                  <p className="grace-karaoke-empty">No synced lyrics found for this track.</p>
                ) : (
                  state.lyrics.lines.map((line, lineIdx) => {
                    const isActive = lineIdx === activeLineIndex;
                    const isPast = activeLineIndex >= 0 && lineIdx < activeLineIndex;
                    return (
                      <div
                        key={`${line.startMs}-${lineIdx}`}
                        className="grace-lyric-line"
                        data-active={isActive ? "true" : "false"}
                        data-past={isPast ? "true" : "false"}
                        data-voice={line.voice}
                      >
                        <p className="grace-lyric-text">
                          {line.words.length > 0
                            ? line.words.map((word, wordIdx) => {
                                const wordState = isActive
                                  ? wordIdx < activeWordIndex
                                    ? "sung"
                                    : wordIdx === activeWordIndex
                                      ? "singing"
                                      : "upcoming"
                                  : isPast
                                    ? "sung"
                                    : "upcoming";
                                return (
                                  <span
                                    key={`${word.startMs}-${wordIdx}`}
                                    className="grace-lyric-word"
                                    data-word-state={wordState}
                                  >
                                    {word.text}{" "}
                                  </span>
                                );
                              })
                            : line.text}
                        </p>
                        {line.romanization !== undefined ? (
                          <p className="grace-lyric-romanization">{line.romanization}</p>
                        ) : null}
                        {line.translation !== undefined ? (
                          <p className="grace-lyric-translation">{line.translation}</p>
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}
        </aside>
      </main>

      <footer className="grace-deck" aria-label="Playback controls">
        <div className="grace-deck-controls">
          <button
            type="button"
            className="grace-button"
            onClick={() => gracePlayerStore.playPrevious()}
            disabled={currentTrack === null}
          >
            Previous
          </button>
          <button
            type="button"
            className="grace-button grace-button-primary"
            onClick={() => gracePlayerStore.togglePlay()}
            disabled={state.tracks.length === 0}
          >
            {state.audio.isPlaying ? "Pause" : "Play"}
          </button>
          <button
            type="button"
            className="grace-button"
            onClick={() => gracePlayerStore.advanceNext()}
            disabled={currentTrack === null || state.currentIndex >= state.tracks.length - 1}
          >
            Next
          </button>
        </div>

        <div className="grace-scrubber">
          <span className="grace-time">{formatDuration(state.audio.positionMs)}</span>
          <input
            type="range"
            aria-label="Seek playback position"
            min={0}
            max={Math.max(1, state.audio.durationMs)}
            value={state.audio.positionMs}
            onChange={(event) => gracePlayerStore.seekTo(Number(event.target.value))}
          />
          <span className="grace-time">{formatDuration(state.audio.durationMs)}</span>
        </div>

        <div className="grace-deck-right">
          <button
            type="button"
            className="grace-button"
            onClick={() => gracePlayerStore.setReplayGainMode(nextReplayGain())}
          >
            ReplayGain: {state.audio.replayGainMode}
            {state.audio.replayGainMode !== "off"
              ? ` (${state.audio.appliedGainDb.toFixed(1)} dB)`
              : ""}
          </button>
          <label className="grace-volume" aria-label="Volume">
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={state.audio.volume}
              onChange={(event) => gracePlayerStore.setVolume(Number(event.target.value))}
            />
          </label>
        </div>
      </footer>
    </div>
  );
}
