import { coverArtHue } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { useEffect, useState, useSyncExternalStore, type CSSProperties } from "react";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";
import { resolveCoverArtSrc, subscribeCoverUrls } from "../audio/webHost.ts";
import { DEFAULT_THEME_HUE, setThemeHue, setThemeSheetOpen } from "../lib/appearance.ts";

// Vote by chroma in hue bins. Neutrals, shadows and transparent borders
// shouldn't drown out a small area of saturated color on a sleeve.
function swatch(cover: HTMLImageElement) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.drawImage(cover, 0, 0, 32, 32);
  const { data } = ctx.getImageData(0, 0, 32, 32);
  const bins = Array<number>(36).fill(0);
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!,
      g = data[i + 1]!,
      b = data[i + 2]!;
    const hi = Math.max(r, g, b),
      lo = Math.min(r, g, b),
      chroma = hi - lo;
    if (data[i + 3]! < 128 || chroma < 18 || hi < 42 || lo > 225) continue;
    const h = hi === r ? (g - b) / chroma : hi === g ? 2 + (b - r) / chroma : 4 + (r - g) / chroma;
    const bin = (Math.round(h * 6) + 36) % 36;
    bins[bin] = bins[bin]! + chroma;
  }
  const peak = Math.max(...bins);
  return peak ? bins.indexOf(peak) * 10 : undefined;
}

export function usePalette(track: Track | undefined, fallbackSrc?: string, sheetOpen = false) {
  const hash = track?.coverHash;
  const envId = track ? player.getTrackEnvironmentId(track.id) : undefined;
  const resolvedCover = useSyncExternalStore(subscribeCoverUrls, () =>
    resolveCoverArtSrc(hash, 128, envId),
  );
  const src = hash ? resolvedCover : fallbackSrc;
  const key = hash ?? fallbackSrc;
  const [sample, setSample] = useState<{ key: string; hue: number }>();
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- sample the cover after browser decoding and discard stale loads on track changes
  useEffect(() => {
    if (!src || !key) return;
    const image = new Image();
    const sampleCover = () => {
      try {
        const hue = swatch(image);
        if (hue !== undefined) setSample({ key, hue });
      } catch {
        // Restricted canvas access and missing artwork use the album gradient.
      }
    };
    image.addEventListener("load", sampleCover);
    image.src = src;
    return () => {
      image.removeEventListener("load", sampleCover);
    };
  }, [key, src]);
  const hue =
    sample && sample.key === key
      ? sample.hue
      : track
        ? coverArtHue(track.album, track.artist, track.title)
        : DEFAULT_THEME_HUE;
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- sync dynamic cover hue to document background and theme-color meta for PWA system bars
  useEffect(() => {
    setThemeHue(hue);
  }, [hue]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- match PWA status bar theme-color to the Now Playing top edge color while expanded
  useEffect(() => {
    setThemeSheetOpen(sheetOpen);
    return () => setThemeSheetOpen(false);
  }, [sheetOpen]);
  return { "--hue": hue, "--art": src ? 'url("' + src + '")' : "none" } as CSSProperties;
}
