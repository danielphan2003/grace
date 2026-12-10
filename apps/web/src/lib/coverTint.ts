export interface DynamicCoverPalette {
  /** Vibrant RGB triple ("r, g, b") used for karaoke sweep and subtle active highlights. */
  readonly accentRgb: string;
  /** Deeper saturated RGB triple ("r, g, b") used for the Now Playing ambient backdrop glow. */
  readonly backdropRgb: string;
}

export const DEFAULT_COVER_PALETTE: DynamicCoverPalette = {
  accentRgb: "125, 211, 252",
  backdropRgb: "30, 58, 138",
};

const rgbToHsl = (r: number, g: number, b: number): readonly [number, number, number] => {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) {
    h = (gn - bn) / d + (gn < bn ? 6 : 0);
  } else if (max === gn) {
    h = (bn - rn) / d + 2;
  } else {
    h = (rn - gn) / d + 4;
  }
  return [h / 6, s, l];
};

const hslToRgb = (h: number, s: number, l: number): readonly [number, number, number] => {
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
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
  return [
    Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, h) * 255),
    Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  ];
};

/**
 * Extracts a Material You / Symfonium-style vibrant accent and deep ambient backdrop
 * color from a loaded album cover without forcing any fixed hue bias.
 */
export const extractCoverPalette = (image: HTMLImageElement): DynamicCoverPalette => {
  if (image.naturalWidth === 0 || image.naturalHeight === 0) {
    return DEFAULT_COVER_PALETTE;
  }
  try {
    const canvas = document.createElement("canvas");
    const size = 20;
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (ctx === null) return DEFAULT_COVER_PALETTE;

    ctx.drawImage(image, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);

    // Bucket by 12 hue slices so vibrant accents do not average out into muddy gray/brown.
    const buckets = Array.from({ length: 12 }, () => ({ r: 0, g: 0, b: 0, weight: 0 }));

    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      const a = data[i + 3] ?? 255;
      if (a < 128) continue;

      const [h, s, l] = rgbToHsl(r, g, b);
      if (l < 0.08 || l > 0.94) continue;
      const idx = Math.min(11, Math.floor(h * 12));
      const bucket = buckets[idx];
      if (bucket === undefined) continue;

      const chromaWeight = 0.2 + s * s * 2.4;
      const lumaWeight = 1 - Math.abs(l - 0.5) * 1.3;
      const weight = Math.max(0.05, chromaWeight * Math.max(0.15, lumaWeight));
      bucket.r += r * weight;
      bucket.g += g * weight;
      bucket.b += b * weight;
      bucket.weight += weight;
    }

    let best = buckets[0]!;
    for (const bucket of buckets) {
      if (bucket.weight > best.weight) {
        best = bucket;
      }
    }

    if (best.weight <= 0.1) return DEFAULT_COVER_PALETTE;

    const [h, s] = rgbToHsl(best.r / best.weight, best.g / best.weight, best.b / best.weight);
    // Keep foreground accent bright and crisp on dark surfaces (Material You tonal step 80).
    const accentSat = Math.min(0.88, Math.max(0.35, s * 1.15));
    const [ar, ag, ab] = hslToRgb(h, accentSat, 0.72);
    // Deep saturated backdrop tone (Material You tonal step 25).
    const backdropSat = Math.min(0.75, Math.max(0.28, s * 1.05));
    const [br, bg, bb] = hslToRgb(h, backdropSat, 0.28);

    return {
      accentRgb: `${ar}, ${ag}, ${ab}`,
      backdropRgb: `${br}, ${bg}, ${bb}`,
    };
  } catch {
    return DEFAULT_COVER_PALETTE;
  }
};
