// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Playwright E2E visual and accessibility regression assertions against grace-server.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const graceDir = NodePath.resolve(import.meta.dirname, "../../..");
const serverBin = NodePath.join(graceDir, "apps/server/dist/grace-server");
const webDistDir = NodePath.join(graceDir, "apps/web/dist");
const fixturesDir = NodePath.join(graceDir, "fixtures/tracks");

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

const artifactsReady =
  NodeFS.existsSync(serverBin) && NodeFS.existsSync(NodePath.join(webDistDir, "index.html"));

describe.skipIf(!artifactsReady)(
  "Web visual and accessibility regressions (skipIf: requires built grace-server and apps/web/dist)",
  () => {
    let tempDir = "";
    let origin = "";
    let serverChild: NodeChildProcess.ChildProcess | undefined;
    let browser: Browser | undefined;

    beforeAll(async () => {
      if (!artifactsReady) return;
      tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-vis-reg-"));
      const dbPath = NodePath.join(tempDir, "grace.sqlite");
      const port = await getFreePort();
      origin = `http://127.0.0.1:${port}`;

      serverChild = NodeChildProcess.spawn(serverBin, [], {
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

      const serverReady = new Promise<void>((resolve, reject) => {
        let output = "";
        serverChild!.stdout?.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes("Listening on")) {
            resolve();
          }
        });
        serverChild!.stderr?.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes("Listening on")) {
            resolve();
          }
        });
        serverChild!.once("exit", (code) => {
          reject(new Error(`grace-server exited early (${String(code)}): ${output}`));
        });
        serverChild!.once("error", reject);
      });

      await serverReady;

      const scanRes = await fetch(`${origin}/api/scan`, { method: "POST" });
      if (!scanRes.ok) {
        throw new Error(`scan failed: ${scanRes.status}`);
      }

      const executablePath = findChromiumExecutable();
      browser = await chromium.launch({
        headless: true,
        ...(executablePath !== undefined ? { executablePath } : {}),
        args: ["--autoplay-policy=no-user-gesture-required"],
      });
    });

    afterAll(async () => {
      if (browser !== undefined) await browser.close();
      serverChild?.kill();
      if (tempDir.length > 0) {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("gives the mobile Now Playing collapse button the accessible name 'Minimize player'", async () => {
      const context = await browser!.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        reducedMotion: "reduce",
        serviceWorkers: "block",
      });
      try {
        const page = await context.newPage();
        await page.goto(origin, { waitUntil: "networkidle" });
        await page.getByRole("tab", { name: "Songs" }).click();
        await page.locator(".row .entry").first().click();

        const openPlayer = page.locator(".mini .open");
        if (await openPlayer.isVisible()) {
          await openPlayer.click();
        }

        const backButton = page.locator('.player-head button[aria-label="Minimize player"]');
        await backButton.waitFor({ state: "visible" });
        const box = await backButton.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.width).toBeGreaterThanOrEqual(40);
        expect(box!.height).toBeGreaterThanOrEqual(40);
      } finally {
        await context.close();
      }
    });

    it("includes track title and artist in collection action aria-labels and toggles offline pin", async () => {
      const context = await browser!.newContext({
        viewport: { width: 1320, height: 900 },
        reducedMotion: "reduce",
        serviceWorkers: "block",
      });
      try {
        const page = await context.newPage();
        await page.goto(origin, { waitUntil: "networkidle" });
        await page.getByRole("tab", { name: "Songs" }).click();

        const rows = page.locator(".row");
        await rows.first().waitFor({ state: "visible" });
        const actionButtons = page.locator(".row button.icon[aria-haspopup='dialog']");
        const count = await actionButtons.count();
        expect(count).toBeGreaterThan(0);

        for (let idx = 0; idx < count; idx += 1) {
          const row = rows.nth(idx);
          const title = (await row.locator(".meta strong").textContent())?.trim() ?? "";
          const artist = (await row.locator(".meta small").textContent())?.trim() ?? "";
          const actionLabel = await row
            .locator("button.icon[aria-haspopup='dialog']")
            .getAttribute("aria-label");
          expect(actionLabel).toBe(`More actions for ${title} by ${artist}`);
          const heartLabel = await row.locator("button.row-heart").getAttribute("aria-label");
          expect(heartLabel).toContain(title);
        }

        const firstRow = rows.first();
        await firstRow.locator("button.icon[aria-haspopup='dialog']").click();
        await page.getByRole("button", { name: "Pin offline" }).click();
        await firstRow.locator('[aria-label="Pinned offline"]').waitFor({ state: "visible" });
        await page
          .getByRole("button", { name: "Remove offline pin" })
          .waitFor({ state: "visible" });
      } finally {
        await context.close();
      }
    });

    it("renders plain unsynced lyrics as non-interactive <p> elements with full ink and zero Resume sync", async () => {
      const context = await browser!.newContext({
        viewport: { width: 1320, height: 900 },
        colorScheme: "dark",
        reducedMotion: "reduce",
        serviceWorkers: "block",
      });
      try {
        const page = await context.newPage();
        await page.route("**/api/tracks/*/lyrics", async (route) => {
          const url = route.request().url();
          const match = url.match(/\/api\/tracks\/([^/]+)\/lyrics/u);
          const trackId = decodeURIComponent(match?.[1] ?? "track-1");
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              trackId,
              format: "plain",
              lines: [
                { voice: "lead", startMs: 0, endMs: 0, text: "First plain verse", words: [] },
                { voice: "lead", startMs: 0, endMs: 0, text: "Second plain verse", words: [] },
                { voice: "lead", startMs: 0, endMs: 0, text: "Third plain verse", words: [] },
              ],
            }),
          });
        });

        await page.goto(origin, { waitUntil: "networkidle" });
        await page.getByRole("tab", { name: "Songs" }).click();
        await page.locator(".row .entry").first().click();
        await page.getByRole("button", { name: "Lyrics", exact: true }).click();
        await page.getByText("First plain verse").waitFor({ state: "visible" });

        const inspection = await page.evaluate(() => {
          const verses = document.querySelector<HTMLElement>(".verses");
          const paragraphs = Array.from(verses?.querySelectorAll("p") ?? []);
          const buttons = Array.from(verses?.querySelectorAll("button") ?? []);
          const ariaCurrents = Array.from(verses?.querySelectorAll("[aria-current]") ?? []);
          const inkColor = verses
            ? getComputedStyle(verses).color
            : getComputedStyle(document.body).color;
          const colors = paragraphs.map((p) => getComputedStyle(p).color);
          const opacities = paragraphs.map((p) => Number.parseFloat(getComputedStyle(p).opacity));
          return {
            paragraphCount: paragraphs.length,
            buttonCount: buttons.length,
            ariaCurrentCount: ariaCurrents.length,
            allFullInk: colors.every((c) => c === inkColor),
            allFullOpacity: opacities.every((o) => o >= 0.99),
          };
        });

        expect(inspection.paragraphCount).toBe(3);
        expect(inspection.buttonCount).toBe(0);
        expect(inspection.ariaCurrentCount).toBe(0);
        expect(inspection.allFullInk).toBe(true);
        expect(inspection.allFullOpacity).toBe(true);

        await page.locator(".verses").dispatchEvent("wheel");
        expect(await page.getByRole("button", { name: "Resume sync" }).count()).toBe(0);
      } finally {
        await context.close();
      }
    });

    it("keeps Playback settings menu cutout-safe and separates expanded choices cleanly", async () => {
      for (const mobile of [false, true]) {
        const context = await browser!.newContext({
          viewport: mobile ? { width: 390, height: 844 } : { width: 1320, height: 900 },
          hasTouch: mobile,
          isMobile: mobile,
          reducedMotion: "reduce",
          serviceWorkers: "block",
        });
        try {
          const page = await context.newPage();
          await page.goto(origin, { waitUntil: "networkidle" });
          await page.getByRole("button", { name: "Playback settings" }).first().click();
          await page.locator(".settings").waitFor({ state: "visible" });
          await page.getByRole("button", { name: /ReplayGain/u }).click();
          await page.getByRole("button", { name: /Cellular/u }).click();
          await page.locator(".settings .choices").first().waitFor({ state: "visible" });

          const layout = await page.evaluate(() => {
            const menu = document.querySelector<HTMLElement>(".menu");
            const menuRect = menu?.getBoundingClientRect();
            const choiceRows = Array.from(
              document.querySelectorAll<HTMLElement>(".settings .choices"),
            );
            const heights = choiceRows.map((row) => row.getBoundingClientRect().height);
            const itemOverlaps = choiceRows.some((row) => {
              const prev = row.previousElementSibling;
              return (
                prev instanceof HTMLElement &&
                row.getBoundingClientRect().top < prev.getBoundingClientRect().bottom - 0.5
              );
            });
            return {
              menuTop: menuRect?.top ?? -1,
              menuBottom: menuRect?.bottom ?? -1,
              viewportHeight: window.innerHeight,
              choiceCount: choiceRows.length,
              heights,
              itemOverlaps,
            };
          });

          expect(layout.menuTop).toBeGreaterThanOrEqual(8);
          expect(layout.menuBottom).toBeLessThanOrEqual(layout.viewportHeight);
          expect(layout.choiceCount).toBe(2);
          for (const height of layout.heights) {
            expect(height).toBeGreaterThanOrEqual(28);
          }
          expect(layout.itemOverlaps).toBe(false);
        } finally {
          await context.close();
        }
      }
    });

    it("keeps Save memory popover inside bounds, supports Listening stats back, and anchors desktop status toast", async () => {
      const mobileContext = await browser!.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        reducedMotion: "reduce",
        serviceWorkers: "block",
      });
      try {
        const page = await mobileContext.newPage();
        await page.goto(origin, { waitUntil: "networkidle" });
        await page.getByRole("tab", { name: "Songs" }).click();
        await page.locator('.row button[aria-label^="More actions"]').first().click();
        await page.getByRole("button", { name: "Save memory" }).click();
        await page.locator(".memory-form").waitFor({ state: "visible" });

        const fit = await page.evaluate(() => {
          const pop = document.querySelector<HTMLElement>(".pop")!;
          const popRect = pop.getBoundingClientRect();
          const inputRect = document
            .querySelector<HTMLElement>(".memory-form input")!
            .getBoundingClientRect();
          const submitRect = document
            .querySelector<HTMLElement>('.memory-form button[type="submit"]')!
            .getBoundingClientRect();
          return {
            scrollOverflow: pop.scrollWidth - pop.clientWidth,
            inputRightDelta: inputRect.right - popRect.right,
            submitRightDelta: submitRect.right - popRect.right,
            submitViewportRight: submitRect.right,
          };
        });
        expect(fit.scrollOverflow).toBeLessThanOrEqual(1);
        expect(fit.inputRightDelta).toBeLessThanOrEqual(0.5);
        expect(fit.submitRightDelta).toBeLessThanOrEqual(0.5);
        expect(fit.submitViewportRight).toBeLessThanOrEqual(390);

        await page.getByRole("button", { name: "Cancel" }).click();
        await page.getByRole("button", { name: "Playback settings" }).first().click();
        await page.getByRole("button", { name: "Listening stats" }).click();
        await page.locator(".stats-panel").waitFor({ state: "visible" });
        await page.getByRole("button", { name: "Back to Playback settings" }).click();
        await page.locator(".settings").waitFor({ state: "visible" });
      } finally {
        await mobileContext.close();
      }

      const desktopContext = await browser!.newContext({
        viewport: { width: 1280, height: 800 },
        reducedMotion: "reduce",
        serviceWorkers: "block",
      });
      try {
        const page = await desktopContext.newPage();
        await page.goto(origin, { waitUntil: "networkidle" });
        await page.getByRole("tab", { name: "Songs" }).click();
        await page.locator('.row button[aria-label^="More actions"]').first().click();
        await page.getByRole("button", { name: "Save memory" }).click();
        await page.locator('.memory-form button[type="submit"]').click();

        const toast = page.locator(".status");
        await toast.waitFor({ state: "visible" });
        const toastBox = await toast.boundingBox();
        expect(toastBox).not.toBeNull();
        expect(toastBox!.x + toastBox!.width).toBeLessThan(640);
      } finally {
        await desktopContext.close();
      }
    });
  },
);
