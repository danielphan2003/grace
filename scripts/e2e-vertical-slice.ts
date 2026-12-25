// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off globalTimers:off -- real-app Playwright E2E vertical slice against the compiled Bun AOT server.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { chromium } from "playwright-core";

import { findChromiumExecutable, getFreePort, startGraceServer } from "./grace-harness.ts";

const graceDir = NodePath.resolve(import.meta.dirname, "..");
const serverBin = NodePath.join(graceDir, "apps/server/dist/grace");
const webDistDir = NodePath.join(graceDir, "apps/web/dist");
const fixturesDir = NodePath.join(graceDir, "fixtures/tracks");

if (!NodeFS.existsSync(serverBin)) {
  throw new Error(`Missing Bun AOT binary at ${serverBin}. Run pnpm build:server first.`);
}
if (!NodeFS.existsSync(NodePath.join(webDistDir, "index.html"))) {
  throw new Error(`Missing built web PWA at ${webDistDir}. Run pnpm build:web first.`);
}

const screenshotPath = NodeProcess.argv[2];
const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-e2e-"));
const dbPath = NodePath.join(tempDir, "grace.sqlite");
const port = await getFreePort();
const { child, origin, waitForServer } = startGraceServer({
  serverBin,
  port,
  dbPath,
  musicDir: fixturesDir,
  webDistDir,
});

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

  // Verify initial Favorites-first Library state and empty-library scan button.
  await page.getByRole("tab", { name: "Favorites", selected: true }).waitFor({
    state: "visible",
    timeout: 10_000,
  });
  await page.getByRole("button", { name: "Scan music folder" }).click();

  // Switch to Songs and verify both real FLAC fixtures appear after scanning.
  await page.getByRole("tab", { name: "Songs" }).click();
  const graceRow = page.getByRole("button", { name: /Grace Note/u }).first();
  await graceRow.waitFor({ state: "visible", timeout: 10_000 });
  await page
    .getByRole("button", { name: /Tau Ceti Dawn/u })
    .first()
    .waitFor({
      state: "visible",
      timeout: 10_000,
    });

  // Verify embedded PNG cover art loaded cleanly (resized WebP/JPEG variant).
  await page.waitForFunction(
    () => {
      const img = document.querySelector<HTMLImageElement>("img.grace-thumb");
      return img !== null && img.complete && img.naturalWidth > 0;
    },
    undefined,
    { timeout: 5_000 },
  );

  // Click Grace Note to play via Web Audio API, favorite it via cover heart, and open Lyrics.
  await graceRow.click();
  const favBtn = page.getByRole("button", { name: "Add to favorites" }).first();
  await favBtn.click();
  await page.getByRole("button", { name: "Remove from favorites" }).first().waitFor({
    state: "visible",
    timeout: 5_000,
  });
  await page.getByRole("button", { name: "Lyrics", exact: true }).click();

  await page.getByText("hoshi o kiku").waitFor({ state: "visible", timeout: 10_000 });
  await page.getByText("listening to the stars").waitFor({ state: "visible", timeout: 10_000 });
  await page.getByRole("button", { name: "Back to cover", exact: true }).click();

  // Verify zero horizontal overflow on desktop.
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  if (desktopOverflow > 1) {
    throw new Error(`Desktop horizontal overflow detected: ${desktopOverflow}px`);
  }

  // Switch ReplayGain from track to album in Playback settings.
  await page.getByRole("button", { name: "Playback settings", exact: true }).click();
  await page.getByRole("button", { name: /ReplayGain/u }).click();
  await page.getByRole("button", { name: "ReplayGain: album" }).click();
  await page.getByRole("button", { name: "Close Playback settings", exact: true }).click();

  // Verify both tracks in the streaming cache on the Offline tab.
  await page.getByRole("tab", { name: "Offline" }).click();
  await page.getByText(/2 cached/u).waitFor({ state: "visible", timeout: 10_000 });

  // Verify Ctrl+K focuses the collection search field.
  await page.keyboard.press("Control+k");
  await page.getByRole("searchbox", { name: "Search collection" }).waitFor({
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

  console.log("Real-app Playwright E2E vertical slice passed on compiled grace.");
} finally {
  if (browser !== undefined) await browser.close();
  child.kill();
  NodeFS.rmSync(tempDir, { recursive: true, force: true });
}
