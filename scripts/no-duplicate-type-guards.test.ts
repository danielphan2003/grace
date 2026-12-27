import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const VP_BIN = NodePath.join(REPO_ROOT, "node_modules/.bin/vp");

interface LintDiagnostic {
  readonly filename?: string;
  readonly code?: string;
  readonly message?: string;
}

interface LintJsonReport {
  readonly diagnostics?: ReadonlyArray<LintDiagnostic>;
}

const writeFixture = (root: string, relPath: string, content: string): void => {
  const fullPath = NodePath.join(root, relPath);
  NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
  NodeFS.writeFileSync(fullPath, content, "utf8");
};

const runLint = (fixtures: Record<string, string>): ReadonlyArray<LintDiagnostic> => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-dup-guards-"));
  try {
    NodeFS.symlinkSync(
      NodePath.join(REPO_ROOT, "node_modules"),
      NodePath.join(tempDir, "node_modules"),
      "dir",
    );
    NodeFS.symlinkSync(
      NodePath.join(REPO_ROOT, "oxlint-plugin-grace"),
      NodePath.join(tempDir, "oxlint-plugin-grace"),
      "dir",
    );
    NodeFS.copyFileSync(
      NodePath.join(REPO_ROOT, "vite.config.ts"),
      NodePath.join(tempDir, "vite.config.ts"),
    );
    NodeFS.copyFileSync(
      NodePath.join(REPO_ROOT, "package.json"),
      NodePath.join(tempDir, "package.json"),
    );

    for (const [relPath, content] of Object.entries(fixtures)) {
      writeFixture(tempDir, relPath, content);
    }

    const result = NodeChildProcess.spawnSync(
      VP_BIN,
      ["lint", "--format=json", ...Object.keys(fixtures)],
      {
        cwd: tempDir,
        encoding: "utf8",
      },
    );
    if (result.error) throw result.error;
    const stdout = result.stdout.trim();
    if (!stdout) {
      throw new Error(
        `vp lint returned no JSON output (status=${result.status}): ${result.stderr}`,
      );
    }
    const report = JSON.parse(stdout) as LintJsonReport;
    return (report.diagnostics ?? []).filter(
      (diag) => diag.code === "grace(no-duplicate-type-guards)",
    );
  } finally {
    NodeFS.rmSync(tempDir, { recursive: true, force: true });
  }
};

const messagesFor = (
  diagnostics: ReadonlyArray<LintDiagnostic>,
  relPath: string,
): ReadonlyArray<string> =>
  diagnostics
    .filter((diag) => (diag.filename ?? "").replaceAll("\\", "/").endsWith(relPath))
    .map((diag) => diag.message ?? "");

describe("grace/no-duplicate-type-guards", () => {
  it("flags Predicate aliases, retired guard names, manual object checks, and static Schema.is wrappers", () => {
    const samplePath = "packages/client-runtime/src/sample.ts";
    const diagnostics = runLint({
      [samplePath]: `import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

export const isRecord = Predicate.isObject;
export const isPlainObject = Predicate.isReadonlyObject;

export const isNonNegativeInt = (value: unknown): boolean =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const negatedNullCheck = (v: unknown): boolean =>
  typeof v !== "object" || v === null || Array.isArray(v);

export const negatedTruthinessCheck = (v: unknown): boolean =>
  !v || typeof v !== "object" || Array.isArray(v);

export const truthinessAndCheck = (v: unknown): boolean =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));

export const memberTruthinessCheck = (obj: { acrcloud?: unknown }): boolean =>
  Boolean(obj.acrcloud && typeof obj.acrcloud === "object" && !Array.isArray(obj.acrcloud));

export const isStaticWrapped = (x: unknown): x is string => Schema.is(Schema.String)(x);

declare function selectSchema(x: unknown): Schema.Top;
export const isDynamicWrapped = (x: unknown): boolean => Schema.is(selectSchema(x))(x);
`,
    });

    const messages = messagesFor(diagnostics, samplePath);
    expect(messages).toContain(
      "Do not alias Predicate.isObject as isRecord; call Predicate.isObject directly.",
    );
    expect(messages).toContain(
      "Do not alias Predicate.isObject as isPlainObject; call Predicate.isObject directly.",
    );
    expect(messages).toContain(
      'Do not redefine isNonNegativeInt; import isNonNegativeSafeInt from "@grace/contracts".',
    );
    expect(messages).toContain(
      'Use !Predicate.isObject(v) from "effect/Predicate" instead of manual typeof/null/Array.isArray checks.',
    );
    expect(messages.filter((msg) => msg.includes("!Predicate.isObject(v)"))).toHaveLength(2);
    expect(messages).toContain(
      'Use Predicate.isObject(v) from "effect/Predicate" instead of manual typeof/null/Array.isArray checks.',
    );
    expect(messages).toContain(
      'Use Predicate.isObject(obj.acrcloud) from "effect/Predicate" instead of manual typeof/null/Array.isArray checks.',
    );
    expect(
      messages.filter((msg) => msg.startsWith("Export Schema.is(Schema) directly")),
    ).toHaveLength(1);
    expect(messages).toHaveLength(8);
  });

  it("respects contracts/guards, lyrics-alignment whitespace, and providers exemptions", () => {
    const guardsPath = "packages/contracts/src/guards.ts";
    const lyricsPath = "packages/lyrics-alignment/src/lyrics.ts";
    const providersPath = "packages/providers/src/example.ts";

    const diagnostics = runLint({
      [guardsPath]: `export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;
export const isJsWhitespace = (code: number): boolean => code === 32;
`,
      [lyricsPath]: `export const isUnicodeWhitespaceCode = (code: number): boolean => code === 32;
export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;
`,
      [providersPath]: `export const manualCheck = (value: unknown): boolean =>
  typeof value === "object" && value !== null && !Array.isArray(value);
`,
    });

    expect(messagesFor(diagnostics, guardsPath)).toEqual([]);
    expect(messagesFor(diagnostics, lyricsPath)).toEqual([
      'Do not redefine isNonEmptyString; import isNonEmptyString from "@grace/contracts".',
    ]);
    expect(messagesFor(diagnostics, providersPath)).toEqual([]);
  });
});
