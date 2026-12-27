// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- standalone Android APK builder for bridge and patchbay staging.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

const graceDir = NodePath.resolve(import.meta.dirname, "..");
const mobileDir = NodePath.join(graceDir, "apps/mobile");
const repositoryDir = NodePath.resolve(graceDir, "../..");
const variant = "release";
const abi = NodeProcess.env.GRACE_ANDROID_ABI ?? "arm64-v8a";

const DEFAULT_BAZEL_NINJA_JOBS_CAP = 16;

export interface AndroidBazelBuildConfig {
  readonly outputBase: string;
  readonly diskCache: string;
  readonly ninjaJobs: number;
  readonly startupFlags: ReadonlyArray<string>;
  readonly buildFlags: ReadonlyArray<string>;
}

export function resolveAndroidBazelBuildConfig(
  env: NodeJS.ProcessEnv = NodeProcess.env,
  options: { readonly homedir?: string; readonly cpuCount?: number } = {},
): AndroidBazelBuildConfig {
  const homedir = options.homedir ?? NodeOS.homedir();
  const outputBase =
    env.GRACE_ANDROID_BAZEL_OUTPUT_BASE?.trim() ||
    NodePath.join(homedir, ".cache", "grace", "android-bazel");
  const diskCache =
    env.GRACE_ANDROID_BAZEL_DISK_CACHE?.trim() ||
    NodePath.join(homedir, ".cache", "grace", "bazel-disk-cache");
  const cpuCount = Math.max(
    1,
    options.cpuCount ?? NodeOS.availableParallelism?.() ?? NodeOS.cpus().length,
  );
  const explicitJobs = env.FACTORY_NINJA_JOBS?.trim() ?? "";
  const ninjaJobs = /^[1-9]\d*$/u.test(explicitJobs)
    ? Number.parseInt(explicitJobs, 10)
    : Math.min(DEFAULT_BAZEL_NINJA_JOBS_CAP, cpuCount);
  return {
    outputBase,
    diskCache,
    ninjaJobs,
    startupFlags: [`--output_base=${outputBase}`],
    buildFlags: [`--disk_cache=${diskCache}`, `--symlink_prefix=${outputBase}/symlinks/`],
  };
}

const androidPlatformForAbi = (targetAbi: string): string => {
  switch (targetAbi) {
    case "arm64-v8a":
      return "@rules_android//:arm64-v8a";
    case "x86_64":
      return "@rules_android//:x86_64";
    case "armeabi-v7a":
      return "@rules_android//:armeabi-v7a";
    case "x86":
      return "@rules_android//:x86";
    default:
      throw new Error(`Unsupported Android ABI: ${targetAbi}`);
  }
};

const readApkEntries = (
  apkBytes: Buffer,
): { dexBuffers: Array<Buffer>; entryNames: Set<string>; nativeBuffers: Map<string, Buffer> } => {
  const minEocd = Math.max(0, apkBytes.length - 65_557);
  let eocdOffset = -1;
  for (let i = apkBytes.length - 22; i >= minEocd; i -= 1) {
    if (apkBytes.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("APK is missing a valid ZIP End of Central Directory record.");
  }

  const cdEntryCount = apkBytes.readUInt16LE(eocdOffset + 10);
  let offset = apkBytes.readUInt32LE(eocdOffset + 16);
  const dexBuffers: Array<Buffer> = [];
  const entryNames = new Set<string>();
  const nativeBuffers = new Map<string, Buffer>();

  for (let idx = 0; idx < cdEntryCount; idx += 1) {
    if (apkBytes.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory signature at offset ${offset}.`);
    }
    const method = apkBytes.readUInt16LE(offset + 10);
    const compressedSize = apkBytes.readUInt32LE(offset + 20);
    const nameLen = apkBytes.readUInt16LE(offset + 28);
    const extraLen = apkBytes.readUInt16LE(offset + 30);
    const commentLen = apkBytes.readUInt16LE(offset + 32);
    const localHeaderOffset = apkBytes.readUInt32LE(offset + 42);
    const name = apkBytes.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    offset += 46 + nameLen + extraLen + commentLen;
    entryNames.add(name);

    const isDex = /^classes\d*\.dex$/.test(name);
    const isCxxShared = name.endsWith("/libc++_shared.so");
    if (!isDex && !isCxxShared) continue;

    if (apkBytes.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for ${name}.`);
    }
    const localNameLen = apkBytes.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = apkBytes.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const raw = apkBytes.subarray(dataStart, dataStart + compressedSize);
    let content: Buffer;
    if (method === 0) {
      content = raw;
    } else if (method === 8) {
      content = NodeZlib.inflateRawSync(raw);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}.`);
    }
    if (isDex) {
      dexBuffers.push(content);
    } else {
      nativeBuffers.set(name, content);
    }
  }

  if (dexBuffers.length === 0) {
    throw new Error("APK contains no classes*.dex entries.");
  }
  return { dexBuffers, entryNames, nativeBuffers };
};

const NITRO_DESCRIPTOR_PREFIX_STR = "Lcom/margelo/nitro";
const NITRO_DESCRIPTOR_PREFIX = Buffer.from(NITRO_DESCRIPTOR_PREFIX_STR, "utf8");

export const findMissingDexDescriptors = (
  dexBuffers: ReadonlyArray<Buffer>,
  expected: ReadonlyArray<string>,
): Array<string> => {
  if (expected.length === 0) return [];
  let minExpectedLen = Number.POSITIVE_INFINITY;
  let maxExpectedLen = 0;
  for (const desc of expected) {
    if (desc.startsWith(NITRO_DESCRIPTOR_PREFIX_STR)) {
      const byteLen = Buffer.byteLength(desc, "utf8");
      if (byteLen < minExpectedLen) minExpectedLen = byteLen;
      if (byteLen > maxExpectedLen) maxExpectedLen = byteLen;
    }
  }

  const indexed = new Set<string>();
  if (maxExpectedLen > 0) {
    for (const dex of dexBuffers) {
      let searchFrom = 0;
      while (searchFrom < dex.length) {
        const match = dex.indexOf(NITRO_DESCRIPTOR_PREFIX, searchFrom);
        if (match === -1) break;
        const nul = dex.indexOf(0, match + NITRO_DESCRIPTOR_PREFIX.length);
        if (nul === -1) break;
        const len = nul - match;
        if (len >= minExpectedLen && len <= maxExpectedLen) {
          indexed.add(dex.toString("utf8", match, nul));
        }
        searchFrom = nul + 1;
      }
    }
  }

  return expected.filter((desc) => {
    if (indexed.has(desc)) return false;
    const needle = Buffer.from(desc, "utf8");
    return !dexBuffers.some((dex) => dex.includes(needle));
  });
};

export const verifyApkContents = (
  apkBytes: Buffer,
  expectedClassesPath: string,
  targetAbi: string,
): number => {
  const expected = NodeFS.readFileSync(expectedClassesPath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const { dexBuffers, entryNames, nativeBuffers } = readApkEntries(apkBytes);
  const cxxLibPath = `lib/${targetAbi}/libc++_shared.so`;
  const requiredLibs = [
    `lib/${targetAbi}/libNitroUIRuntime.so`,
    `lib/${targetAbi}/libhermesvm.so`,
    `lib/${targetAbi}/libjsi.so`,
    cxxLibPath,
    `lib/${targetAbi}/libfbjni.so`,
  ];
  const missingLibs = requiredLibs.filter((lib) => !entryNames.has(lib));
  if (missingLibs.length > 0) {
    throw new Error(`APK is missing required native libraries:\n${missingLibs.join("\n")}`);
  }
  const cxxBytes = nativeBuffers.get(cxxLibPath);
  if (!cxxBytes || !cxxBytes.includes(Buffer.from("__cxa_init_primary_exception\0", "utf8"))) {
    throw new Error(
      `APK ${cxxLibPath} is missing __cxa_init_primary_exception (stale NDK libc++_shared.so).`,
    );
  }
  const missing = findMissingDexDescriptors(dexBuffers, expected);
  if (missing.length > 0) {
    throw new Error(
      `APK is missing ${missing.length} JNI-required Nitro classes in classes*.dex:\n${missing.join("\n")}`,
    );
  }
  return expected.length;
};

export interface BazelBuildOutputPaths {
  readonly apkPath: string | undefined;
  readonly jniClassesPath: string | undefined;
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/gu;

export const parseBazelBuildOutputPaths = (
  output: string,
  cwd: string = repositoryDir,
): BazelBuildOutputPaths => {
  let apkPath: string | undefined;
  let jniClassesPath: string | undefined;
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.replace(ANSI_ESCAPE_RE, "").trim();
    if (line.length === 0) continue;
    const resolved = NodePath.isAbsolute(line) ? line : NodePath.resolve(cwd, line);
    if (apkPath === undefined && line.endsWith("/app.apk")) {
      apkPath = resolved;
    } else if (jniClassesPath === undefined && line.endsWith("/nitro_prepare_jni_classes.txt")) {
      jniClassesPath = resolved;
    }
  }
  return { apkPath, jniClassesPath };
};

interface CapturedCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

class CommandFailedError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

const runCommandCaptured = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<CapturedCommandResult> =>
  new Promise((resolve, reject) => {
    console.log(`> ${command} ${args.join(" ")}`);
    const child = NodeChildProcess.spawn(command, [...args], {
      cwd,
      ...(env === undefined ? {} : { env }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      NodeProcess.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
      NodeProcess.stderr.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
        return;
      }
      reject(
        new CommandFailedError(
          `${command} exited with ${code ?? signal ?? "unknown status"}`,
          code ?? 1,
        ),
      );
    });
  });

const CONVENIENCE_SYMLINK_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ["bazel-bin/", "bin/"],
  ["bazel-out/", "out/"],
  ["bazel-testlogs/", "testlogs/"],
];

// cquery may print workspace-relative bazel-bin/bazel-out paths while
// --symlink_prefix keeps those convenience symlinks under outputBase/symlinks.
export const resolveBazelOutputPath = (
  rawPath: string,
  outputBase: string,
  cwd: string,
): string | undefined => {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return undefined;
  const candidates: Array<string> = [];
  if (NodePath.isAbsolute(trimmed)) {
    candidates.push(trimmed);
  } else {
    candidates.push(NodePath.resolve(cwd, trimmed));
    const symlinksDir = NodePath.join(outputBase, "symlinks");
    for (const [prefix, target] of CONVENIENCE_SYMLINK_PREFIXES) {
      if (trimmed.startsWith(prefix)) {
        candidates.push(NodePath.resolve(symlinksDir, `${target}${trimmed.slice(prefix.length)}`));
      }
    }
    candidates.push(NodePath.resolve(symlinksDir, trimmed));
  }
  return candidates.find((candidate) => NodeFS.existsSync(candidate));
};

const resolveBazelTargetFile = (
  target: string,
  fallbackPath: string,
  androidPlatform: string,
  bazelConfig: AndroidBazelBuildConfig,
  bazelEnv: NodeJS.ProcessEnv,
): string => {
  if (NodeFS.existsSync(fallbackPath)) return fallbackPath;
  const result = NodeChildProcess.spawnSync(
    "nix",
    [
      "develop",
      "-f",
      "default.nix",
      "devShells.x86_64-linux.bazel",
      "-c",
      "bazel",
      ...bazelConfig.startupFlags,
      "cquery",
      "--output=files",
      "-c",
      "opt",
      ...bazelConfig.buildFlags,
      `--android_platforms=${androidPlatform}`,
      target,
    ],
    {
      cwd: repositoryDir,
      env: bazelEnv,
      encoding: "utf8",
    },
  );
  if (result.status === 0) {
    const candidates = result.stdout
      .split(/\r?\n/)
      .map((line) => resolveBazelOutputPath(line, bazelConfig.outputBase, repositoryDir))
      .filter((abs): abs is string => abs !== undefined);
    const expectedName = NodePath.basename(fallbackPath);
    const exactCandidate = candidates.find((abs) => NodePath.basename(abs) === expectedName);
    if (exactCandidate) return exactCandidate;
    const apkCandidate =
      candidates.find((abs) => abs.endsWith(".apk") && !abs.endsWith("_unsigned.apk")) ??
      candidates[0];
    if (apkCandidate) return apkCandidate;
  }
  throw new Error(
    `Expected Bazel output for ${target} at ${fallbackPath} (or printed build output / transitioned cquery path).`,
  );
};

const main = async (): Promise<void> => {
  const androidPlatform = androidPlatformForAbi(abi);
  const bazelConfig = resolveAndroidBazelBuildConfig();
  const bazelEnv: NodeJS.ProcessEnv = {
    ...NodeProcess.env,
    FACTORY_NINJA_JOBS: String(bazelConfig.ninjaJobs),
  };
  const apkPath = NodePath.join(
    mobileDir,
    "android/app/build/outputs/apk",
    variant,
    `app-${variant}.apk`,
  );
  const bazelApkPath = NodePath.join(
    repositoryDir,
    "bazel-bin/projects/grace/apps/mobile/android/app.apk",
  );
  const expectedClassesPath = NodePath.join(
    repositoryDir,
    "bazel-bin/projects/grace/apps/mobile/android/nitro_prepare_jni_classes.txt",
  );

  const buildResult = await runCommandCaptured(
    "nix",
    [
      "develop",
      "-f",
      "default.nix",
      "devShells.x86_64-linux.bazel",
      "-c",
      "bazel",
      ...bazelConfig.startupFlags,
      "build",
      "-c",
      "opt",
      ...bazelConfig.buildFlags,
      `--android_platforms=${androidPlatform}`,
      "//projects/grace/apps/mobile/android:app",
      "//projects/grace/apps/mobile/android:nitro_jni_classes",
    ],
    repositoryDir,
    bazelEnv,
  );
  const printedPaths = parseBazelBuildOutputPaths(
    `${buildResult.stdout}\n${buildResult.stderr}`,
    repositoryDir,
  );

  const resolvedBazelApkPath =
    printedPaths.apkPath !== undefined && NodeFS.existsSync(printedPaths.apkPath)
      ? printedPaths.apkPath
      : resolveBazelTargetFile(
          "//projects/grace/apps/mobile/android:app",
          bazelApkPath,
          androidPlatform,
          bazelConfig,
          bazelEnv,
        );
  const resolvedExpectedClassesPath =
    printedPaths.jniClassesPath !== undefined && NodeFS.existsSync(printedPaths.jniClassesPath)
      ? printedPaths.jniClassesPath
      : resolveBazelTargetFile(
          "//projects/grace/apps/mobile/android:nitro_jni_classes",
          expectedClassesPath,
          androidPlatform,
          bazelConfig,
          bazelEnv,
        );

  NodeFS.mkdirSync(NodePath.dirname(apkPath), { recursive: true });
  NodeFS.rmSync(apkPath, { force: true });
  NodeFS.copyFileSync(resolvedBazelApkPath, apkPath);
  NodeFS.chmodSync(apkPath, 0o644);

  if (!NodeFS.existsSync(apkPath)) {
    throw new Error(`Expected APK at ${apkPath} after the Android build.`);
  }

  const apkBytes = NodeFS.readFileSync(apkPath);
  const verifiedJniClasses = verifyApkContents(apkBytes, resolvedExpectedClassesPath, abi);
  const sha256 = NodeCrypto.createHash("sha256").update(apkBytes).digest("hex");
  const sizeBytes = apkBytes.length;
  console.log(
    JSON.stringify(
      {
        apkPath,
        variant,
        abi,
        builder: "bazel",
        sizeBytes,
        verifiedJniClasses,
        sha256,
      },
      null,
      2,
    ),
  );
};

if (NodeProcess.argv[1] === NodeURL.fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error);
    NodeProcess.exit(error instanceof CommandFailedError ? error.exitCode : 1);
  });
}
