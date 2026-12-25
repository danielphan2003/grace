// @effect-diagnostics nodeBuiltinImport:off -- shared ffmpeg helpers for fixture and visual snapshot scripts.
import * as NodeChildProcess from "node:child_process";

export const runFfmpeg = (args: ReadonlyArray<string>): void => {
  const result = NodeChildProcess.spawnSync("ffmpeg", ["-y", "-loglevel", "error", ...args], {
    stdio: "pipe",
  });
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed: ${result.stderr.toString("utf8")}`);
  }
};

export const requireFfmpeg = (): void => {
  if (NodeChildProcess.spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status !== 0) {
    throw new Error("ffmpeg is required to build showcase audio fixtures.");
  }
};

export const ffmpegMetadataArgs = (metadata: Readonly<Record<string, string>>): Array<string> =>
  Object.entries(metadata).flatMap(([key, value]) => ["-metadata", `${key}=${value}`]);
