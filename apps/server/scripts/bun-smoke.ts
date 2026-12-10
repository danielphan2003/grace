// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off globalTimers:off -- standalone Bun AOT smoke script outside Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

const binaryPath = NodePath.resolve(import.meta.dirname, "../dist/grace-server");
if (!NodeFS.existsSync(binaryPath)) {
  console.error(`Missing compiled binary at ${binaryPath}. Run pnpm build:server first.`);
  NodeProcess.exit(1);
}

const getFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate port")));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });

const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-aot-smoke-"));
const dbPath = NodePath.join(tempDir, "grace.sqlite");
const port = await getFreePort();

const child = Bun.spawn([binaryPath], {
  env: {
    ...NodeProcess.env,
    GRACE_HOST: "127.0.0.1",
    GRACE_PORT: String(port),
    GRACE_DB_PATH: dbPath,
    GRACE_DEV_USER: "smoke",
  },
  stdout: "pipe",
  stderr: "pipe",
});

try {
  let healthJson: Record<string, unknown> | undefined;
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) {
        healthJson = (await res.json()) as Record<string, unknown>;
        break;
      }
    } catch {
      // Server is still starting up.
    }
    await Bun.sleep(50);
  }

  if (healthJson === undefined) {
    throw new Error("Compiled grace-server did not answer /api/health within 10s");
  }
  if (healthJson.runtime !== "bun") {
    throw new Error(`Expected runtime "bun", got ${String(healthJson.runtime)}`);
  }
  if (healthJson.sqliteWal !== true) {
    throw new Error(`Expected sqliteWal=true, got ${String(healthJson.sqliteWal)}`);
  }
  if (healthJson.fts5Enabled !== true) {
    throw new Error(`Expected fts5Enabled=true, got ${String(healthJson.fts5Enabled)}`);
  }
  if (healthJson.incrementalVacuumEnabled !== true) {
    throw new Error(
      `Expected incrementalVacuumEnabled=true, got ${String(healthJson.incrementalVacuumEnabled)}`,
    );
  }

  const statsRes = await fetch(`http://127.0.0.1:${port}/api/stats`);
  if (!statsRes.ok) {
    throw new Error(`Expected 200 from /api/stats, got ${statsRes.status}`);
  }
  const statsJson = (await statsRes.json()) as Record<string, unknown>;
  console.log("Bun AOT smoke test passed:", { health: healthJson, stats: statsJson });
} finally {
  child.kill();
  await child.exited;
  NodeFS.rmSync(tempDir, { recursive: true, force: true });
}
