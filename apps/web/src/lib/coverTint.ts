export const DEFAULT_STAGE_TINT = "rgba(230, 172, 76, 0.16)";

/**
 * Samples a loaded cover image on a tiny offscreen canvas and extracts a warm,
 * controlled ambient stage tint so the listening room shifts gently with each
 * album sleeve without washing out typography contrast.
 */
export const extractCoverStageTint = (image: HTMLImageElement): string => {
  if (image.naturalWidth === 0 || image.naturalHeight === 0) {
    return DEFAULT_STAGE_TINT;
  }
  try {
    const canvas = document.createElement("canvas");
    const size = 16;
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (ctx === null) return DEFAULT_STAGE_TINT;

    ctx.drawImage(image, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);

    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let weightSum = 0;

    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      const a = data[i + 3] ?? 255;
      if (a < 128) continue;

      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const saturation = max === 0 ? 0 : (max - min) / max;
      const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

      // Prefer mid-tone saturated pixels over pure black or clipped white.
      const lumaWeight = 1 - Math.abs(luminance - 0.52) * 1.4;
      const weight = Math.max(0.15, (0.35 + saturation * 1.6) * Math.max(0.2, lumaWeight));

      rSum += r * weight;
      gSum += g * weight;
      bSum += b * weight;
      weightSum += weight;
    }

    if (weightSum === 0) return DEFAULT_STAGE_TINT;

    // Blend gently toward warm amber so dark or neutral sleeves still feel atmospheric.
    const avgR = Math.round((rSum / weightSum) * 0.78 + 230 * 0.22);
    const avgG = Math.round((gSum / weightSum) * 0.78 + 172 * 0.22);
    const avgB = Math.round((bSum / weightSum) * 0.78 + 76 * 0.22);

    return `rgba(${avgR}, ${avgG}, ${avgB}, 0.22)`;
  } catch {
    return DEFAULT_STAGE_TINT;
  }
};
