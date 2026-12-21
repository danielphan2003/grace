export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed) return "";
  if (/^https?:\/\//iu.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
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
