export const LOW_RES_COVER_MIN_PX = 600 as const;
export const LOW_QUALITY_COVER_MAX_BYTES_PER_PIXEL = 0.06 as const;
export const LOW_QUALITY_COVER_MIN_BYTES = 16 * 1024 as const;

/**
 * Returns the declared square-ish pixel size encoded in a provider artwork URL
 * (e.g. iTunes `3000x3000bb`, Deezer `1000x1000-`). Unknown URLs return 0.
 */
export const artworkUrlResolutionPx = (url: string | undefined): number => {
  if (!url) return 0;
  const match = /(\d{2,5})x(\d{2,5})/u.exec(url);
  if (match === null) return 0;
  const a = Number.parseInt(match[1] ?? "", 10);
  const b = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return 0;
  return Math.max(a, b);
};

/**
 * Flags both under-sized covers and canonical covers that compressed so heavily
 * relative to their dimensions that they are very likely a soft/upscaled source.
 */
export const isLikelyLowQualityCover = (
  width: number,
  height: number,
  sizeBytes: number,
): boolean => {
  if (width <= 0 || height <= 0) return false;
  if (width < LOW_RES_COVER_MIN_PX || height < LOW_RES_COVER_MIN_PX) return true;
  if (sizeBytes < LOW_QUALITY_COVER_MIN_BYTES) return false;
  return sizeBytes / (width * height) < LOW_QUALITY_COVER_MAX_BYTES_PER_PIXEL;
};
