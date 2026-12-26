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

  it("preserves Unicode matching, multi-alias deduplication, album penalty, and tie-breaking", () => {
    const unicodeRows: LibraryTrackCandidate[] = [
      {
        id: "trk_tie_first",
        title: "Bài Hát Đêm Khuya",
        artist: "Sơn Tùng M-TP, Hoàng Thùy Linh",
        album: "Chuyến Tàu Cuối Cùng",
        durationMs: 210_000,
        codec: "flac",
        filePath: "a.flac",
      },
      {
        id: "trk_tie_second",
        title: "Bài Hát Đêm Khuya",
        artist: "Sơn Tùng M-TP, Hoàng Thùy Linh",
        album: "Chuyến Tàu Cuối Cùng",
        durationMs: 210_000,
        codec: "flac",
        filePath: "b.flac",
      },
      {
        id: "trk_album_match",
        title: "Café Éclair",
        artist: "Érid Ensemble, Nova Trio",
        album: "Sérénade d'Automne",
        durationMs: 183_000,
        codec: "flac",
        filePath: "c.flac",
      },
      {
        id: "trk_closer_wrong_album",
        title: "Café Éclair",
        artist: "Érid Ensemble, Nova Trio",
        album: "Khác Hoàn Toàn",
        durationMs: 180_000,
        codec: "flac",
        filePath: "d.flac",
      },
    ];

    const matcher = createLibraryTrackMatcher(unicodeRows);

    // Exact duration/album tie keeps the first candidate in catalog order.
    expect(
      matcher.match({
        title: "Bài Hát Đêm Khuya",
        artist: ["Sơn Tùng M-TP", "Hoàng Thùy Linh"],
        album: "Chuyen Tau Cuoi Cung",
        durationMs: 210_000,
      })?.id,
    ).toBe("trk_tie_first");

    // Album match beats a 3s closer candidate with a different album (+4_000 penalty).
    expect(
      matcher.match({
        title: "Cafe Eclair",
        artist: ["Erid Ensemble", "Nova Trio"],
        album: "SERENADE D'AUTOMNE",
        durationMs: 180_000,
      })?.id,
    ).toBe("trk_album_match");

    // Multi-alias query hitting a single lossless row across multiple aliases must not self-collide as ambiguous.
    const soloMatcher = createLibraryTrackMatcher([
      {
        id: "trk_solo_multi",
        title: "Sugarcoat",
        artist: "KISS OF LIFE, NATTY",
        album: "KISS OF LIFE (Deluxe)",
        durationMs: 180_000,
        codec: "flac",
        filePath: "solo.flac",
      },
    ]);
    expect(
      soloMatcher.match({
        title: "Sugarcoat (NATTY Solo)",
        artist: ["KISS OF LIFE", "NATTY"],
        album: "kiss of life deluxe",
        durationMs: 180_500,
      })?.id,
    ).toBe("trk_solo_multi");

    // add() keeps ID-ordered tie-breaking across newly indexed rows.
    const dynamic = createLibraryTrackMatcher<LibraryTrackCandidate>([]);
    dynamic.add([
      {
        id: "trk_z",
        title: "Nightfall",
        artist: "Alpha, Beta",
        album: "Echoes",
        durationMs: 200_000,
        codec: "flac",
      },
      {
        id: "trk_a",
        title: "Nightfall",
        artist: "Alpha, Beta",
        album: "Echoes",
        durationMs: 200_000,
        codec: "flac",
      },
    ]);
    expect(
      dynamic.match({
        title: "Nightfall",
        artist: ["Alpha", "Beta"],
        album: "Echoes",
        durationMs: 200_000,
      })?.id,
    ).toBe("trk_a");
  });
});
