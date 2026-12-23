// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- standalone Android APK builder for bridge and patchbay staging.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeZlib from "node:zlib";

const graceDir = NodePath.resolve(import.meta.dirname, "..");
const mobileDir = NodePath.join(graceDir, "apps/mobile");
const variant = "release";
const abi = NodeProcess.env.GRACE_ANDROID_ABI ?? "arm64-v8a";

const resolveJavaHome = (): string => {
  if (NodeProcess.env.JAVA_HOME && NodeFS.existsSync(NodeProcess.env.JAVA_HOME)) {
    return NodeProcess.env.JAVA_HOME;
  }
  for (const candidate of ["/usr/lib/jvm/java-21-openjdk", "/usr/lib/jvm/java-17-openjdk"]) {
    if (NodeFS.existsSync(candidate)) return candidate;
  }
  return "";
};

const resolveAndroidSdk = (): string => {
  for (const candidate of [
    NodeProcess.env.ANDROID_HOME,
    NodeProcess.env.ANDROID_SDK_ROOT,
    NodePath.join(NodeOS.homedir(), ".local/share/android/sdk"),
    NodePath.join(NodeOS.homedir(), "Android/Sdk"),
  ]) {
    if (candidate !== undefined && NodeFS.existsSync(candidate)) return candidate;
  }
  throw new Error("Android SDK not found. Set ANDROID_HOME.");
};

const env: NodeJS.ProcessEnv = { ...NodeProcess.env };
const javaHome = resolveJavaHome();
const androidHome = resolveAndroidSdk();
env.ANDROID_HOME = androidHome;
env.ANDROID_SDK_ROOT = androidHome;
env.GRACE_ANDROID_ABI = abi;
if (javaHome.length > 0) {
  env.JAVA_HOME = javaHome;
  env.PATH = `${NodePath.join(javaHome, "bin")}:${NodeProcess.env.PATH ?? ""}`;
}

const run = (cmd: string, args: ReadonlyArray<string>, cwd: string) => {
  console.log(`> ${cmd} ${args.join(" ")}`);
  const res = NodeChildProcess.spawnSync(cmd, [...args], {
    cwd,
    env,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    NodeProcess.exit(res.status ?? 1);
  }
};

const readApkDexBuffers = (apkBytes: Buffer): Array<Buffer> => {
  // Locate the End of Central Directory (EOCD) record (signature 0x06054b50).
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

    if (!/^classes\d*\.dex$/.test(name)) continue;

    if (apkBytes.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for ${name}.`);
    }
    const localNameLen = apkBytes.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = apkBytes.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const raw = apkBytes.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) {
      dexBuffers.push(raw);
    } else if (method === 8) {
      dexBuffers.push(NodeZlib.inflateRawSync(raw));
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}.`);
    }
  }

  if (dexBuffers.length === 0) {
    throw new Error("APK contains no classes*.dex entries.");
  }
  return dexBuffers;
};

const collectNitrogenClassDescriptors = (nitroPackagesJsonPath: string): Array<string> => {
  const cfg = JSON.parse(NodeFS.readFileSync(nitroPackagesJsonPath, "utf8")) as {
    readonly packages: Readonly<Record<string, string>>;
    readonly modules: ReadonlyArray<{ readonly directory: string }>;
  };
  const roots = [
    ...Object.entries(cfg.packages)
      .filter(([name]) => name !== "nitro-ui-dev")
      .map(([, dir]) => dir),
    ...cfg.modules.map((mod) => mod.directory),
  ];

  const descriptors = new Set<string>([
    "Lcom/margelo/nitroui/runtime/JSRuntime;",
    "Lcom/margelo/nitroui/runtime/RuntimeLibrary;",
  ]);

  const walk = (dir: string) => {
    if (!NodeFS.existsSync(dir)) return;
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.name.endsWith(".kt")) continue;
      const src = NodeFS.readFileSync(fullPath, "utf8");
      const pkgMatch = /^package\s+([\w.]+)/m.exec(src);
      if (!pkgMatch) continue;
      const pkgPath = pkgMatch[1].replaceAll(".", "/");
      for (const decl of src.matchAll(
        /^(?:abstract\s+|open\s+|data\s+|enum\s+|sealed\s+)?(?:class|interface|object)\s+(\w+)/gm,
      )) {
        descriptors.add(`L${pkgPath}/${decl[1]};`);
      }
    }
  };

  for (const root of roots) {
    walk(NodePath.join(root, "nitrogen/generated/android/kotlin"));
  }
  return [...descriptors].toSorted();
};

const verifyApkJniClasses = (apkBytes: Buffer, nitroPackagesJsonPath: string): number => {
  const expected = collectNitrogenClassDescriptors(nitroPackagesJsonPath);
  const dexBuffers = readApkDexBuffers(apkBytes);
  const missing = expected.filter((desc) => {
    const needle = Buffer.from(desc, "utf8");
    return !dexBuffers.some((dex) => dex.includes(needle));
  });
  if (missing.length > 0) {
    throw new Error(
      `APK is missing ${missing.length} JNI-required Nitro classes in classes*.dex:\n${missing.join("\n")}`,
    );
  }
  return expected.length;
};

const apkPath = NodePath.join(
  mobileDir,
  "android/app/build/outputs/apk",
  variant,
  `app-${variant}.apk`,
);
const nitroAndroidDir = NodePath.join(mobileDir, ".nitro/android");
const runtimeBuildDir = NodePath.join(nitroAndroidDir, "runtime-build");

run("pnpm", ["prepare:native"], mobileDir);

// Clear stale Kotlin incremental state for :runtime release builds while keeping
// the expensive C++ NDK/CMake build cache (.nitro/android/cxx) intact. When pnpm
// patches move a package's store path, Kotlin incremental compilation can evict
// JNI-only Callback_*.class files without recompiling them from the new path.
for (const staleKotlinDir of [
  NodePath.join(runtimeBuildDir, "tmp/kotlin-classes/release"),
  NodePath.join(runtimeBuildDir, "kotlin/compileReleaseKotlin"),
]) {
  NodeFS.rmSync(staleKotlinDir, { recursive: true, force: true });
}

run(
  "./gradlew",
  ["assembleRelease", "-Pkotlin.incremental=false", "--no-daemon"],
  NodePath.join(mobileDir, "android"),
);

if (!NodeFS.existsSync(apkPath)) {
  throw new Error(`Expected APK at ${apkPath} after the Android build.`);
}

const apkBytes = NodeFS.readFileSync(apkPath);
const verifiedJniClasses = verifyApkJniClasses(
  apkBytes,
  NodePath.join(nitroAndroidDir, "packages.json"),
);
const sha256 = NodeCrypto.createHash("sha256").update(apkBytes).digest("hex");
const sizeBytes = apkBytes.length;
console.log(
  JSON.stringify(
    {
      apkPath,
      variant,
      abi,
      builder: "gradle",
      sizeBytes,
      verifiedJniClasses,
      sha256,
    },
    null,
    2,
  ),
);
