// @effect-diagnostics nodeBuiltinImport:off -- Fixture executable and release manifest for the local installer.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect, test } from "bun:test";
import { ToolManager } from "./ToolManager.ts";

test("checks exact release asset before execution, preserves current on failure and rolls back", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.resolve(".grace-tools-"));
  const base = NodePath.join(dir, "tools", "slskr");
  const seen: string[] = [];
  const request = (async (input) => {
    const { pathname } = new URL(String(input));
    const version = pathname.split("/")[1];
    const executable =
      '#!/bin/sh\n[ "$1" = "--version" ] || exit 2\nexit ' + (version === "broken" ? 1 : 0) + "\n";
    const hash = NodeCrypto.createHash("sha256").update(executable).digest("hex");
    if (pathname.endsWith("/SHA2-256SUMS"))
      return new Response(
        hash + "  release-other\n" + (version === "missing" ? "" : hash + " *release\n"),
      );
    seen.push(pathname);
    return new Response(version === "corrupt" ? executable + "# edited" : executable);
  }) as typeof fetch;
  const tools = new ToolManager(dir, request);
  const install = (version: string) =>
    tools.install({
      toolId: "slskr",
      version,
      asset: "release",
      releaseUrl: "https://example.org/" + version,
    });
  try {
    expect((await tools.status())[1]?.current).toBeNull();
    await install("v1");
    expect(await NodeFSP.readlink(NodePath.join(base, "current"))).toBe("v1");
    await expect(install("../escape")).rejects.toThrow("Invalid tool path");
    await expect(install("missing")).rejects.toThrow("Missing checksum");
    await expect(install("corrupt")).rejects.toThrow("Checksum mismatch");
    await expect(install("broken")).rejects.toThrow();
    expect(seen).toEqual(["/v1/release", "/corrupt/release", "/broken/release"]);
    expect((await NodeFSP.readdir(base)).sort()).toEqual(["current", "v1"]);
    await install("v2");
    expect((await tools.status())[1]).toMatchObject({ current: "v2", previous: "v1" });
    await tools.rollback("slskr");
    expect((await tools.status())[1]).toMatchObject({ current: "v1", previous: "v2" });
    await NodeFSP.appendFile(NodePath.join(base, "v2", "slskr"), "change");
    await expect(tools.rollback("slskr")).rejects.toThrow("Checksum mismatch");
    expect(await NodeFSP.readlink(NodePath.join(base, "current"))).toBe("v1");
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});
