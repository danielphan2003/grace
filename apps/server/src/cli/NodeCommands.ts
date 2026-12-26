// @effect-diagnostics nodeBuiltinImport:off -- Node lifecycle commands load configuration, relay identity, and local account layers on demand.
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Effect from "effect/Effect";

import * as RelayNodeClient from "../relay/RelayNodeClient.ts";
import { mergeNodeConfig, type CliCommand } from "./args.ts";
import { hostPlatform } from "./hostPlatform.ts";
import * as NodeConfig from "./NodeConfig.ts";
import { issueCodeForNode, makeCliLayer } from "./NodeRuntime.ts";
import { loadExistingRelayIdentity, probeRelayNodeStatus } from "./RelayStatus.ts";
import * as ServiceManager from "./ServiceManager.ts";

export const runUp = (cliCommand: Extract<CliCommand, { readonly _tag: "Up" }>): void => {
  const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
  const existing = NodeConfig.loadNodeConfig(dataDir);
  const merged = mergeNodeConfig(existing, cliCommand);
  NodeConfig.saveNodeConfig(dataDir, merged);
  const relayIdentity =
    merged.relayUrl !== undefined
      ? RelayNodeClient.loadOrCreateRelayIdentity(dataDir, merged.name)
      : undefined;
  const status = ServiceManager.installService({ dataDir, platform: hostPlatform });
  issueCodeForNode(dataDir, merged, `${status.detail} (${status.unitPath})`, relayIdentity).pipe(
    Effect.tap((output) => Effect.sync(() => process.stdout.write(`${output}\n`))),
    Effect.provide(makeCliLayer(dataDir)),
    BunRuntime.runMain,
  );
};

export const runConnect = (cliCommand: Extract<CliCommand, { readonly _tag: "Connect" }>): void => {
  const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
  const existing = NodeConfig.loadNodeConfig(dataDir);
  const next = mergeNodeConfig(existing, {
    relayUrl: cliCommand.relayUrl,
    ...(cliCommand.webOrigin !== undefined ? { webOrigin: cliCommand.webOrigin } : {}),
    ...(cliCommand.username !== undefined ? { username: cliCommand.username } : {}),
    ...(cliCommand.role !== undefined ? { role: cliCommand.role } : {}),
  });
  NodeConfig.saveNodeConfig(dataDir, next);
  const relayIdentity = RelayNodeClient.loadOrCreateRelayIdentity(dataDir, next.name);
  let serviceDetail = "not installed (run `grace service install` or `grace serve`)";
  const currentService = ServiceManager.getServiceStatus({ dataDir, platform: hostPlatform });
  if (currentService.installed) {
    const restarted = ServiceManager.restartService({ dataDir, platform: hostPlatform });
    serviceDetail = `${restarted.detail} (restarted)`;
  }
  issueCodeForNode(dataDir, next, serviceDetail, relayIdentity).pipe(
    Effect.tap((output) => Effect.sync(() => process.stdout.write(`${output}\n`))),
    Effect.provide(makeCliLayer(dataDir)),
    BunRuntime.runMain,
  );
};

export const runConnectStatus = (
  cliCommand: Extract<CliCommand, { readonly _tag: "ConnectStatus" }>,
): void => {
  const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
  const saved = NodeConfig.loadNodeConfig(dataDir);
  const existing = loadExistingRelayIdentity(dataDir, saved?.name ?? "grace");
  const identity = existing.identity;
  Effect.gen(function* () {
    if (!saved?.relayUrl) {
      const lines = [
        "Relay:        disabled",
        `Data dir:     ${dataDir}`,
        ...(identity !== undefined
          ? [`Stored key:   node ${identity.nodeId} (fingerprint: ${identity.keys.keyFingerprint})`]
          : []),
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }
    if (identity === undefined) {
      const detail =
        existing.error !== undefined ? `key unreadable: ${existing.error}` : "key missing";
      process.stdout.write(
        `Relay:        ${saved.relayUrl}\nNode ID:      ${detail}\nData dir:     ${dataDir}\n`,
      );
      return;
    }
    const probe = yield* Effect.promise(() => probeRelayNodeStatus(saved.relayUrl!, identity));
    const lines = [
      `Relay:        ${saved.relayUrl}`,
      `Node ID:      ${identity.nodeId}`,
      `Fingerprint:  ${identity.keys.keyFingerprint}`,
      `Reachability: ${probe.state} (${probe.detail})`,
      `Data dir:     ${dataDir}`,
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
  }).pipe(BunRuntime.runMain);
};

export const runConnectUnlink = (
  cliCommand: Extract<CliCommand, { readonly _tag: "ConnectUnlink" }>,
): void => {
  const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
  const existing = NodeConfig.loadNodeConfig(dataDir);
  if (existing !== undefined && existing.relayUrl !== undefined) {
    const { relayUrl: _removed, ...rest } = existing;
    NodeConfig.saveNodeConfig(dataDir, rest);
  }
  const currentService = ServiceManager.getServiceStatus({ dataDir, platform: hostPlatform });
  let serviceNote = "service not installed";
  if (currentService.installed) {
    const restarted = ServiceManager.restartService({ dataDir, platform: hostPlatform });
    serviceNote = `restarted ${restarted.serviceName} (${restarted.detail})`;
  }
  process.stdout.write(
    `Disabled outbound E2EE relay for ${dataDir} (stored relay key preserved; ${serviceNote}).\n`,
  );
};

export const runStatus = (cliCommand: Extract<CliCommand, { readonly _tag: "Status" }>): void => {
  const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
  const saved = NodeConfig.loadNodeConfig(dataDir);
  const service = ServiceManager.getServiceStatus({ dataDir, platform: hostPlatform });
  Effect.gen(function* () {
    const lines = [
      `Config:       ${saved ? NodeConfig.nodeConfigPath(dataDir) : "not configured (run `grace up` or `grace service install`)"}`,
      `Data dir:     ${dataDir}`,
      ...(saved
        ? [
            `Name:         ${saved.name}`,
            `Music dir:    ${saved.musicDir}`,
            `Listen:       http://${saved.host === "0.0.0.0" ? "127.0.0.1" : saved.host}:${saved.port}`,
          ]
        : []),
      `Service:      ${service.detail} (${service.unitPath})`,
    ];
    if (saved?.relayUrl) {
      const existing = loadExistingRelayIdentity(dataDir, saved.name);
      const identity = existing.identity;
      if (identity === undefined) {
        const detail =
          existing.error !== undefined ? `key unreadable: ${existing.error}` : "key missing";
        lines.push(`Relay:        ${saved.relayUrl} (${detail})`);
      } else {
        const probe = yield* Effect.promise(() => probeRelayNodeStatus(saved.relayUrl!, identity));
        lines.push(
          `Relay:        ${saved.relayUrl} (${probe.state}, node: ${identity.nodeId}, fingerprint: ${identity.keys.keyFingerprint})`,
        );
      }
    } else {
      lines.push("Relay:        disabled");
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  }).pipe(BunRuntime.runMain);
};
