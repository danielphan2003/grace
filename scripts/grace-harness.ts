// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off -- shared browser-script helpers.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

export const findChromiumExecutable = (): string | undefined => {
  const fromEnv = NodeProcess.env.GRACE_CHROMIUM_PATH;
  if (fromEnv !== undefined && NodeFS.existsSync(fromEnv)) return fromEnv;
  const cacheDir = NodePath.join(NodeOS.homedir(), ".cache/ms-playwright");
  if (NodeFS.existsSync(cacheDir)) {
    const entries = NodeFS.readdirSync(cacheDir)
      .filter((name) => name.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const entry of entries) {
      for (const rel of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
        const candidate = NodePath.join(cacheDir, entry, rel);
        if (NodeFS.existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
};

export const getFreePort = (): Promise<number> =>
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

export interface GraceServer {
  readonly child: NodeChildProcess.ChildProcess;
  readonly origin: string;
  readonly waitForServer: () => Promise<void>;
}

export const startGraceServer = (options: {
  readonly serverBin: string;
  readonly port: number;
  readonly dbPath: string;
  readonly musicDir: string;
  readonly webDistDir: string;
}): GraceServer => {
  const origin = `http://127.0.0.1:${options.port}`;
  const child = NodeChildProcess.spawn(options.serverBin, [], {
    env: {
      ...NodeProcess.env,
      GRACE_HOST: "127.0.0.1",
      GRACE_PORT: String(options.port),
      GRACE_DB_PATH: options.dbPath,
      GRACE_MUSIC_DIR: options.musicDir,
      GRACE_WEB_DIST_DIR: options.webDistDir,
      GRACE_DEV_USER: "danie",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLogs = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    serverLogs += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    serverLogs += chunk.toString("utf8");
  });
  const waitForServer = async () => {
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      try {
        const res = await fetch(`${origin}/api/health`);
        if (res.ok) return;
      } catch {
        // Server still starting.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`grace did not become healthy.\n${serverLogs}`);
  };
  return { child, origin, waitForServer };
};
