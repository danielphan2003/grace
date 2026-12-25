// @effect-diagnostics nodeBuiltinImport:off -- best-effort POSIX permission hardening for user state directories and files.
import * as NodeFS from "node:fs";

export const chmodBestEffort = (path: string, mode: number): void => {
  try {
    NodeFS.chmodSync(path, mode);
  } catch {
    // Best-effort on platforms without POSIX modes.
  }
};

export const ensurePrivateDir = (path: string): void => {
  NodeFS.mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodBestEffort(path, 0o700);
};
