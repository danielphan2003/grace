// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off globalTimers:off -- deterministic visual snapshot + layout invariant harness for UI hill-climbing.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { chromium, type Page } from "playwright-core";

const graceDir = NodePath.resolve(import.meta.dirname, "..");
const serverBin = NodePath.join(graceDir, "apps/server/dist/grace-server");
const webDistDir = NodePath.join(graceDir, "apps/web/dist");
const fixturesDir = NodePath.join(graceDir, "fixtures/tracks");

const outputDir = NodePath.resolve(
  NodeProcess.argv[2] ?? NodePath.join(NodeOS.tmpdir(), "grace-ui-snapshots"),
);
NodeFS.mkdirSync(outputDir, { recursive: true });

if (!NodeFS.existsSync(serverBin)) {
  throw new Error(`Missing Bun AOT binary at ${serverBin}. Run pnpm build:server first.`);
}
if (!NodeFS.existsSync(NodePath.join(webDistDir, "index.html"))) {
  throw new Error(`Missing built web PWA at ${webDistDir}. Run pnpm build:web first.`);
}

const findChromiumExecutable = (): string | undefined => {
  const fromEnv = NodeProcess.env.GRACE_CHROMIUM_PATH;
  if (fromEnv !== undefined && NodeFS.existsSync(fromEnv)) return fromEnv;
  const cacheDir = NodePath.join(NodeOS.homedir(), ".cache/ms-playwright");
  if (NodeFS.existsSync(cacheDir)) {
    const entries = NodeFS.readdirSync(cacheDir)
      .filter((name) => name.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const entry of entries) {
      for (const rel of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
        const candidate = NodePath.join(cacheDir, entry, rel);
        if (NodeFS.existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
};

const getFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate port")));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });

const runFfmpeg = (args: ReadonlyArray<string>): void => {
  const result = NodeChildProcess.spawnSync("ffmpeg", ["-y", "-loglevel", "error", ...args], {
    stdio: "pipe",
  });
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed: ${result.stderr.toString("utf8")}`);
  }
};

interface ShowcaseTrack {
  readonly file: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationSec: number;
  readonly freqHz: number;
  readonly sampleRate: number;
  readonly palette: readonly [string, string, string];
  readonly motif: "sun" | "rings" | "horizon" | "waves" | "prism" | "moon" | "lantern" | "tide";
  readonly ttml?: string;
}

const RICH_TTML = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml"
    xmlns:ttm="http://www.w3.org/ns/ttml#metadata"
    xmlns:grace="https://c-137.me/ns/grace-lyrics"
    xml:lang="ja">
  <body>
    <div begin="00:00.000" end="00:18.000">
      <p begin="00:00.200" end="00:03.200" ttm:agent="v1" grace:romanization="yoru no mado ni tomoru akari" grace:translation="a warm lamp glows against the midnight window">
        <span begin="00:00.200" end="00:01.000">夜の</span>
        <span begin="00:01.000" end="00:01.800">窓に</span>
        <span begin="00:01.800" end="00:02.500">灯る</span>
        <span begin="00:02.500" end="00:03.200">明かり</span>
      </p>
      <p begin="00:03.400" end="00:06.600" ttm:agent="v1" grace:romanization="shizuka na hari ga oto o tsumugu" grace:translation="a quiet needle spins the melody into air">
        <span begin="00:03.400" end="00:04.200">静かな</span>
        <span begin="00:04.200" end="00:05.000">針が</span>
        <span begin="00:05.000" end="00:05.800">音を</span>
        <span begin="00:05.800" end="00:06.600">紡ぐ</span>
      </p>
      <p begin="00:06.800" end="00:10.400" ttm:agent="v2" grace:romanization="tooi hoshi no yoin o kiku" grace:translation="listening to the afterglow of distant stars">
        <span begin="00:06.800" end="00:07.800">遠い</span>
        <span begin="00:07.800" end="00:08.600">星の</span>
        <span begin="00:08.600" end="00:09.500">余韻を</span>
        <span begin="00:09.500" end="00:10.400">聴く</span>
        <span ttm:role="x-bg" begin="00:09.600" end="00:10.400">(softly drifting)</span>
      </p>
      <p begin="00:10.600" end="00:13.800" ttm:agent="v1" grace:romanization="kaze no naka de namae o yobu" grace:translation="calling your name softly across the night wind">
        <span begin="00:10.600" end="00:11.500">風の</span>
        <span begin="00:11.500" end="00:12.400">中で</span>
        <span begin="00:12.400" end="00:13.100">名前を</span>
        <span begin="00:13.100" end="00:13.800">呼ぶ</span>
      </p>
      <p begin="00:14.000" end="00:17.500" ttm:agent="v2" grace:romanization="asa made kono heya de hibiku" grace:translation="resonating through this room until morning light">
        <span begin="00:14.000" end="00:15.000">朝まで</span>
        <span begin="00:15.000" end="00:16.000">この部屋で</span>
        <span begin="00:16.000" end="00:17.500">響く</span>
      </p>
    </div>
  </body>
</tt>
`;

const SHOWCASE_TRACKS: ReadonlyArray<ShowcaseTrack> = [
  {
    file: "01-midnight-lamp.flac",
    title: "Yoru no Akari (Grace Note)",
    artist: "Aoi Takahashi",
    album: "Nocturne Sessions",
    durationSec: 18,
    freqHz: 220,
    sampleRate: 48_000,
    palette: ["#0a1931", "#1d4ed8", "#7dd3fc"],
    motif: "rings",
    ttml: RICH_TTML,
  },
  {
    file: "02-tau-ceti-dawn.flac",
    title: "Tau Ceti Dawn",
    artist: "Project Hail",
    album: "Orbital Sketches",
    durationSec: 14,
    freqHz: 261,
    sampleRate: 96_000,
    palette: ["#1e1035", "#7c3aed", "#f0abfc"],
    motif: "prism",
  },
  {
    file: "03-amber-tape.flac",
    title: "Neon Rain Loop IV",
    artist: "Kojiro Watanabe",
    album: "Analog Room",
    durationSec: 16,
    freqHz: 293,
    sampleRate: 44_100,
    palette: ["#2c0a18", "#e11d48", "#fda4af"],
    motif: "sun",
  },
  {
    file: "04-velvet-static.flac",
    title: "Velvet Static",
    artist: "Mirei Sato",
    album: "Glass Harbor",
    durationSec: 12,
    freqHz: 329,
    sampleRate: 48_000,
    palette: ["#052e2b", "#059669", "#6ee7b7"],
    motif: "waves",
  },
  {
    file: "05-rain-on-cedar.flac",
    title: "Rain on Cedar",
    artist: "Natsume Trio",
    album: "Kyoto Courtyard",
    durationSec: 15,
    freqHz: 349,
    sampleRate: 96_000,
    palette: ["#18181b", "#52525b", "#f4f4f5"],
    motif: "horizon",
  },
  {
    file: "06-glass-meridian.flac",
    title: "Glass Meridian",
    artist: "Solstice Ensemble",
    album: "Late Horizon",
    durationSec: 11,
    freqHz: 392,
    sampleRate: 44_100,
    palette: ["#082f49", "#0284c7", "#bae6fd"],
    motif: "tide",
  },
  {
    file: "07-paper-lanterns.flac",
    title: "Mùa hạ còn vương trên những mái nhà · 夜の窓に灯る明かりと遠い星の余韻",
    artist: "Aoi Takahashi",
    album: "Nocturne Sessions",
    durationSec: 18,
    freqHz: 440,
    sampleRate: 48_000,
    palette: ["#0a1931", "#1d4ed8", "#7dd3fc"],
    motif: "rings",
    ttml: RICH_TTML,
  },
  {
    file: "08-cobalt-ferry.flac",
    title: "Cobalt Ferry",
    artist: "Haruka & The Echoes",
    album: "Seto Inland",
    durationSec: 10,
    freqHz: 493,
    sampleRate: 44_100,
    palette: ["#291507", "#d97706", "#fde68a"],
    motif: "lantern",
  },
];

const renderCoverSvg = (spec: ShowcaseTrack): string => {
  const [dark, mid, light] = spec.palette;
  const shapes: Record<ShowcaseTrack["motif"], string> = {
    lantern: `<circle cx="176" cy="112" r="78" fill="url(#glow)" opacity="0.92"/><circle cx="176" cy="112" r="34" fill="${light}" opacity="0.65"/><path d="M0 240 Q128 190 256 226 L256 256 L0 256 Z" fill="${dark}" opacity="0.72"/>`,
    rings: `<circle cx="128" cy="128" r="96" fill="none" stroke="${light}" stroke-opacity="0.32" stroke-width="1.5"/><circle cx="128" cy="128" r="68" fill="none" stroke="${light}" stroke-opacity="0.45" stroke-width="1.5"/><circle cx="164" cy="96" r="24" fill="${light}" opacity="0.78"/>`,
    sun: `<circle cx="128" cy="144" r="64" fill="url(#glow)"/><rect x="0" y="168" width="256" height="88" fill="${dark}" opacity="0.62"/><line x1="28" y1="184" x2="228" y2="184" stroke="${light}" stroke-opacity="0.45" stroke-width="2"/>`,
    prism: `<polygon points="128,36 224,206 32,206" fill="${light}" fill-opacity="0.22" stroke="${light}" stroke-opacity="0.55" stroke-width="1.5"/><circle cx="128" cy="138" r="36" fill="url(#glow)"/>`,
    waves: `<path d="M0 150 Q64 116 128 150 T256 150 L256 256 L0 256 Z" fill="${light}" opacity="0.22"/><path d="M0 186 Q64 156 128 186 T256 186 L256 256 L0 256 Z" fill="${dark}" opacity="0.55"/>`,
    horizon: `<rect x="0" y="0" width="256" height="148" fill="url(#glow)" opacity="0.48"/><line x1="0" y1="148" x2="256" y2="148" stroke="${light}" stroke-opacity="0.75" stroke-width="1.5"/><circle cx="184" cy="108" r="22" fill="${light}" opacity="0.82"/>`,
    moon: `<circle cx="144" cy="104" r="52" fill="${light}" opacity="0.85"/><circle cx="164" cy="94" r="46" fill="${mid}"/>`,
    tide: `<circle cx="72" cy="86" r="58" fill="url(#glow)" opacity="0.7"/><path d="M0 172 C70 144 176 206 256 168 L256 256 L0 256 Z" fill="${dark}" opacity="0.7"/>`,
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${dark}"/>
        <stop offset="55%" stop-color="${mid}"/>
        <stop offset="100%" stop-color="${dark}"/>
      </linearGradient>
      <radialGradient id="glow" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="${light}" stop-opacity="0.95"/>
        <stop offset="100%" stop-color="${mid}" stop-opacity="0"/>
      </radialGradient>
      <filter id="grain">
        <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" stitchTiles="stitch"/>
        <feColorMatrix type="saturate" values="0"/>
      </filter>
    </defs>
    <rect width="256" height="256" fill="url(#bg)"/>
    ${shapes[spec.motif]}
    <rect width="256" height="256" filter="url(#grain)" opacity="0.09"/>
  </svg>`;
};

const buildShowcaseMusicDir = async (
  dir: string,
  browserInstance: Awaited<ReturnType<typeof chromium.launch>>,
): Promise<void> => {
  NodeFS.mkdirSync(dir, { recursive: true });
  const hasFfmpeg =
    NodeChildProcess.spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

  if (!hasFfmpeg) {
    for (const entry of NodeFS.readdirSync(fixturesDir)) {
      NodeFS.copyFileSync(NodePath.join(fixturesDir, entry), NodePath.join(dir, entry));
    }
    return;
  }

  const artPage = await browserInstance.newPage({ viewport: { width: 256, height: 256 } });
  try {
    for (let i = 0; i < SHOWCASE_TRACKS.length; i += 1) {
      const spec = SHOWCASE_TRACKS[i]!;
      const coverPath = NodePath.join(dir, `cover-${i}.png`);
      const flacPath = NodePath.join(dir, spec.file);

      await artPage.setContent(
        `<!doctype html><style>html,body{margin:0;padding:0;width:256px;height:256px;overflow:hidden}</style>${renderCoverSvg(spec)}`,
      );
      await artPage.screenshot({ path: coverPath });

      runFfmpeg([
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${spec.freqHz}:sample_rate=${spec.sampleRate}:duration=${spec.durationSec}`,
        "-i",
        coverPath,
        "-map",
        "0:a",
        "-map",
        "1:v",
        "-c:a",
        "flac",
        "-c:v",
        "png",
        "-disposition:v:0",
        "attached_pic",
        "-metadata",
        `TITLE=${spec.title}`,
        "-metadata",
        `ARTIST=${spec.artist}`,
        "-metadata",
        `ALBUM=${spec.album}`,
        "-metadata",
        `TRACKNUMBER=${i + 1}`,
        "-metadata",
        "REPLAYGAIN_TRACK_GAIN=-2.4 dB",
        "-metadata",
        "REPLAYGAIN_ALBUM_GAIN=-1.8 dB",
        flacPath,
      ]);

      NodeFS.rmSync(coverPath, { force: true });

      if (spec.ttml !== undefined) {
        const ttmlPath = flacPath.replace(/\.flac$/u, ".ttml");
        NodeFS.writeFileSync(ttmlPath, spec.ttml, "utf8");
      }
    }
  } finally {
    await artPage.close();
  }
};

const assertLayoutInvariants = async (
  page: Page,
  label: string,
  mobileOverride?: boolean,
): Promise<string[]> => {
  const isMobile = mobileOverride ?? (label.endsWith("-2") || label.endsWith("-3"));
  const errors = await page.evaluate((mobile) => {
    const issues: string[] = [];
    const parseRgb = (css: string): [number, number, number, number] | null => {
      const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/u);
      if (!m) {
        const rgb = css.match(/color\(srgb ([0-9.]+) ([0-9.]+) ([0-9.]+)(?: \/ ([0-9.]+))?\)/u);
        if (!rgb) return null;
        return [
          Number(rgb[1]) * 255,
          Number(rgb[2]) * 255,
          Number(rgb[3]) * 255,
          Number(rgb[4] ?? 1),
        ];
      }
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    };
    const composite = (
      fg: [number, number, number, number],
      bg: [number, number, number],
    ): [number, number, number] => {
      const a = fg[3];
      return [
        fg[0] * a + bg[0] * (1 - a),
        fg[1] * a + bg[1] * (1 - a),
        fg[2] * a + bg[2] * (1 - a),
      ];
    };
    const effectiveBg = (el: HTMLElement): [number, number, number] => {
      const chain: [number, number, number, number][] = [];
      for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
        const parsed = parseRgb(getComputedStyle(cur).backgroundColor);
        if (parsed && parsed[3] > 0) {
          chain.push(parsed);
          if (parsed[3] >= 0.999) break;
        }
      }
      let bg: [number, number, number] = [0, 0, 0];
      for (let i = chain.length - 1; i >= 0; i--) {
        bg = composite(chain[i]!, bg);
      }
      return bg;
    };
    const relLum = ([r, g, b]: [number, number, number]) => {
      const ch = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
    };
    const contrast = (fg: [number, number, number], bg: [number, number, number]) => {
      const l1 = relLum(fg);
      const l2 = relLum(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    const shell = document.querySelector<HTMLElement>(".shell")!;
    const tokens = getComputedStyle(shell);
    for (const token of ["--hue", "--base", "--ink", "--tone", "--tint", "--lens"]) {
      if (!tokens.getPropertyValue(token)) issues.push("Missing palette token " + token);
    }
    const artwork = document.querySelector(".artwork:not([inert])")?.getBoundingClientRect();
    if (artwork && Math.abs(artwork.width - artwork.height) > 1) issues.push("Cover is not square");
    const dialog = document.querySelector("dialog[open]");
    const pop = dialog?.querySelector(".menu")?.getBoundingClientRect();
    if (
      pop &&
      (pop.top < 13 ||
        pop.bottom > innerHeight - 11 ||
        pop.left < 13 ||
        pop.right > innerWidth - 13)
    )
      issues.push("Menu outside safe area");
    const rail = document
      .querySelector('.expanded:not([inert]) .timeline [role="slider"]')
      ?.getBoundingClientRect();
    if (
      artwork &&
      rail &&
      (Math.abs(artwork.left - rail.left) > 1 || Math.abs(artwork.right - rail.right) > 1)
    ) {
      issues.push("Seek rail must align with both artwork edges");
    }

    const header = document.querySelector("header");
    const main = document.querySelector("main");
    if (!main) {
      issues.push("missing <main> landmark");
    } else if (header && header.closest("main") !== null) {
      issues.push("<header> must not be nested inside <main>");
    }

    const headings = Array.from(document.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6")).filter(
      (h) => {
        const style = getComputedStyle(h);
        return style.display !== "none" && style.visibility !== "hidden";
      },
    );
    if (headings.length === 0 || Number(headings[0]!.tagName[1]) !== 1) {
      issues.push(
        `missing top-level h1 heading (found ${headings.map((h) => h.tagName).join(",") || "none"})`,
      );
    }
    const staticScreenTitles = new Set([
      "Library",
      "Grace",
      "Lyrics",
      "Offline",
      "Playback settings",
    ]);
    for (const h1 of document.querySelectorAll<HTMLElement>("h1")) {
      const style = getComputedStyle(h1);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const text = h1.textContent?.trim() ?? "";
      if (staticScreenTitles.has(text) && h1.scrollWidth > h1.clientWidth + 1) {
        issues.push(`h1 "${text}" ellipsized (${h1.scrollWidth} > ${h1.clientWidth})`);
      }
    }
    for (let idx = 1; idx < headings.length; idx++) {
      const prev = Number(headings[idx - 1]!.tagName[1]);
      const curr = Number(headings[idx]!.tagName[1]);
      if (curr > prev + 1) {
        issues.push(`skipped heading level h${prev} -> h${curr}`);
      }
    }

    for (const el of document.querySelectorAll(
      "html,body,.shell,main,.browser,.tabs,.scroll,.settings",
    )) {
      if (el.scrollWidth > el.clientWidth)
        issues.push(el.tagName + "." + el.className + " overflows horizontally");
    }
    for (const el of document.querySelectorAll<HTMLElement>("button,input,[role=slider]")) {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const name = el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 24);
      if (el.closest("[inert]") || (dialog && !dialog.contains(el))) continue;
      const extended = el.matches(".tabs button,.choices button,.artist");
      const targetHeight =
        rect.height + (extended ? 2 * Math.abs(parseFloat(getComputedStyle(el, ":after").top)) : 0);
      if (rect.left < -0.5 || rect.right > innerWidth + 0.5)
        issues.push(name + " outside viewport");
      if (mobile && (targetHeight < 43.5 || rect.width < 43.5)) {
        issues.push(
          `${name} target too small (${Math.round(rect.width)}x${Math.round(rect.height)})`,
        );
      }
      for (let parent = el.parentElement; parent; parent = parent.parentElement) {
        const bounds = parent.getBoundingClientRect();
        const style = getComputedStyle(parent);
        if (
          ["hidden", "clip"].includes(style.overflowX) &&
          (rect.left < bounds.left - 1 || rect.right > bounds.right + 1)
        )
          issues.push(name + " clipped horizontally");
        if (["auto", "scroll"].includes(style.overflowY)) break;
        if (
          ["hidden", "clip"].includes(style.overflowY) &&
          (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1)
        )
          issues.push(name + " clipped vertically");
      }
    }
    for (const slider of document.querySelectorAll<HTMLElement>("[role='slider']")) {
      const rect = slider.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const track = slider.firstElementChild;
      if (!(track instanceof HTMLElement)) continue;
      const trackStyle = getComputedStyle(track);
      const trackParsed = parseRgb(trackStyle.backgroundColor);
      if (trackParsed) {
        const bg = effectiveBg(slider);
        const trackRgb = composite(trackParsed, bg);
        const trackRatio = contrast(trackRgb, bg);
        if (trackRatio < 3.0) {
          issues.push(`low scrubber track contrast (${trackRatio.toFixed(2)} < 3.0)`);
        }
      }
    }
    for (const el of document.querySelectorAll<HTMLElement>(
      "button,h1,h2,h3,p,small,time,span,strong,label",
    )) {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height || el.closest("[inert]") || (dialog && !dialog.contains(el)))
        continue;
      const hasDirectText = Array.from(el.childNodes).some(
        (n) => n.nodeType === Node.TEXT_NODE && (n.textContent?.trim().length ?? 0) > 0,
      );
      if (!hasDirectText) continue;
      const style = getComputedStyle(el);
      const fontSize = parseFloat(style.fontSize);
      const minFont = el.matches(".format")
        ? 10.9
        : el.matches(".tabs button,.choices button,.pull")
          ? 11.9
          : el.tagName === "BUTTON"
            ? 13.5
            : 11.9;
      if (fontSize < minFont) {
        issues.push(`tiny text (${fontSize.toFixed(1)}px): ${el.textContent?.trim().slice(0, 20)}`);
      }
      const opacity = parseFloat(style.opacity);
      if (el.hasAttribute("disabled") || opacity < 0.99 || el.matches(".word")) continue;
      const fgParsed = parseRgb(style.color);
      if (!fgParsed) continue;
      const bg = effectiveBg(el);
      const fg = composite(fgParsed, bg);
      const ratio = contrast(fg, bg);
      const large = fontSize >= 24 || (fontSize >= 18.66 && Number(style.fontWeight) >= 700);
      const minRatio = large ? 3.0 : 4.5;
      if (ratio < minRatio) {
        issues.push(
          `low contrast (${ratio.toFixed(2)} < ${minRatio}): ${el.textContent?.trim().slice(0, 20)}`,
        );
      }
    }
    for (const word of document.querySelectorAll<HTMLElement>(".verses .word")) {
      const button = word.closest<HTMLElement>(".verses button");
      if (!button) continue;
      const style = getComputedStyle(word);
      const unsungParsed = parseRgb(style.backgroundColor);
      const fillParsed = parseRgb(style.backgroundImage);
      if (!unsungParsed || !fillParsed) {
        issues.push("unparsed active lyric word colors");
        continue;
      }
      const bg = effectiveBg(button);
      const unsung = composite(unsungParsed, bg);
      const fill = composite(fillParsed, bg);
      const fillRatio = contrast(fill, bg);
      const unsungRatio = contrast(unsung, bg);
      const separation = contrast(fill, unsung);
      if (fillRatio < 4.5) {
        issues.push(`low active lyric fill contrast (${fillRatio.toFixed(2)} < 4.5)`);
      }
      if (unsungRatio < 3.0) {
        issues.push(`low upcoming lyric contrast (${unsungRatio.toFixed(2)} < 3)`);
      }
      if (separation < 2.5) {
        issues.push(`low sung/upcoming lyric separation (${separation.toFixed(2)} < 2.5)`);
      }
    }
    return issues;
  }, isMobile);
  return errors.length ? [`[${label}] ${errors.join("; ")}`] : [];
};

const assertActivePillHoverContrast = async (page: Page, label: string): Promise<string[]> => {
  const issues: string[] = [];
  const scope = (await page.locator("dialog[open]").count())
    ? page.locator("dialog[open]")
    : page.locator("main");
  const activeButtons = scope.locator(
    'button:is([aria-pressed="true"],[aria-selected="true"]):not([inert] *)',
  );
  const count = await activeButtons.count();
  for (let i = 0; i < count; i++) {
    const btn = activeButtons.nth(i);
    if (!(await btn.isVisible())) continue;
    await btn.hover();
    const issue = await btn.evaluate((el) => {
      const parseRgb = (css: string): [number, number, number, number] | null => {
        const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/u);
        if (!m) {
          const rgb = css.match(/color\(srgb ([0-9.]+) ([0-9.]+) ([0-9.]+)(?: \/ ([0-9.]+))?\)/u);
          if (!rgb) return null;
          return [
            Number(rgb[1]) * 255,
            Number(rgb[2]) * 255,
            Number(rgb[3]) * 255,
            Number(rgb[4] ?? 1),
          ];
        }
        return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
      };
      const composite = (
        fg: [number, number, number, number],
        bg: [number, number, number],
      ): [number, number, number] => {
        const a = fg[3];
        return [
          fg[0] * a + bg[0] * (1 - a),
          fg[1] * a + bg[1] * (1 - a),
          fg[2] * a + bg[2] * (1 - a),
        ];
      };
      const effectiveBg = (node: HTMLElement): [number, number, number] => {
        const chain: [number, number, number, number][] = [];
        for (let cur: HTMLElement | null = node; cur; cur = cur.parentElement) {
          const parsed = parseRgb(getComputedStyle(cur).backgroundColor);
          if (parsed && parsed[3] > 0) {
            chain.push(parsed);
            if (parsed[3] >= 0.999) break;
          }
        }
        let bg: [number, number, number] = [0, 0, 0];
        for (let idx = chain.length - 1; idx >= 0; idx--) {
          bg = composite(chain[idx]!, bg);
        }
        return bg;
      };
      const relLum = ([r, g, b]: [number, number, number]) => {
        const ch = (v: number) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
      };
      const contrast = (fg: [number, number, number], bg: [number, number, number]) => {
        const l1 = relLum(fg);
        const l2 = relLum(bg);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const style = getComputedStyle(el);
      const fgParsed = parseRgb(style.color);
      if (!fgParsed) return null;
      const bg = effectiveBg(el);
      const fg = composite(fgParsed, bg);
      const ratio = contrast(fg, bg);
      if (ratio < 4.5) {
        const name = el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 24);
        return `hover low contrast (${ratio.toFixed(2)} < 4.5) on active button: ${name}`;
      }
      return null;
    });
    if (issue !== null) issues.push(`[${label}] ${issue}`);
  }
  await page.mouse.move(0, 0);
  return issues;
};

const assertFocusVisible = async (
  page: Page,
  selector: string,
  label: string,
  requireOutsideOffset = false,
): Promise<string[]> => {
  const target = page.locator(selector).first();
  if (!(await target.isVisible())) return [];
  await page.evaluate((sel) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) return;
    const focusables = Array.from(
      document.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [role="slider"]:not([aria-disabled="true"]), a[href], [tabindex="0"]',
      ),
    ).filter((n) => {
      const r = n.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const idx = focusables.indexOf(el);
    if (idx > 0) {
      focusables[idx - 1]!.focus();
    } else {
      el.focus();
    }
  }, selector);
  await page.keyboard.press("Tab");
  const focusedMatches = await target.evaluate((el) => document.activeElement === el);
  if (!focusedMatches) {
    await target.focus();
  }
  const issue = await target.evaluate((el, outside) => {
    if (!el.matches(":focus-visible")) {
      return "did not match :focus-visible after keyboard focus";
    }
    const style = getComputedStyle(el);
    const width = parseFloat(style.outlineWidth);
    if (style.outlineStyle === "none" || !(width >= 1.5)) {
      return `missing visible focus outline (style=${style.outlineStyle}, width=${style.outlineWidth})`;
    }
    if (outside) {
      const offset = parseFloat(style.outlineOffset);
      if (!(offset >= 1)) {
        return `filled glass control focus outline must be offset outside (got ${style.outlineOffset})`;
      }
    }
    return null;
  }, requireOutsideOffset);
  return issue !== null ? [`[${label}] ${selector}: ${issue}`] : [];
};

const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-ui-snap-"));
const musicDir = NodePath.join(tempDir, "music");
const dbPath = NodePath.join(tempDir, "grace.sqlite");

const port = await getFreePort();
const origin = `http://127.0.0.1:${port}`;

let child: NodeChildProcess.ChildProcess | undefined;
let serverLogs = "";

const waitForServer = async () => {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    try {
      const res = await fetch(`${origin}/api/health`);
      if (res.ok) return;
    } catch {
      // Starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`grace-server did not start.\n${serverLogs}`);
};

let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

try {
  const executablePath = findChromiumExecutable();
  browser = await chromium.launch({
    headless: true,
    ...(executablePath !== undefined ? { executablePath } : {}),
    args: ["--autoplay-policy=no-user-gesture-required"],
  });

  await buildShowcaseMusicDir(musicDir, browser);

  child = NodeChildProcess.spawn(serverBin, [], {
    env: {
      ...NodeProcess.env,
      GRACE_HOST: "127.0.0.1",
      GRACE_PORT: String(port),
      GRACE_DB_PATH: dbPath,
      GRACE_MUSIC_DIR: musicDir,
      GRACE_WEB_DIST_DIR: webDistDir,
      GRACE_DEV_USER: "danie",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    serverLogs += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    serverLogs += chunk.toString("utf8");
  });

  await waitForServer();

  // Trigger scan via API so both desktop and mobile start with an indexed library.
  const scanRes = await fetch(`${origin}/api/scan`, { method: "POST" });
  if (!scanRes.ok) {
    throw new Error(`Initial scan failed: ${scanRes.status}`);
  }

  const screens = [
    "listen",
    "collection",
    "now-playing",
    "queue",
    "lyrics",
    "playback-settings",
    "offline",
    "search",
  ];
  const focus = NodeProcess.argv[3];
  if (focus && !screens.includes(focus)) throw new Error("Unknown screen: " + focus);
  const navigateRoot = async (page: Page, mobile: boolean) => {
    if (await page.locator("dialog[open]").count()) await page.keyboard.press("Escape");
    if (await page.locator(".sheet").count()) {
      await page.getByRole("button", { name: "Back to cover" }).click();
      await page.locator(".sheet").waitFor({ state: "detached" });
    }
    if (mobile && (await page.locator(".player:not(.minimized)").count())) {
      await page.getByRole("button", { name: "Minimize player" }).click();
      await page.locator(".minimized").waitFor();
    }
    if (await page.locator(".browser .back").count()) await page.locator(".browser .back").click();
    if (!mobile) await page.getByRole("searchbox").fill("");
    await page.getByRole("tab", { name: "Songs" }).click();
  };
  const exerciseDrag = async (page: Page) => {
    const mini = page.locator(".mini .open");
    const rect = await mini.boundingBox();
    if (!rect) throw new Error("Missing mini player");
    const x = rect.x + rect.width / 2,
      y = rect.y + rect.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 90, { steps: 4 });
    const dragged = await mini.boundingBox();
    if (!dragged || Math.abs(rect.y - dragged.y - 90) > 1)
      throw new Error(
        `Player did not follow pointer, expected 90 px and got ${rect.y - (dragged?.y ?? 0)} px`,
      );
    await page.mouse.move(x, 80, { steps: 4 });
    await page.mouse.up();
    await page.getByRole("button", { name: "Minimize player" }).waitFor();
    const art = await page.locator(".artwork").boundingBox();
    if (!art) throw new Error("Missing expanded artwork");
    await page.mouse.move(x, art.y + 20);
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 5 });
    await page.mouse.up();
    await page.getByRole("button", { name: /Open Now Playing/u }).waitFor();
  };
  const openPairing = async (page: Page) => {
    await page.getByRole("button", { name: "Device approval" }).click();
    await page.getByRole("dialog", { name: "Device approval" }).waitFor();
    await page.route(
      "**/api/auth/pair",
      (route) =>
        route.fulfill({
          json: {
            code: "synthetic-code-for-layout-checks",
            expiresAtMs: 4102444800000,
            pairUri:
              "grace://pair?server=https%3A%2F%2Fexample.com&code=synthetic-code-for-layout-checks",
          },
        }),
      { times: 1 },
    );
    await page.getByRole("button", { name: "Create pairing link" }).click();
    await page.getByRole("img", { name: "Pairing QR code" }).waitFor();
  };
  const prepareTrack = async (page: Page, mobile: boolean) => {
    await page.getByRole("tab", { name: "Favorites", selected: true }).waitFor();
    await page.getByRole("tab", { name: "Songs" }).click();
    await page.locator(".sort").click();
    await page.getByRole("button", { name: "Artist", exact: true }).click();
    const row = page.locator(".library .row").filter({ hasText: "Mùa hạ còn vương" }).first();
    await row.getByRole("button", { name: /More actions for/u }).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor({ state: "visible" });
    const pin = dialog.getByRole("button", { name: "Pin offline" });
    if (await pin.isVisible()) await pin.click();
    await dialog.getByRole("button", { name: "Remove offline pin" }).waitFor();
    const fav = dialog.getByRole("button", { name: "Add to favorites" });
    if (await fav.isVisible()) await fav.click();
    await dialog.getByRole("button", { name: "Close Track actions" }).click();
    await row.locator(".entry").click();
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await page.getByRole("button", { name: "Play", exact: true }).waitFor();
    if (mobile) await page.locator(".mini .open").click();
    const seek = page.getByRole("slider", { name: "Seek" });
    await seek.press("Home");
    for (let i = 0; i < 5; i++) await seek.press("ArrowRight");
  };
  const openRoute = async (page: Page, route: string, mobile: boolean) => {
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    if (mobile && ["now-playing", "queue", "lyrics"].includes(route))
      await page.locator(".mini .open").click();
    switch (route) {
      case "listen":
        await page.getByRole("tab", { name: "Favorites" }).click();
        break;
      case "lyrics":
        await button("Lyrics").click();
        await page
          .getByText(/shizuka na hari/u)
          .first()
          .waitFor();
        break;
      case "queue":
        await button("Up next").click();
        break;
      case "search":
        if (mobile) await button("Search").click();
        await page.getByRole("searchbox").fill("mua");
        break;
      case "offline":
        await page.getByRole("tab", { name: "Offline" }).click();
        break;
      case "playback-settings":
        await button("Playback settings").click();
        break;
    }
  };

  for (const mobile of [false, true]) {
    const context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1320, height: 900 },
      deviceScaleFactor: 1,
      hasTouch: mobile,
      isMobile: mobile,
      colorScheme: "dark",
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin);
    await prepareTrack(page, mobile);
    for (const route of screens) {
      if (focus && route !== focus) continue;
      await navigateRoot(page, mobile);
      await openRoute(page, route, mobile);
      await page.mouse.move(0, 0);
      for (const colorScheme of ["dark", "light"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.waitForFunction(
          (dark) => document.documentElement.classList.contains("dark") === dark,
          colorScheme === "dark",
        );
        await page.evaluate(async () => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          await document.fonts.ready;
          await Promise.all(
            Array.from(document.images, (image) => {
              image.loading = "eager";
              return image.decode();
            }),
          );
        });
        const variant = (mobile ? 2 : 0) + (colorScheme === "light" ? 1 : 0);
        const label = route + "-" + variant;
        await page.screenshot({
          path: NodePath.join(outputDir, label + ".png"),
          animations: "disabled",
        });
        errors.push(...(await assertLayoutInvariants(page, label)));
        if (!mobile) {
          errors.push(...(await assertActivePillHoverContrast(page, label)));
        }
        if (route === "collection") {
          const collectionIssues = await page.evaluate(() => {
            const issues: string[] = [];
            const tabpanel = document.querySelector<HTMLElement>('[role="tabpanel"]');
            if (!tabpanel) {
              issues.push("Collection missing role=tabpanel");
            } else {
              const selectedTab = document.querySelector<HTMLElement>(
                '[role="tab"][aria-selected="true"]',
              );
              if (!selectedTab?.id || tabpanel.getAttribute("aria-labelledby") !== selectedTab.id) {
                issues.push("tabpanel aria-labelledby does not match selected tab id");
              }
              for (const t of document.querySelectorAll<HTMLElement>('[role="tab"]')) {
                if (t.getAttribute("aria-controls") !== tabpanel.id) {
                  issues.push(`tab ${t.textContent} missing aria-controls=${tabpanel.id}`);
                }
              }
            }
            const pinnedRow = document.querySelector<HTMLElement>(".row:has(.pinned)");
            const unpinnedRow = document.querySelector<HTMLElement>(".row:not(:has(.pinned))");
            if (pinnedRow && unpinnedRow) {
              const pTime = pinnedRow.querySelector("time")?.getBoundingClientRect().right;
              const uTime = unpinnedRow.querySelector("time")?.getBoundingClientRect().right;
              if (pTime !== undefined && uTime !== undefined && Math.abs(pTime - uTime) > 1) {
                issues.push(
                  `pinned vs unpinned <time> misaligned (${pTime.toFixed(1)} vs ${uTime.toFixed(1)})`,
                );
              }
            }
            return issues;
          });
          if (collectionIssues.length) {
            errors.push(`[${label}] ${collectionIssues.join("; ")}`);
          }
          if (!mobile) {
            const unpinnedRow = page.locator(".row:not(:has(.pinned))").first();
            if (await unpinnedRow.isVisible()) {
              const before = await unpinnedRow.evaluate((row) => ({
                time: row.querySelector("time")?.getBoundingClientRect().right ?? 0,
                album: row.querySelector(".meta")?.getBoundingClientRect().right ?? 0,
              }));
              await unpinnedRow.hover();
              const after = await unpinnedRow.evaluate((row) => ({
                time: row.querySelector("time")?.getBoundingClientRect().right ?? 0,
                album: row.querySelector(".meta")?.getBoundingClientRect().right ?? 0,
              }));
              await page.mouse.move(0, 0);
              if (Math.abs(after.time - before.time) > 0.5) {
                errors.push(
                  `[${label}] <time> shifted horizontally on row hover (${before.time.toFixed(1)} -> ${after.time.toFixed(1)})`,
                );
              }
              if (Math.abs(after.album - before.album) > 0.5) {
                errors.push(
                  `[${label}] .meta shifted horizontally on row hover (${before.album.toFixed(1)} -> ${after.album.toFixed(1)})`,
                );
              }
            }
          }
        }
        if (route === "queue") {
          const title = await page.locator(".track-head strong").textContent();
          if (title !== (await page.locator(".song-text").textContent()))
            errors.push("Up next lost the current track");
          if (!(await page.locator(".queue-row .handle").count()))
            errors.push("No upcoming tracks");
        }
        if (route === "now-playing") {
          const settingsCount = await page
            .getByRole("button", { name: "Playback settings" })
            .count();
          if (settingsCount > 1) {
            errors.push(`[${label}] duplicate Playback settings buttons: ${settingsCount}`);
          }
          errors.push(
            ...(await assertFocusVisible(page, '[role="slider"][aria-label="Seek"]', label)),
          );
          errors.push(...(await assertFocusVisible(page, "button.main-key", label, true)));
          await page.getByRole("button", { name: "Track actions", exact: true }).click();
          errors.push(...(await assertLayoutInvariants(page, label + "-track-actions", mobile)));
          await page.keyboard.press("Escape");
        }
        if (route === "playback-settings") {
          errors.push(
            ...(await assertFocusVisible(page, ".settings button[aria-expanded]", label, true)),
          );
          await openPairing(page);
          errors.push(...(await assertLayoutInvariants(page, label + "-pair-mobile", mobile)));
          await page.keyboard.press("Escape");
          await page.getByRole("button", { name: "Playback settings", exact: true }).click();
        }
      }
      if (route === "queue") {
        const handle = page.locator(".queue-row .handle");
        const title = await page.locator(".queue-row strong").first().textContent();
        await handle.first().press("ArrowDown");
        if (
          !(await handle.nth(1).evaluate((el) => document.activeElement === el)) ||
          (await page.locator(".queue-row strong").nth(1).textContent()) !== title
        )
          errors.push("Queue move lost focus or order");
        await handle.nth(1).press("ArrowUp");
        await handle.nth(1).click();
        await page.getByRole("button", { name: "Move up" }).click();
        await handle.first().click();
        await page.getByRole("button", { name: "Move down" }).click();
      }
      if (route === "collection") {
        const albumsTab = page.getByRole("tab", { name: "Albums", exact: true });
        const songsTab = page.getByRole("tab", { name: "Songs", exact: true });
        await albumsTab.focus();
        await page.keyboard.press("Space");
        const albumsSelected = await albumsTab.getAttribute("aria-selected");
        const pauseCount = await page.getByRole("button", { name: "Pause", exact: true }).count();
        if (albumsSelected !== "true" || pauseCount > 0) {
          errors.push(
            `[${route}-${mobile ? "mobile" : "desktop"}] Space on focused button failed (albumsSelected=${albumsSelected}, pauseCount=${pauseCount})`,
          );
        }
        await page.locator(".tile").first().click();
        await page.getByRole("button", { name: "Play album" }).waitFor();
        await page.getByRole("button", { name: "Shuffle album" }).waitFor();
        await page.getByRole("button", { name: "Back to library" }).click();
        await songsTab.click();
      }
    }
    if (mobile && (!focus || focus === "listen")) {
      await navigateRoot(page, true);
      await exerciseDrag(page);
      const mini = page.locator(".mini");
      const before = await mini.locator("strong").textContent();
      if (await mini.locator("[role=slider],progress").count())
        errors.push("Mini player contains a meter");
      await mini.getByRole("button", { name: "Next" }).click();
      await page.waitForFunction(
        (prev) => document.querySelector(".mini strong")?.textContent !== prev,
        before,
      );
    }
    await navigateRoot(page, mobile);
    await page.getByRole("tab", { name: "Offline" }).click();
    await page.reload();
    await page.getByRole("tab", { name: "Offline", selected: true }).waitFor();
    await page.getByRole("button", { name: "Sort library, Artist" }).waitFor();
    await context.close();
    if (errors.length) throw new Error(errors.join("\n"));
  }

  // 320px + 150% text-scale mobile pass
  {
    const context = await browser.newContext({
      viewport: { width: 320, height: 640 },
      deviceScaleFactor: 1,
      hasTouch: true,
      isMobile: true,
      colorScheme: "dark",
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = "150%";
    });
    await prepareTrack(page, true);
    for (const route of screens) {
      if (focus && route !== focus) continue;
      await navigateRoot(page, true);
      await openRoute(page, route, true);
      for (const colorScheme of ["dark", "light"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.waitForFunction(
          (dark) => document.documentElement.classList.contains("dark") === dark,
          colorScheme === "dark",
        );
        await page.evaluate(async () => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          await document.fonts.ready;
          await Promise.all(
            Array.from(document.images, (image) => {
              image.loading = "eager";
              return image.decode();
            }),
          );
        });
        errors.push(
          ...(await assertLayoutInvariants(page, `320-150-${route}-${colorScheme}`, true)),
        );
        if (route === "now-playing" || route === "queue" || route === "playback-settings") {
          await page.screenshot({
            path: NodePath.join(outputDir, `320-150-${route}-${colorScheme}.png`),
            animations: "disabled",
          });
        }
        if (route === "collection") {
          await page.screenshot({
            path: NodePath.join(outputDir, `320-150-collection-${colorScheme}.png`),
            animations: "disabled",
          });
          const narrowIssues = await page.evaluate(() => {
            const issues: string[] = [];
            for (const el of document.querySelectorAll<HTMLElement>(".row .meta")) {
              if (el.getBoundingClientRect().width < 90) issues.push("Crushed song title");
            }
            return issues;
          });
          if (narrowIssues.length) {
            errors.push(`[320-150-${route}-${colorScheme}] ${narrowIssues.join("; ")}`);
          }
        }
        if (route === "playback-settings") {
          await openPairing(page);
          errors.push(
            ...(await assertLayoutInvariants(page, "320-150-pairing-" + colorScheme, true)),
          );
          await page.keyboard.press("Escape");
          await page.getByRole("button", { name: "Playback settings", exact: true }).click();
        }
      }
    }
    if (!focus || focus === "listen") {
      await navigateRoot(page, true);
      await exerciseDrag(page);
      const mini = page.locator(".mini");
      const before = await mini.locator("strong").textContent();
      if (await mini.locator("[role=slider],progress").count())
        errors.push("Mini player contains a meter");
      await mini.getByRole("button", { name: "Next" }).click();
      await page.waitForFunction(
        (prev) => document.querySelector(".mini strong")?.textContent !== prev,
        before,
      );
    }
    await navigateRoot(page, true);
    await page.getByRole("tab", { name: "Offline" }).click();
    await page.reload();
    await page.getByRole("tab", { name: "Offline", selected: true }).waitFor();
    await page.getByRole("button", { name: "Sort library, Artist" }).waitFor();
    await context.close();
    if (errors.length) throw new Error(errors.join("\n"));
  }

  // Stitch 320x640 @ 150% visual proof if captured
  if (!focus || focus === "collection") {
    const dark320 = NodePath.join(outputDir, "320-150-collection-dark.png");
    const light320 = NodePath.join(outputDir, "320-150-collection-light.png");
    if (NodeFS.existsSync(dark320) && NodeFS.existsSync(light320)) {
      const darkB64 = NodeFS.readFileSync(dark320).toString("base64");
      const lightB64 = NodeFS.readFileSync(light320).toString("base64");
      const stitchPage = await browser.newPage({ viewport: { width: 700, height: 700 } });
      await stitchPage.setContent(`<!doctype html>
        <body style="margin:0;background:#252630;color:#e6e8ff;font:600 18px sans-serif;padding:16px;display:flex;gap:20px;align-items:flex-start;">
          <div><div style="margin-bottom:10px">320x640 @ 150% / dark</div><img src="data:image/png;base64,${darkB64}" width="320" height="640"/></div>
          <div><div style="margin-bottom:10px">320x640 @ 150% / light</div><img src="data:image/png;base64,${lightB64}" width="320" height="640"/></div>
        </body>`);
      await stitchPage
        .locator("img")
        .nth(1)
        .evaluate((img: HTMLImageElement) => img.decode());
      await stitchPage.screenshot({
        path: NodePath.join(outputDir, "320-150-collection-proof.png"),
        animations: "disabled",
      });
      await stitchPage.close();
    }
  }

  // Pre-paint dark mode flash check
  {
    const darkContext = await browser.newContext({
      viewport: { width: 1320, height: 900 },
      colorScheme: "light",
      serviceWorkers: "block",
    });
    const darkPage = await darkContext.newPage();
    await darkPage.addInitScript(() => {
      localStorage.setItem("grace:appearance:v1", JSON.stringify({ mode: "dark" }));
      document.addEventListener("DOMContentLoaded", () => {
        (
          window as unknown as {
            __prePaintDark?: { dark: boolean; themeColor: string | null; bg: string };
          }
        ).__prePaintDark = {
          dark: document.documentElement.classList.contains("dark"),
          themeColor:
            document.querySelector('meta[name="theme-color"]')?.getAttribute("content") ?? null,
          bg: getComputedStyle(document.documentElement).backgroundColor,
        };
      });
    });
    await darkPage.goto(origin);
    const result = await darkPage.evaluate(
      () =>
        (
          window as unknown as {
            __prePaintDark?: { dark: boolean; themeColor: string | null; bg: string };
          }
        ).__prePaintDark,
    );
    await darkContext.close();
    if (!result?.dark || result.themeColor !== "#000000" || result.bg === "rgb(247, 248, 255)") {
      throw new Error(`Dark mode initial paint flash detected: ${JSON.stringify(result)}`);
    }
  }

  // >100-track virtualization & Search scroll stability check
  {
    const sourceTrack = NodePath.join(musicDir, SHOWCASE_TRACKS[0]!.file);
    for (let idx = 1; idx <= 105; idx++) {
      const target = NodePath.join(musicDir, `bulk-${String(idx).padStart(3, "0")}.flac`);
      if (!NodeFS.existsSync(target)) {
        NodeFS.linkSync(sourceTrack, target);
      }
    }
    const bulkScanRes = await fetch(`${origin}/api/scan`, { method: "POST" });
    if (!bulkScanRes.ok) {
      throw new Error(`Bulk scan failed: ${bulkScanRes.status}`);
    }

    const bulkProfiles = [
      {
        label: "desktop",
        viewport: { width: 1320, height: 900 },
        mobile: false,
        fontScale: undefined,
      },
      {
        label: "mobile",
        viewport: { width: 390, height: 844 },
        mobile: true,
        fontScale: undefined,
      },
      {
        label: "mobile-320-150",
        viewport: { width: 320, height: 640 },
        mobile: true,
        fontScale: "150%",
      },
    ] as const;

    const assertVirtualizedWindow = async (page: Page, tag: string, expectedLastIndex?: number) => {
      await page.evaluate(
        () =>
          new Promise<void>((r) =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() => requestAnimationFrame(() => r())),
            ),
          ),
      );
      const virtIssue = await page.evaluate((lastIdx) => {
        const scrollEl =
          document.querySelector<HTMLElement>(".queue") ??
          document.querySelector<HTMLElement>(".library");
        const rows = Array.from(scrollEl?.querySelectorAll<HTMLElement>(".row") ?? []);
        if (rows.length >= 40) {
          return `virtualized row DOM count not bounded (${rows.length} >= 40)`;
        }
        if (rows.length === 0) {
          return "no virtualized rows rendered";
        }
        for (let i = 0; i < rows.length - 1; i++) {
          const a = rows[i]!.getBoundingClientRect();
          const b = rows[i + 1]!.getBoundingClientRect();
          if (a.bottom > b.top + 0.5) {
            return `overlapping virtualized rows at index ${i} (${a.bottom.toFixed(1)} > ${b.top.toFixed(1)})`;
          }
        }
        if (lastIdx !== undefined && scrollEl) {
          const lastRow = rows[rows.length - 1]!;
          if (Number(lastRow.dataset.index) !== lastIdx) {
            return `final row index ${lastIdx} not reached (last rendered=${lastRow.dataset.index})`;
          }
          const scrollRect = scrollEl.getBoundingClientRect();
          const lastRect = lastRow.getBoundingClientRect();
          if (lastRect.bottom > scrollRect.bottom + 2 || lastRect.top < scrollRect.top - 2) {
            return `final row ${lastIdx} outside scroll viewport (${lastRect.top.toFixed(1)}..${lastRect.bottom.toFixed(1)} vs ${scrollRect.top.toFixed(1)}..${scrollRect.bottom.toFixed(1)})`;
          }
        }
        return null;
      }, expectedLastIndex);
      if (virtIssue !== null) {
        throw new Error(`[${tag}] ${virtIssue}`);
      }
    };

    for (const profile of bulkProfiles) {
      const bulkContext = await browser.newContext({
        viewport: profile.viewport,
        hasTouch: profile.mobile,
        isMobile: profile.mobile,
        colorScheme: "dark",
        reducedMotion: "reduce",
        serviceWorkers: "block",
      });
      const bulkPage = await bulkContext.newPage();
      bulkPage.setDefaultTimeout(5000);
      const bulkErrors: string[] = [];
      bulkPage.on("console", (message) => {
        if (message.type() === "error") bulkErrors.push(message.text());
      });
      bulkPage.on("pageerror", (error) => bulkErrors.push(error.message));
      await bulkPage.goto(origin);
      if (profile.fontScale !== undefined) {
        await bulkPage.evaluate((scale) => {
          document.documentElement.style.fontSize = scale;
        }, profile.fontScale);
      }
      await bulkPage.getByRole("tab", { name: "Songs" }).click();
      await bulkPage.locator('.library[data-count="113"]').waitFor();
      const scrollPositions = [0, 0.45, 0.9, 1];
      for (const ratio of scrollPositions) {
        await bulkPage.evaluate((r) => {
          const el = document.querySelector<HTMLElement>(".scroll");
          if (el) el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * r);
        }, ratio);
        await assertVirtualizedWindow(
          bulkPage,
          `bulk-${profile.label} @ ${ratio}`,
          ratio === 1 ? 112 : undefined,
        );
      }

      if (profile.label === "mobile-320-150") {
        await bulkPage.evaluate(() => {
          const el = document.querySelector<HTMLElement>(".scroll");
          if (el) el.scrollTop = 0;
        });
        await bulkPage.locator(".row .entry").first().click();
        await bulkPage.getByRole("button", { name: "Pause", exact: true }).click();
        await bulkPage.locator(".mini .open").click();
        await bulkPage.getByRole("button", { name: "Up next" }).click();
        await bulkPage.locator(".queue-row").first().waitFor();
        await bulkPage.locator(".queue").evaluate((el) => (el.scrollTop = el.scrollHeight));
        await assertVirtualizedWindow(bulkPage, "bulk-320-150-queue-bottom", 112);
        await bulkPage.locator(".queue-row .handle").last().click();
        await bulkPage.getByRole("button", { name: "Remove from queue" }).click();
        await assertVirtualizedWindow(bulkPage, "bulk-320-150-queue-shrink-112", 111);
        await bulkPage.getByRole("button", { name: "Clear queue" }).click();
        await bulkPage.locator(".player").waitFor({ state: "detached" });
        await bulkPage.locator(".library").evaluate((el) => (el.scrollTop = el.scrollHeight));
        await assertVirtualizedWindow(bulkPage, "bulk-320-150-collection-bottom", 112);
        for (let idx = 86; idx <= 105; idx++) {
          NodeFS.rmSync(NodePath.join(musicDir, `bulk-${String(idx).padStart(3, "0")}.flac`), {
            force: true,
          });
        }
        const shrinkScanRes = await fetch(`${origin}/api/scan`, { method: "POST" });
        if (!shrinkScanRes.ok) {
          throw new Error(`Shrink scan failed: ${shrinkScanRes.status}`);
        }
        await bulkPage.locator('.library[data-count="93"]').waitFor();
        await assertVirtualizedWindow(bulkPage, "bulk-320-150-collection-shrink-93", 92);
      }

      if (!profile.mobile) {
        await bulkPage.keyboard.press("Control+k");
        const searchBox = bulkPage.getByRole("searchbox");
        await searchBox.waitFor({ state: "visible" });
        await bulkPage.evaluate(() => {
          const scrollEl = document.querySelector<HTMLElement>(".scroll");
          if (scrollEl) scrollEl.scrollTop = 300;
          (window as unknown as { __searchScrollEl?: HTMLElement | null }).__searchScrollEl =
            scrollEl;
        });
        await searchBox.focus();
        await searchBox.dispatchEvent("compositionstart");
        await searchBox.fill("む");
        if (
          await bulkPage
            .locator(".library")
            .evaluate((el) => el.scrollTop !== 300 || el.dataset.count !== "113")
        )
          throw new Error("IME draft changed results or scroll");
        await searchBox.fill("mùa");
        await searchBox.dispatchEvent("compositionend", { data: "mùa" });
        const searchCheck = await bulkPage.evaluate(() => {
          const scrollEl = document.querySelector<HTMLElement>(".scroll");
          const sameNode =
            scrollEl !== null &&
            scrollEl ===
              (window as unknown as { __searchScrollEl?: HTMLElement | null }).__searchScrollEl;
          const activeIsSearch =
            document.activeElement instanceof HTMLInputElement &&
            document.activeElement.type === "search";
          return {
            sameNode,
            activeIsSearch,
            scrollTop: scrollEl?.scrollTop ?? -1,
          };
        });
        if (!searchCheck.sameNode || !searchCheck.activeIsSearch || searchCheck.scrollTop !== 0) {
          throw new Error(`Search scroll/focus regression: ${JSON.stringify(searchCheck)}`);
        }
      }
      await bulkContext.close();
      if (bulkErrors.length) {
        throw new Error(`[bulk-${profile.label}] ${bulkErrors.join("\n")}`);
      }
    }
  }
} finally {
  if (browser !== undefined) await browser.close();
  child?.kill();
  NodeFS.rmSync(tempDir, { recursive: true, force: true });
}
