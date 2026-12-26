// @effect-diagnostics globalFetch:off -- CLI formats relay pairing links for admin commands.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { formatRelayPairQuery } from "../../../packages/client-runtime/src/relayTransport.ts";
import * as AuthService from "./auth/AuthService.ts";
import type { CliCommand } from "./cli/args.ts";
import * as NodeConfig from "./cli/NodeConfig.ts";
import { loadExistingRelayIdentity } from "./cli/RelayStatus.ts";
import * as ServerConfig from "./config/ServerConfig.ts";
import * as LibraryStore from "./library/LibraryStore.ts";

export type { CliCommand, ServeFlags, ServiceAction } from "./cli/args.ts";
export { formatNodeStartupBanner, mergeNodeConfig, parseCliArgs } from "./cli/args.ts";
export {
  probeRelayNodeStatus,
  type ExistingRelayIdentity,
  type RelayProbeFetch,
  type RelayProbeResult,
} from "./cli/RelayStatus.ts";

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
