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
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-ad-hoc-errors-"));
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
    return (report.diagnostics ?? []).filter((diag) => diag.code === "grace(no-ad-hoc-errors)");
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

describe("grace/no-ad-hoc-errors", () => {
  it("flags extends Error, raw status fields on TaggedError, and error.message matching", () => {
    const samplePath = "apps/server/src/sample.ts";
    const diagnostics = runLint({
      [samplePath]: `import * as Schema from "effect/Schema";

export class BadError extends Error {}
export class GlobalBadError extends globalThis.Error {}

export class StatusError extends Schema.TaggedError<StatusError>()("StatusError", {
  status: Schema.Int,
}) {}

export class PlainStatusError extends Schema.TaggedError("PlainStatusError", {
  httpStatus: Schema.Number,
}) {}

export class GoodError extends Schema.TaggedError<GoodError>()("GoodError", {
  reason: Schema.Literals(["not_found", "unavailable"]),
}) {}

export const matchDirect = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("not found");

export const matchEq = (err: Error): boolean => err.message === "boom";

export const matchAlias = (error: unknown): boolean => {
  const msg = error instanceof Error ? error.message : String(error);
  return /401|unauthorized/iu.test(msg);
};

export const matchCatch = (): boolean => {
  try {
    throw new GoodError({ reason: "not_found" });
  } catch (failure) {
    return failure instanceof Error && failure.message.startsWith("bad");
  }
};

export const allowedDisplay = (error: unknown): string =>
  error instanceof Error && typeof error.message === "string" ? error.message : "fallback";

export const allowedPayloadField = (parsed: { message?: string }): boolean =>
  parsed.message === "ok";

export const unrelatedMsgAfterAlias = (msg: string): boolean => msg === "ok";
`,
    });

    const messages = messagesFor(diagnostics, samplePath);
    expect(messages).toContain(
      "Define BadError with Schema.TaggedError instead of extending Error.",
    );
    expect(messages).toContain(
      "Define GlobalBadError with Schema.TaggedError instead of extending Error.",
    );
    expect(messages).toContain(
      'Do not put a raw HTTP "status" field on StatusError; use typed reason literals and map to HTTP status at the transport boundary.',
    );
    expect(messages).toContain(
      'Do not put a raw HTTP "httpStatus" field on PlainStatusError; use typed reason literals and map to HTTP status at the transport boundary.',
    );
    expect(
      messages.filter((msg) => msg.startsWith("Do not branch on error.message strings")),
    ).toHaveLength(4);
    expect(messages).toHaveLength(8);
  });

  it("respects providers, scripts, and test-file exemptions", () => {
    const providersPath = "packages/providers/src/example.ts";
    const scriptsPath = "scripts/example.ts";
    const testPath = "apps/server/src/example.test.ts";

    const diagnostics = runLint({
      [providersPath]: `export class ProviderError extends Error {}
export const check = (err: Error): boolean => err.message.includes("rate limit");
`,
      [scriptsPath]: `export class ScriptError extends Error {}
`,
      [testPath]: `export const check = (err: Error): boolean => err.message === "boom";
`,
    });

    expect(messagesFor(diagnostics, providersPath)).toEqual([]);
    expect(messagesFor(diagnostics, scriptsPath)).toEqual([]);
    expect(messagesFor(diagnostics, testPath)).toEqual([]);
  });

  it("flags extends Error in test files", () => {
    const testPath = "apps/server/src/error-class.test.ts";
    const diagnostics = runLint({
      [testPath]: `export class FakeError extends Error {}
`,
    });
    expect(messagesFor(diagnostics, testPath)).toEqual([
      "Define FakeError with Schema.TaggedError instead of extending Error.",
    ]);
  });
});
