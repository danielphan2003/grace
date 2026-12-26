import { describe, expect, it } from "../testing/effectTest.ts";
import { escapeXml, serializeXmlPayload } from "./SubsonicRoutes.ts";

const referenceEscapeXml = (raw: string): string =>
  raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

describe("@grace/server/http/SubsonicRoutes XML escaping", () => {
  it("matches reference escaping across plain ASCII, Unicode, and all XML special characters", () => {
    const cases: ReadonlyArray<string> = [
      "",
      "Quiet Horizon Part 1",
      "artists/erid/album-3/track-042.flac",
      "日本語の曲名 한국어 제목 Café naïve",
      "🎵 Night Drive (Live 2026) - Remaster",
      "&",
      "<",
      ">",
      '"',
      "'",
      "&&<<>>\"\"''",
      `Rock & Roll <"Live"> '26`,
      "O'Connor & Sons",
      "a&b<c>d\"e'f",
      "no special chars 1234567890 -=[]\\;,./",
    ];

    for (const input of cases) {
      expect(escapeXml(input)).toBe(referenceEscapeXml(input));
    }
  });

  it("serializes numeric, boolean, and string primitives accurately", () => {
    const xml = serializeXmlPayload({
      playQueue: {
        username: "danie",
        position: 12345,
        current: "trk_1&2",
        entry: [
          {
            id: "trk_1",
            title: `Echo <"1"> 'A'`,
            duration: 215,
            bitRate: 1411,
            isVideo: false,
            album: "Plain Album Name",
            empty: undefined,
            nil: null,
          },
          {
            id: "trk_2",
            title: "日本語 & Café",
            duration: 0,
            isVideo: true,
          },
        ],
      },
      count: 42,
      active: true,
    });

    expect(xml).toBe(
      `<playQueue username="danie" position="12345" current="trk_1&amp;2">` +
        `<entry id="trk_1" title="Echo &lt;&quot;1&quot;&gt; &apos;A&apos;" duration="215" bitRate="1411" isVideo="false" album="Plain Album Name"/>` +
        `<entry id="trk_2" title="日本語 &amp; Café" duration="0" isVideo="true"/>` +
        `</playQueue><count>42</count><active>true</active>`,
    );
  });
});
