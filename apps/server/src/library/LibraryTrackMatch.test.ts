import { describe, expect, it } from "../testing/effectTest.ts";
import {
  createLibraryTrackMatcher,
  type LibraryTrackCandidate,
  stripTrailingSoloCredit,
} from "./LibraryTrackMatch.ts";

describe("@grace/server/library/LibraryTrackMatch", () => {
  const flacSugarcoat: LibraryTrackCandidate = {
    id: "trk_sugarcoat_flac",
    title: "Sugarcoat",
    artist: "KISS OF LIFE",
    album: "KISS OF LIFE",
    durationMs: 180_893,
    codec: "flac",
    filePath: "KISS OF LIFE/KISS OF LIFE/03 Sugarcoat.flac",
  };

  it("extracts base titles only for conservative trailing member/solo credits", () => {
    expect(stripTrailingSoloCredit("sugarcoat (natty solo)")).toBe("sugarcoat");
    expect(stripTrailingSoloCredit("countdown [belle solo]")).toBe("countdown");
    expect(stripTrailingSoloCredit("mantra (solo)")).toBe("mantra");

    // Alternate versions, mixes, languages, and instrumental solos must stay distinct.
    expect(stripTrailingSoloCredit("sugarcoat (acoustic)")).toBeNull();
    expect(stripTrailingSoloCredit("sugarcoat (remix)")).toBeNull();
    expect(stripTrailingSoloCredit("sugarcoat (live)")).toBeNull();
    expect(stripTrailingSoloCredit("sugarcoat (inst.)")).toBeNull();
    expect(stripTrailingSoloCredit("sugarcoat (instrumental)")).toBeNull();
    expect(stripTrailingSoloCredit("liability (reprise)")).toBeNull();
    expect(stripTrailingSoloCredit("sos (eng version)")).toBeNull();
    expect(stripTrailingSoloCredit("cupid (twin version)")).toBeNull();
    expect(stripTrailingSoloCredit("nocturne (piano solo)")).toBeNull();
    expect(stripTrailingSoloCredit("ballad (guitar solo)")).toBeNull();
    expect(stripTrailingSoloCredit("aria (vocal solo)")).toBeNull();
    expect(stripTrailingSoloCredit("song (acoustic solo)")).toBeNull();
  });

  it("matches trailing member solo credits when artist, album, duration, and unique lossless match", () => {
    const matcher = createLibraryTrackMatcher([flacSugarcoat], {
      requireLosslessCodecForSoloFallback: true,
    });

    const hit = matcher.match({
      title: "Sugarcoat (NATTY Solo)",
      artist: "KISS OF LIFE",
      album: "KISS OF LIFE",
      durationMs: 180_000,
    });
    expect(hit?.id).toBe("trk_sugarcoat_flac");
  });

  it("rejects solo-credit fallback on album mismatch, duration drift, lossy-only target, or ambiguity", () => {
    const matcher = createLibraryTrackMatcher([flacSugarcoat], {
      requireLosslessCodecForSoloFallback: true,
    });

    expect(
      matcher.match({
        title: "Sugarcoat (NATTY Solo)",
        artist: "KISS OF LIFE",
        album: "Different Album",
        durationMs: 180_000,
      }),
    ).toBeUndefined();

    expect(
      matcher.match({
        title: "Sugarcoat (NATTY Solo)",
        artist: "KISS OF LIFE",
        album: "On Demand",
        durationMs: 180_000,
      }),
    ).toBeUndefined();

    expect(
      matcher.match({
        title: "Sugarcoat (NATTY Solo)",
        artist: "KISS OF LIFE",
        album: "KISS OF LIFE",
        durationMs: 185_000,
      }),
    ).toBeUndefined();

    expect(
      matcher.match({
        title: "Sugarcoat (Acoustic)",
        artist: "KISS OF LIFE",
        album: "KISS OF LIFE",
        durationMs: 180_000,
      }),
    ).toBeUndefined();

    const lossyOnly = createLibraryTrackMatcher([{ ...flacSugarcoat, codec: "mp3" }], {
      requireLosslessCodecForSoloFallback: true,
    });
    expect(
      lossyOnly.match({
        title: "Sugarcoat (NATTY Solo)",
        artist: "KISS OF LIFE",
        album: "KISS OF LIFE",
        durationMs: 180_000,
      }),
    ).toBeUndefined();

    const ambiguous = createLibraryTrackMatcher(
      [flacSugarcoat, { ...flacSugarcoat, id: "trk_sugarcoat_flac_2" }],
      { requireLosslessCodecForSoloFallback: true },
    );
    expect(
      ambiguous.match({
        title: "Sugarcoat (NATTY Solo)",
        artist: "KISS OF LIFE",
        album: "KISS OF LIFE",
        durationMs: 180_000,
      }),
    ).toBeUndefined();
  });

  it("strips bonus/special track tags in cleaned pass without collapsing version variants", () => {
    const matcher = createLibraryTrackMatcher([
      {
        id: "trk_anxious",
        title: "Anxious",
        artist: "Carly Rae Jepsen",
        album: "The Loneliest Time",
        durationMs: 177_467,
        codec: "flac",
        filePath: "Carly Rae Jepsen/The Loneliest Time/Anxious.flac",
      },
      {
        id: "trk_maboy",
        title: "Ma Boy",
        artist: "SISTAR",
        album: "So Cool",
        durationMs: 196_937,
        codec: "flac",
        filePath: "SISTAR/So Cool/Ma Boy.flac",
      },
    ]);

    expect(
      matcher.match({
        title: "Anxious (Bonus Track)",
        artist: "Carly Rae Jepsen",
        album: "The Loneliest Time",
        durationMs: 178_000,
      })?.id,
    ).toBe("trk_anxious");

    expect(
      matcher.match({
        title: "Ma Boy (special Ver.)",
        artist: "SISTAR",
        album: "So Cool",
        durationMs: 197_000,
      }),
    ).toBeUndefined();
  });
});
