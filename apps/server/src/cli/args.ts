// @effect-diagnostics nodeBuiltinImport:off -- CLI parses local paths and formats user-facing output without loading the server runtime.
import type { UserRole } from "@grace/contracts";

import { formatRelayPairQuery } from "../../../../packages/client-runtime/src/relayTransport.ts";
import * as NodeConfig from "./NodeConfig.ts";
import type { ServiceStatus } from "./ServiceManager.ts";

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

export const formatServiceStatusOutput = (status: ServiceStatus, dataDir: string): string =>
  [
    `Service:   ${status.serviceName}`,
    `Status:    ${status.detail}`,
    `Unit file: ${status.unitPath}`,
    `Data dir:  ${dataDir}`,
  ].join("\n");
