import { findActiveLyricPosition } from "@grace/client-runtime";
import { LyricsDocument, TrackId } from "@grace/contracts";

const PREVIEW_LYRICS = LyricsDocument.make({
  trackId: TrackId.make("trk_grace_note"),
  format: "ttml",
  language: "ja",
  lines: [
    {
      startMs: 0,
      endMs: 2_000,
      text: "星を聴く",
      romanization: "hoshi o kiku",
      translation: "listening to the stars",
      voice: "lead",
      words: [
        { startMs: 0, endMs: 1_000, text: "星を", romanization: "hoshi o" },
        { startMs: 1_000, endMs: 2_000, text: "聴く", romanization: "kiku" },
      ],
    },
  ],
});

export function App() {
  const active = findActiveLyricPosition(PREVIEW_LYRICS, 600);
  const currentLine = active.lineIndex >= 0 ? PREVIEW_LYRICS.lines[active.lineIndex] : undefined;

  return (
    <main className="grace-shell">
      <p className="grace-eyebrow">Grace Music</p>
      <h1 className="grace-title">Lossless library, karaoke lyrics, and music memories.</h1>
      <p className="grace-meta">
        Installable PWA shell wired to @grace/contracts and @grace/client-runtime.
      </p>
      <section className="grace-card" aria-label="Karaoke preview">
        <p className="grace-meta">Karaoke engine check</p>
        <p className="grace-lyric">{currentLine?.text ?? "Ready"}</p>
        <p className="grace-meta">
          {currentLine?.romanization ?? ""} ({currentLine?.translation ?? ""})
        </p>
      </section>
    </main>
  );
}
