const BASE_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 300_000;
const JITTER_RATIO = 0.25;

export const nextReconnectDelayMs = (attempt: number, jitterFactor = 0): number => {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  const clampedJitter = Number.isFinite(jitterFactor) ? Math.min(1, Math.max(0, jitterFactor)) : 0;
  const exponent = Math.min(safeAttempt, 20);
  const exponentialMs = Math.min(MAX_RECONNECT_DELAY_MS, BASE_RECONNECT_DELAY_MS * 2 ** exponent);
  const withJitter = exponentialMs * (1 + JITTER_RATIO * clampedJitter);
  return Math.min(MAX_RECONNECT_DELAY_MS, Math.round(withJitter));
};
