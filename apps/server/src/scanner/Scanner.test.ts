import * as BunServices from "@effect/platform-bun/BunServices";
// @effect-diagnostics nodeBuiltinImport:off -- utimesSync preserves audio mtime and ffmpeg synthesizes non-FLAC fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { describe, expect, it } from "../testing/effectTest.ts";
import { LyricLine, LyricsDocument, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as LibraryStore from "../library/LibraryStore.ts";
import { FIXTURES_TRACKS_DIR, makeTestServicesLayer } from "../testing/app.testkit.ts";
import * as FlacParser from "./FlacParser.ts";
import * as LibraryScanner from "./LibraryScanner.ts";
import * as LibraryWatcher from "./LibraryWatcher.ts";
import * as LyricsParser from "./LyricsParser.ts";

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
    }).pipe(Effect.provide(BunServices.layer)),
  );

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
    // Japanese lines with Kanji wait for explicit upstream transliteration rather than half-Kanji output.
    expect(fallbackDoc.lines[6]?.romanization).toBeUndefined();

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
        const folderTrack = initialTracks.find((track) => track.title === "Tau Ceti Dawn");
        const sidecarTrack = initialTracks.find((track) => track.title === "Tau Ceti Dawn");
        const embeddedTrack = initialTracks.find((track) => track.title === "Grace Note");
        expect(folderTrack?.coverHash).toBeDefined();
        expect(sidecarTrack).toBeDefined();
        expect(embeddedTrack?.coverHash).toBeDefined();

        yield* fs.writeFileString(sidecarPath, "[00:00.00]added");
        const added = yield* scanner.scanNow();
        expect(added.indexedTracks).toBe(1);
        expect(Option.isSome(yield* store.getLyrics(sidecarTrack!.id))).toBe(true);

        yield* fs.writeFileString(sidecarPath, "[00:00.00]edited");
        expect((yield* scanner.scanNow()).indexedTracks).toBe(1);
        yield* fs.remove(sidecarPath);
        expect((yield* scanner.scanNow()).indexedTracks).toBe(1);
        expect(Option.isSome(yield* store.getLyrics(sidecarTrack!.id))).toBe(false);

        const oldFolderHash = folderTrack?.coverHash;
        const oldCover = yield* fs.readFile(coverPath);
        const changedCover = new Uint8Array(oldCover.length);
        changedCover.set(oldCover);
        changedCover[changedCover.length - 1] = changedCover.at(-1)! ^ 0xff;
        yield* fs.writeFile(coverPath, changedCover);
        expect((yield* scanner.scanNow()).indexedTracks).toBe(1);
        const refreshedFolderTrack = (yield* store.searchTracks("")).find(
          (track) => track.id === folderTrack?.id,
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
          runFfmpeg([
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=523.25:duration=2",
            "-c:a",
            "libopus",
            "-b:a",
            "96k",
            "-metadata",
            "title=Solar Drift",
            "-metadata",
            "artist=Kepler Quartet",
            "-metadata",
            "album=Outer Rim",
            "-metadata",
            "track=3/9",
            "-metadata",
            "disc=1/2",
            opusPath,
          ]),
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
        runFfmpeg([
          "-v",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=2",
          "-i",
          coverFixture,
          "-map",
          "0:a",
          "-map",
          "1:v",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "128k",
          "-c:v",
          "mjpeg",
          "-disposition:v:0",
          "attached_pic",
          "-id3v2_version",
          "3",
          "-metadata",
          "title=Still Falling for You",
          "-metadata",
          "artist=Ellie Goulding",
          "-metadata",
          "album=Still Falling for You",
          mp3Path,
        ]),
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
            runFfmpeg([
              "-y",
              "-f",
              "lavfi",
              "-i",
              "color=c=red:s=64x64",
              "-frames:v",
              "1",
              redCover,
            ]),
            runFfmpeg([
              "-y",
              "-f",
              "lavfi",
              "-i",
              "color=c=green:s=64x64",
              "-frames:v",
              "1",
              greenCover,
            ]),
            runFfmpeg([
              "-y",
              "-f",
              "lavfi",
              "-i",
              "color=c=blue:s=64x64",
              "-frames:v",
              "1",
              blueCover,
            ]),
          ]),
        );

        const untaggedTrackPath = path.join(albumDir, "01 - 24k Magic.mp3");
        const siblingTrackPath = path.join(singlesDir, "That's What I Like.mp3");
        const singleWithCoverPath = path.join(singlesDir, "Loose A.mp3");
        const singleNoCoverPath = path.join(singlesDir, "Loose B.mp3");

        yield* Effect.promise(() =>
          Promise.all([
            runFfmpeg([
              "-y",
              "-f",
              "lavfi",
              "-i",
              "sine=frequency=440:duration=1",
              "-c:a",
              "libmp3lame",
              "-metadata",
              "title=24k Magic",
              "-metadata",
              "artist=Bruno Mars",
              "-metadata",
              "album=24K Magic",
              untaggedTrackPath,
            ]),
            runFfmpeg([
              "-y",
              "-f",
              "lavfi",
              "-i",
              "sine=frequency=520:duration=1",
              "-i",
              redCover,
              "-map",
              "0:a",
              "-map",
              "1:v",
              "-c:a",
              "libmp3lame",
              "-c:v",
              "mjpeg",
              "-id3v2_version",
              "3",
              "-disposition:v",
              "attached_pic",
              "-metadata",
              "title=That's What I Like",
              "-metadata",
              "artist=Bruno Mars",
              "-metadata",
              "album=24K Magic",
              siblingTrackPath,
            ]),
            runFfmpeg([
              "-y",
              "-f",
              "lavfi",
              "-i",
              "sine=frequency=600:duration=1",
              "-i",
              blueCover,
              "-map",
              "0:a",
              "-map",
              "1:v",
              "-c:a",
              "libmp3lame",
              "-c:v",
              "mjpeg",
              "-id3v2_version",
              "3",
              "-disposition:v",
              "attached_pic",
              "-metadata",
              "title=Loose A",
              "-metadata",
              "artist=Bruno Mars",
              "-metadata",
              "album=Singles",
              singleWithCoverPath,
            ]),
            runFfmpeg([
              "-y",
              "-f",
              "lavfi",
              "-i",
              "sine=frequency=660:duration=1",
              "-c:a",
              "libmp3lame",
              "-metadata",
              "title=Loose B",
              "-metadata",
              "artist=Bruno Mars",
              "-metadata",
              "album=Singles",
              singleNoCoverPath,
            ]),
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
            runFfmpeg([
              "-y",
              "-f",
              "lavfi",
              "-i",
              "sine=frequency=520:duration=1",
              "-i",
              greenCover,
              "-map",
              "0:a",
              "-map",
              "1:v",
              "-c:a",
              "libmp3lame",
              "-c:v",
              "mjpeg",
              "-id3v2_version",
              "3",
              "-disposition:v",
              "attached_pic",
              "-metadata",
              "title=That's What I Like",
              "-metadata",
              "artist=Bruno Mars",
              "-metadata",
              "album=24K Magic",
              siblingTrackPath,
            ]),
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

  it("filters and debounces music directory watcher events", async () => {
    expect(LibraryWatcher.shouldTriggerLibraryScan("Ellie/Still Falling.mp3")).toBe(true);
    expect(LibraryWatcher.shouldTriggerLibraryScan("Artist/Album/track.ttml")).toBe(true);
    expect(LibraryWatcher.shouldTriggerLibraryScan("Artist/Album/cover.jpg")).toBe(true);
    expect(LibraryWatcher.shouldTriggerLibraryScan("NewAlbum")).toBe(true);
    expect(LibraryWatcher.shouldTriggerLibraryScan(undefined)).toBe(true);
    expect(LibraryWatcher.shouldTriggerLibraryScan("track.flac.part")).toBe(false);
    expect(LibraryWatcher.shouldTriggerLibraryScan(".DS_Store")).toBe(false);
    expect(LibraryWatcher.shouldTriggerLibraryScan("notes.pdf")).toBe(false);

    const tempDir = NodeFS.mkdtempSync("/tmp/grace-watch-");
    let triggers = 0;
    let handle: LibraryWatcher.LibraryWatcherHandle | undefined;
    const triggered = new Promise<void>((resolve) => {
      handle = LibraryWatcher.startMusicDirWatcher({
        dir: tempDir,
        debounceMs: 60,
        onTrigger: () => {
          triggers += 1;
          resolve();
        },
      });
      expect(handle).toBeDefined();
      const subDir = `${tempDir}/Artist`;
      NodeFS.mkdirSync(subDir);
      NodeFS.writeFileSync(`${subDir}/01.mp3`, "a");
      NodeFS.writeFileSync(`${subDir}/02.mp3`, "b");
      NodeFS.writeFileSync(`${subDir}/03.lrc`, "[00:00.00]hi");
    });
    try {
      await triggered;
      expect(triggers).toBe(1);
    } finally {
      handle?.close();
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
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

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-scan-artists-" });
        const collabPath = path.join(tempDir, "01-save-your-tears.mp3");
        const commaPath = path.join(tempDir, "02-earfquake.flac");
        const mbPath = path.join(tempDir, "03-best-lover.flac");

        yield* Effect.promise(() =>
          Promise.all([
            runFfmpeg([
              "-v",
              "error",
              "-y",
              "-f",
              "lavfi",
              "-i",
              "sine=frequency=440:duration=1",
              "-c:a",
              "libmp3lame",
              "-metadata",
              "title=Save Your Tears (Remix)",
              "-metadata",
              "artist=The Weeknd;Ariana Grande",
              "-metadata",
              "album=After Hours",
              collabPath,
            ]),
            runFfmpeg([
              "-v",
              "error",
              "-y",
              "-f",
              "lavfi",
              "-i",
              "sine=frequency=520:duration=1",
              "-c:a",
              "flac",
              "-metadata",
              "title=EARFQUAKE",
              "-metadata",
              "artist=Tyler, The Creator",
              "-metadata",
              "album=IGOR",
              commaPath,
            ]),
            runFfmpeg([
              "-v",
              "error",
              "-y",
              "-f",
              "lavfi",
              "-i",
              "sine=frequency=600:duration=1",
              "-c:a",
              "flac",
              "-metadata",
              "title=Best Lover",
              "-metadata",
              "artist=88rising & BIBI",
              "-metadata",
              "artists=88rising;BIBI",
              "-metadata",
              "album=Head In The Clouds",
              mbPath,
            ]),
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
});
