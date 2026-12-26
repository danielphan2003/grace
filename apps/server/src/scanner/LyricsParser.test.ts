import { describe, expect, it, spyOn } from "bun:test";
import { LyricLine, LyricsDocument, TrackId } from "@grace/contracts";

import * as LyricsParser from "./LyricsParser.ts";
import * as Romanizer from "./Romanizer.ts";

describe("@grace/server/scanner/LyricsParser selective romanization", () => {
  it("cleanLyricsDocument skips non-romanizable lines and preserves exact parity across scripts", () => {
    const refCleanLyricsDocument = (doc: LyricsDocument): LyricsDocument => {
      if (doc.lines.length === 0) return doc;
      const missingIndices: Array<number> = [];
      for (let i = 0; i < doc.lines.length; i += 1) {
        const line = doc.lines[i]!;
        if (line.romanization === undefined || line.romanization.length === 0) {
          missingIndices.push(i);
        }
      }
      if (missingIndices.length === 0) {
        return LyricsDocument.make({ ...doc, lines: [...doc.lines] });
      }
      const allTexts = doc.lines.map((line) => line.text);
      const fallbackAll = Romanizer.romanizeLyricLines(
        allTexts,
        doc.language !== undefined ? { language: doc.language } : undefined,
      );
      const cleaned = doc.lines.map((line, index) => {
        if (line.romanization !== undefined && line.romanization.length > 0) {
          return line;
        }
        const fallbackRomanization = fallbackAll[index];
        if (fallbackRomanization === undefined) return line;
        return LyricLine.make({
          ...line,
          romanization: fallbackRomanization,
        });
      });
      return LyricsDocument.make({ ...doc, lines: cleaned });
    };

    const makeDoc = (
      id: string,
      lines: ReadonlyArray<readonly [string, string?]>,
      language?: string,
    ): LyricsDocument =>
      LyricsDocument.make({
        trackId: TrackId.make(id),
        format: "lrc",
        ...(language !== undefined ? { language } : {}),
        lines: lines.map(([text, romanization], idx) =>
          LyricLine.make({
            startMs: (idx + 1) * 1_000,
            endMs: (idx + 2) * 1_000,
            text,
            ...(romanization !== undefined ? { romanization } : {}),
            voice: "lead",
            words: [],
          }),
        ),
      });

    const cases: ReadonlyArray<LyricsDocument> = [
      // Pure Latin / English
      makeDoc("trk_latin", [["Hello world"], ["Dancing in the moonlight"], ["Ooh yeah"]]),
      // Latin tagged as ja
      makeDoc("trk_latin_ja", [["Never gonna give you up"], ["Never gonna let you down"]], "ja"),
      // Non-CJK scripts (Cyrillic, Thai, Arabic, Greek, Hebrew, emoji)
      makeDoc("trk_other_scripts", [
        ["Привет мир"],
        ["สวัสดีครับ"],
        ["مرحبا بالعالم"],
        ["Γεια σου κόσμε"],
        ["שלום עולם"],
        ["♪♫"],
      ]),
      // Pure Korean
      makeDoc("trk_ko", [["안녕하세요"], ["좋아해 같이 가자"], ["사랑해"]]),
      // Mixed Korean + English (some already romanized)
      makeDoc("trk_ko_en", [
        ["Hello baby"],
        ["사랑해요", "saranghaeyo"],
        ["오늘 밤에 같이"],
        ["Tonight we shine"],
        ["영원히"],
      ]),
      // Already-romanized Korean with missing English lines
      makeDoc("trk_ko_done_en_missing", [
        ["사랑해요", "saranghaeyo"],
        ["You are my star"],
        ["고마워요", "gomawoyo"],
      ]),
      // Pure Chinese
      makeDoc("trk_zh", [["无情画"], ["愿为你放下万千的荣华"], ["夜空中最亮的星"]]),
      // Mixed Japanese + English (kana triggers Japanese doc mode)
      makeDoc("trk_ja_en", [
        ["どうしてなの"],
        ["あなたに会いたい"],
        ["ふいに鳴った"],
        ["I miss you tonight"],
        ["Tokyo lights"],
        ["さよなら", "sayonara"],
        ["東京"],
      ]),
      // Mixed Chinese-majority where already-romanized Han lines keep Japanese mode FALSE
      makeDoc("trk_zh_majority_mixed", [
        ["一", "yi"],
        ["二", "er"],
        ["三", "san"],
        ["四", "si"],
        ["五", "wu"],
        ["あいう"],
        ["えおか"],
        ["きくけ"],
      ]),
      // Explicit ja language with Han-only missing line
      makeDoc("trk_ja_lang_han", [["Hello"], ["東京"]], "ja"),
    ];

    for (const doc of cases) {
      const expected = refCleanLyricsDocument(doc);
      const actual = LyricsParser.cleanLyricsDocument(doc, undefined);
      expect(actual).toEqual(expected);
    }

    // Verify romanizeLyricLines is never invoked when no un-romanized Hangul/Kana/Han lines exist.
    const spy = spyOn(Romanizer, "romanizeLyricLines");
    try {
      for (const doc of [
        cases[0]!, // pure Latin
        cases[1]!, // Latin tagged ja
        cases[2]!, // Cyrillic/Thai/Arabic/Greek/Hebrew/emoji
        cases[5]!, // already-romanized Korean + missing English
      ]) {
        LyricsParser.cleanLyricsDocument(doc, undefined);
      }
      expect(spy).toHaveBeenCalledTimes(0);

      // Mixed Korean + English only passes the missing Korean lines.
      LyricsParser.cleanLyricsDocument(cases[4]!, undefined);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(["오늘 밤에 같이", "영원히"], undefined);
    } finally {
      spy.mockRestore();
    }
  });

  it("backfillMissingRomanizations only passes un-romanized CJK/Kana/Hangul lines with ja language", () => {
    const availSpy = spyOn(Romanizer, "isJapaneseKanjiRomanizerAvailable").mockReturnValue(true);
    const romanSpy = spyOn(Romanizer, "romanizeLyricLines").mockImplementation((lines) =>
      lines.map((line) => (line === "Hello" ? undefined : `rom:${line}`)),
    );
    try {
      // Kana-only missing line (no missing Han) still returns null.
      const kanaOnlyMissing = LyricsDocument.make({
        trackId: TrackId.make("trk_bf_kana_only"),
        format: "lrc",
        language: "ja",
        lines: [
          LyricLine.make({
            startMs: 1_000,
            endMs: 2_000,
            text: "悲しみ",
            romanization: "kanashimi",
            voice: "lead",
            words: [],
          }),
          LyricLine.make({
            startMs: 2_000,
            endMs: 3_000,
            text: "どうして",
            voice: "lead",
            words: [],
          }),
          LyricLine.make({
            startMs: 3_000,
            endMs: 4_000,
            text: "Hello",
            voice: "lead",
            words: [],
          }),
        ],
      });
      expect(LyricsParser.backfillMissingRomanizations(kanaOnlyMissing)).toBeNull();
      expect(romanSpy).toHaveBeenCalledTimes(0);

      // Mixed doc with missing Han + missing Kana + already-romanized + Latin + Cyrillic.
      const mixedDoc = LyricsDocument.make({
        trackId: TrackId.make("trk_bf_mixed"),
        format: "lrc",
        lines: [
          LyricLine.make({
            startMs: 1_000,
            endMs: 2_000,
            text: "どうしてなの",
            romanization: "doushitenano",
            voice: "lead",
            words: [],
          }),
          LyricLine.make({
            startMs: 2_000,
            endMs: 3_000,
            text: "あなたに会いたい",
            voice: "lead",
            words: [],
          }),
          LyricLine.make({
            startMs: 3_000,
            endMs: 4_000,
            text: "ふいに",
            voice: "lead",
            words: [],
          }),
          LyricLine.make({
            startMs: 4_000,
            endMs: 5_000,
            text: "さよなら",
            voice: "lead",
            words: [],
          }),
          LyricLine.make({
            startMs: 5_000,
            endMs: 6_000,
            text: "English line",
            voice: "lead",
            words: [],
          }),
          LyricLine.make({
            startMs: 6_000,
            endMs: 7_000,
            text: "Привет",
            voice: "lead",
            words: [],
          }),
        ],
      });
      const updated = LyricsParser.backfillMissingRomanizations(mixedDoc);
      expect(updated).not.toBeNull();
      expect(romanSpy).toHaveBeenCalledTimes(1);
      expect(romanSpy).toHaveBeenCalledWith(["あなたに会いたい", "ふいに", "さよなら"], {
        language: "ja",
      });
      expect(updated?.lines[0]?.romanization).toBe("doushitenano");
      expect(updated?.lines[1]?.romanization).toBe("rom:あなたに会いたい");
      expect(updated?.lines[2]?.romanization).toBe("rom:ふいに");
      expect(updated?.lines[3]?.romanization).toBe("rom:さよなら");
      expect(updated?.lines[4]?.romanization).toBeUndefined();
      expect(updated?.lines[5]?.romanization).toBeUndefined();

      // Non-Japanese Chinese doc returns null without invoking romanizeLyricLines.
      romanSpy.mockClear();
      const zhDoc = LyricsDocument.make({
        trackId: TrackId.make("trk_bf_zh"),
        format: "lrc",
        lines: [
          LyricLine.make({
            startMs: 1_000,
            endMs: 2_000,
            text: "无情画",
            voice: "lead",
            words: [],
          }),
        ],
      });
      expect(LyricsParser.backfillMissingRomanizations(zhDoc)).toBeNull();
      expect(romanSpy).toHaveBeenCalledTimes(0);
    } finally {
      romanSpy.mockRestore();
      availSpy.mockRestore();
    }
  });
});
