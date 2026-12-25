import {
  ARTWORK_POSITION_OPTIONS,
  DEFAULT_LYRICS_PREFS,
  defaultRemoteCapabilities,
  LOCAL_ENVIRONMENT_CAPABILITIES,
  LOCAL_ENVIRONMENT_ID,
  resolveShufflePreset,
  SEEKBAR_STYLE_OPTIONS,
  SHUFFLE_PRESET_OPTIONS,
  shufflePresetLabel,
  shufflePresetToSettings,
  SPEED_STEPS,
  summarizeShuffleConfig,
  type EnvironmentSummary,
} from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import {
  DEFAULT_PLAYBACK_ML_SETTINGS,
  DEFAULT_SHUFFLE_CONFIG,
  DEFAULT_SHUFFLE_TIERS,
} from "@grace/domain";
import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_ADB_PROJECT_MEDIA_COMMAND,
  filterSettingsEntries,
  findTrackInSnapshot,
  formatEnvironmentStatus,
  formatEnvironmentSubtitle,
  formatEnvironmentTags,
  formatEnvironmentTitle,
  formatEnvironmentsSummary,
  formatInternalAudioCaptureState,
  formatLocalFolderLabel,
  formatServerHost,
  formatSleepSummary,
  formatSpeedLabel,
  isDesktopEnvironment,
  isRemoteEnvironment,
  lyricsSizeIndex,
  parseInternalAudioCaptureStatus,
  parseShizukuGrantResult,
  summarizeAppearance,
  summarizeIntelligenceBrief,
  summarizeLyricsBrief,
  summarizeLyricsPrefs,
  summarizeNowPlayingBrief,
  summarizePlaybackBrief,
  summarizeProviderHealth,
  summarizeRecognitionBrief,
} from "./settings.logic.ts";

describe("settings.logic", () => {
  it("keeps speed options ordered and includes normal speed", () => {
    expect(SPEED_STEPS).toContain(1);
    for (let index = 1; index < SPEED_STEPS.length; index++) {
      expect(SPEED_STEPS[index]!).toBeGreaterThan(SPEED_STEPS[index - 1]!);
    }
  });

  it("summarizes playback, now playing, intelligence, and theme selections", () => {
    expect(summarizePlaybackBrief(false)).toBe("Auto");
    expect(summarizePlaybackBrief(true, 1.25)).toBe("Lossless · 1.25x");
    expect(summarizeNowPlayingBrief("normal", "waveform")).toBe("Normal · Waveform");
    expect(summarizeNowPlayingBrief("immersive", "wavy")).toBe("Immersive · Wavy");
    expect(summarizeIntelligenceBrief(DEFAULT_SHUFFLE_CONFIG, DEFAULT_PLAYBACK_ML_SETTINGS)).toBe(
      "Smart",
    );
    expect(
      summarizeIntelligenceBrief(
        { mode: "tiered", tiers: DEFAULT_SHUFFLE_TIERS, smartSkipAvoidance: false },
        { smartShuffle: false, smartSuggestions: false },
      ),
    ).toBe("Recent favorites · Suggestions off");
    expect(summarizeAppearance("system")).toBe("System");
    expect(summarizeAppearance("dark")).toBe("Dark");
  });

  it("summarizes lyrics and selects the nearest size for existing preferences", () => {
    expect(summarizeLyricsPrefs(DEFAULT_LYRICS_PREFS)).toBe("Syllables · Standard · Left");
    expect(
      summarizeLyricsPrefs({
        ...DEFAULT_LYRICS_PREFS,
        syllableSync: false,
        centerText: true,
        fontSizePx: 34,
      }),
    ).toBe("Line by line · Large · Center");
    expect(lyricsSizeIndex(16)).toBe(0);
    expect(lyricsSizeIndex(24)).toBe(1);
    expect(lyricsSizeIndex(28)).toBe(1);
    expect(lyricsSizeIndex(32)).toBe(2);
  });

  it("resolves sheet tracks from current, queue, and library snapshots", () => {
    const makeTrack = (id: string): Track => ({
      id: id as TrackId,
      title: `Song ${id}`,
      artist: "Artist",
      album: "Album",
      durationMs: 200_000,
      sizeBytes: 30_000_000,
      codec: "flac",
      bitDepth: 24,
      sampleRateHz: 96_000,
      hasLyrics: false,
      updatedAtMs: 1_000,
    });
    const current = makeTrack("current");
    const queued = makeTrack("queued");
    const library = makeTrack("library");
    const snapshot = { currentTrack: current, queue: [queued], tracks: [library] };

    expect(findTrackInSnapshot(snapshot, "current")).toBe(current);
    expect(findTrackInSnapshot(snapshot, "queued")).toBe(queued);
    expect(findTrackInSnapshot(snapshot, "library")).toBe(library);
    expect(findTrackInSnapshot(snapshot, "missing")).toBeNull();
  });

  it("formats speed and sleep labels", () => {
    expect(formatSpeedLabel(1)).toBe("1x");
    expect(formatSpeedLabel(1.25)).toBe("1.25x");
    expect(formatSleepSummary(0)).toBe("Off");
    expect(formatSleepSummary(-1)).toBe("End of song");
    expect(formatSleepSummary(30)).toBe("30 min");
  });

  it("exposes unique artwork position and seekbar style options", () => {
    const positions = ARTWORK_POSITION_OPTIONS.map((o) => o.style);
    expect(positions).toContain("normal");
    expect(new Set(positions).size).toBe(positions.length);
    const styles = SEEKBAR_STYLE_OPTIONS.map((o) => o.style);
    expect(styles.length).toBeGreaterThan(0);
    expect(new Set(styles).size).toBe(styles.length);
  });

  it("maps opinionated 3-mode shuffle presets cleanly back and forth", () => {
    const presetIds = SHUFFLE_PRESET_OPTIONS.map((o) => o.preset);
    expect(presetIds.length).toBeGreaterThan(0);
    expect(new Set(presetIds).size).toBe(presetIds.length);
    const expectedSummaries = {
      smart: "On-device ML ranks tracks by taste, context, and skip risk",
      recent_favorites: "Plays recently favorited songs first, then shuffles the rest",
      random: "Pure uniform shuffle across the whole queue",
    } as const;

    for (const preset of ["smart", "recent_favorites", "random"] as const) {
      const converted = shufflePresetToSettings(preset);
      expect(
        resolveShufflePreset(converted.shuffleConfig, { smartShuffle: converted.smartShuffle }),
      ).toBe(preset);
      expect(
        summarizeShuffleConfig(converted.shuffleConfig, { smartShuffle: converted.smartShuffle }),
      ).toBe(expectedSummaries[preset]);
    }

    expect(shufflePresetLabel("smart")).toBe("Smart");
    expect(shufflePresetLabel("recent_favorites")).toBe("Recent favorites");
    expect(shufflePresetLabel("random")).toBe("Random");
    expect(resolveShufflePreset(DEFAULT_SHUFFLE_CONFIG, DEFAULT_PLAYBACK_ML_SETTINGS)).toBe(
      "smart",
    );
  });

  it("formats compact Settings details and filters entries by query", () => {
    expect(formatServerHost("https://grace.c-137.me/")).toBe("grace.c-137.me");
    expect(formatServerHost("http://127.0.0.1:41236")).toBe("127.0.0.1:41236");
    expect(formatServerHost("")).toBe("Not paired");
    expect(summarizeLyricsBrief(DEFAULT_LYRICS_PREFS)).toBe("Syllables · Standard");

    const sample = [
      {
        id: "now-playing",
        section: "listening" as const,
        title: "Now Playing",
        detail: "Normal · Waveform",
        keywords: "artwork seekbar waveform immersive",
      },
      {
        id: "offline",
        section: "library" as const,
        title: "Downloads & Storage",
        detail: "12 songs",
        keywords: "downloads pinned cache queue storage",
      },
      {
        id: "environments",
        section: "connections" as const,
        title: "Environments",
        detail: "grace.c-137.me",
        keywords: "host url sync disconnect",
      },
    ];

    expect(filterSettingsEntries(sample, "").map((e) => e.id)).toEqual([
      "now-playing",
      "offline",
      "environments",
    ]);
    expect(filterSettingsEntries(sample, "waveform").map((e) => e.id)).toEqual(["now-playing"]);
    expect(filterSettingsEntries(sample, "grace.c-137").map((e) => e.id)).toEqual(["environments"]);
    expect(filterSettingsEntries(sample, "nonexistent")).toEqual([]);
  });

  it("formats multi-environment summaries, statuses, capabilities, and SAF folder labels", () => {
    const localEmpty: EnvironmentSummary = {
      id: LOCAL_ENVIRONMENT_ID,
      name: "Local",
      kind: "local",
      status: "local",
      capabilities: LOCAL_ENVIRONMENT_CAPABILITIES,
      trackCount: 0,
      isPrimary: false,
      error: null,
    };
    const homeEnv: EnvironmentSummary = {
      id: "env-home",
      name: "Home",
      kind: "remote",
      serverUrl: "https://grace.c-137.me",
      status: "connected",
      capabilities: defaultRemoteCapabilities("env-home", "Home"),
      trackCount: 42,
      isPrimary: true,
      error: null,
    };
    const studioEnv: EnvironmentSummary = {
      ...homeEnv,
      id: "env-studio",
      name: "Studio",
      isPrimary: false,
    };

    expect(formatEnvironmentsSummary([localEmpty])).toBe("No servers linked");
    expect(formatEnvironmentsSummary([{ ...localEmpty, trackCount: 3 }])).toBe(
      "Local library only",
    );
    expect(formatEnvironmentsSummary([localEmpty, homeEnv])).toBe("Home");
    expect(formatEnvironmentsSummary([{ ...localEmpty, trackCount: 3 }, homeEnv])).toBe(
      "Home · Local",
    );
    expect(formatEnvironmentsSummary([localEmpty, homeEnv, studioEnv])).toBe("Home +1 servers");
    expect(formatEnvironmentsSummary([{ ...localEmpty, trackCount: 3 }, homeEnv, studioEnv])).toBe(
      "Home +1 · Local",
    );

    expect(formatEnvironmentStatus("connected")).toBe("Connected");
    expect(formatEnvironmentStatus("connecting")).toBe("Connecting...");
    expect(formatEnvironmentStatus("offline")).toBe("Offline");
    expect(formatEnvironmentStatus("auth-required")).toBe("Sign-in required");
    expect(formatEnvironmentStatus("error", "Timed out")).toBe("Error · Timed out");
    expect(formatEnvironmentStatus("local")).toBe("On device");

    expect(
      formatLocalFolderLabel(
        "content://com.android.externalstorage.documents/tree/primary%3AMusic%2FFLAC",
      ),
    ).toBe("Internal Storage/Music/FLAC");
    expect(
      formatLocalFolderLabel(
        "content://com.android.externalstorage.documents/tree/ABCD-1234%3AAudio",
      ),
    ).toBe("ABCD-1234/Audio");
  });

  it("identifies desktop nodes and formats relayed environment details", () => {
    const desktopRelayed: EnvironmentSummary = {
      id: "node-mac",
      name: "Daniel's Mac",
      kind: "desktop",
      serverUrl: "https://grace-relay.local/mac-1",
      isRelayed: true,
      relayUrl: "https://relay.c-137.me",
      status: "connected",
      capabilities: defaultRemoteCapabilities("node-mac", "Daniel's Mac"),
      trackCount: 15,
      isPrimary: true,
      error: null,
    };
    const remoteRelayed: EnvironmentSummary = {
      id: "node-home",
      name: "Home",
      kind: "remote",
      serverUrl: "https://grace-relay.local/home-1",
      isRelayed: true,
      relayUrl: "https://relay.c-137.me",
      status: "connected",
      capabilities: {
        ...defaultRemoteCapabilities("node-home", "Home"),
        kind: "desktop",
      },
      trackCount: 1,
      isPrimary: false,
      error: null,
    };

    expect(isRemoteEnvironment(desktopRelayed)).toBe(true);
    expect(isDesktopEnvironment(desktopRelayed)).toBe(true);
    expect(isDesktopEnvironment(remoteRelayed)).toBe(true);
    expect(formatEnvironmentTags(desktopRelayed)).toEqual(["Desktop", "E2EE Relay"]);
    expect(formatEnvironmentTitle(desktopRelayed)).toBe("Daniel's Mac (Primary)");
    expect(formatEnvironmentSubtitle(desktopRelayed)).toBe(
      "Relay relay.c-137.me · Connected · 15 songs",
    );
    expect(formatEnvironmentsSummary([desktopRelayed])).toBe("Daniel's Mac");
  });

  it("parses internal audio capture status and Shizuku grant results cleanly", () => {
    const fallback = parseInternalAudioCaptureStatus("");
    expect(fallback.supported).toBe(true);
    expect(fallback.allowed).toBe(false);
    expect(fallback.adbCommand).toBe(DEFAULT_ADB_PROJECT_MEDIA_COMMAND);
    expect(formatInternalAudioCaptureState(fallback)).toBe("Prompting");
    expect(summarizeRecognitionBrief(fallback)).toBe("Capture prompts");

    const allowed = parseInternalAudioCaptureStatus(
      JSON.stringify({
        supported: true,
        allowed: true,
        shizukuInstalled: true,
        shizukuRunning: true,
        shizukuAuthorized: true,
        packageName: "me.c137.grace",
        adbCommand: "adb shell appops set me.c137.grace PROJECT_MEDIA allow",
      }),
    );
    expect(allowed.allowed).toBe(true);
    expect(allowed.shizukuRunning).toBe(true);
    expect(formatInternalAudioCaptureState(allowed)).toBe("Enabled");
    expect(summarizeRecognitionBrief(allowed)).toBe("Instant capture");
    expect(summarizeRecognitionBrief(null)).toBe("Server providers");

    const granted = parseShizukuGrantResult(
      JSON.stringify({ ok: true, allowed: true, message: "Granted via Shizuku." }),
    );
    expect(granted).toEqual({ ok: true, allowed: true, message: "Granted via Shizuku." });

    const malformed = parseShizukuGrantResult("not-json");
    expect(malformed.ok).toBe(false);
    expect(malformed.allowed).toBe(false);
  });

  it("summarizes provider health concisely", () => {
    expect(summarizeProviderHealth({ health: { state: "ready" }, environment: [] })).toBe("Ready");
    expect(
      summarizeProviderHealth({
        health: { state: "disabled" },
        environment: [{ configured: false }],
      }),
    ).toBe("Needs key");
    expect(
      summarizeProviderHealth({
        health: { state: "disabled" },
        environment: [{ configured: true }],
      }),
    ).toBe("Disabled");
    expect(summarizeProviderHealth({ health: { state: "disabled" }, environment: [] })).toBe(
      "Disabled",
    );
  });
});
