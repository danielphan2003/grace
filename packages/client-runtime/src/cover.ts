export interface CoverGradientPalette {
  readonly hue: number;
  readonly startHex: string;
  readonly endHex: string;
  readonly accentHex: string;
  readonly backdropHex: string;
}

const COVER_HUE_PALETTE = [212, 262, 160, 342, 195, 28, 286, 178] as const;

const hslToHex = (hueDeg: number, satPct: number, lightPct: number): string => {
  const h = (((hueDeg % 360) + 360) % 360) / 360;
  const s = satPct / 100;
  const l = lightPct / 100;

  const hue2rgb = (p: number, q: number, tInput: number): number => {
    let t = tInput;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };

  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const r = Math.round(hue2rgb(p, q, h + 1 / 3) * 255);
  const g = Math.round(hue2rgb(p, q, h) * 255);
  const b = Math.round(hue2rgb(p, q, h - 1 / 3) * 255);
  const hex = (n: number) => Math.min(255, Math.max(0, n)).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
};

export const hashCoverHue = (seed: string): number => {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return COVER_HUE_PALETTE[Math.abs(hash) % COVER_HUE_PALETTE.length] ?? 212;
};

export const coverMonogram = (seed: string): string => {
  const trimmed = seed.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 1).toUpperCase() : "G";
};

export const coverGradientPalette = (seed: string): CoverGradientPalette => {
  const hue = hashCoverHue(seed);
  return {
    hue,
    startHex: hslToHex(hue, 55, 42),
    endHex: hslToHex((hue + 30) % 360, 42, 18),
    accentHex: hslToHex(hue, 82, 74),
    backdropHex: hslToHex(hue, 65, 24),
  };
};
