import {
  buildRelayVirtualServerUrl,
  parseRelayPairingParams,
  type RelayConfig,
} from "@grace/client-runtime";

export interface ParsedGracePairingUri {
  readonly serverUrl: string;
  readonly code: string;
  readonly state?: string;
  readonly relay?: RelayConfig;
}

function parseQueryParams(queryString: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const trimmed = queryString.replace(/^[?#]/u, "").trim();
  if (!trimmed) return map;
  for (const part of trimmed.split("&")) {
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : "";
    try {
      const key = decodeURIComponent(rawKey.replace(/\+/gu, " ")).trim();
      const val = decodeURIComponent(rawVal.replace(/\+/gu, " "));
      if (key) map.set(key, val);
    } catch {
      // Ignore malformed percent-encoding.
    }
  }
  return map;
}

function resolveRelayFromParams(params: ReadonlyMap<string, string>): {
  readonly ok: boolean;
  readonly relay?: RelayConfig;
} {
  const hasAnyRelayParam = params.has("relay") || params.has("node") || params.has("e2ee");
  if (!hasAnyRelayParam) {
    return { ok: true };
  }
  const relay = parseRelayPairingParams({
    get: (name) => params.get(name) ?? null,
  });
  if (!relay) {
    return { ok: false };
  }
  return { ok: true, relay };
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed) return "";
  if (/^https?:\/\//iu.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function buildParsedPairingUri(
  params: ReadonlyMap<string, string>,
  options: {
    readonly code: string;
    readonly state: string | undefined;
    readonly fallbackServerUrl: string;
  },
): ParsedGracePairingUri | null {
  const relayResult = resolveRelayFromParams(params);
  if (!relayResult.ok) return null;

  const rawServer = params.get("server")?.trim() ?? "";
  const serverUrl = rawServer
    ? normalizeServerUrl(rawServer)
    : relayResult.relay
      ? buildRelayVirtualServerUrl(relayResult.relay.nodeId)
      : options.fallbackServerUrl;
  if (!serverUrl || validateServerUrl(serverUrl) !== null) return null;

  return {
    serverUrl,
    code: options.code,
    ...(options.state ? { state: options.state } : {}),
    ...(relayResult.relay ? { relay: relayResult.relay } : {}),
  };
}

export function parseGracePairingUri(
  raw: string,
  fallbackServerUrl?: string,
): ParsedGracePairingUri | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const customMatch = /^grace:\/\/([^/?#]+)(.*)$/iu.exec(trimmed);
  if (customMatch) {
    const host = customMatch[1]!.toLowerCase();
    if (host !== "pair") return null;
    const rest = customMatch[2]!;
    const hashIdx = rest.indexOf("#");
    const withoutHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
    const queryIdx = withoutHash.indexOf("?");
    const queryPart = queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : "";
    const params = parseQueryParams(queryPart);

    const code = params.get("code")?.trim() || params.get("pair")?.trim() || "";
    const state = params.get("state")?.trim() || undefined;
    if (!code) return null;

    return buildParsedPairingUri(params, {
      code,
      state,
      fallbackServerUrl: fallbackServerUrl ? normalizeServerUrl(fallbackServerUrl) : "",
    });
  }

  const httpMatch = /^(https?:\/\/[^/?#]+)(?:[/?#](.*))?$/iu.exec(trimmed);
  if (httpMatch) {
    const origin = normalizeServerUrl(httpMatch[1]!);
    const hashIdx = trimmed.indexOf("#");
    if (hashIdx < 0) return null;
    const hashParams = parseQueryParams(trimmed.slice(hashIdx + 1));
    const code = hashParams.get("pair")?.trim() || hashParams.get("code")?.trim() || "";
    const state = hashParams.get("state")?.trim() || undefined;
    if (!hashParams.has("pair") || !code) return null;

    return buildParsedPairingUri(hashParams, {
      code,
      state,
      fallbackServerUrl: origin,
    });
  }

  return null;
}

const IPV4_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_RE = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`, "u");
const IPV6_GROUP_RE = /^[0-9a-f]{1,4}$/iu;
const URL_HOST_RE = /^https?:\/\/(\[[^\]]*\]|[^/?#:]+)(?::(\d+))?(?:[/?#].*)?$/iu;

function splitIpv6Side(side: string): ReadonlyArray<string> | null {
  if (side.length === 0) return [];
  const groups = side.split(":");
  return groups.some((group) => group.length === 0) ? null : groups;
}

function isValidIpv6Address(raw: string): boolean {
  if (!raw.includes(":")) return false;
  const compressionIndex = raw.indexOf("::");
  const hasCompression = compressionIndex !== -1;
  if (hasCompression && raw.indexOf("::", compressionIndex + 2) !== -1) return false;
  const parts = hasCompression ? raw.split("::") : [raw];
  const left = splitIpv6Side(parts[0] ?? "");
  const right = splitIpv6Side(parts[1] ?? "");
  if (!left || !right) return false;
  const groups = [...left, ...right];
  let groupCount = 0;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!;
    if (i === groups.length - 1 && group.includes(".")) {
      if (!IPV4_RE.test(group)) return false;
      groupCount += 2;
    } else {
      if (!IPV6_GROUP_RE.test(group)) return false;
      groupCount += 1;
    }
  }
  return hasCompression ? groupCount < 8 : groupCount === 8;
}

export function validateServerUrl(raw: string): string | null {
  const normalized = normalizeServerUrl(raw);
  if (!normalized) {
    return "Enter your Grace server URL first.";
  }
  if (/\s/u.test(normalized)) {
    return "Server URL cannot contain spaces.";
  }
  const match = URL_HOST_RE.exec(normalized);
  if (!match) {
    return "Enter a valid server URL, such as https://grace.c-137.me.";
  }
  const host = match[1] ?? "";
  const port = match[2];
  if (port !== undefined) {
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) {
      return "Enter a valid port number between 1 and 65535.";
    }
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    if (!isValidIpv6Address(host.slice(1, -1))) {
      return "Enter a valid server address, such as https://grace.c-137.me.";
    }
    return null;
  }
  const isLocalhost = host.toLowerCase() === "localhost";
  const looksNumeric = /^[0-9.]+$/u.test(host);
  const isIpv4 = IPV4_RE.test(host);
  const hasDomainDot =
    !looksNumeric && host.includes(".") && !host.startsWith(".") && !host.endsWith(".");
  if (!isLocalhost && !isIpv4 && !hasDomainDot) {
    return "Enter a valid server address, such as https://grace.c-137.me.";
  }
  return null;
}

export function formatPairingError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const firstLine = raw.split(/\r?\n/u)[0]?.trim() ?? "";
  if (!firstLine) return fallback;

  const lower = firstLine.toLowerCase();
  if (
    lower.includes("err_name_not_resolved") ||
    lower.includes("unknownhost") ||
    lower.includes("enotfound")
  ) {
    return "Could not find that server. Check the URL and your internet connection.";
  }
  if (
    lower.includes("err_connection_refused") ||
    lower.includes("err_connection_timed_out") ||
    lower.includes("err_address_unreachable") ||
    lower.includes("err_internet_disconnected") ||
    lower.includes("err_network_changed") ||
    lower.includes("connectexception") ||
    lower.includes("timeout")
  ) {
    return "Could not reach the server. Check that Grace is running and reachable.";
  }
  if (lower.includes("err_cert_") || lower.includes("ssl") || lower.includes("certificate")) {
    return "Secure connection failed. Check the server's HTTPS certificate.";
  }
  if (lower.includes("unauthorized") || lower.includes("401")) {
    return "Pairing code is invalid or expired. Try pairing again.";
  }
  if (lower.includes("403") || lower.includes("forbidden")) {
    return "Access denied by the server. Try pairing again.";
  }
  if (lower.includes("404") || lower.includes("not found")) {
    return "That server did not respond like a Grace server. Check the URL.";
  }
  if (
    lower.includes("org.chromium.net") ||
    lower.includes("cronet") ||
    lower.includes("java.net.") ||
    lower.includes("exception") ||
    firstLine.length > 140
  ) {
    return fallback;
  }
  return firstLine;
}

export function formatPairingCountdown(remainingMs: number): string {
  if (remainingMs <= 0) return "Expired";
  const totalSec = Math.ceil(remainingMs / 1_000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export interface ResolvedPairingInput {
  readonly serverUrl: string;
  readonly code: string;
  readonly state?: string;
  readonly relay?: RelayConfig;
  readonly parsed: boolean;
}

export function resolvePairingInput(
  serverUrl: string,
  pairingCode: string,
  relayConfig?: RelayConfig,
  pairingState?: string,
): ResolvedPairingInput {
  const normalizedServer = normalizeServerUrl(serverUrl);
  const parsed =
    parseGracePairingUri(pairingCode, normalizedServer || undefined) ??
    parseGracePairingUri(serverUrl);
  return {
    serverUrl: parsed ? parsed.serverUrl : normalizedServer,
    code: parsed ? parsed.code : pairingCode.trim(),
    relay: parsed?.relay ?? relayConfig,
    state: parsed ? parsed.state : pairingState,
    parsed: parsed !== null,
  };
}

export function canSubmitPairingCode(serverUrl: string, code: string, busy: boolean): boolean {
  if (busy) return false;
  const resolved = resolvePairingInput(serverUrl, code);
  return resolved.parsed || (resolved.serverUrl.length > 0 && resolved.code.length > 0);
}
