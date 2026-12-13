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
    durationSec: 13,
    freqHz: 440,
    sampleRate: 48_000,
    palette: ["#0a1931", "#1d4ed8", "#7dd3fc"],
    motif: "rings",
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

const assertLayoutInvariants = async (page: Page, label: string): Promise<string[]> => {
  const isMobile = label.endsWith("-2") || label.endsWith("-3");
  const errors = await page.evaluate((mobile) => {
    const issues: string[] = [];
    const parseRgb = (css: string): [number, number, number, number] | null => {
      const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/u);
      if (!m) return null;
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

    for (const el of document.querySelectorAll(
      "html,body,main,.pane,.listen,.tabs,.scroll,.settings",
    )) {
      if (el.scrollWidth > el.clientWidth)
        issues.push(el.tagName + "." + el.className + " overflows horizontally");
    }
    for (const el of document.querySelectorAll<HTMLElement>("button,input,[role=slider]")) {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height || el.closest(".peek")) continue;
      const name = el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 24);
      if (rect.left < -0.5 || rect.right > innerWidth + 0.5)
        issues.push(name + " outside viewport");
      if (
        mobile &&
        !el.classList.contains("song") &&
        !el.classList.contains("artist") &&
        !el.closest(".sleeves") &&
        (rect.height < 43.5 || rect.width < 43.5)
      ) {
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
    for (const el of document.querySelectorAll<HTMLElement>(
      "button,h1,h2,h3,p,small,time,span,strong,label",
    )) {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height || el.closest(".peek")) continue;
      const hasDirectText = Array.from(el.childNodes).some(
        (n) => n.nodeType === Node.TEXT_NODE && (n.textContent?.trim().length ?? 0) > 0,
      );
      if (!hasDirectText) continue;
      const style = getComputedStyle(el);
      const fontSize = parseFloat(style.fontSize);
      const minFont = el.tagName === "BUTTON" ? 13.5 : 11.9;
      if (fontSize < minFont) {
        issues.push(`tiny text (${fontSize.toFixed(1)}px): ${el.textContent?.trim().slice(0, 20)}`);
      }
      const opacity = parseFloat(style.opacity);
      if (el.hasAttribute("disabled") || opacity < 0.99) continue;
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
    return issues;
  }, isMobile);
  return errors.length ? [`[${label}] ${errors.join("; ")}`] : [];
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
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await page.goto(origin);
    if (mobile) await button("Collection").click();
    await page.locator(".row .entry").filter({ hasText: "Yoru no Akari" }).first().click();
    await button("Pause").click();
    await button("Play").waitFor();
    const seek = page.getByRole("slider", { name: "Seek" });
    await seek.press("Home");
    for (let i = 0; i < 5; i++) await seek.press("ArrowRight");
    for (const route of screens) {
      if (focus && route !== focus) continue;
      await button("Grace").click();
      switch (route) {
        case "listen":
          break;
        case "collection":
          await button("Collection").click();
          break;
        case "now-playing":
          await button("Now Playing").click();
          break;
        case "lyrics":
          if (mobile) await button("Now Playing").click();
          await button("Lyrics").first().click();
          await page
            .getByText(/shizuka na hari/u)
            .first()
            .waitFor();
          break;
        case "queue":
          await button("Queue").first().click();
          break;
        case "search":
          await button("Search").click();
          await page.getByRole("searchbox").fill("mua");
          break;
        case "offline":
          await page.getByRole("button", { name: /^Offline /u }).click();
          break;
        case "playback-settings":
          if (mobile) await button("Now Playing").click();
          await button("Playback settings").first().click();
          break;
      }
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
          await Promise.all(Array.from(document.images, (image) => image.decode()));
        });
        const variant = (mobile ? 2 : 0) + (colorScheme === "light" ? 1 : 0);
        const label = route + "-" + variant;
        await page.screenshot({
          path: NodePath.join(outputDir, label + ".png"),
          animations: "disabled",
        });
        errors.push(...(await assertLayoutInvariants(page, label)));
      }
    }
    await context.close();
    if (errors.length) throw new Error(errors.join("\n"));
  }
} finally {
  if (browser !== undefined) await browser.close();
  child?.kill();
  NodeFS.rmSync(tempDir, { recursive: true, force: true });
}
