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
      <h3>Appearance</h3>
      <div className="choices">
        {(["system", "light", "dark"] as const).map((value) => (
          <button
            key={value}
            aria-pressed={value === mode}
            onClick={() => {
              setAppearance(value);
              select(value);
            }}
          >
            {value.charAt(0).toUpperCase() + value.slice(1)}
          </button>
        ))}
      </div>
      <h3>ReplayGain</h3>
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
      <h3>Playback speed</h3>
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
      <h3>Sleep timer</h3>
      <div className="choices">
        <button
          aria-pressed={state.sleepTimerMode === "off"}
          onClick={() => player.clearSleepTimer()}
        >
          Off
        </button>
        {[15, 30, 45, 60].map((minutes) => (
          <button key={minutes} onClick={() => player.setSleepTimer(minutes)}>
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
      <h3>Volume · {Math.round(audio.volume * 100)}%</h3>
      <Scrubber
        label="Volume"
        value={audio.volume}
        max={1}
        step={0.01}
        alwaysShowThumb
        onChange={(v) => player.setVolume(v)}
      />
      <h3>Lyrics</h3>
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
          onClick={() =>
            player.updateLyricsPrefs({ fontSizePx: Math.max(20, prefs.fontSizePx - 2) })
          }
        >
          Smaller
        </button>
        <button
          onClick={() =>
            player.updateLyricsPrefs({ fontSizePx: Math.min(36, prefs.fontSizePx + 2) })
          }
        >
          Larger
        </button>
      </div>
      <div className="choices">
        <small>Timing</small>
        <button onClick={() => player.adjustLyricsOffset(-100)}>−100 ms</button>
        <button title="Reset" onClick={() => player.adjustLyricsOffset(0)}>
          {state.lyricsOffsetMs} ms
        </button>
        <button onClick={() => player.adjustLyricsOffset(100)}>+100 ms</button>
      </div>
      <h3>Library</h3>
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
