// @effect-diagnostics globalFetch:off -- bridges platform fetch with E2EE relay requests for native artwork loading.
import {
  createRelayGraceFetch,
  normalizeRelayConfig,
  parseRelayVirtualUrl,
  type GraceFetchFn,
  type GraceHttpResponse,
  type RelayConfig,
} from "@grace/client-runtime";
import { platformFetch } from "./globals.ts";

const relayFetchByNodeId = new Map<
  string,
  { readonly key: string; readonly fetch: GraceFetchFn }
>();

const rawPlatformGraceFetch: GraceFetchFn = async (input, init): Promise<GraceHttpResponse> => {
  const response = await platformFetch(input, {
    ...(init?.method ? { method: init.method } : {}),
    ...(init?.headers ? { headers: init.headers } : {}),
    ...(init?.body !== undefined ? { body: init.body } : {}),
  });
  return {
    ok: response.ok,
    status: response.status,
    json: () => response.json(),
    text: () => response.text(),
    arrayBuffer: () => response.arrayBuffer(),
  };
};

export function setNativeRelayFetchConfigs(configs: ReadonlyArray<RelayConfig>): void {
  const activeNodeIds = new Set<string>();
  for (const rawConfig of configs) {
    const config = normalizeRelayConfig(rawConfig);
    if (!config) continue;
    activeNodeIds.add(config.nodeId);
    const cacheKey = `${config.relayUrl}\0${config.e2eeKey}`;
    const existing = relayFetchByNodeId.get(config.nodeId);
    if (existing && existing.key === cacheKey) continue;
    relayFetchByNodeId.set(config.nodeId, {
      key: cacheKey,
      fetch: createRelayGraceFetch(config, rawPlatformGraceFetch),
    });
  }
  for (const nodeId of relayFetchByNodeId.keys()) {
    if (!activeNodeIds.has(nodeId)) {
      relayFetchByNodeId.delete(nodeId);
    }
  }
}

const IMAGE_ACCEPT_HEADER = "image/webp, image/jpeg";

export async function fetchRemoteArrayBuffer(
  url: string,
  authHeader: string | null,
): Promise<ArrayBuffer> {
  const headers: Record<string, string> = { Accept: IMAGE_ACCEPT_HEADER };
  if (authHeader) {
    headers.Authorization = authHeader;
  }
  const virtual = parseRelayVirtualUrl(url);
  if (virtual !== null) {
    const entry = relayFetchByNodeId.get(virtual.nodeId);
    if (!entry) {
      throw new Error("Relay configuration unavailable");
    }
    const response = await entry.fetch(url, { headers });
    if (!response.ok) throw new Error(`Image request failed (${response.status})`);
    if (typeof response.arrayBuffer !== "function") {
      throw new Error("Relay image response missing arrayBuffer()");
    }
    return response.arrayBuffer();
  }
  const response = await platformFetch(url, { headers });
  if (!response.ok) throw new Error(`Image request failed (${response.status})`);
  return response.arrayBuffer();
}
