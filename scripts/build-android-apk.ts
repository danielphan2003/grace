// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- standalone Android APK builder for bridge and patchbay staging.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { computeMobileNativeFingerprint } from "./mobile-fingerprint.ts";

const graceDir = NodePath.resolve(import.meta.dirname, "..");
const isNitro = NodeProcess.argv.includes("--nitro");
const mobileDir = NodePath.join(graceDir, isNitro ? "apps/mobile-nitro" : "apps/mobile");
const repositoryDir = NodePath.resolve(graceDir, "../..");
const useGradle = isNitro || NodeProcess.argv.includes("--gradle");
const variant = "release";
const abi = NodeProcess.env.GRACE_ANDROID_ABI ?? "arm64-v8a";

if (!useGradle && abi !== "arm64-v8a") {
  throw new Error("The Bazel release target builds arm64-v8a. Use --gradle for other ABIs.");
}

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
if (useGradle) {
  const javaHome = resolveJavaHome();
  const androidHome = resolveAndroidSdk();
  env.ANDROID_HOME = androidHome;
  env.ANDROID_SDK_ROOT = androidHome;
  env.GRACE_ANDROID_ABI = abi;
  if (javaHome.length > 0) {
    env.JAVA_HOME = javaHome;
    env.PATH = `${NodePath.join(javaHome, "bin")}:${NodeProcess.env.PATH ?? ""}`;
  }
}

const run = (cmd: string, args: ReadonlyArray<string>, cwd: string) => {
  console.log(`> ${cmd} ${args.join(" ")}`);
  const res = NodeChildProcess.spawnSync(cmd, [...args], {
    cwd,
    env: useGradle ? env : NodeProcess.env,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    NodeProcess.exit(res.status ?? 1);
  }
};

const fingerprint = isNitro ? "nitro-ui" : computeMobileNativeFingerprint(mobileDir);
if (!isNitro) {
  console.log(`Grace mobile native fingerprint: ${fingerprint.slice(0, 16)}`);
}

const apkPath = NodePath.join(
  mobileDir,
  "android/app/build/outputs/apk",
  variant,
  `app-${variant}.apk`,
);

if (isNitro) {
  run("pnpm", ["prepare:native"], mobileDir);
  run("./gradlew", ["assembleRelease", "--no-daemon"], NodePath.join(mobileDir, "android"));
} else if (useGradle) {
  run("./gradlew", ["assembleRelease", `-PgraceAbi=${abi}`], NodePath.join(mobileDir, "android"));
} else {
  run(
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
      "--android_platforms=@rules_android//:arm64-v8a",
      "//projects/grace/apps/mobile/android:app",
    ],
    repositoryDir,
  );
  NodeFS.mkdirSync(NodePath.dirname(apkPath), { recursive: true });
  NodeFS.rmSync(apkPath, { force: true });
  NodeFS.copyFileSync(
    NodePath.join(repositoryDir, "bazel-bin/projects/grace/apps/mobile/android/app.apk"),
    apkPath,
  );
  NodeFS.chmodSync(apkPath, 0o644);
}

if (!NodeFS.existsSync(apkPath)) {
  throw new Error(`Expected APK at ${apkPath} after the selected build.`);
}

const sha256 = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(apkPath)).digest("hex");
const sizeBytes = NodeFS.statSync(apkPath).size;
console.log(
  JSON.stringify(
    {
      apkPath,
      variant,
      abi,
      builder: useGradle ? "gradle" : "bazel",
      sizeBytes,
      sha256,
      nativeFingerprint: fingerprint,
    },
    null,
    2,
  ),
);
