import { useState } from "react";
import { gracePlayerStore as player, type GracePlayerState } from "../audio/GracePlayerStore.ts";
import { initialMode, setAppearance } from "../lib/appearance.ts";
import { PairMobile } from "./PairMobile.tsx";
import { Scrubber } from "./ui/Scrubber.tsx";

export function Settings({ state }: { state: GracePlayerState }) {
  const [mode, select] = useState(initialMode);
  const { audio, lyricsPrefs: prefs } = state;
  return (
    <div className="scroll settings @container">
      <h2>Appearance</h2>
      <div className="choices">
        {(["system", "light", "dark"] as const).map((value) => (
          <button
            key={value}
            aria-pressed={value === mode}
            onClick={() => {
              setAppearance(value);
              document.documentElement.classList.toggle("light", value === "light");
              select(value);
            }}
          >
            {value.charAt(0).toUpperCase() + value.slice(1)}
          </button>
        ))}
      </div>
      <h2>ReplayGain</h2>
      <div className="choices">
        {(["off", "track", "album"] as const).map((value) => (
          <button
            key={value}
            aria-label={"ReplayGain: " + value}
            aria-pressed={audio.replayGainMode === value}
            onClick={() => player.setReplayGainMode(value)}
          >
            {value.charAt(0).toUpperCase() + value.slice(1)}
          </button>
        ))}
        <small>{audio.appliedGainDb.toFixed(1)} dB</small>
      </div>
      <h2>Playback speed</h2>
      <div className="choices">
        {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((speed) => (
          <button
            key={speed}
            aria-pressed={audio.playbackRate === speed}
            onClick={() => player.setPlaybackRate(speed)}
          >
            {speed}×
          </button>
        ))}
      </div>
      <h2>Sleep timer</h2>
      <div className="choices">
        <button
          aria-pressed={state.sleepTimerMode === "off"}
          onClick={() => player.clearSleepTimer()}
        >
          Off
        </button>
        {[15, 30, 45, 60].map((minutes) => (
          <button
            key={minutes}
            aria-pressed={state.sleepTimerMinutes === minutes}
            onClick={() => player.setSleepTimer(minutes)}
          >
            {minutes} min
          </button>
        ))}
        <button
          aria-pressed={state.sleepTimerMode === "end-of-track"}
          onClick={() => player.setSleepTimer("end-of-track")}
        >
          End of song
        </button>
        {state.sleepDeadlineMs && (
          <small>
            Stops at{" "}
            {new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(
              state.sleepDeadlineMs,
            )}
          </small>
        )}
      </div>
      <h2>Volume · {Math.round(audio.volume * 100)}%</h2>
      <Scrubber
        label="Volume"
        value={audio.volume}
        valueText={`${Math.round(audio.volume * 100)}%`}
        max={1}
        step={0.01}
        alwaysShowThumb
        onChange={(v) => player.setVolume(v)}
      />
      <h2>Cellular streaming</h2>
      <div className="choices">
        <button
          aria-pressed={!state.cellularLossless}
          onClick={() => player.setCellularLossless(false)}
        >
          Opus 160
        </button>
        <button
          aria-pressed={state.cellularLossless}
          onClick={() => player.setCellularLossless(true)}
        >
          Lossless
        </button>
      </div>
      <h2>Lyrics</h2>
      <div className="choices">
        <button
          aria-pressed={prefs.showBackgroundVoices}
          onClick={() =>
            player.updateLyricsPrefs({ showBackgroundVoices: !prefs.showBackgroundVoices })
          }
        >
          Background voices
        </button>
        <button
          aria-pressed={prefs.centerText}
          onClick={() => player.updateLyricsPrefs({ centerText: !prefs.centerText })}
        >
          Center text
        </button>
        <button
          aria-label="Smaller lyrics text"
          onClick={() =>
            player.updateLyricsPrefs({ fontSizePx: Math.max(20, prefs.fontSizePx - 2) })
          }
        >
          Smaller
        </button>
        <button
          aria-label="Larger lyrics text"
          onClick={() =>
            player.updateLyricsPrefs({ fontSizePx: Math.min(36, prefs.fontSizePx + 2) })
          }
        >
          Larger
        </button>
      </div>
      <div className="choices">
        <small>Timing</small>
        <button
          aria-label="Shift lyrics earlier 100 ms"
          onClick={() => player.adjustLyricsOffset(-100)}
        >
          −100 ms
        </button>
        <button
          title="Reset"
          aria-label={`Reset lyrics timing offset, currently ${state.lyricsOffsetMs} ms`}
          onClick={() => player.adjustLyricsOffset(0)}
        >
          {state.lyricsOffsetMs} ms
        </button>
        <button
          aria-label="Shift lyrics later 100 ms"
          onClick={() => player.adjustLyricsOffset(100)}
        >
          +100 ms
        </button>
      </div>
      <h2>Library</h2>
      <button
        className="iris"
        disabled={state.isScanning}
        onClick={() => void player.triggerScan()}
      >
        Scan music folder
      </button>
      <PairMobile />
    </div>
  );
}
