// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- standalone parallel task runner for check/test scripts.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

export interface ParallelTask {
  readonly label: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

interface TaskResult {
  readonly label: string;
  readonly code: number;
  readonly output: string;
  readonly durationMs: number;
}

const spawnBuffered = (
  task: ParallelTask,
  cwd: string,
  activeChildren: Set<NodeChildProcess.ChildProcess>,
): Promise<TaskResult> =>
  new Promise((resolve) => {
    const start = Date.now();
    const child = NodeChildProcess.spawn(task.command, [...task.args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...NodeProcess.env, FORCE_COLOR: NodeProcess.stdout.isTTY ? "1" : "0" },
    });
    activeChildren.add(child);
    const chunks: Array<Buffer> = [];
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.on("error", (err) => {
      activeChildren.delete(child);
      chunks.push(Buffer.from(`${err.message}\n`, "utf8"));
      resolve({
        label: task.label,
        code: 1,
        output: Buffer.concat(chunks).toString("utf8"),
        durationMs: Date.now() - start,
      });
    });
    child.on("close", (code, signal) => {
      activeChildren.delete(child);
      const exitCode = code ?? (signal !== null ? 1 : 0);
      resolve({
        label: task.label,
        code: exitCode,
        output: Buffer.concat(chunks).toString("utf8"),
        durationMs: Date.now() - start,
      });
    });
  });

export const runParallel = async (
  tasks: ReadonlyArray<ParallelTask>,
  cwd: string,
): Promise<number> => {
  if (tasks.length === 0) return 0;
  const activeChildren = new Set<NodeChildProcess.ChildProcess>();
  let interrupted = false;
  const forwardSignal = (signal: NodeJS.Signals) => {
    interrupted = true;
    for (const child of activeChildren) {
      if (!child.killed) {
        child.kill(signal);
      }
    }
  };
  const onSigint = () => forwardSignal("SIGINT");
  const onSigterm = () => forwardSignal("SIGTERM");
  NodeProcess.on("SIGINT", onSigint);
  NodeProcess.on("SIGTERM", onSigterm);
  let results: ReadonlyArray<TaskResult>;
  try {
    results = await Promise.all(tasks.map((task) => spawnBuffered(task, cwd, activeChildren)));
  } finally {
    NodeProcess.off("SIGINT", onSigint);
    NodeProcess.off("SIGTERM", onSigterm);
  }
  if (interrupted) return 130;
  let failed = false;
  for (const res of results) {
    const sec = (res.durationMs / 1000).toFixed(2);
    if (res.code === 0) {
      console.log(`PASS  ${res.label} (${sec}s)`);
    } else {
      failed = true;
      console.error(`FAIL  ${res.label} (${sec}s, exit ${res.code})`);
      if (res.output.trim().length > 0) {
        NodeProcess.stderr.write(res.output);
        if (!res.output.endsWith("\n")) NodeProcess.stderr.write("\n");
      }
    }
  }
  return failed ? 1 : 0;
};

const PRESETS: Readonly<Record<string, ReadonlyArray<ParallelTask>>> = {
  test: [
    { label: "vp test", command: "pnpm", args: ["exec", "vp", "test", "run"] },
    {
      label: "@grace/providers test",
      command: "pnpm",
      args: ["--filter", "@grace/providers", "test"],
    },
    { label: "@grace/server test", command: "pnpm", args: ["--filter", "@grace/server", "test"] },
  ],
  check: [
    { label: "fmt:check", command: "pnpm", args: ["fmt:check"] },
    { label: "lint", command: "pnpm", args: ["lint"] },
    { label: "knip", command: "pnpm", args: ["knip"] },
    { label: "typecheck", command: "pnpm", args: ["typecheck"] },
    { label: "vp test", command: "pnpm", args: ["exec", "vp", "test", "run"] },
    {
      label: "@grace/providers test",
      command: "pnpm",
      args: ["--filter", "@grace/providers", "test"],
    },
    { label: "@grace/server test", command: "pnpm", args: ["--filter", "@grace/server", "test"] },
  ],
};

const main = async () => {
  const preset = NodeProcess.argv[2];
  const tasks = preset !== undefined ? PRESETS[preset] : undefined;
  if (tasks === undefined) {
    console.error("usage: node scripts/run-parallel.ts <check|test>");
    NodeProcess.exit(2);
  }
  const graceDir = NodePath.resolve(import.meta.dirname, "..");
  const code = await runParallel(tasks, graceDir);
  if (code !== 0) NodeProcess.exit(code);
};

if (NodeProcess.argv[1] === NodeURL.fileURLToPath(import.meta.url)) {
  await main();
}
