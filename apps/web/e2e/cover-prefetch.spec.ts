// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Playwright E2E cover prefetch assertions against the compiled grace server.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  findChromiumExecutable,
  getFreePort,
  startGraceServer,
  type GraceServer,
} from "../../../scripts/grace-harness.ts";

const graceDir = NodePath.resolve(import.meta.dirname, "../../..");
const serverBin = NodePath.join(graceDir, "apps/server/dist/grace");
const webDistDir = NodePath.join(graceDir, "apps/web/dist");
const fixturesDir = NodePath.join(graceDir, "fixtures/tracks");
const artifactsReady =
  NodeFS.existsSync(serverBin) && NodeFS.existsSync(NodePath.join(webDistDir, "index.html"));

describe.skipIf(!artifactsReady)(
  "Web cover prefetch and deferred mini artwork (skipIf: requires built grace and apps/web/dist)",
  () => {
    let tempDir = "";
    let server: GraceServer | undefined;
    let browser: Browser | undefined;

    beforeAll(async () => {
      tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-cover-e2e-"));
      const port = await getFreePort();
      server = startGraceServer({
        serverBin,
        port,
        dbPath: NodePath.join(tempDir, "grace.sqlite"),
        musicDir: fixturesDir,
        webDistDir,
      });
      await server.waitForServer();
      const scanRes = await fetch(`${server.origin}/api/scan`, { method: "POST" });
      if (!scanRes.ok) throw new Error(`scan failed: ${scanRes.status}`);
      const executablePath = findChromiumExecutable();
      browser = await chromium.launch({
        headless: true,
        ...(executablePath !== undefined ? { executablePath } : {}),
        args: ["--autoplay-policy=no-user-gesture-required"],
      });
    });

    afterAll(async () => {
      if (browser !== undefined) await browser.close();
      server?.child.kill();
      if (tempDir.length > 0) {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("keeps mobile mini artwork deferred and requests only the 512 Media Session cover", async () => {
      const context = await browser!.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        userAgent:
          "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36",
        reducedMotion: "reduce",
        serviceWorkers: "block",
      });
      try {
        const page = await context.newPage();
        const coverWidths: Array<number> = [];
        const coverUrls = new Set<string>();
        page.on("request", (request) => {
          const url = request.url();
          if (!url.includes("/api/covers/")) return;
          coverUrls.add(url);
          const parsed = new URL(url);
          coverWidths.push(Number(parsed.searchParams.get("w") ?? "0"));
        });
        await page.goto(server!.origin, { waitUntil: "networkidle" });
        await page.getByRole("tab", { name: "Songs" }).click();
        await page.locator(".row .entry").first().waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForTimeout(300);
        coverWidths.length = 0;
        coverUrls.clear();

        await page.locator(".row .entry").first().click();
        await page.locator(".mini").waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForTimeout(700);

        expect(coverUrls.size).toBe(1);
        expect(new Set(coverWidths)).toEqual(new Set([512]));
        const frameThumb = page.locator(".artwork-frame img.grace-thumb").first();
        const deferredSrc = await frameThumb.getAttribute("src");
        expect(deferredSrc).toBeNull();
        expect(await frameThumb.getAttribute("style")).toBeNull();
        await frameThumb.evaluate((node) => node.setAttribute("data-dom-marker", "same-node"));
        const miniArtwork = await page.evaluate(
          () => navigator.mediaSession?.metadata?.artwork?.[0]?.src ?? null,
        );
        expect(miniArtwork).toContain("w=512");
        coverWidths.length = 0;
        coverUrls.clear();

        await page.locator(".mini .open").click();
        await page
          .locator('.player-head button[aria-label="Minimize player"]')
          .waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForTimeout(400);
        expect(coverWidths).toContain(1024);
        expect(coverWidths).not.toContain(512);
        const mountedSrc = await frameThumb.getAttribute("src");
        expect(mountedSrc).not.toBeNull();
        expect(await frameThumb.getAttribute("data-dom-marker")).toBe("same-node");
        const expandedArtwork = await page.evaluate(
          () => navigator.mediaSession?.metadata?.artwork?.[0]?.src ?? null,
        );
        expect(expandedArtwork).toContain("w=1024");

        coverWidths.length = 0;
        coverUrls.clear();
        await page.locator('.player-head button[aria-label="Minimize player"]').click();
        await page.locator(".mini").waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForTimeout(400);
        expect(await frameThumb.getAttribute("data-dom-marker")).toBe("same-node");
        expect(await frameThumb.getAttribute("src")).toBeNull();
        expect(coverWidths).not.toContain(512);
        expect(coverWidths).not.toContain(1024);
        expect(coverUrls.size).toBe(0);
      } finally {
        await context.close();
      }
    });
  },
);
