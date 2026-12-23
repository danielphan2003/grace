// @effect-diagnostics nodeBuiltinImport:off -- resolves home directory, hostname, and OS user defaults for grace-server node CLI.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { UserRole } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { formatRelayPairQuery } from "../../../packages/client-runtime/src/relayTransport.ts";
import * as AuthService from "./auth/AuthService.ts";
import * as ServerConfig from "./config/ServerConfig.ts";
import * as LibraryStore from "./library/LibraryStore.ts";

export type CliCommand =
  | { readonly _tag: "Serve" }
  | {
      readonly _tag: "Node";
      readonly musicDir: string;
      readonly dataDir: string;
      readonly name: string;
      readonly host: string;
      readonly port: number;
      readonly relayUrl: string | undefined;
      readonly webOrigin: string;
      readonly username: string;
      readonly role: UserRole;
      readonly pair: boolean;
    }
  | {
      readonly _tag: "Relay";
      readonly host: string | undefined;
      readonly port: number | undefined;
    }
  | { readonly _tag: "Help" }
  | {
      readonly _tag: "Pair";
      readonly username: string;
      readonly displayName: string;
      readonly role: UserRole;
      readonly origin: string | undefined;
    }
  | {
      readonly _tag: "Approve";
      readonly code: string;
      readonly username: string;
      readonly displayName: string;
      readonly role: UserRole;
    }
  | {
      readonly _tag: "TokenCreate";
      readonly username: string;
      readonly displayName: string;
      readonly role: UserRole;
      readonly label: string;
    };

export const CLI_USAGE = [
  "Usage: grace-server [command] [options]",
  "",
  "Commands:",
  "  serve                                  Start the Grace HTTP server (default)",
  "  node [options]                         Start a personal desktop companion node",
  "    --music-dir <DIR>                    Music directory (default: ~/Music)",
  "    --data-dir <DIR>                     State and relay key directory (default: ~/.local/share/grace-node)",
  "    --name <NAME>                        Node display name (default: hostname)",
  "    --host <HOST>                        Listen host (default: 127.0.0.1)",
  "    --lan                                Bind to 0.0.0.0 for LAN access",
  "    --port <PORT>                        Listen port (default: 3881)",
  "    --relay <URL>                        Connect outbound to an E2EE Grace relay",
  "    --web-origin <URL>                   Web app origin for pairing links (default: https://grace.c-137.me)",
  "    --user <NAME>                        Owner username (default: OS user)",
  "    --role <ROLE>                        Owner role: admin | member (default: admin)",
  "    --pair                               Issue a pairing code and links on startup",
  "  relay [--host HOST] [--port PORT]      Start the Grace server with E2EE relay enabled",
  "  pair [--user NAME] [--role ROLE] [--origin URL]",
  "                                         Issue a 5-minute single-use pairing code and links",
  "  approve <CODE> [--user NAME] [--role ROLE]",
  "                                         Approve a 6-character Quick Connect device code",
  "  token create [--user NAME] [--role ROLE] [--label LABEL]",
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
  if (!/^\d+$/u.test(raw)) {
    throw new Error(`Invalid ${flag} "${raw}" (expected integer 1..65535)`);
  }
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${flag} "${raw}" (expected integer 1..65535)`);
  }
  return port;
};

const trimTrailingSlashes = (url: string): string => {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
};

const expandHomeDir = (rawPath: string): string => {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return NodeOS.homedir();
  if (trimmed.startsWith("~/")) {
    return NodePath.join(NodeOS.homedir(), trimmed.slice(2));
  }
  return NodePath.resolve(trimmed);
};

const defaultOsUsername = (): string => {
  try {
    const name = NodeOS.userInfo().username.trim();
    return name.length > 0 ? name : "danie";
  } catch {
    return "danie";
  }
};

export const parseCliArgs = (argv: ReadonlyArray<string>): CliCommand => {
  if (argv.length === 0 || argv[0] === "serve") {
    return { _tag: "Serve" };
  }
  const sub = argv[0]!;
  if (sub === "help" || sub === "--help" || sub === "-h") {
    return { _tag: "Help" };
  }

  if (sub === "node") {
    const home = NodeOS.homedir();
    let musicDir = NodePath.join(home, "Music");
    let dataDir = NodePath.join(home, ".local", "share", "grace-node");
    let name = NodeOS.hostname().trim() || "grace-node";
    let explicitHost: string | undefined;
    let lan = false;
    let port = 3881;
    let relayUrl: string | undefined;
    let webOrigin = "https://grace.c-137.me";
    let username = defaultOsUsername();
    let role: UserRole = "admin";
    let pair = false;

    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i]!;
      if (arg === "--help" || arg === "-h") {
        return { _tag: "Help" };
      }
      if (arg === "--lan") {
        lan = true;
        continue;
      }
      if (arg === "--pair") {
        pair = true;
        continue;
      }
      if (arg === "--music-dir") {
        const parsed = readFlagValue(argv, i, arg);
        musicDir = expandHomeDir(parsed.value);
        i = parsed.nextIndex;
        continue;
      }
      if (arg === "--data-dir") {
        const parsed = readFlagValue(argv, i, arg);
        dataDir = expandHomeDir(parsed.value);
        i = parsed.nextIndex;
        continue;
      }
      if (arg === "--name") {
        const parsed = readFlagValue(argv, i, arg);
        name = parsed.value.trim();
        i = parsed.nextIndex;
        continue;
      }
      if (arg === "--host") {
        const parsed = readFlagValue(argv, i, arg);
        explicitHost = parsed.value.trim();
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
        const clean = trimTrailingSlashes(parsed.value.trim());
        if (!/^https?:\/\/[^/?#\s]+/iu.test(clean)) {
          throw new Error(`Invalid --relay URL "${parsed.value}"`);
        }
        relayUrl = clean;
        i = parsed.nextIndex;
        continue;
      }
      if (arg === "--web-origin") {
        const parsed = readFlagValue(argv, i, arg);
        const clean = trimTrailingSlashes(parsed.value.trim());
        if (!/^https?:\/\/[^/?#\s]+/iu.test(clean)) {
          throw new Error(`Invalid --web-origin URL "${parsed.value}"`);
        }
        webOrigin = clean;
        i = parsed.nextIndex;
        continue;
      }
      if (arg === "--user" || arg === "-u") {
        const parsed = readFlagValue(argv, i, arg);
        username = parsed.value.trim();
        i = parsed.nextIndex;
        continue;
      }
      if (arg === "--role") {
        const parsed = readFlagValue(argv, i, arg);
        role = parseRole(parsed.value.trim());
        i = parsed.nextIndex;
        continue;
      }
      throw new Error(`Unknown option for node: ${arg}`);
    }

    if (!name) throw new Error("--name must not be empty");
    if (!username) throw new Error("--user must not be empty");
    const host =
      explicitHost && explicitHost.length > 0 ? explicitHost : lan ? "0.0.0.0" : "127.0.0.1";

    return {
      _tag: "Node",
      musicDir,
      dataDir,
      name,
      host,
      port,
      relayUrl,
      webOrigin,
      username,
      role,
      pair,
    };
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

  let username = "danie";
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
      origin = trimTrailingSlashes(parsed.value.trim());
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
      username,
      displayName: resolvedDisplayName,
      role,
      origin,
    };
  }
  if (sub === "approve") {
    const code = positional[0]?.trim();
    if (!code) {
      throw new Error("Missing pairing code. Usage: grace-server approve <CODE>");
    }
    return {
      _tag: "Approve",
      code,
      username,
      displayName: resolvedDisplayName,
      role,
    };
  }
  if (sub === "token") {
    return {
      _tag: "TokenCreate",
      username,
      displayName: resolvedDisplayName,
      role,
      label: label || "CLI device",
    };
  }

  throw new Error(`Unknown command: ${sub}`);
};

export function formatNodeStartupBanner(input: {
  readonly name: string;
  readonly directUrl: string;
  readonly musicDir: string;
  readonly dataDir: string;
  readonly webOrigin: string;
  readonly username: string;
  readonly role: UserRole;
  readonly relay?: {
    readonly relayUrl: string;
    readonly nodeId: string;
    readonly keyFingerprint: string;
    readonly e2eeKey: string;
  };
  readonly pairingCode?: string;
}): string {
  const lines = [
    `Grace Node (${input.name})`,
    `Direct URL:   ${input.directUrl}`,
    `Music dir:    ${input.musicDir}`,
    `Data dir:     ${input.dataDir}`,
    `Owner user:   ${input.username} (${input.role})`,
  ];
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

export const runCliCommand = Effect.fn("Cli.runCliCommand")(function* (
  command: Exclude<
    CliCommand,
    | { readonly _tag: "Serve" }
    | { readonly _tag: "Node" }
    | { readonly _tag: "Relay" }
    | { readonly _tag: "Help" }
  >,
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
      const resolvedOrigin =
        command.origin ?? Option.getOrUndefined(config.publicOrigin ?? Option.none())?.trim();
      const cleanOrigin =
        resolvedOrigin && resolvedOrigin.length > 0
          ? trimTrailingSlashes(resolvedOrigin)
          : undefined;
      const lines = [
        `User:         ${user.username} (${user.role})`,
        `Pairing code: ${issued.code} (valid 5m, single-use)`,
      ];
      if (cleanOrigin) {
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
