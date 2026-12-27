// @effect-diagnostics nodeBuiltinImport:off -- unit and parity tests for standalone APK verifier.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import {
  findMissingDexDescriptors,
  parseBazelBuildOutputPaths,
  resolveAndroidBazelBuildConfig,
  resolveBazelOutputPath,
  verifyApkContents,
} from "./build-android-apk.ts";

const legacyFindMissing = (
  dexBuffers: ReadonlyArray<Buffer>,
  expected: ReadonlyArray<string>,
): Array<string> =>
  expected.filter((desc) => {
    const needle = Buffer.from(desc, "utf8");
    return !dexBuffers.some((dex) => dex.includes(needle));
  });

const buildSyntheticApk = (entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer => {
  const localParts: Array<Buffer> = [];
  const cdParts: Array<Buffer> = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(entry.data.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(localHeader, 30);

    const cdHeader = Buffer.alloc(46 + nameBytes.length);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 10);
    cdHeader.writeUInt32LE(entry.data.length, 20);
    cdHeader.writeUInt32LE(entry.data.length, 24);
    cdHeader.writeUInt16LE(nameBytes.length, 28);
    cdHeader.writeUInt32LE(offset, 42);
    nameBytes.copy(cdHeader, 46);

    localParts.push(localHeader, entry.data);
    cdParts.push(cdHeader);
    offset += localHeader.length + entry.data.length;
  }

  const cdBytes = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBytes.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBytes, eocd]);
};

const withTempClassesFile = (classes: ReadonlyArray<string>, run: (path: string) => void): void => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-apk-test-"));
  try {
    const file = NodePath.join(dir, "nitro_prepare_jni_classes.txt");
    NodeFS.writeFileSync(file, `${classes.join("\n")}\n`, "utf8");
    run(file);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
};

describe("scripts/build-android-apk Bazel build configuration", () => {
  it("uses a stable output base and disk cache and raises the default Ninja job cap", () => {
    const config = resolveAndroidBazelBuildConfig({}, { homedir: "/home/test", cpuCount: 32 });
    expect(config.outputBase).toBe("/home/test/.cache/grace/android-bazel");
    expect(config.diskCache).toBe("/home/test/.cache/grace/bazel-disk-cache");
    expect(config.ninjaJobs).toBe(16);
    expect(config.startupFlags).toEqual(["--output_base=/home/test/.cache/grace/android-bazel"]);
    expect(config.buildFlags).toEqual([
      "--disk_cache=/home/test/.cache/grace/bazel-disk-cache",
      "--symlink_prefix=/home/test/.cache/grace/android-bazel/symlinks/",
    ]);
  });

  it("honors explicit cache overrides and FACTORY_NINJA_JOBS", () => {
    const config = resolveAndroidBazelBuildConfig(
      {
        GRACE_ANDROID_BAZEL_OUTPUT_BASE: "/cache/out",
        GRACE_ANDROID_BAZEL_DISK_CACHE: "/cache/disk",
        FACTORY_NINJA_JOBS: "24",
      },
      { homedir: "/home/test", cpuCount: 32 },
    );
    expect(config.outputBase).toBe("/cache/out");
    expect(config.diskCache).toBe("/cache/disk");
    expect(config.ninjaJobs).toBe(24);
    expect(config.startupFlags).toEqual(["--output_base=/cache/out"]);
    expect(config.buildFlags).toEqual([
      "--disk_cache=/cache/disk",
      "--symlink_prefix=/cache/out/symlinks/",
    ]);
  });
});

describe("scripts/build-android-apk Bazel build output parsing", () => {
  it("parses absolute and relative output paths while ignoring other targets", () => {
    const output = [
      "INFO: Found 2 targets...",
      "Target //projects/grace/apps/mobile/android:app up-to-date:",
      "  /cache/out/symlinks/out/k8-opt-ST-abc/bin/projects/grace/apps/mobile/android/app_unsigned.apk",
      "  /cache/out/symlinks/out/k8-opt-ST-abc/bin/projects/grace/apps/mobile/android/app.apk",
      "Target //projects/grace/apps/mobile/android:nitro_jni_classes up-to-date:",
      "  bazel-bin/projects/grace/apps/mobile/android/nitro_prepare_jni_classes.txt",
      "INFO: Elapsed time: 1.0s",
    ].join("\n");
    expect(parseBazelBuildOutputPaths(output, "/repo")).toEqual({
      apkPath:
        "/cache/out/symlinks/out/k8-opt-ST-abc/bin/projects/grace/apps/mobile/android/app.apk",
      jniClassesPath:
        "/repo/bazel-bin/projects/grace/apps/mobile/android/nitro_prepare_jni_classes.txt",
    });
  });

  it("handles ANSI color codes, CRLF, and missing paths", () => {
    expect(
      parseBazelBuildOutputPaths(
        "\u001b[32m  /cache/out/symlinks/bin/projects/grace/apps/mobile/android/app.apk \u001b[0m\r\n" +
          "  /cache/out/symlinks/bin/projects/grace/apps/mobile/android/nitro_prepare_jni_classes.txt\n",
        "/repo",
      ),
    ).toEqual({
      apkPath: "/cache/out/symlinks/bin/projects/grace/apps/mobile/android/app.apk",
      jniClassesPath:
        "/cache/out/symlinks/bin/projects/grace/apps/mobile/android/nitro_prepare_jni_classes.txt",
    });
    expect(parseBazelBuildOutputPaths("INFO: Build completed successfully\n", "/repo")).toEqual({
      apkPath: undefined,
      jniClassesPath: undefined,
    });
  });
});

describe("scripts/build-android-apk Bazel output path resolution", () => {
  it("maps relative convenience symlink paths under the output base symlinks directory", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-bazel-output-"));
    try {
      const outputBase = NodePath.join(dir, "out");
      const apk = NodePath.join(outputBase, "symlinks/out/k8-opt-ST-abc/bin/app.apk");
      const classes = NodePath.join(outputBase, "symlinks/bin/nitro_prepare_jni_classes.txt");
      NodeFS.mkdirSync(NodePath.dirname(apk), { recursive: true });
      NodeFS.mkdirSync(NodePath.dirname(classes), { recursive: true });
      NodeFS.writeFileSync(apk, "");
      NodeFS.writeFileSync(classes, "");
      expect(resolveBazelOutputPath("bazel-out/k8-opt-ST-abc/bin/app.apk", outputBase, dir)).toBe(
        apk,
      );
      expect(
        resolveBazelOutputPath("bazel-bin/nitro_prepare_jni_classes.txt", outputBase, dir),
      ).toBe(classes);
      expect(resolveBazelOutputPath(apk, outputBase, dir)).toBe(apk);
      expect(resolveBazelOutputPath("bazel-out/missing/app.apk", outputBase, dir)).toBeUndefined();
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scripts/build-android-apk findMissingDexDescriptors", () => {
  it("returns empty array for empty expected list", () => {
    expect(findMissingDexDescriptors([Buffer.from("dex")], [])).toEqual([]);
  });

  it("matches prefix, nitroui, non-prefix, and multi-DEX split entries with exact parity", () => {
    const dex1 = Buffer.from(
      [
        "header",
        "Lcom/margelo/nitro/app/graceaudio/GraceAudioTrack;",
        "Lcom/margelo/nitro/app/graceaudio/GraceAudioState;",
        "Lcom/margelo/nitro/app/unrelated/VeryLongSignatureThatExceedsExpectedDescriptors_" +
          "x".repeat(200),
        "Lcom/margelo/nitro/app/graceplatform/HybridGracePlatformSpec;",
      ].join("\0") + "\0",
      "utf8",
    );
    const dex2 = Buffer.from(
      [
        "Lcom/margelo/nitroui/runtime/JSRuntime;",
        "Lcom/example/custom/NonPrefixClass;",
        "()Lcom/margelo/nitro/app/graceuikit/GraceMenuItem;",
      ].join("\0") + "\0",
      "utf8",
    );
    const expected = [
      "Lcom/margelo/nitro/app/graceaudio/GraceAudioTrack;",
      "Lcom/margelo/nitro/app/MissingFirst;",
      "Lcom/margelo/nitroui/runtime/JSRuntime;",
      "Lcom/example/custom/NonPrefixClass;",
      "Lcom/margelo/nitro/app/graceuikit/GraceMenuItem;",
      "Lcom/example/custom/MissingSecond;",
      "Lcom/margelo/nitro/app/MissingThird;",
    ];

    const actual = findMissingDexDescriptors([dex1, dex2], expected);
    const legacy = legacyFindMissing([dex1, dex2], expected);
    expect(actual).toEqual([
      "Lcom/margelo/nitro/app/MissingFirst;",
      "Lcom/example/custom/MissingSecond;",
      "Lcom/margelo/nitro/app/MissingThird;",
    ]);
    expect(actual).toEqual(legacy);
  });

  it("handles non-NUL-terminated decoys, nested prefixes, and missing terminators with exact parity", () => {
    const dex = Buffer.from(
      "Lcom/margelo/nitro/app/Decoy;EXTRA\0" +
        "Lcom/margelo/nitro/app/Outer_Lcom/margelo/nitro/app/Inner;\0" +
        "Lcom/margelo/nitro/app/Partial" +
        "\0Lcom/margelo/nitro/app/EofNoNul;",
      "utf8",
    );
    const expected = [
      "Lcom/margelo/nitro/app/Decoy;",
      "Lcom/margelo/nitro/app/Inner;",
      "Lcom/margelo/nitro/app/Partial;",
      "Lcom/margelo/nitro/app/EofNoNul;",
      "Lcom/margelo/nitro/app/Absent;",
    ];

    const actual = findMissingDexDescriptors([dex], expected);
    const legacy = legacyFindMissing([dex], expected);
    expect(actual).toEqual(["Lcom/margelo/nitro/app/Partial;", "Lcom/margelo/nitro/app/Absent;"]);
    expect(actual).toEqual(legacy);
  });

  it("terminates cleanly when only non-NUL-terminated bytes remain after a prefix match", () => {
    const dex = Buffer.from("Lcom/margelo/nitro/app/TailWithoutNul", "utf8");
    const expected = ["Lcom/margelo/nitro/app/TailWithoutNul;"];
    expect(findMissingDexDescriptors([dex], expected)).toEqual(expected);
  });

  it("preserves exact verifyApkContents count and missing-class diagnostic format", () => {
    const abi = "arm64-v8a";
    const baseEntries = [
      { name: `lib/${abi}/libNitroUIRuntime.so`, data: Buffer.alloc(0) },
      { name: `lib/${abi}/libhermesvm.so`, data: Buffer.alloc(0) },
      { name: `lib/${abi}/libjsi.so`, data: Buffer.alloc(0) },
      { name: `lib/${abi}/libc++_shared.so`, data: Buffer.from("__cxa_init_primary_exception\0") },
      { name: `lib/${abi}/libfbjni.so`, data: Buffer.alloc(0) },
      {
        name: "classes.dex",
        data: Buffer.from("Lcom/margelo/nitro/app/Present;\0", "utf8"),
      },
    ];
    const apkBytes = buildSyntheticApk(baseEntries);

    withTempClassesFile(["Lcom/margelo/nitro/app/Present;"], (file) => {
      expect(verifyApkContents(apkBytes, file, abi)).toBe(1);
    });

    withTempClassesFile(
      [
        "Lcom/margelo/nitro/app/MissingB;",
        "Lcom/margelo/nitro/app/Present;",
        "Lcom/margelo/nitro/app/MissingA;",
      ],
      (file) => {
        expect(() => verifyApkContents(apkBytes, file, abi)).toThrow(
          "APK is missing 2 JNI-required Nitro classes in classes*.dex:\n" +
            "Lcom/margelo/nitro/app/MissingB;\n" +
            "Lcom/margelo/nitro/app/MissingA;",
        );
      },
    );
  });
});
