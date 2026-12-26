// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- standalone parallel task runner for check/test scripts.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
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

export const BUN_TEST_PACKAGES: ReadonlyArray<string> = [
  "@grace/server",
  "@grace/providers",
  "@grace/lyrics-alignment",
];

const parsePositiveInt = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/u.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
};

export const resolveConcurrency = (
  options: {
    readonly override?: number | undefined;
    readonly envValue?: string | undefined;
    readonly parallelism?: number | undefined;
  } = {},
): number => {
  const { override } = options;
  if (override !== undefined && Number.isInteger(override) && override > 0) {
    return override;
  }
  const envValue =
    "envValue" in options ? options.envValue : NodeProcess.env.GRACE_CHECK_CONCURRENCY;
  const fromEnv = parsePositiveInt(envValue);
  if (fromEnv !== undefined) {
    return fromEnv;
  }
  const parallelism = options.parallelism ?? NodeOS.availableParallelism();
  return Math.max(2, Math.min(4, Math.floor(parallelism / 2)));
};

export const runWithConcurrency = async <T, R>(
  items: ReadonlyArray<T>,
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<ReadonlyArray<R>> => {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(items.length, Math.floor(maxConcurrency)));
  const results: Array<R | undefined> = Array.from({ length: items.length });
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      if (shouldStop?.()) return;
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await worker(items[currentIndex]!, currentIndex);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results.filter((result): result is R => result !== undefined);
};

export const bunTestTask = (pkg: string): ParallelTask => ({
  label: `${pkg} test`,
  command: "pnpm",
  args: ["--filter", pkg, "test"],
});

export const runCommand = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env?: NodeJS.ProcessEnv,
): void => {
  console.log(`> ${command} ${args.join(" ")}`);
  const result = NodeChildProcess.spawnSync(command, [...args], {
    cwd,
    ...(env === undefined ? {} : { env }),
    stdio: "inherit",
  });
  if (result.status !== 0) {
    NodeProcess.exit(result.status ?? 1);
  }
};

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
  maxConcurrency?: number,
): Promise<number> => {
  if (tasks.length === 0) {
    console.error("run-parallel: no tasks to run.");
    return 1;
  }
  const concurrency = resolveConcurrency({ override: maxConcurrency });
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
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  let results: ReadonlyArray<TaskResult>;
  try {
    results = await runWithConcurrency(
      tasks,
      concurrency,
      (task) => spawnBuffered(task, cwd, activeChildren),
      () => interrupted,
    );
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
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

const bunTestTasks = BUN_TEST_PACKAGES.map(bunTestTask);

const PRESETS: Readonly<Record<string, ReadonlyArray<ParallelTask>>> = {
  test: [
    { label: "vp test", command: "pnpm", args: ["exec", "vp", "test", "run"] },
    ...bunTestTasks,
  ],
  check: [
    { label: "typecheck", command: "pnpm", args: ["typecheck"] },
    { label: "vp test", command: "pnpm", args: ["exec", "vp", "test", "run"] },
    ...bunTestTasks,
    { label: "knip", command: "pnpm", args: ["knip"] },
    { label: "lint", command: "pnpm", args: ["lint"] },
    { label: "fmt:check", command: "pnpm", args: ["fmt:check"] },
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
