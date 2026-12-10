// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- standalone fixture generator CLI script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const fixturesDir = NodePath.resolve(import.meta.dirname, "../fixtures/tracks");
NodeFS.mkdirSync(fixturesDir, { recursive: true });

const flacPath = NodePath.join(fixturesDir, "01-grace-note.flac");
const ttmlPath = NodePath.join(fixturesDir, "01-grace-note.ttml");

NodeChildProcess.execFileSync(
  "ffmpeg",
  [
    "-y",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=44100:duration=1",
    "-c:a",
    "flac",
    "-sample_fmt",
    "s16",
    "-compression_level",
    "8",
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
    flacPath,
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
    <div begin="00:00.000" end="00:01.000">
      <p begin="00:00.100" end="00:00.900" ttm:agent="v1" grace:romanization="hoshi o kiku" grace:translation="listening to the stars">
        <span begin="00:00.100" end="00:00.450" grace:romanization="hoshi o">星を</span>
        <span begin="00:00.450" end="00:00.900" grace:romanization="kiku">聴く</span>
      </p>
    </div>
  </body>
</tt>
`;

NodeFS.writeFileSync(ttmlPath, ttml, "utf8");
const stat = NodeFS.statSync(flacPath);
console.log(`Generated ${flacPath} (${stat.size} bytes) and ${ttmlPath}`);
