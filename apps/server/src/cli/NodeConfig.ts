// @effect-diagnostics nodeBuiltinImport:off -- persists CLI node configuration under the user's data directory with 0700/0600 permissions.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { UserRole } from "@grace/contracts";

export const DEFAULT_RELAY_URL = "https://grace.c-137.me";
export const DEFAULT_WEB_ORIGIN = "https://grace.c-137.me";
const DEFAULT_NODE_PORT = 3881;
const NODE_CONFIG_FILENAME = "config.json";

export interface GraceNodeConfig {
  readonly musicDir: string;
  readonly name: string;
  readonly host: string;
  readonly port: number;
  readonly webOrigin: string;
  readonly username: string;
  readonly role: UserRole;
  readonly environmentKind: "remote" | "desktop";
  readonly relayUrl?: string;
}

export const defaultOsUsername = (): string => {
  try {
    const name = NodeOS.userInfo().username.trim();
    return name.length > 0 ? name : "danie";
  } catch {
    return "danie";
  }
};

const defaultNodeName = (): string => {
  const host = NodeOS.hostname().trim();
  return host.length > 0 ? host : "grace-node";
};

export const expandHomeDir = (rawPath: string, homeDir = NodeOS.homedir()): string => {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) {
    return NodePath.join(homeDir, trimmed.slice(2));
  }
  return NodePath.resolve(trimmed);
};

export const defaultGraceDataDir = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir = NodeOS.homedir(),
): string => {
  const explicit = env.GRACE_DATA_DIR?.trim();
  if (explicit && explicit.length > 0) {
    return expandHomeDir(explicit, homeDir);
  }
  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  if (xdgDataHome && xdgDataHome.length > 0) {
    return NodePath.join(expandHomeDir(xdgDataHome, homeDir), "grace");
  }
  return NodePath.join(homeDir, ".local", "share", "grace");
};

export const nodeConfigPath = (dataDir: string): string =>
  NodePath.join(dataDir, NODE_CONFIG_FILENAME);

export const defaultNodeConfig = (
  overrides: Partial<GraceNodeConfig> = {},
  homeDir = NodeOS.homedir(),
): GraceNodeConfig => {
  const base: GraceNodeConfig = {
    musicDir: NodePath.join(homeDir, "Music"),
    name: defaultNodeName(),
    host: "127.0.0.1",
    port: DEFAULT_NODE_PORT,
    webOrigin: DEFAULT_WEB_ORIGIN,
    username: defaultOsUsername(),
    role: "admin",
    environmentKind: "desktop",
  };
  return {
    ...base,
    ...overrides,
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const trimTrailingSlashes = (url: string): string => {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return url.slice(0, end);
};

export const loadNodeConfig = (dataDir: string): GraceNodeConfig | undefined => {
  const filePath = nodeConfigPath(dataDir);
  if (!NodeFS.existsSync(filePath)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const fallback = defaultNodeConfig();
  const musicDir =
    typeof parsed.musicDir === "string" && parsed.musicDir.trim().length > 0
      ? parsed.musicDir.trim()
      : fallback.musicDir;
  const name =
    typeof parsed.name === "string" && parsed.name.trim().length > 0
      ? parsed.name.trim()
      : fallback.name;
  const host =
    typeof parsed.host === "string" && parsed.host.trim().length > 0
      ? parsed.host.trim()
      : fallback.host;
  const port =
    typeof parsed.port === "number" &&
    Number.isInteger(parsed.port) &&
    parsed.port >= 1 &&
    parsed.port <= 65535
      ? parsed.port
      : fallback.port;
  const webOrigin =
    typeof parsed.webOrigin === "string" && parsed.webOrigin.trim().length > 0
      ? trimTrailingSlashes(parsed.webOrigin.trim())
      : fallback.webOrigin;
  const username =
    typeof parsed.username === "string" && parsed.username.trim().length > 0
      ? parsed.username.trim()
      : fallback.username;
  const role: UserRole = parsed.role === "member" ? "member" : "admin";
  const environmentKind: "remote" | "desktop" =
    parsed.environmentKind === "remote" ? "remote" : "desktop";
  const relayUrl =
    typeof parsed.relayUrl === "string" && parsed.relayUrl.trim().length > 0
      ? trimTrailingSlashes(parsed.relayUrl.trim())
      : undefined;

  return {
    musicDir,
    name,
    host,
    port,
    webOrigin,
    username,
    role,
    environmentKind,
    ...(relayUrl !== undefined ? { relayUrl } : {}),
  };
};

export const saveNodeConfig = (dataDir: string, config: GraceNodeConfig): string => {
  NodeFS.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    NodeFS.chmodSync(dataDir, 0o700);
  } catch {
    // Best-effort on platforms without POSIX modes.
  }
  const filePath = nodeConfigPath(dataDir);
  const payload = {
    musicDir: config.musicDir,
    name: config.name,
    host: config.host,
    port: config.port,
    webOrigin: trimTrailingSlashes(config.webOrigin),
    username: config.username,
    role: config.role,
    environmentKind: config.environmentKind,
    ...(config.relayUrl !== undefined && config.relayUrl.trim().length > 0
      ? { relayUrl: trimTrailingSlashes(config.relayUrl.trim()) }
      : {}),
  };
  NodeFS.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    NodeFS.chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on platforms without POSIX modes.
  }
  return filePath;
};
