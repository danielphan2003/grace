// @effect-diagnostics nodeBuiltinImport:off -- creates temporary directory trees for resolveBundledWebDistDir tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Option from "effect/Option";

import * as ServerConfig from "./ServerConfig.ts";
import { describe, expect, it } from "../testing/effectTest.ts";

describe("ServerConfig.resolveBundledWebDistDir", () => {
  it("prefers ../share/grace/web relative to the executable", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-webdist-prefix-"));
    try {
      const execPath = NodePath.join(tmp, "bin", "grace");
      const shareWeb = NodePath.join(tmp, "share", "grace", "web");
      const adjacentWeb = NodePath.join(tmp, "bin", "web");
      NodeFS.mkdirSync(NodePath.dirname(execPath), { recursive: true });
      NodeFS.mkdirSync(shareWeb, { recursive: true });
      NodeFS.mkdirSync(adjacentWeb, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(shareWeb, "index.html"), "<!doctype html>\n");
      NodeFS.writeFileSync(NodePath.join(adjacentWeb, "index.html"), "<!doctype html>\n");

      expect(ServerConfig.resolveBundledWebDistDir(execPath)).toEqual(Option.some(shareWeb));
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to ./web beside the executable", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-webdist-local-"));
    try {
      const execPath = NodePath.join(tmp, "grace");
      const adjacentWeb = NodePath.join(tmp, "web");
      NodeFS.mkdirSync(adjacentWeb, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(adjacentWeb, "index.html"), "<!doctype html>\n");

      expect(ServerConfig.resolveBundledWebDistDir(execPath)).toEqual(Option.some(adjacentWeb));
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns none when no bundled web directory contains index.html", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-webdist-none-"));
    try {
      const execPath = NodePath.join(tmp, "bin", "grace");
      expect(ServerConfig.resolveBundledWebDistDir(execPath)).toEqual(Option.none());
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
