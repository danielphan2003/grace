// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- standalone Android APK builder for bridge and patchbay staging.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeZlib from "node:zlib";

import { runCommand } from "./run-parallel.ts";

const graceDir = NodePath.resolve(import.meta.dirname, "..");
const mobileDir = NodePath.join(graceDir, "apps/mobile");
const repositoryDir = NodePath.resolve(graceDir, "../..");
const variant = "release";
const abi = NodeProcess.env.GRACE_ANDROID_ABI ?? "arm64-v8a";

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

const readApkDexBuffers = (apkBytes: Buffer): Array<Buffer> => {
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

const verifyApkJniClasses = (apkBytes: Buffer, expectedClassesPath: string): number => {
  const expected = NodeFS.readFileSync(expectedClassesPath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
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

const androidPlatform = androidPlatformForAbi(abi);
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

runCommand(
  "nix",
  [
    "develop",
    "-f",
    "default.nix",
    "devShells.x86_64-linux.bazel",
    "-c",
    "bazel",
    "build",
    "-c",
    "opt",
    `--android_platforms=${androidPlatform}`,
    "//projects/grace/apps/mobile/android:app",
    "//projects/grace/apps/mobile/android:nitro_jni_classes",
  ],
  repositoryDir,
  NodeProcess.env,
);

NodeFS.mkdirSync(NodePath.dirname(apkPath), { recursive: true });
NodeFS.rmSync(apkPath, { force: true });
NodeFS.copyFileSync(bazelApkPath, apkPath);
NodeFS.chmodSync(apkPath, 0o644);

if (!NodeFS.existsSync(apkPath)) {
  throw new Error(`Expected APK at ${apkPath} after the Android build.`);
}

const apkBytes = NodeFS.readFileSync(apkPath);
const verifiedJniClasses = verifyApkJniClasses(apkBytes, expectedClassesPath);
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
