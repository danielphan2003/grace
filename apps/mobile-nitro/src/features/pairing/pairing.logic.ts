export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed) return "";
  if (/^https?:\/\//iu.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function validateServerUrl(raw: string): string | null {
  const normalized = normalizeServerUrl(raw);
  if (!normalized) {
    return "Enter your Grace server URL first.";
  }
  if (/\s/u.test(normalized)) {
    return "Server URL cannot contain spaces.";
  }
  const match = /^https?:\/\/([^/:?#]+)(?::(\d+))?(?:[/?#].*)?$/iu.exec(normalized);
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
  const isLocalhost = host.toLowerCase() === "localhost";
  const isIpv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host);
  const isIpv6 = host.startsWith("[") && host.endsWith("]");
  const hasDomainDot = host.includes(".") && !host.startsWith(".") && !host.endsWith(".");
  if (!isLocalhost && !isIpv4 && !isIpv6 && !hasDomainDot) {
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
    return "Invalid API token or credentials. Check your token and try again.";
  }
  if (lower.includes("403") || lower.includes("forbidden")) {
    return "Access denied by the server. Check your token permissions.";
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

export function canSubmitPairingCode(serverUrl: string, code: string, busy: boolean): boolean {
  return !busy && normalizeServerUrl(serverUrl).length > 0 && code.trim().length > 0;
}

export function canSubmitToken(serverUrl: string, token: string, busy: boolean): boolean {
  return !busy && normalizeServerUrl(serverUrl).length > 0 && token.trim().length > 0;
}

export function buildMobileLoginUrl(serverUrl: string): string {
  const normalized = normalizeServerUrl(serverUrl);
  return normalized ? `${normalized}/api/auth/mobile-login` : "";
}
