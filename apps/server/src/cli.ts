import type { UserRole } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as AuthService from "./auth/AuthService.ts";
import * as ServerConfig from "./config/ServerConfig.ts";
import * as LibraryStore from "./library/LibraryStore.ts";

export type CliCommand =
  | { readonly _tag: "Serve" }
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

const trimTrailingSlashes = (url: string): string => {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
};

export const parseCliArgs = (argv: ReadonlyArray<string>): CliCommand => {
  if (argv.length === 0 || argv[0] === "serve") {
    return { _tag: "Serve" };
  }
  const sub = argv[0]!;
  if (sub === "help" || sub === "--help" || sub === "-h") {
    return { _tag: "Help" };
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

export const runCliCommand = Effect.fn("Cli.runCliCommand")(function* (
  command: Exclude<CliCommand, { readonly _tag: "Serve" } | { readonly _tag: "Help" }>,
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
