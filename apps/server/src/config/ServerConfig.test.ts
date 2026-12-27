// @effect-diagnostics nodeBuiltinImport:off -- creates temporary directory trees for resolveBundledWebDistDir tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "./ServerConfig.ts";
import { describe, expect, it } from "../testing/effectTest.ts";

const withTempDir = <A>(prefix: string, fn: (tmp: string) => A): A => {
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  try {
    return fn(tmp);
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
};

describe("ServerConfig.resolveBundledWebDistDir", () => {
  it("prefers ../share/grace/web relative to the executable", () => {
    withTempDir("grace-webdist-prefix-", (tmp) => {
      const execPath = NodePath.join(tmp, "bin", "grace");
      const shareWeb = NodePath.join(tmp, "share", "grace", "web");
      const adjacentWeb = NodePath.join(tmp, "bin", "web");
      NodeFS.mkdirSync(NodePath.dirname(execPath), { recursive: true });
      NodeFS.mkdirSync(shareWeb, { recursive: true });
      NodeFS.mkdirSync(adjacentWeb, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(shareWeb, "index.html"), "<!doctype html>\n");
      NodeFS.writeFileSync(NodePath.join(adjacentWeb, "index.html"), "<!doctype html>\n");

      expect(ServerConfig.resolveBundledWebDistDir(execPath)).toEqual(Option.some(shareWeb));
    });
  });

  it("falls back to ./web beside the executable", () => {
    withTempDir("grace-webdist-local-", (tmp) => {
      const execPath = NodePath.join(tmp, "grace");
      const adjacentWeb = NodePath.join(tmp, "web");
      NodeFS.mkdirSync(adjacentWeb, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(adjacentWeb, "index.html"), "<!doctype html>\n");

      expect(ServerConfig.resolveBundledWebDistDir(execPath)).toEqual(Option.some(adjacentWeb));
    });
  });

  it("returns none when no bundled web directory contains index.html", () => {
    withTempDir("grace-webdist-none-", (tmp) => {
      const execPath = NodePath.join(tmp, "bin", "grace");
      expect(ServerConfig.resolveBundledWebDistDir(execPath)).toEqual(Option.none());
    });
  });
});

describe("ServerConfig GRACE_DEFER_COVER_OPTIMIZATION", () => {
  const loadConfig = (env: Record<string, string | undefined>) =>
    Effect.service(ServerConfig.ServerConfig).pipe(
      Effect.provide(
        ServerConfig.layer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
        ),
      ),
    );

  it.effect("defaults deferral to true and accepts explicit true/false values", () =>
    Effect.gen(function* () {
      const defaults = yield* loadConfig({});
      expect(defaults.deferCoverOptimization).toBe(true);
      const enabled = yield* loadConfig({ GRACE_DEFER_COVER_OPTIMIZATION: "true" });
      expect(enabled.deferCoverOptimization).toBe(true);
      const disabled = yield* loadConfig({ GRACE_DEFER_COVER_OPTIMIZATION: "false" });
      expect(disabled.deferCoverOptimization).toBe(false);
    }),
  );

  it.effect("rejects invalid GRACE_DEFER_COVER_OPTIMIZATION values at startup", () =>
    Effect.gen(function* () {
      const invalidValues = ["sometimes", "TRUE", "2"];
      for (const value of invalidValues) {
        const exit = yield* Effect.exit(loadConfig({ GRACE_DEFER_COVER_OPTIMIZATION: value }));
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(String(exit.cause)).toContain("GRACE_DEFER_COVER_OPTIMIZATION");
        }
      }
    }),
  );
});

describe("ServerConfig cover optimization kill switches", () => {
  const loadConfig = (env: Record<string, string | undefined>) =>
    Effect.service(ServerConfig.ServerConfig).pipe(
      Effect.provide(
        ServerConfig.layer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
        ),
      ),
    );

  it.effect("defaults total disable to false and batch size to 8", () =>
    Effect.gen(function* () {
      const defaults = yield* loadConfig({});
      expect(defaults.coverOptimizationDisabled).toBe(false);
      expect(defaults.coverOptimizationBatchSize).toBe(8);
      const disabled = yield* loadConfig({ GRACE_COVER_OPTIMIZATION_DISABLED: "true" });
      expect(disabled.coverOptimizationDisabled).toBe(true);
      const enabled = yield* loadConfig({ GRACE_COVER_OPTIMIZATION_DISABLED: "false" });
      expect(enabled.coverOptimizationDisabled).toBe(false);
      const customBatch = yield* loadConfig({ GRACE_COVER_OPTIMIZATION_BATCH_SIZE: "16" });
      expect(customBatch.coverOptimizationBatchSize).toBe(16);
    }),
  );

  it.effect("rejects invalid disable and batch-size values at startup", () =>
    Effect.gen(function* () {
      for (const value of ["sometimes", "TRUE", "2"]) {
        const exit = yield* Effect.exit(loadConfig({ GRACE_COVER_OPTIMIZATION_DISABLED: value }));
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(String(exit.cause)).toContain("GRACE_COVER_OPTIMIZATION_DISABLED");
        }
      }
      for (const value of ["many", "2.5"]) {
        const exit = yield* Effect.exit(loadConfig({ GRACE_COVER_OPTIMIZATION_BATCH_SIZE: value }));
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(String(exit.cause)).toContain("GRACE_COVER_OPTIMIZATION_BATCH_SIZE");
        }
      }
    }),
  );
});
