import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { describe, expect, it } from "../testing/effectTest.ts";
import { decodeCover, generatedCoverId } from "./SubsonicRoutes.ts";

const referenceCoverSchema = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(
    Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
  ),
);
const referenceEncode = Schema.encodeSync(referenceCoverSchema);
const referenceGeneratedCoverId = (album: string, artist: string, title = "") =>
  `gen_${referenceEncode([album, artist, album ? "" : title])}`;

describe("@grace/server/http/SubsonicRoutes generatedCoverId", () => {
  it("matches Effect Schema base64url JSON encoding and round-trips through decodeCover", () => {
    const cases: Array<readonly [string, string, (string | undefined)?]> = [
      ["Abbey Road", "The Beatles", "Come Together"],
      ["", "Single Artist", "Standalone Track"],
      ["", "Artist", undefined],
      ['Quote "Album" \\ Slash /', "O'Reilly", 'Single "Title" / Test'],
      ["日本語アルバム", "宇多田ヒカル", "光"],
      ["한국어 앨범", "아이유", "밤편지"],
      ["Café naïve über", "Björk", "Jóga"],
      ["Emoji 🎵🔥 Album", "Artist 🎧", "Track 🚀"],
      ["", "", ""],
    ];

    for (const [album, artist, title] of cases) {
      const actual =
        title === undefined
          ? generatedCoverId(album, artist)
          : generatedCoverId(album, artist, title);
      const expected =
        title === undefined
          ? referenceGeneratedCoverId(album, artist)
          : referenceGeneratedCoverId(album, artist, title);
      expect(actual).toBe(expected);
      expect(actual.startsWith("gen_")).toBe(true);
      expect(decodeCover(actual.slice(4))).toEqual(
        Option.some([album, artist, album ? "" : (title ?? "")]),
      );
    }
  });
});
