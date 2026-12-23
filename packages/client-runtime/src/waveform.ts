const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

/**
 * Deterministic per-track musical waveform contour matching Android's
 * `generateWaveformBars`, with smooth intro/outro ramps, phrase swells,
 * and 2-pass smoothed peaks in `[0.16, 1]`.
 */
export function generateWaveformBars(seed: string, count: number): number[] {
  if (count <= 0) return [];
  let h = 0x811c9dc5 | 0;
  for (let i = 0; i < seed.length; i += 1) {
    h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
  }
  let state = (h === 0 ? 0x9e3779b9 : h) | 0;
  const nextFloat = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 1) & 0x7fffffff) / 0x7fffffff;
  };
  const phase1 = nextFloat() * 6.2831855;
  const phase2 = nextFloat() * 6.2831855;
  const phase3 = nextFloat() * 6.2831855;
  const peakCenter = 0.56 + nextFloat() * 0.18;
  const raw = Array.from({ length: count }, () => nextFloat());
  const smooth = raw.map((b, i) => {
    const a = raw[Math.max(0, i - 1)]!;
    const c = raw[Math.min(count - 1, i + 1)]!;
    return a * 0.25 + b * 0.5 + c * 0.25;
  });
  return smooth.map((s, i) => {
    const t = count === 1 ? 0.5 : i / (count - 1);
    const intro = 0.34 + 0.66 * smoothstep(0, 0.09, t);
    const outro = 0.3 + 0.7 * smoothstep(1, 0.89, t);
    const phrase =
      0.54 +
      0.2 * Math.sin(t * 13.2 + phase1) +
      0.13 * Math.sin(t * 27.6 + phase2) +
      0.07 * Math.cos(t * 43.0 + phase3);
    const d = (t - peakCenter) / 0.22;
    const climax = 0.15 * Math.exp(-d * d);
    const detail = (s - 0.5) * 0.42;
    return Math.min(1, Math.max(0.16, (phrase + climax + detail) * intro * outro));
  });
}
