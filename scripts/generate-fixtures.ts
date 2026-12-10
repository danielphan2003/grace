// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- standalone fixture generator CLI script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const fixturesDir = NodePath.resolve(import.meta.dirname, "../fixtures/tracks");
NodeFS.mkdirSync(fixturesDir, { recursive: true });

const coverPath = NodePath.join(fixturesDir, "cover.png");
const flac1Path = NodePath.join(fixturesDir, "01-grace-note.flac");
const ttml1Path = NodePath.join(fixturesDir, "01-grace-note.ttml");
const flac2Path = NodePath.join(fixturesDir, "02-tau-ceti-dawn.flac");
const elrc2Path = NodePath.join(fixturesDir, "02-tau-ceti-dawn.elrc");

// Generate a small deterministic 64x64 slate-and-amber album sleeve PNG.
NodeChildProcess.execFileSync(
  "ffmpeg",
  [
    "-y",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=#13161b:s=64x64:d=1,drawbox=x=12:y=12:w=40:h=40:color=#e2a94b@0.9:t=4",
    "-frames:v",
    "1",
    coverPath,
  ],
  { stdio: "inherit" },
);

NodeChildProcess.execFileSync(
  "ffmpeg",
  [
    "-y",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=44100:duration=2",
    "-i",
    coverPath,
    "-map",
    "0:a",
    "-map",
    "1:v",
    "-c:a",
    "flac",
    "-sample_fmt",
    "s16",
    "-compression_level",
    "8",
    "-c:v",
    "png",
    "-disposition:v",
    "attached_pic",
    "-metadata",
    "TITLE=Grace Note",
    "-metadata",
    "ARTIST=Erid Ensemble",
    "-metadata",
    "ALBUM=Tau Ceti Sessions",
    "-metadata",
    "TRACKNUMBER=1",
    "-metadata",
    "DISCNUMBER=1",
    "-metadata",
    "REPLAYGAIN_TRACK_GAIN=-6.10 dB",
    "-metadata",
    "REPLAYGAIN_ALBUM_GAIN=-5.80 dB",
    "-metadata",
    "REPLAYGAIN_TRACK_PEAK=0.921000",
    "-metadata",
    "REPLAYGAIN_ALBUM_PEAK=0.945000",
    flac1Path,
  ],
  { stdio: "inherit" },
);

NodeChildProcess.execFileSync(
  "ffmpeg",
  [
    "-y",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=554.37:sample_rate=44100:duration=2",
    "-c:a",
    "flac",
    "-sample_fmt",
    "s16",
    "-compression_level",
    "8",
    "-metadata",
    "TITLE=Tau Ceti Dawn",
    "-metadata",
    "ARTIST=Erid Ensemble",
    "-metadata",
    "ALBUM=Tau Ceti Sessions",
    "-metadata",
    "TRACKNUMBER=2",
    "-metadata",
    "DISCNUMBER=1",
    "-metadata",
    "REPLAYGAIN_TRACK_GAIN=-5.40 dB",
    "-metadata",
    "REPLAYGAIN_ALBUM_GAIN=-5.80 dB",
    "-metadata",
    "REPLAYGAIN_TRACK_PEAK=0.890000",
    "-metadata",
    "REPLAYGAIN_ALBUM_PEAK=0.945000",
    flac2Path,
  ],
  { stdio: "inherit" },
);

const ttml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml"
    xmlns:ttm="http://www.w3.org/ns/ttml#metadata"
    xmlns:grace="https://c-137.me/ns/grace-lyrics"
    xml:lang="ja">
  <head>
    <metadata>
      <ttm:title>Grace Note</ttm:title>
    </metadata>
  </head>
  <body>
    <div begin="00:00.000" end="00:02.000">
      <p begin="00:00.050" end="00:01.000" ttm:agent="v1" grace:romanization="hoshi o kiku" grace:translation="listening to the stars">
        <span begin="00:00.050" end="00:00.500" grace:romanization="hoshi o">星を</span>
        <span begin="00:00.500" end="00:01.000" grace:romanization="kiku">聴く</span>
      </p>
      <p begin="00:01.050" end="00:01.950" ttm:agent="v2" grace:romanization="oto de tsunagu" grace:translation="connected by chords">
        <span begin="00:01.050" end="00:01.450" grace:romanization="oto de">音で</span>
        <span begin="00:01.450" end="00:01.950" grace:romanization="tsunagu">繋ぐ</span>
        <span ttm:role="x-bg" begin="00:01.550" end="00:01.950">(echo)</span>
      </p>
    </div>
  </body>
</tt>
`;

const elrc = `[00:00.10]<00:00.10>First <00:00.45>chord <00:00.80>across <00:01.20>the <00:01.40>hull
[00:01.55]<00:01.55>Clear <00:01.80>signal
`;

NodeFS.writeFileSync(ttml1Path, ttml, "utf8");
NodeFS.writeFileSync(elrc2Path, elrc, "utf8");

console.log(
  `Generated fixtures: ${NodePath.basename(flac1Path)} (${NodeFS.statSync(flac1Path).size} B), ${NodePath.basename(flac2Path)} (${NodeFS.statSync(flac2Path).size} B)`,
);
