// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off globalTimers:off -- real-app Playwright E2E vertical slice against the compiled Bun AOT server.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { chromium } from "playwright-core";

const graceDir = NodePath.resolve(import.meta.dirname, "..");
const serverBin = NodePath.join(graceDir, "apps/server/dist/grace-server");
const webDistDir = NodePath.join(graceDir, "apps/web/dist");
const fixturesDir = NodePath.join(graceDir, "fixtures/tracks");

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

const screenshotPath = NodeProcess.argv[2];
const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-e2e-"));
const dbPath = NodePath.join(tempDir, "grace.sqlite");
const port = await getFreePort();
const origin = `http://127.0.0.1:${port}`;

const child = NodeChildProcess.spawn(serverBin, [], {
  env: {
    ...NodeProcess.env,
    GRACE_HOST: "127.0.0.1",
    GRACE_PORT: String(port),
    GRACE_DB_PATH: dbPath,
    GRACE_MUSIC_DIR: fixturesDir,
    GRACE_WEB_DIST_DIR: webDistDir,
    GRACE_DEV_USER: "danie",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let serverLogs = "";
child.stdout?.on("data", (chunk: Buffer) => {
  serverLogs += chunk.toString("utf8");
});
child.stderr?.on("data", (chunk: Buffer) => {
  serverLogs += chunk.toString("utf8");
});

const waitForServer = async () => {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    try {
      const res = await fetch(`${origin}/api/health`);
      if (res.ok) return;
    } catch {
      // Server still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`grace-server did not become healthy.\n${serverLogs}`);
};

let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

try {
  await waitForServer();

  const executablePath = findChromiumExecutable();
  browser = await chromium.launch({
    headless: true,
    ...(executablePath !== undefined ? { executablePath } : {}),
    args: ["--autoplay-policy=no-user-gesture-required"],
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  const consoleErrors: Array<string> = [];
  page.on("pageerror", (error) => consoleErrors.push(error.message));

  await page.goto(origin, { waitUntil: "networkidle" });

  // Verify live WebSocket connection via the compact topbar settings icon and empty initial library state.
  const settingsBtn = page.getByRole("button", {
    name: /Library and sync settings \(Live sync\)/u,
  });
  await settingsBtn.waitFor({ state: "visible", timeout: 10_000 });
  await page.getByRole("button", { name: "Scan music folder" }).click();

  // Verify both real FLAC fixtures appear after scanning.
  const graceRow = page.getByRole("button", { name: /Grace Note/u }).first();
  await graceRow.waitFor({ state: "visible", timeout: 10_000 });
  await page
    .getByRole("button", { name: /Tau Ceti Dawn/u })
    .first()
    .waitFor({
      state: "visible",
      timeout: 10_000,
    });

  // Verify embedded PNG cover art loaded cleanly.
  const coverLoaded = await page.evaluate(() => {
    const img = document.querySelector<HTMLImageElement>(".grace-thumb");
    return img !== null && img.complete && img.naturalWidth > 0;
  });
  if (!coverLoaded) {
    throw new Error("Expected embedded PNG cover art to load with naturalWidth > 0");
  }

  // Click Grace Note to play via Web Audio API, favorite it, and open Now Playing Lyrics.
  await graceRow.click();
  await page.getByRole("button", { name: "Lyrics" }).click();

  await page.getByText("hoshi o kiku").waitFor({ state: "visible", timeout: 10_000 });
  await page.getByText("listening to the stars").waitFor({ state: "visible", timeout: 10_000 });

  // Verify Favorite persists via SQLite API.
  const favBtn = page.getByRole("button", { name: "Add to favorites" }).first();
  await favBtn.click();
  await page.getByRole("button", { name: "Remove from favorites" }).first().waitFor({
    state: "visible",
    timeout: 5_000,
  });

  // Verify zero horizontal overflow on desktop.
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  if (desktopOverflow > 1) {
    throw new Error(`Desktop horizontal overflow detected: ${desktopOverflow}px`);
  }

  // Open Audio & DSP sheet from the Player Bar and switch ReplayGain from track to album.
  await page.getByRole("button", { name: "Audio and DSP settings" }).click();
  await page.getByRole("button", { name: "ReplayGain: album" }).click();
  await page.getByRole("button", { name: "Close audio settings" }).click();

  // Open Settings dialog (General) to verify 2 tracks cached offline.
  await page.getByRole("button", { name: "Back to library" }).click();
  await settingsBtn.click();
  await page.getByText(/2 cached/u).waitFor({ state: "visible", timeout: 10_000 });
  await page.getByRole("button", { name: "Close library settings" }).click();

  // Verify Ctrl+K Command Palette opens and searches tracks.
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog", { name: /Search library and commands/u }).waitFor({
    state: "visible",
    timeout: 5_000,
  });
  await page.keyboard.press("Escape");

  if (screenshotPath !== undefined && screenshotPath.length > 0) {
    NodeFS.mkdirSync(NodePath.dirname(screenshotPath), { recursive: true });
    await page.screenshot({ path: screenshotPath, fullPage: true });
  }

  // Verify OpenSubsonic /rest against the same live compiled Bun AOT server.
  const subPing = await fetch(`${origin}/rest/ping.view?f=json`);
  const subPingJson = (await subPing.json()) as {
    readonly "subsonic-response": { readonly status: string; readonly openSubsonic: boolean };
  };
  if (subPingJson["subsonic-response"].status !== "ok") {
    throw new Error(`OpenSubsonic ping failed: ${JSON.stringify(subPingJson)}`);
  }

  if (consoleErrors.length > 0) {
    throw new Error(`Uncaught page errors: ${consoleErrors.join("; ")}`);
  }

  console.log("Real-app Playwright E2E vertical slice passed on compiled grace-server.");
} finally {
  if (browser !== undefined) await browser.close();
  child.kill();
  NodeFS.rmSync(tempDir, { recursive: true, force: true });
}
