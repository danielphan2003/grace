// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- CLI resolves local paths, probes live relay status, and formats user-facing output.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { UserRole } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  buildRelayStatusUrl,
  formatRelayPairQuery,
  RELAY_HEADER_CLIENT_AUTH,
} from "../../../packages/client-runtime/src/relayTransport.ts";
import * as AuthService from "./auth/AuthService.ts";
import * as NodeConfig from "./cli/NodeConfig.ts";
import * as ServiceManager from "./cli/ServiceManager.ts";
import * as ServerConfig from "./config/ServerConfig.ts";
import * as LibraryStore from "./library/LibraryStore.ts";
import * as RelayNodeClient from "./relay/RelayNodeClient.ts";

export type ServiceAction = "install" | "uninstall" | "start" | "stop" | "restart" | "status";

export interface ServeFlags {
  readonly musicDir?: string;
  readonly dataDir?: string;
  readonly name?: string;
  readonly host?: string;
  readonly lan?: boolean;
  readonly port?: number;
  readonly relayUrl?: string;
  readonly connect?: boolean;
  readonly webOrigin?: string;
  readonly username?: string;
  readonly role?: UserRole;
  readonly pair?: boolean;
}

export type CliCommand =
  | ({ readonly _tag: "Serve"; readonly hasExplicitOptions: boolean } & ServeFlags)
  | ({ readonly _tag: "Up" } & ServeFlags)
  | {
      readonly _tag: "Service";
      readonly action: ServiceAction;
      readonly dataDir: string | undefined;
    }
  | {
      readonly _tag: "Connect";
      readonly relayUrl: string;
      readonly dataDir: string | undefined;
      readonly webOrigin: string | undefined;
      readonly username: string | undefined;
      readonly role: UserRole | undefined;
    }
  | {
      readonly _tag: "ConnectStatus";
      readonly dataDir: string | undefined;
    }
  | {
      readonly _tag: "ConnectUnlink";
      readonly dataDir: string | undefined;
    }
  | {
      readonly _tag: "Status";
      readonly dataDir: string | undefined;
    }
  | {
      readonly _tag: "Relay";
      readonly host: string | undefined;
      readonly port: number | undefined;
    }
  | { readonly _tag: "Help" }
  | { readonly _tag: "Version" }
  | {
      readonly _tag: "Pair";
      readonly dataDir: string | undefined;
      readonly username: string;
      readonly displayName: string;
      readonly role: UserRole;
      readonly origin: string | undefined;
    }
  | {
      readonly _tag: "Approve";
      readonly dataDir: string | undefined;
      readonly code: string;
      readonly username: string;
      readonly displayName: string;
      readonly role: UserRole;
    }
  | {
      readonly _tag: "TokenCreate";
      readonly dataDir: string | undefined;
      readonly username: string;
      readonly displayName: string;
      readonly role: UserRole;
      readonly label: string;
    };

export const CLI_USAGE = [
  "Usage: grace [command] [options]",
  "",
  "Commands:",
  "  serve [options]                        Run Grace in the foreground (default)",
  "  up [options]                           Configure, install, and start the Grace background service",
  "    --music-dir <DIR>                    Music directory (default: ~/Music)",
  "    --data-dir <DIR>                     State, config, and relay key directory (default: ~/.local/share/grace)",
  "    --name <NAME>                        Environment display name (default: hostname)",
  "    --host <HOST>                        Listen host (default: 127.0.0.1)",
  "    --lan                                Bind to 0.0.0.0 for LAN access",
  "    --port <PORT>                        Listen port (default: 3881)",
  "    --connect                            Connect outbound to the default E2EE relay (https://grace.c-137.me)",
  "    --relay <URL>                        Connect outbound to a custom E2EE Grace relay",
  "    --web-origin <URL>                   Web app origin for pairing links (default: https://grace.c-137.me)",
  "    --user <NAME>                        Owner username (default: OS user)",
  "    --role <ROLE>                        Owner role: admin | member (default: admin)",
  "    --pair                               Issue a pairing code and links on startup (serve)",
  "  service <install|uninstall|start|stop|restart|status> [--data-dir DIR]",
  "                                         Manage the Grace user background service",
  "  connect [RELAY_URL] [--data-dir DIR]   Enable outbound E2EE relay and print pairing links",
  "  connect status [--data-dir DIR]        Check E2EE relay setup and live reachability",
  "  connect unlink [--data-dir DIR]        Disable outbound E2EE relay while keeping the stored key",
  "  status [--data-dir DIR]                Show Grace service, library, and relay status",
  "  relay [--host HOST] [--port PORT]      Start Grace with the built-in E2EE relay server enabled",
  "  pair [--data-dir DIR] [--user NAME] [--role ROLE] [--origin URL]",
  "                                         Issue a 5-minute single-use pairing code and links",
  "  approve <CODE> [--data-dir DIR] [--user NAME] [--role ROLE]",
  "                                         Approve a 6-character Quick Connect device code",
  "  token create [--data-dir DIR] [--user NAME] [--role ROLE] [--label LABEL]",
  "                                         Mint a persistent grc_* Bearer token",
  "  help                                   Show this help message",
].join("\n");

const readFlagValue = (
  args: ReadonlyArray<string>,
  index: number,
  flag: string,
): { readonly value: string; readonly nextIndex: number } => {
  const next = args[index + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value: next, nextIndex: index + 1 };
};

const parseRole = (raw: string): UserRole => {
  if (raw === "admin" || raw === "member") return raw;
  throw new Error(`Invalid --role "${raw}" (expected "admin" or "member")`);
};

const parsePort = (raw: string, flag: string): number => {
  const invalid = () => new Error(`Invalid ${flag} "${raw}" (expected integer 1..65535)`);
  if (!/^\d+$/u.test(raw)) throw invalid();
  const port = Number.parseInt(raw, 10);
  if (port < 1 || port > 65535) throw invalid();
  return port;
};

const validateHttpUrl = (raw: string, flag: string): string => {
  const clean = NodeConfig.trimTrailingSlashes(raw.trim());
  if (!/^https?:\/\/[^/?#\s]+/iu.test(clean)) {
    throw new Error(`Invalid ${flag} URL "${raw}"`);
  }
  return clean;
};

const parseServeLikeFlags = (
  argv: ReadonlyArray<string>,
  startIdx: number,
  commandName: string,
): { readonly flags: ServeFlags; readonly help: boolean; readonly hasAny: boolean } => {
  let musicDir: string | undefined;
  let dataDir: string | undefined;
  let name: string | undefined;
  let host: string | undefined;
  let lan: boolean | undefined;
  let port: number | undefined;
  let relayUrl: string | undefined;
  let connect: boolean | undefined;
  let webOrigin: string | undefined;
  let username: string | undefined;
  let role: UserRole | undefined;
  let pair: boolean | undefined;
  let hasAny = false;

  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      return { flags: {}, help: true, hasAny: false };
    }
    hasAny = true;
    if (arg === "--lan") {
      lan = true;
      continue;
    }
    if (arg === "--pair") {
      pair = true;
      continue;
    }
    if (arg === "--connect") {
      connect = true;
      continue;
    }
    if (arg === "--music-dir") {
      const parsed = readFlagValue(argv, i, arg);
      musicDir = NodeConfig.expandHomeDir(parsed.value);
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--data-dir") {
      const parsed = readFlagValue(argv, i, arg);
      dataDir = NodeConfig.expandHomeDir(parsed.value);
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--name") {
      const parsed = readFlagValue(argv, i, arg);
      name = parsed.value.trim();
      if (!name) throw new Error("--name must not be empty");
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--host") {
      const parsed = readFlagValue(argv, i, arg);
      host = parsed.value.trim();
      if (!host) throw new Error("--host must not be empty");
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--port") {
      const parsed = readFlagValue(argv, i, arg);
      port = parsePort(parsed.value.trim(), "--port");
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--relay") {
      const parsed = readFlagValue(argv, i, arg);
      relayUrl = validateHttpUrl(parsed.value, "--relay");
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--web-origin") {
      const parsed = readFlagValue(argv, i, arg);
      webOrigin = validateHttpUrl(parsed.value, "--web-origin");
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--user" || arg === "-u") {
      const parsed = readFlagValue(argv, i, arg);
      username = parsed.value.trim();
      if (!username) throw new Error("--user must not be empty");
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--role") {
      const parsed = readFlagValue(argv, i, arg);
      role = parseRole(parsed.value.trim());
      i = parsed.nextIndex;
      continue;
    }
    throw new Error(`Unknown option for ${commandName}: ${arg}`);
  }

  return {
    help: false,
    hasAny,
    flags: {
      ...(musicDir !== undefined ? { musicDir } : {}),
      ...(dataDir !== undefined ? { dataDir } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(host !== undefined ? { host } : {}),
      ...(lan !== undefined ? { lan } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(relayUrl !== undefined ? { relayUrl } : {}),
      ...(connect !== undefined ? { connect } : {}),
      ...(webOrigin !== undefined ? { webOrigin } : {}),
      ...(username !== undefined ? { username } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(pair !== undefined ? { pair } : {}),
    },
  };
};

const parseDataDirOnly = (
  argv: ReadonlyArray<string>,
  startIdx: number,
  commandName: string,
): { readonly dataDir: string | undefined; readonly help: boolean } => {
  let dataDir: string | undefined;
  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      return { dataDir: undefined, help: true };
    }
    if (arg === "--data-dir") {
      const parsed = readFlagValue(argv, i, arg);
      dataDir = NodeConfig.expandHomeDir(parsed.value);
      i = parsed.nextIndex;
      continue;
    }
    throw new Error(`Unknown option for ${commandName}: ${arg}`);
  }
  return { dataDir, help: false };
};

export const parseCliArgs = (argv: ReadonlyArray<string>): CliCommand => {
  if (argv.length === 0) {
    return { _tag: "Serve", hasExplicitOptions: false };
  }
  const sub = argv[0]!;
  if (sub === "help" || sub === "--help" || sub === "-h") {
    return { _tag: "Help" };
  }
  if (sub === "--version" || sub === "-v" || sub === "version") {
    return { _tag: "Version" };
  }

  if (sub === "serve") {
    const parsed = parseServeLikeFlags(argv, 1, "serve");
    if (parsed.help) return { _tag: "Help" };
    return {
      _tag: "Serve",
      hasExplicitOptions: parsed.hasAny,
      ...parsed.flags,
    };
  }

  if (sub.startsWith("--")) {
    const parsed = parseServeLikeFlags(argv, 0, "serve");
    if (parsed.help) return { _tag: "Help" };
    return {
      _tag: "Serve",
      hasExplicitOptions: parsed.hasAny,
      ...parsed.flags,
    };
  }

  if (sub === "up") {
    const parsed = parseServeLikeFlags(argv, 1, "up");
    if (parsed.help) return { _tag: "Help" };
    return {
      _tag: "Up",
      ...parsed.flags,
    };
  }

  if (sub === "service") {
    const actionRaw = argv[1];
    if (actionRaw === undefined || actionRaw === "--help" || actionRaw === "-h") {
      return { _tag: "Help" };
    }
    if (
      actionRaw !== "install" &&
      actionRaw !== "uninstall" &&
      actionRaw !== "start" &&
      actionRaw !== "stop" &&
      actionRaw !== "restart" &&
      actionRaw !== "status"
    ) {
      throw new Error(
        `Unknown service subcommand "${actionRaw}". Expected: install | uninstall | start | stop | restart | status`,
      );
    }
    const parsed = parseDataDirOnly(argv, 2, `service ${actionRaw}`);
    if (parsed.help) return { _tag: "Help" };
    return {
      _tag: "Service",
      action: actionRaw,
      dataDir: parsed.dataDir,
    };
  }

  if (sub === "connect") {
    const second = argv[1];
    if (second === "--help" || second === "-h") {
      return { _tag: "Help" };
    }
    if (second === "status") {
      const parsed = parseDataDirOnly(argv, 2, "connect status");
      if (parsed.help) return { _tag: "Help" };
      return { _tag: "ConnectStatus", dataDir: parsed.dataDir };
    }
    if (second === "unlink") {
      const parsed = parseDataDirOnly(argv, 2, "connect unlink");
      if (parsed.help) return { _tag: "Help" };
      return { _tag: "ConnectUnlink", dataDir: parsed.dataDir };
    }

    let relayUrl = NodeConfig.DEFAULT_RELAY_URL;
    let dataDir: string | undefined;
    let webOrigin: string | undefined;
    let username: string | undefined;
    let role: UserRole | undefined;
    let positionalRelaySet = false;

    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i]!;
      if (arg === "--help" || arg === "-h") {
        return { _tag: "Help" };
      }
      if (arg === "--data-dir") {
        const parsed = readFlagValue(argv, i, arg);
        dataDir = NodeConfig.expandHomeDir(parsed.value);
        i = parsed.nextIndex;
        continue;
      }
      if (arg === "--relay") {
        const parsed = readFlagValue(argv, i, arg);
        relayUrl = validateHttpUrl(parsed.value, "--relay");
        positionalRelaySet = true;
        i = parsed.nextIndex;
        continue;
      }
      if (arg === "--web-origin") {
        const parsed = readFlagValue(argv, i, arg);
        webOrigin = validateHttpUrl(parsed.value, "--web-origin");
        i = parsed.nextIndex;
        continue;
      }
      if (arg === "--user" || arg === "-u") {
        const parsed = readFlagValue(argv, i, arg);
        username = parsed.value.trim();
        if (!username) throw new Error("--user must not be empty");
        i = parsed.nextIndex;
        continue;
      }
      if (arg === "--role") {
        const parsed = readFlagValue(argv, i, arg);
        role = parseRole(parsed.value.trim());
        i = parsed.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        throw new Error(`Unknown option for connect: ${arg}`);
      }
      if (!positionalRelaySet) {
        relayUrl = validateHttpUrl(arg, "relay");
        positionalRelaySet = true;
        continue;
      }
      throw new Error(`Unexpected argument for connect: ${arg}`);
    }

    return {
      _tag: "Connect",
      relayUrl,
      dataDir,
      webOrigin,
      username,
      role,
    };
  }

  if (sub === "status") {
    const parsed = parseDataDirOnly(argv, 1, "status");
    if (parsed.help) return { _tag: "Help" };
    return { _tag: "Status", dataDir: parsed.dataDir };
  }

  if (sub === "relay") {
    let host: string | undefined;
    let port: number | undefined;
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i]!;
      if (arg === "--help" || arg === "-h") {
        return { _tag: "Help" };
      }
      if (arg === "--host") {
        const parsed = readFlagValue(argv, i, arg);
        host = parsed.value.trim();
        if (!host) throw new Error("--host must not be empty");
        i = parsed.nextIndex;
        continue;
      }
      if (arg === "--port") {
        const parsed = readFlagValue(argv, i, arg);
        port = parsePort(parsed.value.trim(), "--port");
        i = parsed.nextIndex;
        continue;
      }
      throw new Error(`Unknown option for relay: ${arg}`);
    }
    return {
      _tag: "Relay",
      host,
      port,
    };
  }

  let dataDir: string | undefined;
  let username = NodeConfig.defaultOsUsername();
  let displayName: string | undefined;
  let role: UserRole = "admin";
  let origin: string | undefined;
  let label = "CLI device";
  const positional: Array<string> = [];

  const startIdx = sub === "token" ? 2 : 1;
  if (sub === "token" && argv[1] !== "create") {
    throw new Error(`Unknown token subcommand "${argv[1] ?? ""}". Expected: token create`);
  }

  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      return { _tag: "Help" };
    }
    if (arg === "--data-dir") {
      const parsed = readFlagValue(argv, i, arg);
      dataDir = NodeConfig.expandHomeDir(parsed.value);
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--user" || arg === "-u") {
      const parsed = readFlagValue(argv, i, arg);
      username = parsed.value.trim();
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--name") {
      const parsed = readFlagValue(argv, i, arg);
      displayName = parsed.value.trim();
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--role") {
      const parsed = readFlagValue(argv, i, arg);
      role = parseRole(parsed.value.trim());
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--origin") {
      const parsed = readFlagValue(argv, i, arg);
      origin = validateHttpUrl(parsed.value, "--origin");
      i = parsed.nextIndex;
      continue;
    }
    if (arg === "--label") {
      const parsed = readFlagValue(argv, i, arg);
      label = parsed.value.trim();
      i = parsed.nextIndex;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }

  if (!username) {
    throw new Error("--user must not be empty");
  }
  const resolvedDisplayName = displayName && displayName.length > 0 ? displayName : username;

  if (sub === "pair") {
    return {
      _tag: "Pair",
      dataDir,
      username,
      displayName: resolvedDisplayName,
      role,
      origin,
    };
  }
  if (sub === "approve") {
    const code = positional[0]?.trim();
    if (!code) {
      throw new Error("Missing pairing code. Usage: grace approve <CODE>");
    }
    return {
      _tag: "Approve",
      dataDir,
      code,
      username,
      displayName: resolvedDisplayName,
      role,
    };
  }
  if (sub === "token") {
    return {
      _tag: "TokenCreate",
      dataDir,
      username,
      displayName: resolvedDisplayName,
      role,
      label: label || "CLI device",
    };
  }

  throw new Error(`Unknown command: ${sub}`);
};

export const mergeNodeConfig = (
  existing: NodeConfig.GraceNodeConfig | undefined,
  flags: ServeFlags,
): NodeConfig.GraceNodeConfig => {
  const base = existing ?? NodeConfig.defaultNodeConfig();
  const host = flags.host !== undefined ? flags.host : flags.lan === true ? "0.0.0.0" : base.host;
  const relayUrl =
    flags.relayUrl !== undefined
      ? flags.relayUrl
      : flags.connect === true
        ? (base.relayUrl ?? NodeConfig.DEFAULT_RELAY_URL)
        : base.relayUrl;

  return {
    musicDir: flags.musicDir ?? base.musicDir,
    name: flags.name ?? base.name,
    host,
    port: flags.port ?? base.port,
    webOrigin: flags.webOrigin ?? base.webOrigin,
    username: flags.username ?? base.username,
    role: flags.role ?? base.role,
    environmentKind: base.environmentKind,
    ...(relayUrl !== undefined ? { relayUrl } : {}),
  };
};

export function formatNodeStartupBanner(input: {
  readonly name: string;
  readonly directUrl: string;
  readonly musicDir: string;
  readonly dataDir: string;
  readonly webOrigin: string;
  readonly username: string;
  readonly role: UserRole;
  readonly serviceStatus?: string;
  readonly relay?: {
    readonly relayUrl: string;
    readonly nodeId: string;
    readonly keyFingerprint: string;
    readonly e2eeKey: string;
  };
  readonly pairingCode?: string;
}): string {
  const lines = [
    `Grace (${input.name})`,
    `Direct URL:   ${input.directUrl}`,
    `Music dir:    ${input.musicDir}`,
    `Data dir:     ${input.dataDir}`,
    `Owner user:   ${input.username} (${input.role})`,
  ];
  if (input.serviceStatus !== undefined) {
    lines.push(`Service:      ${input.serviceStatus}`);
  }
  if (input.relay !== undefined) {
    lines.push(
      `Relay:        ${input.relay.relayUrl} (node: ${input.relay.nodeId}, fingerprint: ${input.relay.keyFingerprint})`,
    );
  } else {
    lines.push("Relay:        disabled");
  }
  if (input.pairingCode !== undefined) {
    lines.push(`Pairing code: ${input.pairingCode} (valid 5m, single-use)`);
    const relayQuery =
      input.relay !== undefined
        ? `&${formatRelayPairQuery({
            relayUrl: input.relay.relayUrl,
            nodeId: input.relay.nodeId,
            e2eeKey: input.relay.e2eeKey,
          })}`
        : "";
    lines.push(
      `Web link:     ${input.webOrigin}/#pair=${encodeURIComponent(input.pairingCode)}&server=${encodeURIComponent(input.directUrl)}${relayQuery}`,
    );
    lines.push(
      `Mobile link:  grace://pair?server=${encodeURIComponent(input.directUrl)}&code=${encodeURIComponent(input.pairingCode)}${relayQuery}`,
    );
  }
  return lines.join("\n");
}

export const formatServiceStatusOutput = (
  status: ServiceManager.ServiceStatus,
  dataDir: string,
): string =>
  [
    `Service:   ${status.serviceName}`,
    `Status:    ${status.detail}`,
    `Unit file: ${status.unitPath}`,
    `Data dir:  ${dataDir}`,
  ].join("\n");

export interface RelayProbeResult {
  readonly state: "online" | "offline" | "unreachable";
  readonly detail: string;
}

export type RelayProbeFetch = (input: string, init?: RequestInit) => Promise<Response>;

export const probeRelayNodeStatus = async (
  relayUrl: string,
  identity: RelayNodeClient.RelayNodeIdentity,
  fetchFn: RelayProbeFetch = (input, init) => globalThis.fetch(input, init),
): Promise<RelayProbeResult> => {
  const statusUrl = buildRelayStatusUrl(relayUrl, identity.nodeId);
  try {
    const response = await fetchFn(statusUrl, {
      headers: {
        [RELAY_HEADER_CLIENT_AUTH]: identity.keys.clientAuthProof,
      },
    });
    if (!response.ok) {
      return {
        state: "unreachable",
        detail: `relay returned HTTP ${response.status}`,
      };
    }
    const body = (await response.json()) as { readonly connected?: unknown };
    if (body.connected === true) {
      return { state: "online", detail: "connected" };
    }
    return { state: "offline", detail: "not connected" };
  } catch (error) {
    return {
      state: "unreachable",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
};

export interface ExistingRelayIdentity {
  readonly identity: RelayNodeClient.RelayNodeIdentity | undefined;
  readonly error: string | undefined;
}

export const loadExistingRelayIdentity = (
  dataDir: string,
  nodeName: string,
): ExistingRelayIdentity => {
  const keyPath = NodePath.join(dataDir, "relay-key.json");
  if (!NodeFS.existsSync(keyPath)) return { identity: undefined, error: undefined };
  try {
    return {
      identity: RelayNodeClient.loadOrCreateRelayIdentity(dataDir, nodeName),
      error: undefined,
    };
  } catch (error) {
    return {
      identity: undefined,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

export const runCliCommand = Effect.fn("Cli.runCliCommand")(function* (
  command: Extract<CliCommand, { readonly _tag: "Pair" | "Approve" | "TokenCreate" }>,
) {
  const store = yield* LibraryStore.LibraryStore;
  const auth = yield* AuthService.AuthService;
  const config = yield* ServerConfig.ServerConfig;

  const user = yield* store.upsertUser({
    username: command.username,
    displayName: command.displayName,
    role: command.role,
  });

  switch (command._tag) {
    case "Pair": {
      const issued = yield* auth.issueMobileLoginCode(user, { short: true });
      const dataDir =
        command.dataDir ?? Option.getOrUndefined(config.relayDataDir ?? Option.none())?.trim();
      const savedConfig = dataDir ? NodeConfig.loadNodeConfig(dataDir) : undefined;
      const relayUrl =
        savedConfig?.relayUrl ?? Option.getOrUndefined(config.relayUrl ?? Option.none())?.trim();
      const relayIdentity =
        relayUrl && dataDir
          ? loadExistingRelayIdentity(
              dataDir,
              savedConfig?.name ?? config.environmentName ?? "grace",
            ).identity
          : undefined;

      const resolvedOrigin =
        command.origin ?? Option.getOrUndefined(config.publicOrigin ?? Option.none())?.trim();
      const cleanOrigin =
        resolvedOrigin && resolvedOrigin.length > 0
          ? NodeConfig.trimTrailingSlashes(resolvedOrigin)
          : undefined;
      const webOrigin = savedConfig?.webOrigin ?? cleanOrigin ?? NodeConfig.DEFAULT_WEB_ORIGIN;
      const directHost =
        savedConfig !== undefined
          ? savedConfig.host === "0.0.0.0"
            ? "127.0.0.1"
            : savedConfig.host
          : undefined;
      const serverTarget =
        cleanOrigin ??
        (savedConfig !== undefined && directHost !== undefined
          ? `http://${directHost}:${savedConfig.port}`
          : undefined);

      const lines = [
        `User:         ${user.username} (${user.role})`,
        `Pairing code: ${issued.code} (valid 5m, single-use)`,
      ];
      if (relayUrl !== undefined && relayIdentity !== undefined) {
        const relayQuery = formatRelayPairQuery({
          relayUrl,
          nodeId: relayIdentity.nodeId,
          e2eeKey: relayIdentity.e2eeKey,
        });
        const serverParam =
          serverTarget !== undefined ? `&server=${encodeURIComponent(serverTarget)}` : "";
        lines.push(
          `Relay:        ${relayUrl} (node: ${relayIdentity.nodeId}, fingerprint: ${relayIdentity.keys.keyFingerprint})`,
        );
        lines.push(
          `Web link:     ${webOrigin}/#pair=${encodeURIComponent(issued.code)}${serverParam}&${relayQuery}`,
        );
        lines.push(
          `Mobile link:  grace://pair?${serverTarget !== undefined ? `server=${encodeURIComponent(serverTarget)}&` : ""}code=${encodeURIComponent(issued.code)}&${relayQuery}`,
        );
      } else if (cleanOrigin) {
        lines.push(`Web link:     ${cleanOrigin}/#pair=${encodeURIComponent(issued.code)}`);
        lines.push(
          `Mobile link:  grace://pair?server=${encodeURIComponent(cleanOrigin)}&code=${encodeURIComponent(issued.code)}`,
        );
      }
      return {
        output: lines.join("\n"),
        code: issued.code,
        expiresAtMs: issued.expiresAtMs,
      };
    }
    case "Approve": {
      const approved = yield* auth.approveDevicePairCode(user, command.code);
      return {
        output: `Approved device "${approved.label}" for ${user.username} (${user.role}).`,
        label: approved.label,
      };
    }
    case "TokenCreate": {
      const created = yield* auth.createApiToken(user, command.label);
      return {
        output: [
          `User:  ${user.username} (${user.role})`,
          `Label: ${created.record.label}`,
          `Token: ${created.token}`,
        ].join("\n"),
        token: created.token,
        record: created.record,
      };
    }
  }
});
