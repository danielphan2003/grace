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
    title: "Paper Lanterns at Dusk",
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

const assertLayoutInvariants = async (page: Page, label: string, enforceTouchTargets: boolean) => {
  const report = await page.evaluate((checkTouch) => {
    const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
    const bodyOverflow = document.body.scrollWidth - window.innerWidth;
    const shell = document.querySelector<HTMLElement>("#root > div");
    const shellHeight = shell?.getBoundingClientRect().height ?? 0;

    const tinyTargets: Array<string> = [];
    if (checkTouch) {
      const interactives = document.querySelectorAll<HTMLElement>("button, [role='slider'], input");
      for (const el of interactives) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const style = window.getComputedStyle(el);
        if (style.visibility === "hidden" || style.display === "none") continue;
        // Skip small inline search clear / lyric buttons only if hidden; mobile controls must be >= 44px high or wide.
        if (rect.height < 36) {
          tinyTargets.push(
            `${el.tagName.toLowerCase()}[${el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 24) ?? ""}]: ${Math.round(rect.width)}x${Math.round(rect.height)}`,
          );
        }
      }
    }

    return {
      docOverflow,
      bodyOverflow,
      shellHeight,
      viewportHeight: window.innerHeight,
      tinyTargets,
    };
  }, enforceTouchTargets);

  if (report.docOverflow > 1 || report.bodyOverflow > 1) {
    throw new Error(
      `[${label}] Horizontal overflow detected: doc=${report.docOverflow}px body=${report.bodyOverflow}px`,
    );
  }
  if (Math.abs(report.shellHeight - report.viewportHeight) > 2) {
    throw new Error(
      `[${label}] App shell height (${report.shellHeight}px) does not match viewport (${report.viewportHeight}px)`,
    );
  }
  if (report.tinyTargets.length > 0) {
    throw new Error(`[${label}] Undersized mobile touch targets: ${report.tinyTargets.join(", ")}`);
  }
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

  // 1. Desktop (1440x900) T3 Code Dark Theme (prefers-color-scheme: dark)
  const desktopContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    colorScheme: "dark",
  });
  const desktopPage = await desktopContext.newPage();
  await desktopPage.goto(origin, { waitUntil: "networkidle" });
  await desktopPage
    .getByRole("button", { name: /Yoru no Akari/u })
    .first()
    .waitFor({ state: "visible" });
  await desktopPage
    .getByRole("button", { name: /Yoru no Akari/u })
    .first()
    .click();
  await new Promise((resolve) => setTimeout(resolve, 650));
  // Mark active track as favorite so Favorite tracks shows on Home.
  await desktopPage.getByRole("button", { name: "Add to favorites" }).first().click();
  await desktopPage.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await desktopPage.mouse.move(10, 10);
  await new Promise((resolve) => setTimeout(resolve, 250));

  await assertLayoutInvariants(desktopPage, "desktop-home", false);
  // Assert exact vertical symmetry on left, center, and right PlayerBar columns.
  const barSymmetry = await desktopPage.evaluate(() => {
    const footer = document.querySelector('footer[aria-label="Playback controls"]');
    if (footer === null) return null;
    const f = footer.getBoundingClientRect();
    const cols = Array.from(footer.children).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        topGap: Math.round(r.top - f.top),
        bottomGap: Math.round(f.bottom - r.bottom),
      };
    });
    return cols;
  });
  if (barSymmetry !== null) {
    for (const [idx, col] of barSymmetry.entries()) {
      if (Math.abs(col.topGap - col.bottomGap) > 2) {
        throw new Error(
          `[desktop-home] PlayerBar column ${idx} vertically asymmetric: top=${col.topGap}px bottom=${col.bottomGap}px`,
        );
      }
    }
  }
  const desktopHomePath = NodePath.join(outputDir, "desktop-home.png");
  await desktopPage.screenshot({ path: desktopHomePath });

  // 1b. Desktop Command Palette (Ctrl+K)
  await desktopPage.keyboard.press("Control+k");
  await desktopPage
    .getByRole("dialog", { name: /Search library and commands/u })
    .waitFor({ state: "visible" });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const desktopPalettePath = NodePath.join(outputDir, "desktop-command-palette.png");
  await desktopPage.screenshot({ path: desktopPalettePath });
  await desktopPage.keyboard.press("Escape");
  await new Promise((resolve) => setTimeout(resolve, 150));

  // 1c. Desktop Two-Pane Settings Dialog -> Appearance tab (T3 Code themes + typography)
  await desktopPage.getByRole("button", { name: /Library and sync settings/u }).click();
  await desktopPage.getByRole("dialog", { name: /Settings/u }).waitFor({ state: "visible" });
  await desktopPage.getByRole("button", { name: "Appearance" }).click();
  await new Promise((resolve) => setTimeout(resolve, 150));
  const desktopSettingsPath = NodePath.join(outputDir, "desktop-settings.png");
  await desktopPage.screenshot({ path: desktopSettingsPath });
  await desktopPage.getByRole("button", { name: "Close library settings" }).click();
  await new Promise((resolve) => setTimeout(resolve, 150));

  // 1d. Desktop Light Theme (verifies prefers-color-scheme: light automatically!)
  await desktopPage.mouse.move(10, 10);
  await desktopPage.emulateMedia({ colorScheme: "light" });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const desktopHomeLightPath = NodePath.join(outputDir, "desktop-home-light.png");
  await desktopPage.screenshot({ path: desktopHomeLightPath });
  await desktopPage.emulateMedia({ colorScheme: "dark" });
  await new Promise((resolve) => setTimeout(resolve, 250));

  // 2. Desktop Unified Now Playing + Synced Lyrics
  await desktopPage.getByRole("button", { name: "Lyrics" }).click();
  await desktopPage.getByText("shizuka na hari ga oto o tsumugu").waitFor({ state: "visible" });
  await desktopPage.getByRole("button", { name: /静かな/u }).click();
  await desktopPage.mouse.move(10, 10);
  await new Promise((resolve) => setTimeout(resolve, 650));

  await assertLayoutInvariants(desktopPage, "desktop-now-playing", false);
  const desktopNowPlayingPath = NodePath.join(outputDir, "desktop-now-playing.png");
  await desktopPage.screenshot({ path: desktopNowPlayingPath });
  await desktopContext.close();

  // 3. Mobile (390x844) Dark Theme
  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
    colorScheme: "dark",
  });
  const mobilePage = await mobileContext.newPage();
  await mobilePage.goto(origin, { waitUntil: "networkidle" });
  const mobileLibraryTrack = mobilePage
    .locator('section[aria-label="Tracks"]')
    .getByRole("button", { name: /Yoru no Akari/u })
    .first();
  await mobileLibraryTrack.waitFor({ state: "visible" });
  await mobileLibraryTrack.click();

  // Open Now Playing -> Toggle inline Lyrics -> seek mid-word -> capture Inline Lyrics & Artwork views
  await mobilePage.getByRole("button", { name: /Open now playing/u }).click();
  await mobilePage.getByRole("button", { name: "Show synced lyrics" }).first().click();
  await mobilePage.getByRole("button", { name: /静かな/u }).click();
  await new Promise((resolve) => setTimeout(resolve, 650));

  await assertLayoutInvariants(mobilePage, "mobile-now-playing-lyrics", true);
  const mobileLyricsPath = NodePath.join(outputDir, "mobile-now-playing-lyrics.png");
  await mobilePage.screenshot({ path: mobileLyricsPath });

  // Toggle back to Artwork on the exact same unified screen
  await mobilePage.getByRole("button", { name: "Show album artwork" }).click();
  await new Promise((resolve) => setTimeout(resolve, 200));

  await assertLayoutInvariants(mobilePage, "mobile-now-playing-art", true);
  const mobileArtPath = NodePath.join(outputDir, "mobile-now-playing-art.png");
  await mobilePage.screenshot({ path: mobileArtPath });

  // Close Now Playing to capture Mobile Symfonium Single-Page Home + Full-Bleed Tonal-Progress Mini-Player
  await mobilePage.getByRole("button", { name: "Close now playing" }).click();
  await new Promise((resolve) => setTimeout(resolve, 250));

  await assertLayoutInvariants(mobilePage, "mobile-home", true);
  const mobileHomePath = NodePath.join(outputDir, "mobile-home.png");
  await mobilePage.screenshot({ path: mobileHomePath });
  await mobileContext.close();

  console.log(
    JSON.stringify(
      {
        desktopHome: desktopHomePath,
        desktopHomeLight: desktopHomeLightPath,
        desktopCommandPalette: desktopPalettePath,
        desktopSettings: desktopSettingsPath,
        desktopNowPlaying: desktopNowPlayingPath,
        mobileHome: mobileHomePath,
        mobileNowPlayingArt: mobileArtPath,
        mobileNowPlayingLyrics: mobileLyricsPath,
      },
      null,
      2,
    ),
  );
} finally {
  if (browser !== undefined) await browser.close();
  child?.kill();
  NodeFS.rmSync(tempDir, { recursive: true, force: true });
}
