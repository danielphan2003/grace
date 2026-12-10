// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- standalone CLI computing deterministic native fingerprint for Grace mobile.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

const walkFiles = (root: string): Array<string> => {
  if (!NodeFS.existsSync(root)) return [];
  const results: Array<string> = [];
  const stack: Array<string> = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "build" || entry.name === ".cxx" || entry.name === "node_modules") {
        continue;
      }
      const abs = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
      } else if (entry.isFile()) {
        results.push(abs);
      }
    }
  }
  results.sort();
  return results;
};

export const computeMobileNativeFingerprint = (mobileDir: string): string => {
  const hash = NodeCrypto.createHash("sha256");

  const directFiles = [
    "app.config.ts",
    "package.json",
    "fingerprint.config.js",
    "modules/grace-audio/nitro.json",
    "modules/grace-audio/src/GraceAudio.nitro.ts",
    "modules/grace-store/nitro.json",
    "modules/grace-store/src/GraceStore.nitro.ts",
  ];

  for (const rel of directFiles) {
    const abs = NodePath.join(mobileDir, rel);
    if (!NodeFS.existsSync(abs)) continue;
    hash.update(rel);
    hash.update("\0");
    hash.update(NodeFS.readFileSync(abs));
    hash.update("\0");
  }

  for (const dirRel of [
    "assets",
    "plugins",
    "modules/grace-audio/android",
    "modules/grace-store/android",
  ]) {
    const absDir = NodePath.join(mobileDir, dirRel);
    for (const file of walkFiles(absDir)) {
      const rel = NodePath.relative(mobileDir, file).replaceAll("\\", "/");
      hash.update(rel);
      hash.update("\0");
      hash.update(NodeFS.readFileSync(file));
      hash.update("\0");
    }
  }

  return hash.digest("hex");
};

if (NodeProcess.argv[1] === NodeURL.fileURLToPath(import.meta.url)) {
  const mobileDir = NodePath.resolve(import.meta.dirname, "../apps/mobile");
  console.log(computeMobileNativeFingerprint(mobileDir));
}
