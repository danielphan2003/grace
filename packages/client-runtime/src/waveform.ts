const DEFAULT_BAR_COUNT = 54;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export const generateWaveformHeights = (
  seed: string,
  barCount: number = DEFAULT_BAR_COUNT,
): ReadonlyArray<number> => {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const count = Math.max(8, barCount);
  const bars: Array<number> = [];
  let state = (hash | 1) >>> 0;
  for (let i = 0; i < count; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const raw = (state >>> 16) / 65_535;
    const edgeTaper = Math.sin((i / (count - 1)) * Math.PI);
    const phrase = 0.65 + 0.35 * Math.sin(i * 0.42 + (hash % 7));
    const height = clamp(0.2 + raw * 0.72 * phrase * (0.35 + 0.65 * edgeTaper), 0.16, 1);
    bars.push(height);
  }
  return bars;
};
