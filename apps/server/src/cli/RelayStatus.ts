// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- CLI probes live relay status and reads the local relay key file.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  buildRelayStatusUrl,
  RELAY_HEADER_CLIENT_AUTH,
} from "../../../../packages/client-runtime/src/relayTransport.ts";
import * as RelayNodeClient from "../relay/RelayNodeClient.ts";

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
