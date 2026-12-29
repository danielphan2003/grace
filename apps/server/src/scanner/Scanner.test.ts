import * as BunServices from "@effect/platform-bun/BunServices";
// @effect-diagnostics nodeBuiltinImport:off -- utimesSync preserves audio mtime and ffmpeg synthesizes non-FLAC fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import { describe, expect, it } from "../testing/effectTest.ts";
import { LyricLine, LyricsDocument, TrackId } from "@grace/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as LibraryStore from "../library/LibraryStore.ts";
import { FIXTURES_TRACKS_DIR, makeTestServicesLayer } from "../testing/app.testkit.ts";
import * as AudioQuality from "./AudioQuality.ts";
import * as FlacParser from "./FlacParser.ts";
import * as LibraryScanner from "./LibraryScanner.ts";
import * as LibraryWatcher from "./LibraryWatcher.ts";
import * as LyricsParser from "./LyricsParser.ts";
import * as Romanizer from "./Romanizer.ts";

const runFfmpeg = (args: ReadonlyArray<string>): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Uint8Array) => {
      stderr += Buffer.from(chunk).toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr}`));
    });
  });

const makeColorCover = (color: string, outputPath: string): Promise<void> =>
  runFfmpeg(["-y", "-f", "lavfi", "-i", `color=c=${color}:s=64x64`, "-frames:v", "1", outputPath]);

const makeSineFixture = (options: {
  readonly frequency: number;
  readonly durationSec: number;
  readonly outputPath: string;
  readonly codec: string;
  readonly bitrate?: string;
  readonly quiet?: boolean;
  readonly coverPath?: string;
  readonly coverDisposition?: "v:0" | "v";
  readonly metadata: ReadonlyArray<string>;
}): Promise<void> => {
  const args: Array<string> = [];
  if (options.quiet === true) args.push("-v", "error");
  args.push(
    "-y",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${options.frequency}:duration=${options.durationSec}`,
  );
  if (options.coverPath !== undefined) {
    args.push("-i", options.coverPath, "-map", "0:a", "-map", "1:v");
  }
  args.push("-c:a", options.codec);
  if (options.bitrate !== undefined) args.push("-b:a", options.bitrate);
  if (options.coverPath !== undefined) {
    args.push("-c:v", "mjpeg");
    if (options.coverDisposition === "v:0") {
      args.push("-disposition:v:0", "attached_pic", "-id3v2_version", "3");
    } else {
      args.push("-id3v2_version", "3", "-disposition:v", "attached_pic");
    }
  }
  for (const entry of options.metadata) {
    args.push("-metadata", entry);
  }
  args.push(options.outputPath);
  return runFfmpeg(args);
};

describe("@grace/server/scanner", () => {
  it.effect("parses real FLAC Vorbis comments, ReplayGain 2.0, and embedded cover PNG", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bytes = yield* fs.readFile(path.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac"));
      const parsed = FlacParser.parseFlacMetadata(bytes);

      expect(parsed).toBeDefined();
      expect(parsed?.title).toBe("Grace Note");
      expect(parsed?.artist).toBe("Erid Ensemble");
      expect(parsed?.album).toBe("Tau Ceti Sessions");
      expect(parsed?.trackNumber).toBe(1);
      expect(parsed?.sampleRateHz).toBe(44_100);
      expect(parsed?.bitDepth).toBe(16);
      expect(parsed?.durationMs).toBe(2_000);
      expect(parsed?.replayGainTrackDb).toBeCloseTo(-6.1, 2);
      expect(parsed?.replayGainAlbumDb).toBeCloseTo(-5.8, 2);
      expect(parsed?.replayGainTrackPeak).toBeCloseTo(0.921, 3);
      expect(parsed?.picture?.mimeType).toBe("image/png");
      expect((parsed?.picture?.data.length ?? 0) > 100).toBe(true);
      expect(parsed?.channels).toBe(1);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("fast-paths FLAC quality inspection and falls back cleanly for corrupt headers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = path.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac");
      const fixtureSize = NodeFS.statSync(fixture).size;
      const quality = yield* Effect.promise(() => AudioQuality.inspectAudio(fixture));
      expect(quality).toMatchObject({
        codec: "flac",
        lossless: true,
        bitDepth: 16,
        sampleRateHz: 44_100,
        channels: 1,
        durationMs: 2_000,
        bitrateKbps: Math.round((fixtureSize * 8) / 2_000),
      });

      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-audio-quality-" });
      const original = yield* fs.readFile(fixture);
      const corruptPath = path.join(tempDir, "corrupt.flac");
      const corrupt = new Uint8Array(64);
      corrupt.set(original.subarray(0, 42), 0);
      corrupt[4] = 0x80;
      corrupt[5] = 0;
      corrupt[6] = 0;
      corrupt[7] = 34;
      corrupt.fill(0, 8, 42);
      yield* fs.writeFile(corruptPath, corrupt);
      expect(yield* Effect.promise(() => AudioQuality.inspectAudio(corruptPath))).toBeNull();

      const truncatedPath = path.join(tempDir, "truncated.flac");
      yield* fs.writeFile(truncatedPath, original.subarray(0, 20));
      expect(yield* Effect.promise(() => AudioQuality.inspectAudio(truncatedPath))).toBeNull();
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it("caches pinyin lookups without changing Chinese romanization output", () => {
    const text = "如果我离开三个月 然后我彻底关掉手机";
    const expected = "ru guo wo li kai san ge yue ran hou wo che di guan diao shou ji";
    expect(Romanizer.romanizeLyricLine(text)).toBe(expected);
    for (let i = 0; i < 200; i += 1) {
      expect(Romanizer.romanizeLyricLine(text)).toBe(expected);
      expect(Romanizer.charToPinyin("无")).toBe("wu");
      expect(Romanizer.charToPinyin("情")).toBe("qing");
      expect(Romanizer.charToPinyin("画")).toBe("hua");
      expect(Romanizer.charToPinyin("A")).toBe("");
    }
  });

  it("parses TTML duet/background/romanization/translation and ELRC word timings", () => {
    const ttml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" xml:lang="ja">
  <head>
    <metadata>
      <itunes:translations><translation lang="en"><text for="L1">listening to the stars</text></translation></itunes:translations>
      <itunes:transliterations><transliteration lang="ja-Latn"><text for="L1">hoshi o kiku</text></transliteration></itunes:transliterations>
    </metadata>
  </head>
  <body>
    <div>
      <p begin="00:00.100" end="00:01.000" itunes:key="L1" ttm:agent="v2">
        <span begin="00:00.100" end="00:00.500">星を</span>
        <span begin="00:00.500" end="00:01.000">聴く</span>
        <span ttm:role="x-bg" begin="00:00.600" end="00:01.000">(stars)</span>
      </p>
    </div>
  </body>
</tt>`;
    const doc = LyricsParser.parseTtmlLyrics(TrackId.make("trk_1"), ttml);
    expect(doc.language).toBe("ja");
    expect(doc.lines).toHaveLength(2);
    expect(doc.lines[0]?.voice).toBe("duet");
    expect(doc.lines[0]?.romanization).toBe("hoshi o kiku");
    expect(doc.lines[0]?.translation).toBe("listening to the stars");
    expect(doc.lines[0]?.words).toHaveLength(2);
    expect(doc.lines[1]?.voice).toBe("background");

    const nestedBgTtml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xml:lang="en">
  <body>
    <div>
      <p begin="00:00:45.464" end="00:00:48.898" ttm:agent="v1"><span begin="00:00:45.464" end="00:00:45.771">Stop</span> <span begin="00:00:45.771" end="00:00:46.051">the</span> <span begin="00:00:46.051" end="00:00:46.698">wed</span><span begin="00:00:46.698" end="00:00:47.023">ding</span><span ttm:role="x-bg"><span begin="00:00:47.458" end="00:00:47.732">Ah-</span><span begin="00:00:47.732" end="00:00:47.933">Ah-</span><span begin="00:00:47.933" end="00:00:48.898">Ah</span></span></p>
    </div>
  </body>
</tt>`;
    const nestedDoc = LyricsParser.parseTtmlLyrics(TrackId.make("trk_nested_bg"), nestedBgTtml);
    expect(nestedDoc.lines).toHaveLength(2);
    expect(nestedDoc.lines[0]?.voice).toBe("lead");
    expect(nestedDoc.lines[0]?.text).toBe("Stop the wedding");
    expect(nestedDoc.lines[0]?.startMs).toBe(45_464);
    expect(nestedDoc.lines[0]?.endMs).toBe(47_023);
    expect(nestedDoc.lines[1]?.voice).toBe("background");
    expect(nestedDoc.lines[1]?.text).toBe("Ah-Ah-Ah");
    expect(nestedDoc.lines[1]?.startMs).toBe(47_458);
    expect(nestedDoc.lines[1]?.endMs).toBe(48_898);
    expect(nestedDoc.lines[1]?.words[0]?.parts?.map((part) => part.text)).toEqual([
      "Ah-",
      "Ah-",
      "Ah",
    ]);

    const elrc = `[00:00.10]<00:00.10>First <00:00.45>chord\n[00:01.20]<00:01.20>Second\n`;
    const elrcDoc = LyricsParser.parseLrcLyrics(TrackId.make("trk_2"), elrc, "elrc");
    expect(elrcDoc.lines).toHaveLength(2);
    expect(elrcDoc.lines[0]?.words).toEqual([
      { startMs: 100, endMs: 450, text: "First", spaceBefore: false },
      { startMs: 450, endMs: 1_200, text: "chord", spaceBefore: true },
    ]);
  });

  it("parses namespaced itunes:text romanizations/translations, self-closing tags, and ELRC end tags", () => {
    const itunesTtml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" xml:lang="ko">
  <head>
    <metadata>
      <itunes:iTunesMetadata>
        <itunes:translations>
          <itunes:translation xml:lang="zh-Latn" />
          <itunes:translation xml:lang="en" type="subtitle">
            <itunes:text for="L1">Tell me your wish</itunes:text>
            <itunes:text for="L2">Baby, count 10</itunes:text>
          </itunes:translation>
          <itunes:translation xml:lang="ko-Latn">
            <itunes:text for="L1">sowoneul malhae bwa</itunes:text>
            <itunes:text for="L2">Baby, count 10</itunes:text>
            <itunes:text for="L3">ni mam soge</itunes:text>
          </itunes:translation>
        </itunes:translations>
        <itunes:transliterations>
          <itunes:transliteration xml:lang="ko-Latn">
            <itunes:text for="L1"><itunes:span begin="00:01.000" end="00:01.500">so</itunes:span> <itunes:span begin="00:01.500" end="00:02.000">wo neul</itunes:span>  <itunes:span begin="00:02.000" end="00:02.500">mal hae bwa</itunes:span></itunes:text>
          </itunes:transliteration>
        </itunes:transliterations>
      </itunes:iTunesMetadata>
    </metadata>
  </head>
  <body>
    <div>
      <p begin="00:01.000" end="00:02.500" itunes:key="L1"><span begin="00:01.000" end="00:02.500">소원을 말해 봐</span></p>
      <p begin="00:03.000" end="00:04.000" itunes:key="L2"><span begin="00:03.000" end="00:04.000">Baby, count 10</span></p>
      <p begin="00:04.500" end="00:06.000" itunes:key="L3"><span begin="00:04.500" end="00:06.000">니 맘속에</span></p>
    </div>
  </body>
</tt>`;
    const doc = LyricsParser.parseTtmlLyrics(TrackId.make("trk_itunes_rom"), itunesTtml);
    expect(doc.lines).toHaveLength(3);
    expect(doc.lines[0]?.romanization).toBe("so wo neul mal hae bwa");
    expect(doc.lines[0]?.translation).toBe("Tell me your wish");
    // Identical Latin romanization on an English line is suppressed as redundant.
    expect(doc.lines[1]?.romanization).toBeUndefined();
    expect(doc.lines[1]?.translation).toBe("Baby, count 10");
    // Missing transliteration key falls back to *-Latn translation block.
    expect(doc.lines[2]?.romanization).toBe("ni mam soge");

    const strayZhTtml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xmlns:itunes="http://music.apple.com/lyric-ttml-internal">
  <head>
    <metadata>
      <itunes:iTunesMetadata>
        <itunes:translations>
          <itunes:translation xml:lang="zh">
            <itunes:text for="L1">如果我离开三个月 然后我彻底关掉手机</itunes:text>
          </itunes:translation>
        </itunes:translations>
      </itunes:iTunesMetadata>
    </metadata>
  </head>
  <body>
    <div>
      <p begin="00:01.000" end="00:03.000" itunes:key="L1"><span begin="00:01.000" end="00:03.000">If I left for three months</span></p>
      <p begin="00:03.000" end="00:05.000"><span begin="00:03.000" end="00:05.000">And I turned my phone off</span><span ttm:role="x-translation" xml:lang="zh-Hans">然后我彻底关掉手机</span></p>
    </div>
  </body>
</tt>`;
    const strayZhDoc = LyricsParser.parseTtmlLyrics(TrackId.make("trk_stray_zh"), strayZhTtml);
    expect(strayZhDoc.lines).toHaveLength(2);
    expect(strayZhDoc.lines[0]?.translation).toBeUndefined();
    expect(strayZhDoc.lines[0]?.translations).toEqual({
      zh: "如果我离开三个月 然后我彻底关掉手机",
    });
    expect(strayZhDoc.lines[1]?.translation).toBeUndefined();
    expect(strayZhDoc.lines[1]?.translations).toEqual({
      "zh-hans": "然后我彻底关掉手机",
    });

    const amllKoreanTtml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:amll="http://www.example.com/ns/amll">
  <body>
    <div>
      <p begin="00:01.000" end="00:04.000"><span>그</span> <span>애는</span> <span>너무</span> <span>하루</span> <span>종일</span> <span>잘난</span> <span>척만</span> <span>해요</span></p>
      <p begin="00:04.000" end="00:07.000"><span>저</span> <span>바라는</span> <span>거</span> <span>없어요</span></p>
      <p begin="00:07.000" end="00:09.000"><span>많을</span> <span>것</span> <span>같아</span></p>
      <p begin="00:09.000" end="00:11.000"><span>Ladies</span> <span>and</span> <span>gentlemen</span></p>
      <p begin="00:11.000" end="00:13.000"><span>无情画</span></p>
      <p begin="00:13.000" end="00:15.000"><span>ありがとう</span></p>
      <p begin="00:15.000" end="00:17.000"><span>星を聴く</span></p>
    </div>
  </body>
</tt>`;
    const fallbackDoc = LyricsParser.parseTtmlLyrics(
      TrackId.make("trk_fallback_rom"),
      amllKoreanTtml,
    );
    expect(fallbackDoc.lines[0]?.romanization).toBe(
      "geu aeneun neomu haru jongil jallan cheongman haeyo",
    );
    expect(fallbackDoc.lines[1]?.romanization).toBe("jeo baraneun geo eopseoyo");
    expect(fallbackDoc.lines[2]?.romanization).toBe("maneul geot gata");
    expect(fallbackDoc.lines[3]?.romanization).toBeUndefined();
    expect(fallbackDoc.lines[4]?.romanization).toBe("wu qing hua");
    expect(fallbackDoc.lines[5]?.romanization).toBe("arigatou");
    if (Romanizer.isJapaneseKanjiRomanizerAvailable()) {
      expect(fallbackDoc.lines[6]?.romanization).toBe("hoshi o kiku");
    } else {
      expect(fallbackDoc.lines[6]?.romanization).toBeUndefined();
    }

    const overlapTtml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xml:lang="en">
  <body>
    <div>
      <p begin="00:00:07.339" end="00:00:09.694" ttm:agent="v1"><span begin="00:00:07.339" end="00:00:07.888">Don't</span> <span begin="00:00:07.888" end="00:00:08.600">rush</span> <span ttm:role="x-bg"><span begin="00:00:08.335" end="00:00:08.821">(Don't</span> <span begin="00:00:08.821" end="00:00:09.694">rush)</span></span></p>
    </div>
  </body>
</tt>`;
    const overlapDoc = LyricsParser.parseTtmlLyrics(TrackId.make("trk_overlap"), overlapTtml);
    expect(overlapDoc.lines).toHaveLength(2);
    expect(overlapDoc.lines[0]?.text).toBe("Don't rush");
    expect(overlapDoc.lines[0]?.startMs).toBe(7_339);
    expect(overlapDoc.lines[0]?.endMs).toBe(8_600);
    expect(overlapDoc.lines[1]?.voice).toBe("background");
    expect(overlapDoc.lines[1]?.text).toBe("(Don't rush)");
    expect(overlapDoc.lines[1]?.startMs).toBe(8_335);
    expect(overlapDoc.lines[1]?.endMs).toBe(9_694);

    const elrcTrailing = `[offset:100]\n[00:01.5]<00:01.5>Hold <00:02:00>me<00:02.60>\n[00:08.00]<00:08.00>Later\n`;
    const elrcTrailingDoc = LyricsParser.parseLrcLyrics(
      TrackId.make("trk_elrc_trailing"),
      elrcTrailing,
      "elrc",
    );
    expect(elrcTrailingDoc.lines).toHaveLength(2);
    expect(elrcTrailingDoc.lines[0]?.startMs).toBe(1_400);
    expect(elrcTrailingDoc.lines[0]?.endMs).toBe(2_500);
    expect(elrcTrailingDoc.lines[0]?.words).toEqual([
      { startMs: 1_400, endMs: 1_900, text: "Hold", spaceBefore: false },
      { startMs: 1_900, endMs: 2_500, text: "me", spaceBefore: true },
    ]);

    const multiLrc = `[00:01.00][00:10.00]Chorus\n[00:03.50]\n`;
    const multiDoc = LyricsParser.parseLrcLyrics(TrackId.make("trk_multi_lrc"), multiLrc, "lrc");
    expect(multiDoc.lines).toHaveLength(2);
    expect(multiDoc.lines[0]?.startMs).toBe(1_000);
    expect(multiDoc.lines[0]?.endMs).toBe(3_500);
    expect(multiDoc.lines[1]?.startMs).toBe(10_000);
  });

  it("romanizes Japanese Kanji lyrics, particles, simplified Hanzi typos, and backfills cached docs", () => {
    const japaneseLines = [
      "どうしてなの",
      "悲しみがとまらない",
      "あなたに彼女 会わせたことを",
      "あの日电话が",
      "ふいに鸣ったの",
      "爱がここにないことを",
      "君は東京へ行く",
    ];
    expect(Romanizer.isJapaneseLyricDocument(japaneseLines)).toBe(true);
    expect(Romanizer.isJapaneseLyricDocument(["无情画", "愿为你放下万千的荣华"])).toBe(false);

    if (!Romanizer.isJapaneseKanjiRomanizerAvailable()) return;

    const lrc = japaneseLines
      .map((line, index) => `[00:${String(index * 4 + 1).padStart(2, "0")}.00]${line}`)
      .join("\n");
    const doc = LyricsParser.parseLrcLyrics(TrackId.make("trk_ja_kanji"), `${lrc}\n`, "lrc");
    expect(doc.lines).toHaveLength(japaneseLines.length);
    for (const line of doc.lines) {
      expect(line.romanization).toBeDefined();
      expect(line.romanization).not.toMatch(/[\u3040-\u30ff\u3400-\u9fff]/u);
    }
    expect(doc.lines[1]?.romanization).toContain("kanashimi");
    expect(doc.lines[1]?.romanization).toContain("tomaranai");
    expect(doc.lines[2]?.romanization).toContain("kanojo");
    expect(doc.lines[2]?.romanization).toMatch(/\bo$/u);
    // Simplified Chinese characters inside Japanese lyrics are normalized to Shinjitai before MeCab.
    expect(doc.lines[3]?.romanization).toContain("denwa");
    expect(doc.lines[4]?.romanization).toContain("natta");
    expect(doc.lines[5]?.romanization).toContain("ai");
    // Particle readings は -> wa, へ -> e.
    expect(doc.lines[6]?.romanization).toContain("wa");
    expect(doc.lines[6]?.romanization).toContain("e");

    const staleDoc = LyricsDocument.make({
      trackId: TrackId.make("trk_ja_stale"),
      format: "elrc",
      lines: [
        LyricLine.make({
          startMs: 1_000,
          endMs: 3_000,
          text: "どうしてなの",
          romanization: "doushitenano",
          voice: "lead",
          words: [],
        }),
        LyricLine.make({
          startMs: 4_000,
          endMs: 6_000,
          text: "悲しみがとまらない",
          voice: "lead",
          words: [],
        }),
        LyricLine.make({
          startMs: 7_000,
          endMs: 9_000,
          text: "あの日电话が",
          voice: "lead",
          words: [],
        }),
      ],
    });
    const backfilled = LyricsParser.backfillMissingRomanizations(staleDoc);
    expect(backfilled).not.toBeNull();
    expect(backfilled?.lines[0]?.romanization).toBe("doushitenano");
    expect(backfilled?.lines[1]?.romanization).toContain("kanashimi");
    expect(backfilled?.lines[2]?.romanization).toContain("denwa");
    expect(LyricsParser.backfillMissingRomanizations(backfilled!)).toBeNull();

    const chineseDoc = LyricsDocument.make({
      trackId: TrackId.make("trk_zh_no_backfill"),
      format: "lrc",
      lines: [
        LyricLine.make({
          startMs: 1_000,
          endMs: 3_000,
          text: "无情画",
          voice: "lead",
          words: [],
        }),
      ],
    });
    expect(LyricsParser.backfillMissingRomanizations(chineseDoc)).toBeNull();
  });

  it("groups split syllables and punctuation into word cues while preserving source spacing", () => {
    const ttml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xml:lang="en">
  <body>
    <div>
      <p begin="00:00.000" end="00:02.000">
        <span begin="00:00.000" end="00:00.500">Sa</span><span begin="00:00.500" end="00:01.000">te</span><span begin="00:01.000" end="00:02.000">llite</span>
      </p>
      <p begin="00:02.000" end="00:04.000">
        <span begin="00:02.000" end="00:02.600">你</span><span begin="00:02.600" end="00:03.200">好</span><span begin="00:03.200" end="00:03.400">：</span> <span begin="00:03.400" end="00:04.000">Selena</span>
      </p>
      <p begin="00:04.000" end="00:05.000">
        <span begin="00:04.000" end="00:04.400">Strung</span> <span begin="00:04.400" end="00:04.600">out</span><span begin="00:04.600" end="00:04.700">,</span><span begin="00:04.700" end="00:04.900">a</span> <span begin="00:04.900" end="00:05.000">little</span>
      </p>
    </div>
  </body>
</tt>`;
    const doc = LyricsParser.parseTtmlLyrics(TrackId.make("trk_words"), ttml);
    expect(doc.lines[0]?.text).toBe("Satellite");
    expect(doc.lines[0]?.words).toHaveLength(1);
    expect(doc.lines[0]?.words[0]?.text).toBe("Satellite");
    expect(doc.lines[0]?.words[0]?.parts?.map((part) => part.text)).toEqual(["Sa", "te", "llite"]);
    expect(doc.lines[1]?.text).toBe("你好： Selena");
    expect(doc.lines[1]?.words.map((word) => word.text)).toEqual(["你", "好：", "Selena"]);
    expect(doc.lines[2]?.text).toBe("Strung out, a little");
    expect(doc.lines[2]?.words.map((word) => word.text)).toEqual(["Strung", "out,", "a", "little"]);
    expect(doc.lines[2]?.words[2]?.spaceBefore).toBe(true);

    const elrc = `[00:00.00]<00:00.00>（<00:02.25>Doja <00:04.50>Cat<00:06.76>）<00:09.01>
[00:09.01]<00:09.01>We <00:09.67>hug <00:10.42>and <00:10.57>yes<00:11.14>, <00:11.14>we
[00:12.55]<00:12.55>Uh <00:13.00>- <00:13.50>huh
`;
    const elrcDoc = LyricsParser.parseLrcLyrics(TrackId.make("trk_punct"), elrc, "elrc");
    expect(elrcDoc.lines[0]?.text).toBe("（Doja Cat）");
    expect(elrcDoc.lines[0]?.words.map((word) => word.text)).toEqual(["（Doja", "Cat）"]);
    expect(elrcDoc.lines[1]?.text).toBe("We hug and yes, we");
    expect(elrcDoc.lines[1]?.words.map((word) => word.text)).toEqual([
      "We",
      "hug",
      "and",
      "yes,",
      "we",
    ]);
    expect(elrcDoc.lines[2]?.text).toBe("Uh - huh");
    expect(elrcDoc.lines[2]?.words.map((word) => word.text)).toEqual(["Uh -", "huh"]);
  });

  it("removes lyric credit blocks and title/artist headers", () => {
    const ttml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xml:lang="zh">
  <body>
    <div>
      <p begin="00:00.000" end="00:01.000"><span begin="00:00.000" end="00:00.500">演</span><span begin="00:00.500" end="00:01.000">唱</span><span begin="00:00.800" end="00:00.900">：</span> <span begin="00:00.900" end="00:01.000">Selena</span></p>
      <p begin="00:01.000" end="00:02.000"><span begin="00:01.000" end="00:02.000">You</span></p>
      <p begin="00:02.000" end="00:03.000"><span begin="00:02.000" end="00:03.000">版</span><span begin="00:02.100" end="00:02.200">权</span><span begin="00:02.200" end="00:02.300">声</span><span begin="00:02.300" end="00:02.400">明</span><span begin="00:02.400" end="00:02.500">：</span><span begin="00:02.500" end="00:03.000">不许使用</span></p>
    </div>
  </body>
</tt>`;
    const doc = LyricsParser.parseTtmlLyrics(TrackId.make("trk_clean"), ttml, {
      title: "The Heart Wants What It Wants",
      artists: ["Selena Gomez"],
    });
    expect(doc.lines.map((line) => line.text)).toEqual(["You"]);

    const elrc = `[00:00.21]<00:00.21>I <00:00.28>Wish <00:00.36>（<00:00.43>feat<00:00.50>. <00:00.57>T<00:00.65>.<00:00.72>I<00:00.79>.<00:00.87>） <00:00.94>- <00:01.01>Cher <00:01.09>Lloyd<00:01.17>
[00:01.17]<00:01.17>Ey<00:01.20>, <00:01.20>ha <00:02.76>ha<00:03.90>
[00:10.00]<00:10.00>Written by Taylor Swift
[00:11.00]<00:11.00>All Rights Reserved. Used by Permission.
`;
    const elrcDoc = LyricsParser.parseLrcLyrics(TrackId.make("trk_header"), elrc, "elrc", {
      title: "I Wish",
      artists: ["Cher Lloyd", "T.I."],
    });
    expect(elrcDoc.lines.map((line) => line.text)).toEqual(["Ey, ha ha"]);
  });

  it("detects TTML from extensions or raw XML and flags poisoned plain TTML docs", () => {
    const betterLyricsTtml = `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" xmlns:ns1="http://www.w3.org/ns/ttml#parameter" xmlns:ns3="https://composer.betterlyrics.org/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" ns1:timeBase="media" xml:lang="en" itunes:timing="Word" ns3:timing="Word">
  <head>
    <metadata>
      <ttm:title>the cure</ttm:title>
      <ns3:meta key="artists" value="Olivia Rodrigo" />
    </metadata>
  </head>
  <body>
    <div>
      <p begin="00:05.000" end="00:08.000"><span begin="00:05.000" end="00:06.000">first</span> <span begin="00:06.200" end="00:08.000">line</span></p>
    </div>
  </body>
</tt>`;
    expect(LyricsParser.detectLyricsFormat(betterLyricsTtml, ".ttml")).toBe("ttml");
    expect(LyricsParser.detectLyricsFormat(betterLyricsTtml, undefined)).toBe("ttml");
    expect(LyricsParser.detectLyricsFormat(betterLyricsTtml, "plain")).toBe("ttml");
    expect(LyricsParser.detectLyricsFormat("[01:12.50]Later verse", undefined)).toBe("lrc");
    expect(LyricsParser.detectLyricsFormat("[00:01.00]<00:01.00>Word", undefined)).toBe("elrc");
    expect(LyricsParser.detectLyricsFormat("Just plain lyrics", undefined)).toBe("plain");

    const parsed = LyricsParser.parseLyricsByFormat(
      TrackId.make("trk_bl"),
      "plain",
      betterLyricsTtml,
    );
    expect(parsed.format).toBe("ttml");
    expect(parsed.lines.map((line) => line.text)).toEqual(["first line"]);
    expect(parsed.lines[0]?.words.map((word) => word.text)).toEqual(["first", "line"]);

    const poisoned = LyricsDocument.make({
      trackId: TrackId.make("trk_poison"),
      format: "plain",
      lines: betterLyricsTtml
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((text) =>
          LyricLine.make({
            startMs: 0,
            endMs: 0,
            text,
            voice: "lead",
            words: [],
          }),
        ),
    });
    expect(LyricsParser.isPoisonedPlainLyricsDocument(poisoned)).toBe(true);
    expect(LyricsParser.isPoisonedPlainLyricsDocument(parsed)).toBe(false);

    const poisonedLrc = LyricsDocument.make({
      trackId: TrackId.make("trk_poison_lrc"),
      format: "plain",
      lines: [
        LyricLine.make({
          startMs: 0,
          endMs: 0,
          text: "[00:02.60]Ladies and gentlemen",
          voice: "lead",
          words: [],
        }),
        LyricLine.make({
          startMs: 0,
          endMs: 0,
          text: "[00:04.77]Welcome to the show-off",
          voice: "lead",
          words: [],
        }),
      ],
    });
    expect(LyricsParser.isPoisonedPlainLyricsDocument(poisonedLrc)).toBe(true);
    const repairedLrc = LyricsParser.parseLyricsByFormat(
      TrackId.make("trk_poison_lrc"),
      "plain",
      "[00:02.60]Ladies and gentlemen\n[00:04.77]Welcome to the show-off",
    );
    expect(repairedLrc.format).toBe("lrc");
    expect(repairedLrc.lines.map((line) => line.text)).toEqual([
      "Ladies and gentlemen",
      "Welcome to the show-off",
    ]);
    expect(repairedLrc.lines[0]?.startMs).toBe(2600);
    expect(LyricsParser.isPoisonedPlainLyricsDocument(repairedLrc)).toBe(false);
    expect(LyricsParser.hasWordTiming(parsed)).toBe(true);
    expect(LyricsParser.hasWordTiming(repairedLrc)).toBe(false);
  });

  it("classifies timingSource for aligned, provider, and plain lyrics", () => {
    const alignedElrc = `[re:music-align mms-1b300m-htdemucs-2 abc123]
[00:01.00]<00:01.00>First <00:01.50>word
[00:03.00]<00:03.00>Second <00:03.40>line
`;
    const alignedDoc = LyricsParser.parseLrcLyrics(TrackId.make("trk_al_1"), alignedElrc, "elrc");
    expect(alignedDoc.timingSource).toBe("aligned");

    const alignedUpper = `[RE:Music-Align v2 deadbeef]\n[00:01.00]<00:01.00>Hi <00:01.40>there\n`;
    expect(
      LyricsParser.parseLrcLyrics(TrackId.make("trk_al_2"), alignedUpper, "elrc").timingSource,
    ).toBe("aligned");

    const alignedFallbackOnly = `[re:music-align mms-1b300m-htdemucs-2 abc123]\n[00:01.00]Line only\n`;
    expect(
      LyricsParser.parseLrcLyrics(TrackId.make("trk_al_3"), alignedFallbackOnly, "elrc")
        .timingSource,
    ).toBe("provider");

    const providerElrc = `[re:LrcLib]\n[00:01.00]<00:01.00>Provider <00:01.50>word\n`;
    expect(
      LyricsParser.parseLrcLyrics(TrackId.make("trk_pr_1"), providerElrc, "elrc").timingSource,
    ).toBe("provider");

    const providerLrc = `[00:01.00]Line synced only\n`;
    expect(
      LyricsParser.parseLrcLyrics(TrackId.make("trk_pr_2"), providerLrc, "lrc").timingSource,
    ).toBe("provider");

    const alignedTtmlAttr = `<tt xml:lang="en" grace:aligned="true"><body><div><p begin="00:01.000" end="00:02.000"><span begin="00:01.000" end="00:01.500">Hello</span></p></div></body></tt>`;
    expect(
      LyricsParser.parseTtmlLyrics(TrackId.make("trk_ttml_al_1"), alignedTtmlAttr).timingSource,
    ).toBe("aligned");

    const alignedTtmlMeta = `<tt xml:lang="en"><head><metadata><meta key="timingSource" value="music-align" /></metadata></head><body><div><p begin="00:01.000" end="00:02.000">Hello</p></div></body></tt>`;
    expect(
      LyricsParser.parseTtmlLyrics(TrackId.make("trk_ttml_al_2"), alignedTtmlMeta).timingSource,
    ).toBe("aligned");

    const providerTtmlFalse = `<tt xml:lang="en" grace:aligned="false"><body><div><p begin="00:01.000" end="00:02.000">music-align in lyric body</p></div></body></tt>`;
    expect(
      LyricsParser.parseTtmlLyrics(TrackId.make("trk_ttml_pr"), providerTtmlFalse).timingSource,
    ).toBe("provider");

    const plainDoc = LyricsParser.parseLyricsByFormat(
      TrackId.make("trk_plain"),
      "plain",
      "Just plain lyrics",
    );
    expect(plainDoc.timingSource).toBeUndefined();
  });

  it.effect(
    "scans fixtures incrementally, skips unchanged files, and removes deleted tracks cleanly",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-scan-test-" });
        for (const file of [
          "01-grace-note.flac",
          "01-grace-note.ttml",
          "02-tau-ceti-dawn.flac",
          "02-tau-ceti-dawn.elrc",
          "cover.png",
        ]) {
          yield* fs.copyFile(path.join(FIXTURES_TRACKS_DIR, file), path.join(tempDir, file));
        }

        const layer = makeTestServicesLayer({ musicDir: tempDir });
        yield* Effect.gen(function* () {
          const scanner = yield* LibraryScanner.LibraryScanner;
          const store = yield* LibraryStore.LibraryStore;

          const first = yield* scanner.scanNow();
          expect(first.scannedFiles).toBe(2);
          expect(first.indexedTracks).toBe(2);
          expect(first.skippedUnchanged).toBe(0);
          expect(first.lyricsIndexed).toBe(2);
          expect(first.coversExtracted).toBeGreaterThanOrEqual(1);

          const second = yield* scanner.scanNow();
          expect(second.indexedTracks).toBe(0);
          expect(second.skippedUnchanged).toBe(2);

          const tracks = yield* store.searchTracks("");
          expect(tracks).toHaveLength(2);
          const firstTrack = tracks[0];
          expect(firstTrack?.coverHash).toBeDefined();
          if (firstTrack !== undefined) {
            const lyrics = yield* store.getLyrics(firstTrack.id);
            expect(Option.isSome(lyrics)).toBe(true);
            if (firstTrack.coverHash !== undefined) {
              const cover = yield* store.getCover(firstTrack.coverHash);
              expect(Option.isSome(cover)).toBe(true);
            }
          }

          // Delete one file and verify background DrainableWorker scan removes it cleanly.
          yield* fs.remove(path.join(tempDir, "02-tau-ceti-dawn.flac"));
          expect(yield* scanner.enqueueScan()).toBe(true);
          yield* scanner.drain;

          const remaining = yield* store.searchTracks("");
          expect(remaining).toHaveLength(1);
          const delta = yield* store.syncDelta(first.syncCursor);
          expect(delta.removedTrackIds).toHaveLength(1);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("refreshes sidecars and folder or embedded covers without audio stat changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-scan-freshness-" });
      for (const file of ["01-grace-note.flac", "02-tau-ceti-dawn.flac", "cover.png"]) {
        yield* fs.copyFile(path.join(FIXTURES_TRACKS_DIR, file), path.join(tempDir, file));
      }

      const layer = makeTestServicesLayer({ musicDir: tempDir });
      yield* Effect.gen(function* () {
        const scanner = yield* LibraryScanner.LibraryScanner;
        const store = yield* LibraryStore.LibraryStore;
        const sidecarPath = path.join(tempDir, "02-tau-ceti-dawn.lrc");
        const coverPath = path.join(tempDir, "cover.png");
        const embeddedPath = path.join(tempDir, "01-grace-note.flac");

        yield* scanner.scanNow();
        const initialTracks = yield* store.searchTracks("");
        const tauTrack = initialTracks.find((track) => track.title === "Tau Ceti Dawn");
        const embeddedTrack = initialTracks.find((track) => track.title === "Grace Note");
        expect(tauTrack?.coverHash).toBeDefined();
        expect(tauTrack).toBeDefined();
        expect(embeddedTrack?.coverHash).toBeDefined();

        yield* fs.writeFileString(sidecarPath, "[00:00.00]added");
        const added = yield* scanner.scanNow();
        expect(added.indexedTracks).toBe(1);
        expect(Option.isSome(yield* store.getLyrics(tauTrack!.id))).toBe(true);

        yield* fs.writeFileString(sidecarPath, "[00:00.00]edited");
        expect((yield* scanner.scanNow()).indexedTracks).toBe(1);
        yield* fs.remove(sidecarPath);
        expect((yield* scanner.scanNow()).indexedTracks).toBe(1);
        expect(Option.isSome(yield* store.getLyrics(tauTrack!.id))).toBe(false);

        const oldFolderHash = tauTrack?.coverHash;
        const oldCover = yield* fs.readFile(coverPath);
        const changedCover = new Uint8Array(oldCover.length);
        changedCover.set(oldCover);
        changedCover[changedCover.length - 1] = changedCover.at(-1)! ^ 0xff;
        yield* fs.writeFile(coverPath, changedCover);
        expect((yield* scanner.scanNow()).indexedTracks).toBe(1);
        const refreshedFolderTrack = (yield* store.searchTracks("")).find(
          (track) => track.id === tauTrack?.id,
        );
        expect(refreshedFolderTrack?.coverHash).not.toBe(oldFolderHash);

        const audioStat = NodeFS.statSync(embeddedPath);
        const audio = yield* fs.readFile(embeddedPath);
        const pngStart = audio.findIndex(
          (byte, index) => byte === 0x89 && audio[index + 1] === 0x50,
        );
        expect(pngStart).toBeGreaterThanOrEqual(0);
        const changedAudio = new Uint8Array(audio);
        changedAudio[pngStart + 32] = changedAudio[pngStart + 32]! ^ 0xff;
        yield* fs.writeFile(embeddedPath, changedAudio);
        NodeFS.utimesSync(embeddedPath, audioStat.atimeMs / 1000, (audioStat.mtimeMs - 1) / 1000);
        expect(NodeFS.statSync(embeddedPath).size).toBe(audioStat.size);
        expect((yield* scanner.scanNow()).indexedTracks).toBe(1);
        const refreshedEmbeddedTrack = (yield* store.searchTracks("")).find(
          (track) => track.id === embeddedTrack?.id,
        );
        expect(refreshedEmbeddedTrack?.coverHash).not.toBe(embeddedTrack?.coverHash);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "probes non-FLAC metadata with ffprobe and preserves audioUpdatedAtMs across sidecar edits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-scan-nonflac-" });
        const opusPath = path.join(tempDir, "03-solar-drift.opus");
        const sidecarPath = path.join(tempDir, "03-solar-drift.lrc");

        yield* Effect.promise(() =>
          makeSineFixture({
            frequency: 523.25,
            durationSec: 2,
            codec: "libopus",
            bitrate: "96k",
            quiet: true,
            metadata: [
              "title=Solar Drift",
              "artist=Kepler Quartet",
              "album=Outer Rim",
              "track=3/9",
              "disc=1/2",
            ],
            outputPath: opusPath,
          }),
        );

        const expectedAudioUpdatedAtMs = Math.trunc(NodeFS.statSync(opusPath).mtimeMs);
        const layer = makeTestServicesLayer({ musicDir: tempDir });

        yield* Effect.gen(function* () {
          const scanner = yield* LibraryScanner.LibraryScanner;
          const store = yield* LibraryStore.LibraryStore;

          const first = yield* scanner.scanNow();
          expect(first.scannedFiles).toBe(1);
          expect(first.indexedTracks).toBe(1);

          const tracks = yield* store.searchTracks("");
          expect(tracks).toHaveLength(1);
          const initial = tracks[0];
          expect(initial).toBeDefined();
          if (initial === undefined) return;

          expect(initial.codec).toBe("opus");
          expect(initial.durationMs).toBeGreaterThanOrEqual(1_900);
          expect(initial.title).toBe("Solar Drift");
          expect(initial.artist).toBe("Kepler Quartet");
          expect(initial.album).toBe("Outer Rim");
          expect(initial.trackNumber).toBe(3);
          expect(initial.discNumber).toBe(1);
          expect(initial.sampleRateHz).toBe(48_000);
          expect(initial.audioUpdatedAtMs).toBe(expectedAudioUpdatedAtMs);

          // Advance TestClock so updatedAtMs increases on sidecar edit.
          yield* TestClock.adjust("10 millis");
          yield* fs.writeFileString(sidecarPath, "[00:00.50]Drifting past Jupiter\n");

          const second = yield* scanner.scanNow();
          expect(second.indexedTracks).toBe(1);

          const refreshedOpt = yield* store.getTrack(initial.id);
          expect(Option.isSome(refreshedOpt)).toBe(true);
          if (Option.isSome(refreshedOpt)) {
            const refreshed = refreshedOpt.value;
            expect(refreshed.hasLyrics).toBe(true);
            expect(refreshed.updatedAtMs).toBeGreaterThan(initial.updatedAtMs);
            expect(refreshed.audioUpdatedAtMs).toBe(initial.audioUpdatedAtMs);
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "uses MP3 metadata duration when available and falls back to packet duration when absent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-scan-mp3-duration-" });
        const normalPath = path.join(tempDir, "01-normal.mp3");
        const fallbackPath = path.join(tempDir, "02-fallback.mp3");
        yield* Effect.promise(() =>
          Promise.all([
            makeSineFixture({
              frequency: 440,
              durationSec: 2,
              codec: "libmp3lame",
              bitrate: "128k",
              quiet: true,
              metadata: ["title=Normal MP3", "artist=Duration Test"],
              outputPath: normalPath,
            }),
            makeSineFixture({
              frequency: 520,
              durationSec: 2,
              codec: "libmp3lame",
              bitrate: "128k",
              quiet: true,
              metadata: ["title=Fallback MP3", "artist=Duration Test"],
              outputPath: fallbackPath,
            }),
          ]),
        );

        const fallbackBytes = yield* fs.readFile(fallbackPath);
        const head = new TextDecoder("latin1").decode(
          fallbackBytes.subarray(0, Math.min(fallbackBytes.length, 4096)),
        );
        const infoOffset = head.indexOf("Info");
        const xingOffset = head.indexOf("Xing");
        const headerOffset = infoOffset >= 0 ? infoOffset : xingOffset;
        expect(headerOffset).toBeGreaterThanOrEqual(0);
        const patched = new Uint8Array(fallbackBytes);
        patched.set([0x58, 0x69, 0x6e, 0x67], headerOffset);
        patched.fill(0, headerOffset + 4, headerOffset + 8);
        yield* fs.writeFile(fallbackPath, patched);

        const layer = makeTestServicesLayer({ musicDir: tempDir });
        yield* Effect.gen(function* () {
          const scanner = yield* LibraryScanner.LibraryScanner;
          const store = yield* LibraryStore.LibraryStore;
          const summary = yield* scanner.scanNow();
          expect(summary.indexedTracks).toBe(2);
          const tracks = yield* store.searchTracks("");
          expect(tracks).toHaveLength(2);
          for (const track of tracks) {
            expect(track.codec).toBe("mp3");
            expect(track.durationMs).toBeGreaterThanOrEqual(1_900);
            expect(track.durationMs).toBeLessThan(2_200);
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("extracts embedded cover art from MP3 tracks and skips unchanged rescans", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-scan-mp3-cover-" });
      const coverFixture = path.resolve(
        import.meta.dirname,
        "../../../../fixtures/tracks/cover.png",
      );
      const mp3Path = path.join(tempDir, "01-still-falling.mp3");

      yield* Effect.promise(() =>
        makeSineFixture({
          frequency: 440,
          durationSec: 2,
          codec: "libmp3lame",
          bitrate: "128k",
          quiet: true,
          coverPath: coverFixture,
          coverDisposition: "v:0",
          metadata: [
            "title=Still Falling for You",
            "artist=Ellie Goulding",
            "album=Still Falling for You",
          ],
          outputPath: mp3Path,
        }),
      );

      const layer = makeTestServicesLayer({ musicDir: tempDir });
      yield* Effect.gen(function* () {
        const scanner = yield* LibraryScanner.LibraryScanner;
        const store = yield* LibraryStore.LibraryStore;

        const first = yield* scanner.scanNow();
        expect(first.scannedFiles).toBe(1);
        expect(first.indexedTracks).toBe(1);
        expect(first.coversExtracted).toBe(1);

        const tracks = yield* store.searchTracks("Still Falling");
        expect(tracks).toHaveLength(1);
        const track = tracks[0];
        expect(track?.codec).toBe("mp3");
        expect(track?.coverHash).toBeDefined();
        if (track?.coverHash !== undefined) {
          const cover = yield* store.getCover(track.coverHash);
          expect(Option.isSome(cover)).toBe(true);
          if (Option.isSome(cover)) {
            expect(cover.value.data.byteLength).toBeGreaterThan(0);
          }
        }

        const second = yield* scanner.scanNow();
        expect(second.indexedTracks).toBe(0);
        expect(second.skippedUnchanged).toBe(1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "inherits album cover art across tracks, updates when sibling cover changes, clears on removal, and skips generic buckets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-album-cover-" });
        const albumDir = path.join(tempDir, "Bruno Mars", "24K Magic");
        const singlesDir = path.join(tempDir, "Bruno Mars", "Singles");
        yield* fs.makeDirectory(albumDir, { recursive: true });
        yield* fs.makeDirectory(singlesDir, { recursive: true });

        const redCover = path.join(tempDir, "red.jpg");
        const greenCover = path.join(tempDir, "green.jpg");
        const blueCover = path.join(tempDir, "blue.jpg");
        yield* Effect.promise(() =>
          Promise.all([
            makeColorCover("red", redCover),
            makeColorCover("green", greenCover),
            makeColorCover("blue", blueCover),
          ]),
        );

        const untaggedTrackPath = path.join(albumDir, "01 - 24k Magic.mp3");
        const siblingTrackPath = path.join(singlesDir, "That's What I Like.mp3");
        const singleWithCoverPath = path.join(singlesDir, "Loose A.mp3");
        const singleNoCoverPath = path.join(singlesDir, "Loose B.mp3");

        yield* Effect.promise(() =>
          Promise.all([
            makeSineFixture({
              frequency: 440,
              durationSec: 1,
              codec: "libmp3lame",
              metadata: ["title=24k Magic", "artist=Bruno Mars", "album=24K Magic"],
              outputPath: untaggedTrackPath,
            }),
            makeSineFixture({
              frequency: 520,
              durationSec: 1,
              codec: "libmp3lame",
              coverPath: redCover,
              metadata: ["title=That's What I Like", "artist=Bruno Mars", "album=24K Magic"],
              outputPath: siblingTrackPath,
            }),
            makeSineFixture({
              frequency: 600,
              durationSec: 1,
              codec: "libmp3lame",
              coverPath: blueCover,
              metadata: ["title=Loose A", "artist=Bruno Mars", "album=Singles"],
              outputPath: singleWithCoverPath,
            }),
            makeSineFixture({
              frequency: 660,
              durationSec: 1,
              codec: "libmp3lame",
              metadata: ["title=Loose B", "artist=Bruno Mars", "album=Singles"],
              outputPath: singleNoCoverPath,
            }),
          ]),
        );

        const layer = makeTestServicesLayer({ musicDir: tempDir });
        yield* Effect.gen(function* () {
          const scanner = yield* LibraryScanner.LibraryScanner;
          const store = yield* LibraryStore.LibraryStore;

          const first = yield* scanner.scanNow();
          expect(first.scannedFiles).toBe(4);

          const [track24k] = yield* store.searchTracks("24k Magic");
          const [sibling] = yield* store.searchTracks("That's What I Like");
          const [looseA] = yield* store.searchTracks("Loose A");
          const [looseB] = yield* store.searchTracks("Loose B");

          expect(sibling?.coverHash).toBeDefined();
          expect(track24k?.coverHash).toBe(sibling?.coverHash);
          expect(looseA?.coverHash).toBeDefined();
          expect(looseB?.coverHash).toBeUndefined();

          // Unchanged rescan produces zero churn.
          const second = yield* scanner.scanNow();
          expect(second.indexedTracks).toBe(0);
          expect(second.skippedUnchanged).toBe(4);

          // Replacing the sibling's cover propagates the new hash to the inheriting track.
          const beforeUpdateCursor = second.syncCursor;
          yield* Effect.promise(() =>
            makeSineFixture({
              frequency: 520,
              durationSec: 1,
              codec: "libmp3lame",
              coverPath: greenCover,
              metadata: ["title=That's What I Like", "artist=Bruno Mars", "album=24K Magic"],
              outputPath: siblingTrackPath,
            }),
          );
          const nextTimeSec = (NodeFS.statSync(siblingTrackPath).mtimeMs + 5_000) / 1000;
          NodeFS.utimesSync(siblingTrackPath, nextTimeSec, nextTimeSec);

          const third = yield* scanner.scanNow();
          expect(third.syncCursor).toBeGreaterThan(beforeUpdateCursor);
          const [track24kUpdated] = yield* store.searchTracks("24k Magic");
          const [siblingUpdated] = yield* store.searchTracks("That's What I Like");
          expect(siblingUpdated?.coverHash).toBeDefined();
          expect(siblingUpdated?.coverHash).not.toBe(sibling?.coverHash);
          expect(track24kUpdated?.coverHash).toBe(siblingUpdated?.coverHash);

          // Removing the sibling clears the inherited cover and prunes the orphaned asset.
          const greenHash = siblingUpdated?.coverHash;
          yield* fs.remove(siblingTrackPath);
          const fourth = yield* scanner.scanNow();
          expect(fourth.removedTracks).toBe(1);
          const [track24kCleared] = yield* store.searchTracks("24k Magic");
          expect(track24kCleared?.coverHash).toBeUndefined();
          if (greenHash !== undefined) {
            expect(Option.isNone(yield* store.getCover(greenHash))).toBe(true);
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it("filters and debounces music directory watcher events", () => {
    expect(LibraryWatcher.shouldTriggerLibraryScan("Ellie/Still Falling.mp3")).toBe(true);
    expect(LibraryWatcher.shouldTriggerLibraryScan("Artist/Album/track.ttml")).toBe(true);
    expect(LibraryWatcher.shouldTriggerLibraryScan("Artist/Album/cover.jpg")).toBe(true);
    expect(LibraryWatcher.shouldTriggerLibraryScan("NewAlbum")).toBe(true);
    expect(LibraryWatcher.shouldTriggerLibraryScan(undefined)).toBe(true);
    expect(LibraryWatcher.shouldTriggerLibraryScan("track.flac.part")).toBe(false);
    expect(LibraryWatcher.shouldTriggerLibraryScan(".DS_Store")).toBe(false);
    expect(LibraryWatcher.shouldTriggerLibraryScan("notes.pdf")).toBe(false);

    interface ScheduledTimer {
      readonly delayMs: number;
      readonly callback: () => void;
      cancelled: boolean;
    }
    let listener: ((eventType: string, filename: string | Buffer | null) => void) | undefined;
    const timers: Array<ScheduledTimer> = [];
    let triggers = 0;
    let closes = 0;
    const handle = LibraryWatcher.startMusicDirWatcher({
      dir: "/music",
      debounceMs: 10,
      onTrigger: () => {
        triggers += 1;
      },
      deps: {
        watch: (_dir, _options, watchListener) => {
          listener = watchListener;
          return {
            on: () => undefined,
            close: () => {
              closes += 1;
            },
          };
        },
        schedule: (callback, delayMs) => {
          const timer: ScheduledTimer = { callback, delayMs, cancelled: false };
          timers.push(timer);
          return () => {
            timer.cancelled = true;
          };
        },
      },
    });
    expect(handle).toBeDefined();
    const notify = listener;
    expect(notify).toBeDefined();
    if (notify === undefined) return;
    notify("rename", "Artist/01.mp3");
    notify("rename", "Artist/02.mp3");
    notify("rename", "notes.pdf");
    notify("rename", "Artist/03.lrc");
    expect(timers.map((timer) => timer.delayMs)).toEqual([50, 50, 50]);
    expect(timers.map((timer) => timer.cancelled)).toEqual([true, true, false]);
    for (const timer of timers) {
      if (!timer.cancelled) timer.callback();
    }
    expect(triggers).toBe(1);
    notify("rename", "Artist/04.mp3");
    const pending = timers[3];
    expect(pending?.delayMs).toBe(50);
    handle?.close();
    expect(pending?.cancelled).toBe(true);
    expect(closes).toBe(1);

    let watchError: unknown;
    const failed = LibraryWatcher.startMusicDirWatcher({
      dir: "/music",
      debounceMs: 10,
      onTrigger: () => undefined,
      onError: (error) => {
        watchError = error;
      },
      deps: {
        watch: () => {
          throw new Error("watch failed");
        },
      },
    });
    expect(failed).toBeUndefined();
    expect(String(watchError)).toContain("watch failed");
  });

  it.effect(
    "splits multi-artist collaborations without breaking literal commas and indexes each artist",
    () =>
      Effect.gen(function* () {
        expect(FlacParser.normalizeArtists(["The Weeknd;Ariana Grande"])).toEqual([
          "The Weeknd",
          "Ariana Grande",
        ]);
        expect(FlacParser.normalizeArtists(["Tyler, The Creator"])).toEqual(["Tyler, The Creator"]);
        expect(FlacParser.normalizeArtists(["The Weeknd", "Ariana Grande", "the weeknd"])).toEqual([
          "The Weeknd",
          "Ariana Grande",
        ]);
        expect(
          FlacParser.normalizeArtists(["tlinh & 2pillz"], {
            knownArtists: new Set(["tlinh", "2pillz"]),
          }),
        ).toEqual(["tlinh", "2pillz"]);
        expect(
          FlacParser.normalizeArtists(["Selena Gomez & The Scene"], {
            knownArtists: new Set(["selena gomez"]),
          }),
        ).toEqual(["Selena Gomez & The Scene"]);
        expect(FlacParser.normalizeArtists(["A feat. B"])).toEqual(["A", "B"]);

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-scan-artists-" });
        const collabPath = path.join(tempDir, "01-save-your-tears.mp3");
        const commaPath = path.join(tempDir, "02-earfquake.flac");
        const mbPath = path.join(tempDir, "03-best-lover.flac");

        yield* Effect.promise(() =>
          Promise.all([
            makeSineFixture({
              frequency: 440,
              durationSec: 1,
              codec: "libmp3lame",
              quiet: true,
              metadata: [
                "title=Save Your Tears (Remix)",
                "artist=The Weeknd;Ariana Grande",
                "album=After Hours",
              ],
              outputPath: collabPath,
            }),
            makeSineFixture({
              frequency: 520,
              durationSec: 1,
              codec: "flac",
              quiet: true,
              metadata: ["title=EARFQUAKE", "artist=Tyler, The Creator", "album=IGOR"],
              outputPath: commaPath,
            }),
            makeSineFixture({
              frequency: 600,
              durationSec: 1,
              codec: "flac",
              quiet: true,
              metadata: [
                "title=Best Lover",
                "artist=88rising & BIBI",
                "artists=88rising;BIBI",
                "album=Head In The Clouds",
              ],
              outputPath: mbPath,
            }),
          ]),
        );

        const layer = makeTestServicesLayer({ musicDir: tempDir });
        yield* Effect.gen(function* () {
          const scanner = yield* LibraryScanner.LibraryScanner;
          const store = yield* LibraryStore.LibraryStore;

          const result = yield* scanner.scanNow();
          expect(result.indexedTracks).toBe(3);

          const [collab] = yield* store.searchTracks("Save Your Tears");
          expect(collab?.artist).toBe("The Weeknd, Ariana Grande");
          expect(collab?.artists).toEqual(["The Weeknd", "Ariana Grande"]);

          const [comma] = yield* store.searchTracks("EARFQUAKE");
          expect(comma?.artist).toBe("Tyler, The Creator");
          expect(comma?.artists).toEqual(["Tyler, The Creator"]);

          const [mb] = yield* store.searchTracks("Best Lover");
          expect(mb?.artist).toBe("88rising, BIBI");
          expect(mb?.artists).toEqual(["88rising", "BIBI"]);

          const artists = yield* store.listArtists();
          expect(artists.map((entry) => entry.name)).toEqual([
            "88rising",
            "Ariana Grande",
            "BIBI",
            "The Weeknd",
            "Tyler, The Creator",
          ]);

          const arianaAlbums = yield* store.listAlbums("Ariana Grande");
          expect(arianaAlbums.map((album) => album.name)).toEqual(["After Hours"]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "targeted scanPaths handles modified, added, and deleted files, sidecars, covers, traversal, and LIKE special characters",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-scan-paths-" });
        for (const file of [
          "01-grace-note.flac",
          "01-grace-note.ttml",
          "02-tau-ceti-dawn.flac",
          "cover.png",
        ]) {
          yield* fs.copyFile(path.join(FIXTURES_TRACKS_DIR, file), path.join(tempDir, file));
        }
        const specialDir = path.join(tempDir, "100%_hits");
        const decoyDir = path.join(tempDir, "1000Xhits");
        yield* fs.makeDirectory(specialDir, { recursive: true });
        yield* fs.makeDirectory(decoyDir, { recursive: true });
        yield* fs.copyFile(
          path.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac"),
          path.join(specialDir, "02-tau-ceti-dawn.flac"),
        );
        yield* fs.copyFile(
          path.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac"),
          path.join(decoyDir, "02-tau-ceti-dawn.flac"),
        );

        const layer = makeTestServicesLayer({ musicDir: tempDir });
        yield* Effect.gen(function* () {
          const scanner = yield* LibraryScanner.LibraryScanner;
          const store = yield* LibraryStore.LibraryStore;

          const first = yield* scanner.scanNow();
          expect(first.scannedFiles).toBe(4);
          expect(first.indexedTracks).toBeGreaterThanOrEqual(4);

          const specialRows = yield* store.listTrackIndexByFilePathPrefix("100%_hits/");
          expect(specialRows).toHaveLength(1);
          const decoyRows = yield* store.listTrackIndexByFilePathPrefix("1000Xhits/");
          expect(decoyRows).toHaveLength(1);
          const exactRow = yield* store.getTrackIndexByFilePath("100%_hits/02-tau-ceti-dawn.flac");
          expect(Option.isSome(exactRow)).toBe(true);

          const rootAudio = path.join(tempDir, "02-tau-ceti-dawn.flac");
          const audioStat = NodeFS.statSync(rootAudio);
          NodeFS.utimesSync(
            rootAudio,
            audioStat.atimeMs / 1000,
            (audioStat.mtimeMs + 5_000) / 1000,
          );
          const modified = yield* scanner.scanPaths(["02-tau-ceti-dawn.flac"]);
          expect(modified.summary.scannedFiles).toBe(1);
          expect(modified.summary.indexedTracks).toBe(1);
          expect(modified.summary.skippedUnchanged).toBe(0);
          const rootId = modified.trackIdsByPath.get("02-tau-ceti-dawn.flac");
          expect(rootId).toBeDefined();
          if (rootId === undefined) return;

          const newAudioPath = path.join(tempDir, "03-new-arrival.flac");
          yield* fs.copyFile(path.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac"), newAudioPath);
          const added = yield* scanner.scanPaths(["03-new-arrival.flac"]);
          expect(added.summary.scannedFiles).toBe(1);
          expect(added.summary.indexedTracks).toBeGreaterThanOrEqual(1);
          const addedId = added.trackIdsByPath.get("03-new-arrival.flac");
          expect(addedId).toBeDefined();
          if (addedId !== undefined) {
            expect(Option.isSome(yield* store.getTrack(addedId))).toBe(true);
          }

          yield* fs.remove(newAudioPath);
          const deleted = yield* scanner.scanPaths(["03-new-arrival.flac"]);
          expect(deleted.summary.removedTracks).toBe(1);
          expect(deleted.summary.scannedFiles).toBe(0);
          if (addedId !== undefined) {
            expect(Option.isNone(yield* store.getTrack(addedId))).toBe(true);
          }

          const sidecarPath = path.join(tempDir, "02-tau-ceti-dawn.lrc");
          yield* fs.writeFileString(sidecarPath, "[00:00.00]added line\n");
          const sidecarAdded = yield* scanner.scanPaths(["02-tau-ceti-dawn.lrc"]);
          expect(sidecarAdded.summary.scannedFiles).toBe(1);
          expect(sidecarAdded.summary.indexedTracks).toBe(1);
          expect(sidecarAdded.summary.lyricsIndexed).toBe(1);
          const addedLyrics = yield* store.getLyrics(rootId);
          expect(Option.isSome(addedLyrics)).toBe(true);

          const sidecarStat = NodeFS.statSync(sidecarPath);
          yield* fs.writeFileString(sidecarPath, "[00:00.00]edited lyric line\n");
          NodeFS.utimesSync(
            sidecarPath,
            sidecarStat.atimeMs / 1000,
            (sidecarStat.mtimeMs + 2_000) / 1000,
          );
          const sidecarModified = yield* scanner.scanPaths(["02-tau-ceti-dawn.lrc"]);
          expect(sidecarModified.summary.indexedTracks).toBe(1);
          expect(sidecarModified.summary.lyricsIndexed).toBe(1);
          const editedLyrics = yield* store.getLyrics(rootId);
          expect(Option.isSome(editedLyrics)).toBe(true);
          if (Option.isSome(editedLyrics)) {
            expect(editedLyrics.value.lines[0]?.text).toBe("edited lyric line");
          }

          yield* fs.remove(sidecarPath);
          const sidecarRemoved = yield* scanner.scanPaths(["02-tau-ceti-dawn.lrc"]);
          expect(sidecarRemoved.summary.indexedTracks).toBe(1);
          expect(Option.isNone(yield* store.getLyrics(rootId))).toBe(true);

          const beforeCover = yield* store.getTrack(rootId);
          expect(Option.isSome(beforeCover)).toBe(true);
          const oldCoverHash = Option.isSome(beforeCover) ? beforeCover.value.coverHash : undefined;
          const coverPath = path.join(tempDir, "cover.png");
          const oldCover = yield* fs.readFile(coverPath);
          const changedCover = new Uint8Array(oldCover.length);
          changedCover.set(oldCover);
          changedCover[changedCover.length - 1] = changedCover.at(-1)! ^ 0xff;
          yield* fs.writeFile(coverPath, changedCover);
          const coverChanged = yield* scanner.scanPaths(["cover.png"]);
          expect(coverChanged.summary.scannedFiles).toBe(2);
          expect(coverChanged.summary.indexedTracks).toBeGreaterThanOrEqual(1);
          const afterCover = yield* store.getTrack(rootId);
          expect(Option.isSome(afterCover)).toBe(true);
          if (Option.isSome(afterCover)) {
            expect(afterCover.value.coverHash).not.toBe(oldCoverHash);
          }

          yield* fs.remove(specialDir, { recursive: true });
          const removedDirectory = yield* scanner.scanPaths(["100%_hits"]);
          expect(removedDirectory.summary.removedTracks).toBe(1);
          expect(
            Option.isNone(yield* store.getTrackIndexByFilePath("100%_hits/02-tau-ceti-dawn.flac")),
          ).toBe(true);
          expect(
            Option.isSome(yield* store.getTrackIndexByFilePath("1000Xhits/02-tau-ceti-dawn.flac")),
          ).toBe(true);

          const trackCountBeforeTraversal = (yield* store.searchTracks("")).length;
          const outsidePath = `${tempDir}-outside.flac`;
          yield* fs.copyFile(path.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac"), outsidePath);
          const traversal = yield* scanner.scanPaths([
            `../${path.basename(outsidePath)}`,
            "/etc/passwd",
            "a/../../etc/passwd",
          ]);
          expect(traversal.summary.scannedFiles).toBe(0);
          expect(traversal.summary.indexedTracks).toBe(0);
          expect(traversal.trackIdsByPath.size).toBe(0);
          expect((yield* store.searchTracks("")).length).toBe(trackCountBeforeTraversal);
          yield* fs.remove(outsidePath);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it("batches watcher changed paths and falls back to full scans on null or overflow", () => {
    interface ScheduledTimer {
      readonly delayMs: number;
      readonly callback: () => void;
      cancelled: boolean;
    }
    const makeWatcher = () => {
      let listener: ((eventType: string, filename: string | Buffer | null) => void) | undefined;
      const timers: Array<ScheduledTimer> = [];
      const triggers: Array<ReadonlyArray<string> | null> = [];
      const handle = LibraryWatcher.startMusicDirWatcher({
        dir: "/music",
        debounceMs: 10,
        onTrigger: (changedPaths) => {
          triggers.push(changedPaths);
        },
        deps: {
          watch: (_dir, _options, watchListener) => {
            listener = watchListener;
            return {
              on: () => undefined,
              close: () => undefined,
            };
          },
          schedule: (callback, delayMs) => {
            const timer: ScheduledTimer = { callback, delayMs, cancelled: false };
            timers.push(timer);
            return () => {
              timer.cancelled = true;
            };
          },
        },
      });
      const notify = listener;
      if (notify === undefined) throw new Error("watcher listener was not registered");
      return { handle, timers, triggers, notify };
    };

    const batched = makeWatcher();
    batched.notify("rename", "Artist/01.mp3");
    batched.notify("rename", "Artist/02.mp3");
    batched.notify("rename", "Artist/01.mp3");
    batched.notify("rename", "notes.pdf");
    expect(batched.timers.map((timer) => timer.delayMs)).toEqual([50, 50, 50]);
    const firstTimer = batched.timers.at(-1);
    expect(firstTimer).toBeDefined();
    firstTimer?.callback();
    expect(batched.triggers).toEqual([["Artist/01.mp3", "Artist/02.mp3"]]);

    batched.notify("rename", null);
    batched.timers.at(-1)?.callback();
    expect(batched.triggers.at(-1)).toBeNull();

    for (let i = 0; i < 257; i += 1) {
      batched.notify("rename", `Overflow/${String(i).padStart(3, "0")}.mp3`);
    }
    batched.timers.at(-1)?.callback();
    expect(batched.triggers.at(-1)).toBeNull();
    batched.handle?.close();
  });

  it("readXmlAttr matches regex semantics across edge cases", () => {
    const decodeXmlEntities = (raw: string): string =>
      raw
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"')
        .replaceAll("&apos;", "'")
        .replaceAll("&amp;", "&");
    const refReadXmlAttr = (attrs: string, name: string): string | undefined => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*"([^"]*)"`, "u").exec(attrs);
      return match?.[1] !== undefined ? decodeXmlEntities(match[1]) : undefined;
    };

    const cases: ReadonlyArray<readonly [string, string]> = [
      ['begin="00:01.00"', "begin"],
      ['  begin = "00:02.00"  ', "begin"],
      ['\tbegin\t=\n"00:03.00"', "begin"],
      ['\u00a0begin="nbsp"\u3000end="ideographic"', "begin"],
      ['\u00a0begin="nbsp"\u3000end="ideographic"', "end"],
      ['data-begin="1s" begin="2s"', "begin"],
      ['data-begin="1s"', "begin"],
      ['beginx="1s" begin="2s"', "begin"],
      ['title=\'begin="fake"\' begin="2s"', "begin"],
      ['title=\'foo begin="fake"\' begin="2s"', "begin"],
      ['a="begin=\\"x\\"" begin="2s"', "begin"],
      ['a="foo begin=\\"x\\"" begin="2s"', "begin"],
      ['begin=""', "begin"],
      ['begin=unquoted begin="2s"', "begin"],
      ['begin="unclosed', "begin"],
      ['begin="first" begin="second"', "begin"],
      ['begin="1"end="2"', "end"],
      ['text="a&amp;b &lt;c&gt; &quot;d&quot; &apos;e&apos;"', "text"],
      ['foo.bar="literal"', "foo.bar"],
      ['fooxbar="wrong"', "foo.bar"],
      ['begin  begin="ok"', "begin"],
      ['="emptyName"', ""],
      ['ttm:role="x-bg" ttm:agent="v2" itunes:key="L1"', "ttm:role"],
      ['ttm:role="x-bg" ttm:agent="v2" itunes:key="L1"', "missing"],
    ];

    for (const [attrs, name] of cases) {
      expect(LyricsParser.readXmlAttr(attrs, name)).toBe(refReadXmlAttr(attrs, name));
    }
  });

  it("buildSourceFingerprint preserves bit-exact SHA-256 output across embedded, folder, sidecar, and memoized cases", () => {
    const refFingerprint = (
      sidecarStat: Option.Option<LibraryScanner.FingerprintSidecarInput>,
      folderStat: Option.Option<LibraryScanner.FingerprintFolderInput>,
      hasEmbeddedPicture: boolean,
    ): string => {
      const sidecarPart = Option.isSome(sidecarStat)
        ? `sidecar:${sidecarStat.value.format}:${sidecarStat.value.mtimeMs}:${sidecarStat.value.sizeBytes}`
        : "sidecar:none";
      const folderPart =
        !hasEmbeddedPicture && Option.isSome(folderStat)
          ? `folder:${folderStat.value.mimeType}:${folderStat.value.mtimeMs}:${folderStat.value.sizeBytes}`
          : "folder:none";
      const embeddedPart = hasEmbeddedPicture ? "embedded:present" : "embedded:none";
      const digest = NodeCrypto.createHash("sha256")
        .update([sidecarPart, folderPart, embeddedPart].join("\0"))
        .digest("hex");
      return `v8:${hasEmbeddedPicture ? "e1" : "e0"}:${digest}`;
    };

    const sidecarA: LibraryScanner.FingerprintSidecarInput = {
      format: "lrc",
      mtimeMs: 1_700_000_001_000,
      sizeBytes: 1_234,
    };
    const folderA: LibraryScanner.FingerprintFolderInput = {
      mimeType: "image/jpeg",
      mtimeMs: 1_700_000_002_000,
      sizeBytes: 42_000,
    };
    const folderB: LibraryScanner.FingerprintFolderInput = {
      mimeType: "image/png",
      mtimeMs: 1_700_000_002_000,
      sizeBytes: 42_000,
    };
    const folderC: LibraryScanner.FingerprintFolderInput = {
      mimeType: "image/jpeg",
      mtimeMs: 1_700_000_003_000,
      sizeBytes: 42_000,
    };

    const cache = new Map<string, string>();
    const combos: ReadonlyArray<
      readonly [
        Option.Option<LibraryScanner.FingerprintSidecarInput>,
        Option.Option<LibraryScanner.FingerprintFolderInput>,
        boolean,
      ]
    > = [
      [Option.none(), Option.none(), true],
      [Option.none(), Option.none(), false],
      [Option.none(), Option.some(folderA), true],
      [Option.none(), Option.some(folderA), false],
      [Option.none(), Option.some(folderA), false], // memo hit
      [Option.none(), Option.some(folderB), false], // different mimeType
      [Option.none(), Option.some(folderC), false], // different mtimeMs
      [Option.some(sidecarA), Option.none(), true],
      [Option.some(sidecarA), Option.none(), false],
      [Option.some(sidecarA), Option.some(folderA), true],
      [Option.some(sidecarA), Option.some(folderA), false],
    ];

    for (const [sidecar, folder, embedded] of combos) {
      const expected = refFingerprint(sidecar, folder, embedded);
      expect(LibraryScanner.buildSourceFingerprint(sidecar, folder, embedded)).toBe(expected);
      expect(LibraryScanner.buildSourceFingerprint(sidecar, folder, embedded, cache)).toBe(
        expected,
      );
    }
    expect(cache.size).toBe(3);
  });

  it.effect(
    "reads each affected directory once and skips unrelated sibling stats on audio-only incremental batches",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-scan-single-pass-" });
        const albumDir = path.join(tempDir, "album");
        yield* fs.makeDirectory(albumDir, { recursive: true });

        const changedPaths: Array<string> = [];
        for (let i = 0; i < 6; i += 1) {
          const name = `track-${i}.flac`;
          yield* fs.copyFile(
            path.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac"),
            path.join(albumDir, name),
          );
          changedPaths.push(`album/${name}`);
        }
        // Unrelated audio siblings in the same directory must not be statted on audio-only batches.
        for (let i = 0; i < 20; i += 1) {
          yield* fs.writeFile(path.join(albumDir, `unrelated-${i}.flac`), new Uint8Array());
        }
        // Sidecar for track-0 and symlinked folder cover.
        yield* fs.writeFileString(path.join(albumDir, "track-0.lrc"), "[00:00.00]Sidecar line\n");
        const coverTarget = path.join(tempDir, "shared-cover.png");
        yield* fs.copyFile(path.join(FIXTURES_TRACKS_DIR, "cover.png"), coverTarget);
        yield* fs.symlink(coverTarget, path.join(albumDir, "cover.png"));
        // Hidden sidecar decoy and directory decoy matching a candidate name.
        yield* fs.writeFileString(path.join(albumDir, ".track-1.lrc"), "[00:00.00]Hidden\n");
        yield* fs.makeDirectory(path.join(albumDir, "folder.jpg"));

        // Case-variant sidecar decoy (exact lookup in lookupSidecarLyrics is case-sensitive).
        yield* fs.writeFileString(path.join(albumDir, "track-2.LRC"), "[00:00.00]Upper\n");

        const readDirCalls: Array<string> = [];
        const statCalls: Array<string> = [];
        const appLayer = makeTestServicesLayer({ musicDir: tempDir });
        const countingLayer = Layer.unwrap(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(appLayer);
            const realFs = Context.get(ctx, FileSystem.FileSystem);
            const wrappedFs = FileSystem.make({
              ...realFs,
              readDirectory: (target, options) =>
                Effect.suspend(() => {
                  readDirCalls.push(target);
                  return realFs.readDirectory(target, options);
                }),
              stat: (target) =>
                Effect.suspend(() => {
                  statCalls.push(target);
                  return realFs.stat(target);
                }),
            });
            return LibraryScanner.layer.pipe(
              Layer.provideMerge(
                Layer.succeedContext(Context.add(ctx, FileSystem.FileSystem, wrappedFs)),
              ),
            );
          }),
        );

        const incrementalState = yield* Effect.gen(function* () {
          const scanner = yield* LibraryScanner.LibraryScanner;
          const store = yield* LibraryStore.LibraryStore;

          const initial = yield* scanner.scanPaths(changedPaths);
          expect(initial.summary.scannedFiles).toBe(6);
          expect(initial.summary.indexedTracks).toBe(6);
          expect(initial.summary.lyricsIndexed).toBe(1);
          expect(readDirCalls).toEqual([albumDir]);
          expect(statCalls.some((p) => path.basename(p).startsWith("unrelated-"))).toBe(false);
          expect(statCalls.some((p) => path.basename(p) === ".track-1.lrc")).toBe(false);
          expect(statCalls.some((p) => path.basename(p) === "track-2.LRC")).toBe(false);
          // 6 changed audio path stats + track-0.lrc + cover.png + folder.jpg directory decoy = 9.
          expect(statCalls.length).toBe(9);

          const track0Id = initial.trackIdsByPath.get("album/track-0.flac")!;
          const track1Id = initial.trackIdsByPath.get("album/track-1.flac")!;
          const track2Id = initial.trackIdsByPath.get("album/track-2.flac")!;
          expect(Option.isSome(yield* store.getLyrics(track0Id))).toBe(true);
          expect(Option.isNone(yield* store.getLyrics(track1Id))).toBe(true);
          expect(Option.isNone(yield* store.getLyrics(track2Id))).toBe(true);
          const indexRows = yield* store.listTrackIndex();
          const tracks = yield* store.getTracksByIds(indexRows.map((row) => row.id));
          const indexById = new Map(indexRows.map((row) => [row.id, row]));
          expect(tracks.every((t) => t.coverHash !== undefined)).toBe(true);

          // Unchanged re-scan reads the directory once and skips all 6 tracks.
          readDirCalls.length = 0;
          statCalls.length = 0;
          const unchanged = yield* scanner.scanPaths(changedPaths);
          expect(unchanged.summary.scannedFiles).toBe(6);
          expect(unchanged.summary.indexedTracks).toBe(0);
          expect(unchanged.summary.skippedUnchanged).toBe(6);
          expect(readDirCalls).toEqual([albumDir]);
          expect(statCalls.some((p) => path.basename(p).startsWith("unrelated-"))).toBe(false);
          expect(statCalls.length).toBe(9);

          // Mixed batch (audio + cover change) preserves full-directory behavior.
          readDirCalls.length = 0;
          statCalls.length = 0;
          const mixed = yield* scanner.scanPaths(["album/track-0.flac", "album/cover.png"]);
          expect(mixed.summary.skippedUnchanged).toBeGreaterThanOrEqual(6);
          expect(statCalls.some((p) => path.basename(p).startsWith("unrelated-"))).toBe(true);
          expect(readDirCalls).toEqual([albumDir]);

          return tracks
            .map((t) => {
              const row = indexById.get(t.id)!;
              return {
                filePath: row.filePath,
                title: t.title,
                coverHash: t.coverHash,
                hasLyrics: t.hasLyrics,
                sourceFingerprint: row.sourceFingerprint,
              };
            })
            .sort((a, b) => a.filePath.localeCompare(b.filePath));
        }).pipe(Effect.provide(countingLayer), Effect.scoped);

        // Parity check against a fresh full scan over the same 6 tracks and assets.
        const fullDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-scan-full-parity-" });
        const fullAlbumDir = path.join(fullDir, "album");
        yield* fs.makeDirectory(fullAlbumDir, { recursive: true });
        for (let i = 0; i < 6; i += 1) {
          yield* fs.copyFile(
            path.join(albumDir, `track-${i}.flac`),
            path.join(fullAlbumDir, `track-${i}.flac`),
          );
        }
        yield* fs.copyFile(
          path.join(albumDir, "track-0.lrc"),
          path.join(fullAlbumDir, "track-0.lrc"),
        );
        yield* fs.copyFile(
          path.join(tempDir, "shared-cover.png"),
          path.join(fullAlbumDir, "cover.png"),
        );
        const origLrcStat = NodeFS.statSync(path.join(albumDir, "track-0.lrc"));
        NodeFS.utimesSync(
          path.join(fullAlbumDir, "track-0.lrc"),
          origLrcStat.atime,
          origLrcStat.mtime,
        );
        const origCoverStat = NodeFS.statSync(path.join(tempDir, "shared-cover.png"));
        NodeFS.utimesSync(
          path.join(fullAlbumDir, "cover.png"),
          origCoverStat.atime,
          origCoverStat.mtime,
        );
        yield* fs.writeFileString(path.join(fullAlbumDir, ".track-1.lrc"), "[00:00.00]Hidden\n");
        yield* fs.makeDirectory(path.join(fullAlbumDir, "folder.jpg"));
        yield* fs.writeFileString(path.join(fullAlbumDir, "track-2.LRC"), "[00:00.00]Upper\n");

        const fullState = yield* Effect.gen(function* () {
          const scanner = yield* LibraryScanner.LibraryScanner;
          const store = yield* LibraryStore.LibraryStore;
          const full = yield* scanner.scanNow();
          expect(full.scannedFiles).toBe(6);
          expect(full.indexedTracks).toBe(6);
          expect(full.lyricsIndexed).toBe(1);
          const indexRows = yield* store.listTrackIndex();
          const tracks = yield* store.getTracksByIds(indexRows.map((row) => row.id));
          const indexById = new Map(indexRows.map((row) => [row.id, row]));
          return tracks
            .map((t) => {
              const row = indexById.get(t.id)!;
              return {
                filePath: row.filePath,
                title: t.title,
                coverHash: t.coverHash,
                hasLyrics: t.hasLyrics,
                sourceFingerprint: row.sourceFingerprint,
              };
            })
            .sort((a, b) => a.filePath.localeCompare(b.filePath));
        }).pipe(Effect.provide(makeTestServicesLayer({ musicDir: fullDir })), Effect.scoped);

        expect(incrementalState).toEqual(fullState);
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it("merges ffprobe fallback metadata when the fast probe omits duration", () => {
    const picture = { mimeType: "image/jpeg", data: new Uint8Array([0xff, 0xd8, 0xff]) };
    const merged = LibraryScanner.mergeProbedFallback(
      {
        codec: "mp3",
        sampleRateHz: 44_100,
        bitDepth: undefined,
        durationMs: 0,
        bitrateKbps: undefined,
        title: "Make You Mine",
        artist: undefined,
        artists: [],
        album: undefined,
        trackNumber: undefined,
        discNumber: undefined,
        replayGainTrackDb: undefined,
        replayGainAlbumDb: undefined,
        replayGainTrackPeak: undefined,
        replayGainAlbumPeak: undefined,
        embeddedLyrics: undefined,
        picture,
      },
      {
        codec: "mp3",
        sampleRateHz: 44_100,
        bitDepth: undefined,
        durationMs: 232_907,
        bitrateKbps: 334,
        title: "Fallback Title",
        artist: "PUBLIC",
        artists: ["PUBLIC"],
        album: "Make You Mine",
        trackNumber: 1,
        discNumber: 1,
        replayGainTrackDb: undefined,
        replayGainAlbumDb: undefined,
        replayGainTrackPeak: undefined,
        replayGainAlbumPeak: undefined,
        embeddedLyrics: undefined,
        picture: undefined,
      },
    );

    expect(merged.durationMs).toBe(232_907);
    expect(merged.bitrateKbps).toBe(334);
    expect(merged.title).toBe("Make You Mine");
    expect(merged.artist).toBe("PUBLIC");
    expect(merged.artists).toEqual(["PUBLIC"]);
    expect(merged.album).toBe("Make You Mine");
    expect(merged.picture).toBe(picture);
  });
});
