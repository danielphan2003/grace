import { useEffect, useId, useRef, useState, type RefObject } from "react";

export interface GlassSample {
  readonly depth: number;
  readonly u: number;
  readonly bendX: number;
  readonly bendY: number;
  readonly specular: number;
  readonly coverage: number;
}

const IOR_RATIO = 1.0 / 1.5;
const DIAG = Math.SQRT1_2;
const BEVEL_RATIO = 0.21;
const CHROMATIC_SPLIT = 0.075;
const BLUR_PX = 1.6;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(edge1 - edge0, 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Signed distance and analytic gradient for a rounded box.
 * Direct port of roundedBox() in GraceGlassShader.kt (Rahkeen/MaterialGlass).
 */
export function roundedBoxSdf(
  px: number,
  py: number,
  cx: number,
  cy: number,
  halfW: number,
  halfH: number,
  radius: number,
): { readonly dist: number; readonly gx: number; readonly gy: number } {
  const vx = px - cx;
  const vy = py - cy;
  const qx = Math.abs(vx) - halfW + radius;
  const qy = Math.abs(vy) - halfH + radius;
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  const len = Math.hypot(ax, ay);
  const rawGx = len > 0.0001 ? ax / len : qx > qy ? 1 : 0;
  const rawGy = len > 0.0001 ? ay / len : qx > qy ? 0 : 1;
  const sx = vx > 0 ? 1 : vx < 0 ? -1 : 0;
  const sy = vy > 0 ? 1 : vy < 0 ? -1 : 0;
  const dist = len + Math.min(Math.max(qx, qy), 0) - radius;
  return { dist, gx: sx * rawGx, gy: sy * rawGy };
}

/**
 * Evaluate MaterialGlass optical bevel refraction and specular Fresnel response
 * for one pixel inside a rounded-pill host. Direct port of GraceGlassShader.kt.
 */
export function evaluateGlassPixel(
  px: number,
  py: number,
  width: number,
  height: number,
  radius: number,
  bevel = height * BEVEL_RATIO,
): GlassSample {
  const r = clamp(radius, 0, Math.min(width, height) / 2);
  const sdf = roundedBoxSdf(px, py, width / 2, height / 2, width / 2, height / 2, r);
  const depth = -sdf.dist;
  if (depth < -0.75) {
    return { depth, u: 1, bendX: 0, bendY: 0, specular: 0, coverage: 0 };
  }
  const coverage = smoothstep(-0.75, 0.75, depth);
  if (depth >= bevel || bevel <= 0.001) {
    return { depth, u: 0, bendX: 0, bendY: 0, specular: 0, coverage };
  }

  // Quarter-ellipse height profile; extrusion is one third of bevel width.
  const u = clamp(1 - depth / bevel, 0, 1);
  const h = Math.sqrt(Math.max(1 - u * u, 0.0025));
  const nxRaw = sdf.gx * u;
  const nyRaw = sdf.gy * u;
  const nzRaw = 3 * h;
  const nLen = Math.hypot(nxRaw, nyRaw, nzRaw) || 1;
  const nx = nxRaw / nLen;
  const ny = nyRaw / nLen;
  const nz = nzRaw / nLen;

  // GLSL refract(vec3(0, 0, -1), n, 1/1.5)
  const k = 1 - IOR_RATIO * IOR_RATIO * (1 - nz * nz);
  let rx = 0;
  let ry = 0;
  if (k >= 0) {
    const scale = IOR_RATIO * nz - Math.sqrt(k);
    rx = scale * nx;
    ry = scale * ny;
  }
  const bendScale = 2.4 * bevel;
  const bendX = rx * bendScale;
  const bendY = ry * bendScale;

  const fresnel = 1 - nz;
  const nxyLen = Math.max(Math.hypot(nx, ny), 0.001);
  const axis = (nx * DIAG + ny * DIAG) / nxyLen;
  const axis4 = axis * axis * axis * axis;
  const light = 0.15 + 0.85 * axis4;
  const sheen = (1 - smoothstep(0, 0.13 * bevel, depth)) * 0.12;
  const specular = clamp((0.62 * fresnel + sheen) * light, 0, 1) * coverage;

  return { depth, u, bendX, bendY, specular, coverage };
}

interface GlassMaps {
  readonly width: number;
  readonly height: number;
  readonly radius: number;
  readonly maxBend: number;
  readonly displacementUrl: string;
  readonly specularUrl: string;
  readonly tintMaskUrl: string;
}

export interface MaterialGlassOptions {
  readonly darkTintAlpha?: number | undefined;
  readonly lightTintAlpha?: number | undefined;
  readonly specGain?: number | undefined;
  readonly bevelRatio?: number | undefined;
  readonly tintEdgeDrop?: number | undefined;
}

const mapCache = new Map<string, GlassMaps>();

function buildGlassMaps(
  width: number,
  height: number,
  radius: number,
  dark: boolean,
  baseTintAlpha: number,
  specGain: number,
  bevelRatio: number,
  tintEdgeDrop: number,
): GlassMaps | null {
  if (typeof document === "undefined" || width <= 0 || height <= 0) return null;
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const r = Math.max(0, Math.min(Math.round(radius), Math.floor(Math.min(w, h) / 2)));
  const aKey = Math.round(clamp(baseTintAlpha, 0, 1) * 100);
  const sKey = Math.round(clamp(specGain, 0, 1) * 100);
  const bKey = Math.round(clamp(bevelRatio, 0.04, 0.4) * 100);
  const eKey = Math.round(clamp(tintEdgeDrop, 0, 0.5) * 100);
  const key = `${w}x${h}r${r}d${dark ? 1 : 0}a${aKey}s${sKey}b${bKey}e${eKey}`;
  const cached = mapCache.get(key);
  if (cached) return cached;

  const dispCanvas = document.createElement("canvas");
  dispCanvas.width = w;
  dispCanvas.height = h;
  const dispCtx = dispCanvas.getContext("2d");
  const specCanvas = document.createElement("canvas");
  specCanvas.width = w;
  specCanvas.height = h;
  const specCtx = specCanvas.getContext("2d");
  const tintCanvas = document.createElement("canvas");
  tintCanvas.width = w;
  tintCanvas.height = h;
  const tintCtx = tintCanvas.getContext("2d");
  if (!dispCtx || !specCtx || !tintCtx) return null;

  const bevel = h * clamp(bevelRatio, 0.04, 0.4);
  const maxBend = Math.max(1, 0.65 * 2.4 * bevel);
  const dispData = dispCtx.createImageData(w, h);
  const specData = specCtx.createImageData(w, h);
  const tintData = tintCtx.createImageData(w, h);
  const d = dispData.data;
  const s = specData.data;
  const t = tintData.data;

  for (let y = 0; y < h; y++) {
    const py = y + 0.5;
    for (let x = 0; x < w; x++) {
      const px = x + 0.5;
      const sample = evaluateGlassPixel(px, py, w, h, r, bevel);
      const idx = (y * w + x) * 4;
      d[idx] = Math.round(clamp(128 + (sample.bendX / maxBend) * 127, 0, 255));
      d[idx + 1] = Math.round(clamp(128 + (sample.bendY / maxBend) * 127, 0, 255));
      d[idx + 2] = 128;
      d[idx + 3] = 255;

      const specAlpha = Math.round(clamp(sample.specular * specGain, 0, 1) * 255);
      s[idx] = 255;
      s[idx + 1] = 255;
      s[idx + 2] = 255;
      s[idx + 3] = specAlpha;

      const localTintAlpha =
        sample.depth >= bevel
          ? baseTintAlpha
          : clamp(baseTintAlpha - tintEdgeDrop * sample.u * sample.u, 0, 1);
      const maskAlpha = Math.round(clamp(localTintAlpha * sample.coverage, 0, 1) * 255);
      t[idx] = 0;
      t[idx + 1] = 0;
      t[idx + 2] = 0;
      t[idx + 3] = maskAlpha;
    }
  }

  dispCtx.putImageData(dispData, 0, 0);
  specCtx.putImageData(specData, 0, 0);
  tintCtx.putImageData(tintData, 0, 0);
  const maps: GlassMaps = {
    width: w,
    height: h,
    radius: r,
    maxBend,
    displacementUrl: dispCanvas.toDataURL("image/png"),
    specularUrl: specCanvas.toDataURL("image/png"),
    tintMaskUrl: tintCanvas.toDataURL("image/png"),
  };
  if (mapCache.size > 24) {
    const oldest = mapCache.keys().next().value;
    if (oldest) mapCache.delete(oldest);
  }
  mapCache.set(key, maps);
  return maps;
}

function supportsSvgBackdropFilter(): boolean {
  if (typeof navigator === "undefined" || typeof CSS === "undefined") return false;
  // Chromium/Blink reliably executes SVG displacement maps in backdrop-filter;
  // Safari and Firefox currently ignore or clip url(#filter) on backdrop-filter.
  const ua = navigator.userAgent;
  const isChromium =
    ("chrome" in window && !!(window as { chrome?: unknown }).chrome) ||
    /\b(Chrome|Chromium|Edg|CriOS)\b/.test(ua);
  const isExcluded =
    /\b(Firefox|FxiOS)\b/.test(ua) || (/Safari/.test(ua) && !/Chrome|Chromium|Edg/.test(ua));
  if (!isChromium || isExcluded) return false;
  return (
    CSS.supports("backdrop-filter", "url(#glass)") ||
    CSS.supports("-webkit-backdrop-filter", "url(#glass)")
  );
}

export function useMaterialGlassFilter(
  hostRef: RefObject<HTMLElement | null>,
  active: boolean,
  radius: number | "pill",
  options?: MaterialGlassOptions,
) {
  const rawId = useId();
  const filterId = `grace-glass-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [dark, setDark] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.documentElement.classList.contains("dark") : false,
  );
  const canRefract = supportsSvgBackdropFilter();
  const observerRef = useRef<MutationObserver | null>(null);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- track root dark class so specular rim intensity stays calibrated on theme changes
  useEffect(() => {
    if (!active || typeof document === "undefined") return;
    const root = document.documentElement;
    setDark(root.classList.contains("dark"));
    const mo = new MutationObserver(() => {
      setDark(root.classList.contains("dark"));
    });
    mo.observe(root, { attributes: true, attributeFilter: ["class"] });
    observerRef.current = mo;
    return () => {
      mo.disconnect();
      observerRef.current = null;
    };
  }, [active]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- track host dimensions so the MaterialGlass displacement and specular maps match the rendered box
  useEffect(() => {
    if (!active) return;
    const node = hostRef.current;
    if (!node) return;
    const read = () => {
      const w = Math.round(node.offsetWidth);
      const h = Math.round(node.offsetHeight);
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(node);
    return () => ro.disconnect();
  }, [active, hostRef]);

  const resolvedRadius =
    radius === "pill"
      ? Math.min(size.w, size.h) / 2
      : Math.min(radius, Math.min(size.w, size.h) / 2);
  // Exact edge-thinning tint attenuation from GraceGlassShader.kt: tint.a - 0.29 * u * u
  const baseTintAlpha = dark ? (options?.darkTintAlpha ?? 0.84) : (options?.lightTintAlpha ?? 0.8);
  // Slightly softer rim highlight intensity on light themes so white edges never wash out.
  const specGain = options?.specGain ?? (dark ? 0.92 : 0.78);
  const bevelRatio = options?.bevelRatio ?? BEVEL_RATIO;
  const tintEdgeDrop = options?.tintEdgeDrop ?? 0.29;
  const maps =
    active && size.w > 0 && size.h > 0
      ? buildGlassMaps(
          size.w,
          size.h,
          resolvedRadius,
          dark,
          baseTintAlpha,
          specGain,
          bevelRatio,
          tintEdgeDrop,
        )
      : null;

  const filterDef =
    active && canRefract && maps ? (
      <svg className="glass-svg-defs" width="0" height="0" aria-hidden="true">
        <defs>
          <filter
            id={filterId}
            filterUnits="userSpaceOnUse"
            primitiveUnits="userSpaceOnUse"
            x="0"
            y="0"
            width={maps.width}
            height={maps.height}
            colorInterpolationFilters="sRGB"
          >
            <feGaussianBlur
              in="SourceGraphic"
              stdDeviation={BLUR_PX}
              edgeMode="duplicate"
              result="blurred"
            />
            <feImage
              href={maps.displacementUrl}
              x="0"
              y="0"
              width={maps.width}
              height={maps.height}
              preserveAspectRatio="none"
              result="disp"
            />
            <feDisplacementMap
              in="blurred"
              in2="disp"
              scale={maps.maxBend * 2 * (1 + CHROMATIC_SPLIT)}
              xChannelSelector="R"
              yChannelSelector="G"
              result="dR"
            />
            <feDisplacementMap
              in="blurred"
              in2="disp"
              scale={maps.maxBend * 2}
              xChannelSelector="R"
              yChannelSelector="G"
              result="dG"
            />
            <feDisplacementMap
              in="blurred"
              in2="disp"
              scale={maps.maxBend * 2 * (1 - CHROMATIC_SPLIT)}
              xChannelSelector="R"
              yChannelSelector="G"
              result="dB"
            />
            <feColorMatrix
              in="dR"
              type="matrix"
              values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0"
              result="r"
            />
            <feColorMatrix
              in="dG"
              type="matrix"
              values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0"
              result="g"
            />
            <feColorMatrix
              in="dB"
              type="matrix"
              values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0"
              result="b"
            />
            <feComposite
              in="r"
              in2="g"
              operator="arithmetic"
              k1="0"
              k2="1"
              k3="1"
              k4="0"
              result="rg"
            />
            <feComposite in="rg" in2="b" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" />
          </filter>
        </defs>
      </svg>
    ) : null;

  return {
    filterDef,
    filterUrl: active && canRefract && maps ? `url(#${filterId})` : undefined,
    specularUrl: active && maps ? maps.specularUrl : undefined,
    tintMaskUrl: active && maps ? maps.tintMaskUrl : undefined,
  };
}
