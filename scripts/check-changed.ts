// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- standalone CLI runner for changed-only local checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import {
  BUN_TEST_PACKAGES,
  bunTestTask,
  type ParallelTask,
  runCommand,
  runParallel,
} from "./run-parallel.ts";

export interface ChangePlan {
  readonly fullRun: boolean;
  readonly lintFiles: ReadonlyArray<string>;
  readonly fmtFiles: ReadonlyArray<string>;
  readonly typecheckPackages: ReadonlyArray<string>;
  readonly testTargets: ReadonlyArray<string>;
  readonly unmappedFiles: ReadonlyArray<string>;
}

const PACKAGE_PREFIXES: ReadonlyArray<{ readonly prefix: string; readonly name: string }> = [
  { prefix: "packages/contracts/", name: "@grace/contracts" },
  { prefix: "packages/domain/", name: "@grace/domain" },
  { prefix: "packages/client-runtime/", name: "@grace/client-runtime" },
  { prefix: "packages/lyrics-alignment/", name: "@grace/lyrics-alignment" },
  { prefix: "packages/providers/", name: "@grace/providers" },
  { prefix: "apps/server/", name: "@grace/server" },
  { prefix: "apps/web/", name: "@grace/web" },
  { prefix: "apps/mobile/", name: "@grace/mobile" },
];

const REVERSE_DEPENDENTS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "@grace/lyrics-alignment": ["@grace/server"],
  "@grace/providers": ["@grace/server"],
  "@grace/contracts": [
    "@grace/client-runtime",
    "@grace/domain",
    "@grace/mobile",
    "@grace/server",
    "@grace/web",
  ],
  "@grace/domain": ["@grace/client-runtime", "@grace/mobile", "@grace/web"],
  "@grace/client-runtime": ["@grace/mobile", "@grace/web"],
};

const PACKAGE_TEST_ROOTS: Readonly<Record<string, string>> = {
  "@grace/contracts": "packages/contracts/src",
  "@grace/domain": "packages/domain/src",
  "@grace/client-runtime": "packages/client-runtime/src",
  "@grace/mobile": "apps/mobile/src",
  "@grace/lyrics-alignment": "packages/lyrics-alignment/src",
  "@grace/providers": "packages/providers/src",
  "@grace/server": "apps/server/src",
  "@grace/web": "apps/web/src",
};

const FULL_RUN_FILES = new Set([
  "knip.jsonc",
  "package.json",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "tsconfig.base.json",
  "tsconfig.effect.json",
  "vite.config.ts",
]);

const CODE_FILE = /\.(?:[cm]?[jt]sx?|json|css|html|md|yaml|yml)$/u;
const LINTABLE_FILE = /\.(?:[cm]?[jt]sx?)$/u;

export const resolveAffectedPackages = (
  directPackages: ReadonlySet<string>,
): ReadonlyArray<string> => {
  const affected = new Set<string>(directPackages);
  const queue = [...directPackages];
  while (queue.length > 0) {
    const pkg = queue.shift();
    if (pkg === undefined) break;
    const dependents = REVERSE_DEPENDENTS[pkg] ?? [];
    for (const dependent of dependents) {
      if (!affected.has(dependent)) {
        affected.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return [...affected].sort();
};

export const buildChangePlan = (changedPaths: ReadonlyArray<string>): ChangePlan => {
  const normalized = changedPaths
    .map((filePath) => filePath.replaceAll("\\", "/").replace(/^\.\//u, ""))
    .filter((filePath) => filePath.length > 0);

  const fullRun = normalized.some(
    (filePath) => FULL_RUN_FILES.has(filePath) || filePath.startsWith("oxlint-plugin-grace/"),
  );

  if (fullRun) {
    return {
      fullRun: true,
      lintFiles: [],
      fmtFiles: [],
      typecheckPackages: [],
      testTargets: [],
      unmappedFiles: [],
    };
  }

  const fmtFiles: Array<string> = [];
  const lintFiles: Array<string> = [];
  const directPackages = new Set<string>();
  const testTargets = new Set<string>();
  const unmappedFiles: Array<string> = [];

  for (const filePath of normalized) {
    let mapped = false;
    if (filePath.startsWith("fixtures/")) {
      testTargets.add("apps/server/src");
      mapped = true;
    } else {
      if (CODE_FILE.test(filePath)) {
        fmtFiles.push(filePath);
        mapped = true;
      }
      if (LINTABLE_FILE.test(filePath)) {
        lintFiles.push(filePath);
        mapped = true;
      }
    }
    if (filePath.startsWith("scripts/")) {
      testTargets.add("scripts");
      mapped = true;
    }
    for (const entry of PACKAGE_PREFIXES) {
      if (filePath.startsWith(entry.prefix)) {
        directPackages.add(entry.name);
        mapped = true;
        break;
      }
    }
    if (!mapped) unmappedFiles.push(filePath);
  }

  const typecheckPackages = resolveAffectedPackages(directPackages);
  for (const pkg of typecheckPackages) {
    const root = PACKAGE_TEST_ROOTS[pkg];
    if (root !== undefined) testTargets.add(root);
  }

  return {
    fullRun: false,
    lintFiles: [...new Set(lintFiles)].sort(),
    fmtFiles: [...new Set(fmtFiles)].sort(),
    typecheckPackages,
    testTargets: [...testTargets].sort(),
    unmappedFiles: [...new Set(unmappedFiles)].sort(),
  };
};

const gitOutput = (args: ReadonlyArray<string>, cwd: string): string =>
  NodeChildProcess.execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();

const listChangedGraceFiles = (graceDir: string, baseRef?: string): ReadonlyArray<string> => {
  const repoRoot = gitOutput(["rev-parse", "--show-toplevel"], graceDir);
  const relPrefix = `${NodePath.relative(repoRoot, graceDir).replaceAll("\\", "/")}/`;

  const resolvedBase =
    baseRef ??
    (() => {
      for (const candidate of ["rad/main", "origin/main", "main"]) {
        try {
          return gitOutput(["merge-base", "HEAD", candidate], repoRoot);
        } catch {
          // Try next default branch ref.
        }
      }
      throw new Error(
        "check:changed: could not resolve a base ref (tried rad/main, origin/main, main); pass one explicitly.",
      );
    })();

  const diffFiles = gitOutput(["diff", "--name-only", resolvedBase, "--", relPrefix], repoRoot)
    .split("\n")
    .filter(Boolean);
  const untrackedFiles = gitOutput(
    ["ls-files", "--others", "--exclude-standard", "--", relPrefix],
    repoRoot,
  )
    .split("\n")
    .filter(Boolean);

  return [...new Set([...diffFiles, ...untrackedFiles])]
    .filter((filePath) => filePath.startsWith(relPrefix))
    .map((filePath) => filePath.slice(relPrefix.length))
    .filter((filePath) => NodeFS.existsSync(NodePath.join(graceDir, filePath)));
};

const main = async () => {
  const graceDir = NodePath.resolve(import.meta.dirname, "..");
  const baseRef = NodeProcess.argv[2];
  const changedFiles = listChangedGraceFiles(graceDir, baseRef);

  if (changedFiles.length === 0) {
    console.log("check:changed: no changed files under projects/grace.");
    return;
  }

  const plan = buildChangePlan(changedFiles);
  if (plan.fullRun) {
    console.log("check:changed: shared config or lint plugin changed, running full pnpm check.");
    runCommand("pnpm", ["check"], graceDir);
    return;
  }

  if (plan.unmappedFiles.length > 0) {
    console.log(`check:changed: no pnpm checks mapped to: ${plan.unmappedFiles.join(", ")}`);
  }

  const tasks: Array<ParallelTask> = [];
  if (plan.fmtFiles.length > 0) {
    tasks.push({
      label: "fmt:check",
      command: "pnpm",
      args: ["exec", "vp", "fmt", "--check", ...plan.fmtFiles],
    });
  }
  if (plan.lintFiles.length > 0) {
    tasks.push({
      label: "lint",
      command: "pnpm",
      args: ["exec", "vp", "lint", "--report-unused-disable-directives", ...plan.lintFiles],
    });
  }
  if (plan.typecheckPackages.length > 0) {
    const filterArgs = plan.typecheckPackages.flatMap((pkg) => ["--filter", pkg]);
    tasks.push({
      label: "typecheck",
      command: "pnpm",
      args: [...filterArgs, "typecheck"],
    });
  }
  if (plan.testTargets.length > 0) {
    const bunPackages = BUN_TEST_PACKAGES.filter((pkg) =>
      plan.testTargets.includes(PACKAGE_TEST_ROOTS[pkg]!),
    );
    const vpTargets = plan.testTargets.filter(
      (target) => !bunPackages.some((pkg) => PACKAGE_TEST_ROOTS[pkg] === target),
    );
    if (vpTargets.length > 0) {
      tasks.push({
        label: "vp test",
        command: "pnpm",
        args: ["exec", "vp", "test", "run", ...vpTargets],
      });
    }
    for (const pkg of bunPackages) {
      tasks.push(bunTestTask(pkg));
    }
  }
  if (tasks.length === 0) {
    console.log("check:changed: no mapped checks to run.");
    return;
  }
  const exitCode = await runParallel(tasks, graceDir);
  if (exitCode !== 0) {
    NodeProcess.exit(exitCode);
  }
  console.log("check:changed: all affected checks passed.");
};

if (NodeProcess.argv[1] === NodeURL.fileURLToPath(import.meta.url)) {
  await main();
}
