import {
  DEFAULT_LYRICS_PREFS,
  defaultRemoteCapabilities,
  LOCAL_ENVIRONMENT_CAPABILITIES,
  LOCAL_ENVIRONMENT_ID,
  type EnvironmentSummary,
} from "@grace/client-runtime";
import { DEFAULT_SHUFFLE_CONFIG, DEFAULT_SHUFFLE_TIERS, type ShuffleTierRule } from "@grace/domain";
import { describe, expect, it } from "vite-plus/test";
import {
  appendTierRule,
  ARTWORK_POSITION_OPTIONS,
  describeShuffleTier,
  filterSettingsEntries,
  formatCapabilitySummary,
  formatEnvironmentStatus,
  formatEnvironmentSubtitle,
  formatEnvironmentTags,
  formatEnvironmentTitle,
  formatEnvironmentsSummary,
  formatLocalFolderLabel,
  formatServerHost,
  formatSleepSummary,
  formatSpeedLabel,
  isDesktopEnvironment,
  isRemoteEnvironment,
  moveTierRule,
  removeTierRule,
  SEEKBAR_STYLE_OPTIONS,
  SHUFFLE_WINDOW_OPTIONS,
  SPEED_STEPS,
  lyricsSizeIndex,
  summarizeAppearance,
  summarizeLyricsBrief,
  summarizeLyricsPrefs,
  summarizePlaybackBrief,
  summarizePlaybackSettings,
  summarizeShuffleConfig,
  updateTierRule,
} from "./settings.logic.ts";

describe("settings.logic", () => {
  it("keeps speed options ordered and includes normal speed", () => {
    expect(SPEED_STEPS).toEqual([0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2]);
  });

  it("summarizes actual playback, artwork position and theme selections", () => {
    expect(summarizePlaybackSettings(false, "classic", "normal")).toBe(
      "Auto · Classic shuffle\nArtwork position · Normal",
    );
    expect(summarizePlaybackSettings(true, "tiered", "auto")).toBe(
      "Lossless · Tiered shuffle\nArtwork position · Auto",
    );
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

  it("formats speed and sleep labels", () => {
    expect(formatSpeedLabel(1)).toBe("1x");
    expect(formatSpeedLabel(1.25)).toBe("1.25x");
    expect(formatSleepSummary(0)).toBe("Off");
    expect(formatSleepSummary(-1)).toBe("End of song");
    expect(formatSleepSummary(30)).toBe("30 min");
  });

  it("exposes all artwork position and seekbar style options", () => {
    expect(ARTWORK_POSITION_OPTIONS).toEqual([
      { style: "normal", label: "Normal" },
      { style: "immersive", label: "Immersive" },
      { style: "auto", label: "Auto" },
    ]);
    expect(SEEKBAR_STYLE_OPTIONS.map((o) => o.style)).toEqual([
      "waveform",
      "normal",
      "standard",
      "wavy",
      "slim",
      "liquid",
    ]);
  });

  it("exposes ISO week window options and describes shuffle tiers", () => {
    expect(SHUFFLE_WINDOW_OPTIONS.map((o) => o.shortLabel)).toEqual([
      "1w",
      "2w",
      "4w",
      "8w",
      "All",
    ]);
    expect(SHUFFLE_WINDOW_OPTIONS.map((o) => ({ weeks: o.weeks, label: o.label }))).toEqual([
      { weeks: 1, label: "1 week" },
      { weeks: 2, label: "2 weeks" },
      { weeks: 4, label: "4 weeks" },
      { weeks: 8, label: "8 weeks" },
      { weeks: null, label: "All time" },
    ]);

    expect(
      describeShuffleTier({
        id: "t1",
        source: "favorites",
        order: "random",
        withinWeeks: 1,
      }),
    ).toBe("Randomized favorites · within 1 ISO week");

    expect(
      describeShuffleTier({
        id: "t2",
        source: "favorites",
        order: "recent",
        withinWeeks: null,
      }),
    ).toBe("Chronological favorites · recent first");

    expect(
      describeShuffleTier({
        id: "t3",
        source: "favorites",
        order: "recent",
        withinWeeks: 4,
      }),
    ).toBe("Chronological favorites · recent first (4 ISO weeks)");

    expect(
      describeShuffleTier({
        id: "t4",
        source: "library",
        order: "random",
        withinWeeks: null,
      }),
    ).toBe("Randomized library");
  });

  it("summarizes classic and tiered shuffle configs", () => {
    expect(summarizeShuffleConfig(DEFAULT_SHUFFLE_CONFIG)).toBe(
      "Uniform random order across the whole queue",
    );
    expect(
      summarizeShuffleConfig({
        mode: "tiered",
        tiers: DEFAULT_SHUFFLE_TIERS,
      }),
    ).toBe("2 tiers · Random Favorites (1w) · Random Library");
    expect(
      summarizeShuffleConfig({
        mode: "tiered",
        tiers: [
          { id: "a", source: "favorites", order: "recent", withinWeeks: 2 },
          { id: "b", source: "favorites", order: "random", withinWeeks: null },
          { id: "c", source: "library", order: "random", withinWeeks: null },
        ],
      }),
    ).toBe("3 tiers · Recent Favorites (2w) · Random Favorites · Random Library");
  });

  it("mutates shuffle tier rules immutably without leaving an empty list", () => {
    const initial: ReadonlyArray<ShuffleTierRule> = [
      { id: "tier_1", source: "favorites", order: "random", withinWeeks: 1 },
      { id: "tier_2", source: "library", order: "random", withinWeeks: null },
    ];

    // updateTierRule updates fields and clears withinWeeks when switching to library
    const updatedOrder = updateTierRule(initial, 0, { order: "recent", withinWeeks: 2 });
    expect(updatedOrder[0]).toEqual({
      id: "tier_1",
      source: "favorites",
      order: "recent",
      withinWeeks: 2,
    });
    expect(initial[0]?.order).toBe("random");

    const switchedToLibrary = updateTierRule(updatedOrder, 0, { source: "library" });
    expect(switchedToLibrary[0]).toEqual({
      id: "tier_1",
      source: "library",
      order: "recent",
      withinWeeks: null,
    });
    expect(updateTierRule(initial, -1, { order: "recent" })).toEqual(initial);

    // moveTierRule swaps adjacent tiers and ignores out-of-bounds moves
    const movedDown = moveTierRule(initial, 0, 1);
    expect(movedDown.map((t) => t.id)).toEqual(["tier_2", "tier_1"]);
    expect(moveTierRule(movedDown, 0, -1).map((t) => t.id)).toEqual(["tier_2", "tier_1"]);
    expect(moveTierRule(movedDown, 1, 1).map((t) => t.id)).toEqual(["tier_2", "tier_1"]);
    expect(initial.map((t) => t.id)).toEqual(["tier_1", "tier_2"]);

    // appendTierRule picks sensible defaults and unique IDs
    const appended = appendTierRule(initial);
    expect(appended).toHaveLength(3);
    expect(appended[2]).toEqual({
      id: "tier_3",
      source: "favorites",
      order: "random",
      withinWeeks: 4,
    });
    const appendedAgain = appendTierRule(appended);
    expect(appendedAgain[3]?.id).toBe("tier_4");

    const favOnly: ReadonlyArray<ShuffleTierRule> = [
      { id: "tier_1", source: "favorites", order: "recent", withinWeeks: 1 },
    ];
    expect(appendTierRule(favOnly)[1]).toMatchObject({
      source: "library",
      order: "random",
      withinWeeks: null,
    });

    const libOnly: ReadonlyArray<ShuffleTierRule> = [
      { id: "tier_1", source: "library", order: "random", withinWeeks: null },
    ];
    expect(appendTierRule(libOnly)[1]).toMatchObject({
      source: "favorites",
      order: "random",
      withinWeeks: 1,
    });

    // removeTierRule removes when > 1, refuses when only 1 tier remains
    const trimmed = removeTierRule(appended, 1);
    expect(trimmed.map((t) => t.id)).toEqual(["tier_1", "tier_3"]);
    const single = removeTierRule(trimmed, 0);
    expect(single.map((t) => t.id)).toEqual(["tier_3"]);
    const stillSingle = removeTierRule(single, 0);
    expect(stillSingle).toHaveLength(1);
    expect(stillSingle[0]?.id).toBe("tier_3");
  });

  it("formats compact Settings details and filters entries by query and section", () => {
    expect(formatServerHost("https://grace.c-137.me/")).toBe("grace.c-137.me");
    expect(formatServerHost("http://127.0.0.1:41236")).toBe("127.0.0.1:41236");
    expect(formatServerHost("")).toBe("Not paired");
    expect(summarizePlaybackBrief(false, "normal")).toBe("Auto · Normal");
    expect(summarizePlaybackBrief(true, "immersive")).toBe("Lossless · Immersive");
    expect(summarizeLyricsBrief(DEFAULT_LYRICS_PREFS)).toBe("Syllables · Standard");

    const sample = [
      {
        id: "playback",
        section: "experience" as const,
        title: "Playback & Now Playing",
        detail: "Auto · Normal",
        keywords: "shuffle seekbar waveform audio",
      },
      {
        id: "offline",
        section: "library" as const,
        title: "Offline downloads",
        detail: "12 songs",
        keywords: "pinned cache storage",
      },
      {
        id: "server",
        section: "server" as const,
        title: "Server",
        detail: "grace.c-137.me",
        keywords: "host url sync",
      },
    ];

    expect(filterSettingsEntries(sample, "", "all").map((e) => e.id)).toEqual([
      "playback",
      "offline",
      "server",
    ]);
    expect(filterSettingsEntries(sample, "", "library").map((e) => e.id)).toEqual(["offline"]);
    expect(filterSettingsEntries(sample, "waveform", "all").map((e) => e.id)).toEqual(["playback"]);
    expect(filterSettingsEntries(sample, "grace.c-137", "server").map((e) => e.id)).toEqual([
      "server",
    ]);
    expect(filterSettingsEntries(sample, "waveform", "server")).toEqual([]);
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

    expect(formatCapabilitySummary(homeEnv.capabilities.features)).toBe(
      "Streaming · On Demand · Radio · Scan",
    );
    expect(formatCapabilitySummary(LOCAL_ENVIRONMENT_CAPABILITIES.features)).toBe("Basic");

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
      kind: "desktop" as EnvironmentSummary["kind"],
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
        kind: "desktop" as EnvironmentSummary["kind"],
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
      "Relay relay.c-137.me · Connected · 15 songs\nStreaming · On Demand · Radio · Scan",
    );
    expect(formatEnvironmentsSummary([desktopRelayed])).toBe("Daniel's Mac");
  });
});
