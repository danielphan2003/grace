// @effect-diagnostics nodeBuiltinImport:off -- Entrypoint tests spawn the CLI to verify fast paths and exit codes.
import * as NodePath from "node:path";

import { describe, expect, test } from "vite-plus/test";

const binPath = NodePath.resolve(import.meta.dirname, "../bin.ts");

const runBin = (args: ReadonlyArray<string>, env?: Readonly<Record<string, string>>) => {
  const result = Bun.spawnSync({
    cmd: [process.execPath, binPath, ...args],
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

describe("grace bin entrypoint", () => {
  test("prints version and help without loading the server runtime", () => {
    const expectedVersion = process.env.GRACE_VERSION ?? "0.3.0";
    for (const flag of ["--version", "-v", "version"]) {
      const result = runBin([flag]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(`grace ${expectedVersion}\n`);
      expect(result.stderr).toBe("");
    }
    const versionOverride = runBin(["--version"], { GRACE_VERSION: "9.9.9" });
    expect(versionOverride.exitCode).toBe(0);
    expect(versionOverride.stdout).toBe("grace 9.9.9\n");

    for (const flag of ["--help", "-h", "help"]) {
      const result = runBin([flag]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Usage: grace [command] [options]");
      expect(result.stdout).toContain("token create");
      expect(result.stderr).toBe("");
    }

    for (const args of [
      ["serve", "--help"],
      ["up", "--help"],
      ["service", "install", "--help"],
      ["connect", "status", "--help"],
      ["relay", "--help"],
      ["pair", "--help"],
      ["approve", "--help"],
      ["token", "create", "--help"],
    ]) {
      const result = runBin(args);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Usage: grace [command] [options]");
    }
  });

  test("rejects invalid arguments with exit code 2 and usage output", () => {
    const unknownOption = runBin(["--nope"]);
    expect(unknownOption.exitCode).toBe(2);
    expect(unknownOption.stdout).toBe("");
    expect(unknownOption.stderr).toContain("Unknown option for serve: --nope");
    expect(unknownOption.stderr).toContain("Usage: grace [command] [options]");

    const unknownCommand = runBin(["bogus"]);
    expect(unknownCommand.exitCode).toBe(2);
    expect(unknownCommand.stderr).toContain("Unknown command: bogus");
    expect(unknownCommand.stderr).toContain("Usage: grace [command] [options]");

    const badPort = runBin(["serve", "--port", "0"]);
    expect(badPort.exitCode).toBe(2);
    expect(badPort.stderr).toContain('Invalid --port "0"');

    const missingValue = runBin(["serve", "--port"]);
    expect(missingValue.exitCode).toBe(2);
    expect(missingValue.stderr).toContain("Missing value for --port");

    const badService = runBin(["service", "bogus"]);
    expect(badService.exitCode).toBe(2);
    expect(badService.stderr).toContain("Unknown service subcommand");

    const missingCode = runBin(["approve"]);
    expect(missingCode.exitCode).toBe(2);
    expect(missingCode.stderr).toContain("Missing pairing code");
  });
});
