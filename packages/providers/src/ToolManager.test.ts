// @effect-diagnostics nodeBuiltinImport:off -- Fixture executable and release manifest for the local installer.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect, test } from "bun:test";
import { ToolManager } from "./ToolManager.ts";

test("checks exact release asset before execution, preserves current on failure, rolls back, and reinstalls", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.resolve(".grace-tools-"));
  const base = NodePath.join(dir, "tools", "slskr");
  const seen: string[] = [];
  const request = (async (input) => {
    const url = new URL(String(input));
    const parts = url.pathname.split("/").filter(Boolean);
    const version = parts[0];
    if (version === "redirect-evil") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/release" },
      });
    }
    if (version === "huge") {
      return new Response("x", {
        headers: { "content-length": String(2 * 1024 * 1024) },
      });
    }
    const executable =
      '#!/bin/sh\n[ "$1" = "--version" ] || exit 2\nexit ' + (version === "broken" ? 1 : 0) + "\n";
    const hash = NodeCrypto.createHash("sha256").update(executable).digest("hex");
    if (url.pathname.endsWith("/SHA2-256SUMS"))
      return new Response(
        hash + "  release-other\n" + (version === "missing" ? "" : hash + " *release\n"),
      );
    seen.push(url.pathname);
    return new Response(version === "corrupt" ? executable + "# edited" : executable);
  }) as typeof fetch;
  const tools = new ToolManager(dir, request);
  const install = (version: string, host = "github.com") =>
    tools.install({
      toolId: "slskr",
      version,
      asset: "release",
      releaseUrl: `https://${host}/${version}`,
    });
  try {
    expect((await tools.status())[1]?.current).toBeNull();
    await expect(install("v1", "evil.example")).rejects.toThrow("Disallowed release host");
    await expect(install("redirect-evil")).rejects.toThrow("Disallowed release host");
    await expect(install("huge")).rejects.toThrow("Release too large");
    await install("v1");
    expect(await NodeFSP.readlink(NodePath.join(base, "current"))).toBe("v1");
    await expect(install("../escape")).rejects.toThrow("Invalid tool path");
    await expect(install("missing")).rejects.toThrow("Missing checksum");
    await expect(install("corrupt")).rejects.toThrow("Checksum mismatch");
    await expect(install("broken")).rejects.toThrow("Tool verification failed");
    expect(seen).toEqual(["/v1/release", "/corrupt/release", "/broken/release"]);
    expect((await NodeFSP.readdir(base)).sort()).toEqual(["current", "v1"]);
    await install("v2");
    expect((await tools.status())[1]).toMatchObject({ current: "v2", previous: "v1" });
    await tools.rollback("slskr");
    expect((await tools.status())[1]).toMatchObject({ current: "v1", previous: "v2" });
    await NodeFSP.appendFile(NodePath.join(base, "v2", "slskr"), "change");
    await expect(tools.rollback("slskr")).rejects.toThrow("Checksum mismatch");
    expect(await NodeFSP.readlink(NodePath.join(base, "current"))).toBe("v1");
    // Reinstalling an existing version after rollback atomically replaces the old directory.
    await install("v2");
    expect((await tools.status())[1]).toMatchObject({ current: "v2", previous: "v1" });
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

test("extracts verified tar.gz member for slskr and auto-updates bgutil-pot using GitHub digest", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.resolve(".grace-tools-extra-"));
  const archiveSrc = await NodeFSP.mkdtemp(NodePath.resolve(".grace-tools-src-"));
  try {
    const slskrBin = '#!/bin/sh\n[ "$1" = "version" ] || exit 2\necho "slskr 0.2.108"\n';
    const releaseDir = "slskr-v0.2.108-x86_64-unknown-linux-musl";
    await NodeFSP.mkdir(NodePath.join(archiveSrc, releaseDir), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(archiveSrc, releaseDir, "slskr"), slskrBin, {
      mode: 0o755,
    });
    const archivePath = NodePath.join(archiveSrc, "slskr.tar.gz");
    NodeChildProcess.execFileSync("tar", [
      "-czf",
      archivePath,
      "-C",
      archiveSrc,
      `${releaseDir}/slskr`,
    ]);
    const archiveBytes = await NodeFSP.readFile(archivePath);
    const archiveHash = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");

    const nestedDir = NodePath.join(archiveSrc, "nested", "deep");
    await NodeFSP.mkdir(nestedDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(nestedDir, "slskr"), slskrBin, { mode: 0o755 });
    const badArchivePath = NodePath.join(archiveSrc, "bad-slskr.tar.gz");
    NodeChildProcess.execFileSync("tar", [
      "-czf",
      badArchivePath,
      "-C",
      archiveSrc,
      "nested/deep/slskr",
    ]);
    const badArchiveBytes = await NodeFSP.readFile(badArchivePath);
    const badArchiveHash = NodeCrypto.createHash("sha256").update(badArchiveBytes).digest("hex");

    const potBin = '#!/bin/sh\n[ "$1" = "--version" ] || exit 2\necho "bgutil-pot 0.8.1"\n';
    const potHash = NodeCrypto.createHash("sha256").update(potBin).digest("hex");

    const request = (async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "api.github.com" && url.pathname.includes("/bgutil-")) {
        return Response.json({
          tag_name: "v0.8.1",
          assets: [{ name: "bgutil-pot-linux-x86_64", digest: `sha256:${potHash}` }],
        });
      }
      if (url.pathname.endsWith("/SHA256SUMS.txt")) {
        return new Response(
          `${archiveHash}  slskr-v0.2.108-x86_64-unknown-linux-musl.tar.gz\n` +
            `${badArchiveHash}  bad-slskr.tar.gz\n`,
        );
      }
      if (url.pathname.endsWith("/bad-slskr.tar.gz")) {
        return new Response(badArchiveBytes);
      }
      if (url.pathname.endsWith(".tar.gz")) {
        return new Response(archiveBytes);
      }
      if (url.pathname.endsWith("/bgutil-pot-linux-x86_64")) {
        return new Response(potBin);
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const tools = new ToolManager(dir, request);
    await expect(
      tools.install({
        toolId: "slskr",
        version: "v0.2.107",
        releaseUrl: "https://github.com/snapetech-org/slskr/releases/download/v0.2.107",
        asset: "bad-slskr.tar.gz",
        checksumAsset: "SHA256SUMS.txt",
        archiveMember: "slskr",
      }),
    ).rejects.toThrow("Missing archive member");

    await tools.install({
      toolId: "slskr",
      version: "v0.2.108",
      releaseUrl: "https://github.com/snapetech-org/slskr/releases/download/v0.2.108",
      asset: "slskr-v0.2.108-x86_64-unknown-linux-musl.tar.gz",
      checksumAsset: "SHA256SUMS.txt",
      archiveMember: "slskr",
    });
    expect(await tools.resolveExecutable("slskr")).toBe(
      NodePath.join(dir, "tools", "slskr", "v0.2.108", "slskr"),
    );

    const firstUpdate = await tools.checkAndUpdate("bgutil-pot", "x64");
    expect(firstUpdate).toEqual({ toolId: "bgutil-pot", updated: true, version: "v0.8.1" });
    expect(await tools.resolveExecutable("bgutil-pot")).toBe(
      NodePath.join(dir, "tools", "bgutil-pot", "v0.8.1", "bgutil-pot"),
    );

    const secondUpdate = await tools.checkAndUpdate("bgutil-pot", "x64");
    expect(secondUpdate).toEqual({ toolId: "bgutil-pot", updated: false, version: "v0.8.1" });
  } finally {
    await NodeFSP.rm(archiveSrc, { recursive: true, force: true });
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});
