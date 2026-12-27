/**
 * Rejects YouTube clips that are wildly shorter or longer than the expected
 * track duration when both durations are known.
 */
export const isYoutubeDurationMismatch = (
  candidateDurationMs: number,
  expectedDurationMs: number,
): boolean => {
  if (candidateDurationMs <= 0 || expectedDurationMs <= 0) return false;
  if (
    expectedDurationMs >= 60_000 &&
    candidateDurationMs < expectedDurationMs * 0.35 &&
    expectedDurationMs - candidateDurationMs >= 30_000
  ) {
    return true;
  }
  return (
    expectedDurationMs >= 60_000 &&
    candidateDurationMs > expectedDurationMs * 2 + 120_000
  );
};
