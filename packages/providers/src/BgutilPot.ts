// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Bounded local bgutil-pot CLI execution in the acquisition daemon.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { TokenSession } from "./PoTokenMinter.ts";

const SAFE_BINDING = /^[A-Za-z0-9._-]{1,128}$/u;
const MAX_POT_OUTPUT_BYTES = 64 * 1024;
const POT_TIMEOUT_MS = 12_000;

export interface BgutilPotResult {
  readonly poToken: string;
  readonly ttlSeconds: number;
}

export function runBgutilPot(executable: string, contentBinding: string): Promise<BgutilPotResult> {
  if (!SAFE_BINDING.test(contentBinding)) {
    return Promise.reject(new Error("Invalid PO token binding"));
  }
  return new Promise((resolve, reject) => {
    const tmpBase = process.env.TMPDIR?.trim() || NodeOS.tmpdir();
    const cacheHome =
      process.env.XDG_CACHE_HOME?.trim() || NodePath.join(tmpBase, "grace-bgutil-pot-cache");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      HOME: cacheHome,
      XDG_CACHE_HOME: cacheHome,
      ...(process.env.SSL_CERT_FILE ? { SSL_CERT_FILE: process.env.SSL_CERT_FILE } : {}),
      ...(process.env.NIX_LD ? { NIX_LD: process.env.NIX_LD } : {}),
      ...(process.env.NIX_LD_LIBRARY_PATH
        ? { NIX_LD_LIBRARY_PATH: process.env.NIX_LD_LIBRARY_PATH }
        : {}),
      ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}),
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    };
    NodeChildProcess.execFile(
      executable,
      ["--content-binding", contentBinding],
      {
        timeout: POT_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: MAX_POT_OUTPUT_BYTES,
        env,
      },
      (error, stdout) => {
        if (error) {
          reject(new Error("bgutil-pot failed"));
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as {
            poToken?: unknown;
            expiresAt?: unknown;
          };
          const poToken = typeof parsed.poToken === "string" ? parsed.poToken.trim() : "";
          if (!poToken) {
            reject(new Error("bgutil-pot returned no token"));
            return;
          }
          let ttlSeconds = 6 * 3600;
          if (typeof parsed.expiresAt === "string") {
            const ms = Date.parse(parsed.expiresAt) - Date.now();
            if (Number.isFinite(ms) && ms > 0) {
              ttlSeconds = Math.max(60, Math.floor(ms / 1000));
            }
          }
          resolve({ poToken, ttlSeconds });
        } catch {
          reject(new Error("bgutil-pot returned invalid json"));
        }
      },
    );
  });
}

export async function createBgutilPotSession(executable: string): Promise<TokenSession> {
  const probe = await runBgutilPot(executable, "www.youtube.com");
  return {
    ttlSeconds: probe.ttlSeconds,
    mintCallback: async (videoId) => (await runBgutilPot(executable, videoId)).poToken,
    dispose: () => {},
  };
}
