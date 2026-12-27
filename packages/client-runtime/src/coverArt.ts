import { fnv1a32 } from "./format.ts";

type CoverInput = { album: string; artist?: string; title?: string };

// Keep these print colors, coordinates and random draws in sync with Android CoverArt.kt.
const editions = [
  {
    style: "harbor",
    hue: 173,
    ink: "#fff4da",
    sun: "#ffe6bd",
    sky: ["#15343d", "#86b9b0", "#dce2a5"],
    hills: ["#749d89", "#467972", "#245461", "#163949", "#102736"],
    sea: ["#95b6a0", "#325661", "#102135"],
  },
  {
    style: "harbor",
    hue: 232,
    ink: "#fff4da",
    sun: "#ffe6bd",
    sky: ["#283477", "#7684ce", "#efacb0", "#ffddae"],
    hills: ["#b383a4", "#8072a8", "#53588f", "#313e78", "#152350"],
    sea: ["#f5b19e", "#7b79b2", "#283970", "#0c1636"],
  },
  { style: "palm", hue: 347, ink: "#fff4ce", sun: "#bd4359", paper: "#f3d9cd" },
  {
    style: "tide",
    hue: 222,
    ink: "#ebfaff",
    sun: "#8dcbeb",
    paper: "#192662",
    waves: ["#526dcc", "#4164c8"],
  },
  { style: "palm", hue: 13, ink: "#fff4ce", sun: "#ffd98b", paper: "#f16540" },
  {
    style: "tide",
    hue: 6,
    ink: "#181f35",
    sun: "#d53928",
    paper: "#efe1bd",
    waves: ["#643639", "#241b35"],
  },
] as const;

// FNV-1a over UTF-16 code units. A record has one sleeve across tracks and album listings.
// Singles without an album use their title instead.
function seedFor(album: string, artist = "", title = "") {
  return fnv1a32(`${album}\0${artist}\0${album ? "" : title}`);
}

function random(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return ((seed >>> 16) * limit) >>> 16;
  };
}

export function coverArtSpec({ album, artist, title }: CoverInput) {
  const seed = seedFor(album, artist, title);
  const palette = editions[((seed ^ (seed >>> 3)) >>> 0) % editions.length]!;
  const { style, hue } = palette;
  const roll = random(seed);
  const x = (style === "harbor" ? 516 : style === "palm" ? 310 : 432) - roll(136);
  const y = (style === "tide" ? 410 : 332) - roll(style === "tide" ? 58 : 76);
  const radius = (style === "harbor" ? 91 : style === "palm" ? 192 : 224) + roll(42);
  return { seed, style, hue, palette, x, y, radius };
}

export function coverArtHue(album: string, artist = "", title = "") {
  return coverArtSpec({ album, artist, title }).hue;
}

type Spec = ReturnType<typeof coverArtSpec>;
const path = (color: string, d: string, opacity = 1) =>
  `<path fill="${color}" opacity="${opacity}" d="${d}"/>`;
const disc = (color: string, x: number, y: number, r: number) =>
  `<circle fill="${color}" cx="${x}" cy="${y}" r="${r}"/>`;
const bar = (x: number, y: number, w: number, h: number) => `M${x} ${y}h${w}v${h}h-${w}Z`;
const gradient = (id: string, top: number, bottom: number, colors: readonly string[]) =>
  `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="0" y1="${top}" x2="0" y2="${bottom}">` +
  colors
    .map((color, i) => `<stop offset="${i / (colors.length - 1)}" stop-color="${color}"/>`)
    .join("") +
  "</linearGradient>";

// Size the type from the same glyph weights on both platforms, independent of local font metrics.
function lettering(
  text: string,
  color: string,
  x: number,
  y: number,
  size: number,
  width: number,
  byline = false,
) {
  if (!text) return "";
  const label = (text.length > 32 ? text.slice(0, 31) + "…" : text).replace(
    /[\u0000-\u001f\ud800-\udfff\ufffe\uffff]/gu,
    " ",
  );
  let weight = 0;
  for (const c of label)
    weight += byline
      ? 88
      : c.charCodeAt(0) >= 0x2e80
        ? 100
        : " ilItfj.,'".includes(c)
          ? 28
          : "MWmw".includes(c)
            ? 82
            : 54;
  const length = Math.min(width, Math.round((size * weight) / 100));
  const height = Math.min(size, Math.floor((width * 100) / weight));
  const escaped = label.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<text x="${x}" y="${y}" fill="${color}" font-family="Georgia,serif" font-size="${height}" letter-spacing="${byline ? 4 : -1}" font-style="${byline ? "normal" : "italic"}" textLength="${length}" lengthAdjust="spacingAndGlyphs">${escaped}</text>`;
}

function harbor({ seed, palette, x, y, radius }: Spec) {
  if (palette.style !== "harbor") return "";
  const roll = random(seed ^ 0x9e3779b9);
  const sky = gradient("sky", 0, 490, palette.sky);
  const sea = gradient("sea", 478, 720, palette.sea);
  const glow = `<radialGradient id="glow"><stop offset=".27" stop-color="#ffdab3" stop-opacity=".38"/><stop offset="1" stop-color="#ffb688" stop-opacity="0"/></radialGradient>`;
  let art = `<defs>${sky}${sea}${glow}</defs>` + path("url(#sky)", bar(0, 0, 720, 490));
  let stars = "";
  for (let i = 0; i < 110; i++) stars += bar(roll(720), roll(290), 1 + roll(2), 2);
  art +=
    path("#fff6da", stars, 0.55) + disc("url(#glow)", x, y, 250) + disc(palette.sun, x, y, radius);
  let wisps = "";
  for (let i = 0; i < 26; i++)
    wisps += `M${roll(810) - 105} ${192 + roll(145)}q48 -8 ${60 + roll(158)} -4Z`;
  art += path("#ffe4d2", wisps, 0.18);
  palette.hills.forEach((color, k) => {
    let ridge = "M0 485",
      jitter = 0;
    for (let a = 0; a <= 720; a += 6) {
      jitter = Math.trunc(((jitter + roll(13) - 6) * 9) / 10);
      const slope = (k % 2 === 0 ? 420 - a : a - 550) * 0.13;
      const height =
        325 + k * 29 + Math.sin(a / 112 + k * 4) * 40 + Math.sin(a / 63 - k) * 16 + jitter - slope;
      ridge += `L${a} ${Math.min(470, Math.floor(height))}`;
    }
    art += path(color, ridge + "L720 485Z");
  });
  art += path("url(#sea)", bar(0, 478, 720, 242));
  let bright = "",
    shadow = "",
    reflection = "";
  for (let i = 0; i < 450; i++) {
    const a = roll(720),
      depth = roll(242),
      b = Math.floor((depth * depth) / 242);
    const ripple = bar(a, 478 + b, 3 + roll(10 + Math.floor(b / 6)), 1 + roll(3));
    if (Math.abs(a - x) < roll(45 + Math.floor(b / 3))) reflection += ripple;
    else if (i % 2) bright += ripple;
    else shadow += ripple;
  }
  art +=
    path("#ffd6cd", bright, 0.3) + path("#142354", shadow, 0.32) + path("#ffe3ae", reflection, 0.8);
  art += path("#0e1938", "M0 416q56 12 123 57l114 11L0 494ZM720 411l-72 29-59 36-68 10 199 6Z");
  art += path(
    "#111934",
    "M252 545h110l-15 13h-82ZM280 527h53v17h-53ZM286 517h27v11h-27ZM300 488h3v35h-3Z",
  );
  let lamps = bar(302, 491, 3, 3),
    wake = "";
  for (let a = 284; a < 332; a += 10) lamps += bar(a, 532, 6, 5);
  for (let i = 0; i < 34; i++) wake += bar(286 + roll(41), 561 + roll(50), 2 + roll(10), 1);
  art += path("#ffce87", lamps) + path("#ffc598", wake, 0.55);
  let pines = "";
  for (let i = 0; i < 24; i++) {
    const edge = roll(168),
      a = i % 2 ? edge : 720 - edge,
      h = Math.floor(((203 - edge) * (50 + roll(82))) / 100);
    pines += bar(a, 726 - h, 2, h);
    for (let b = 0; b < h; b += 10) {
      const w = 3 + Math.floor((b * (10 + roll(16))) / 100);
      pines += `M${a} ${704 - h + b}l${w} 30l-${w} -6l-${w} 6Z`;
    }
  }
  art += path("#080f28", pines);
  art += path(
    "#fff6da",
    "M137 244Q196 217 247 249Q284 200 363 208Q299 217 249 272Q211 233 137 244ZM332 164Q351 157 367 167Q382 152 399 155Q383 158 367 175Q353 163 332 164Z",
  );
  return seed & 1 ? `<g transform="translate(720 0) scale(-1 1)">${art}</g>` : art;
}

function poster({ seed, palette, x, y, radius }: Spec) {
  if (palette.style === "harbor") return "";
  const roll = random(seed ^ 0x9e3779b9);
  let art = path(palette.paper, bar(0, 0, 720, 720)) + disc(palette.sun, x, y, radius);
  if (palette.style === "palm") {
    for (let i = 0; i < 13; i++)
      art += path(palette.paper, bar(0, y + 12 + i * 17, 720, 1 + Math.floor(i * 1.5)));
    art += path("#102939", "M-95 378Q386 380 700 727Q225 771 -95 616Z");
    for (let i = 0; i < 26; i++) {
      const h = 330 + roll(490),
        w = 42 + roll(78);
      const leaf = `M0 0Q-${w} -${Math.floor(h * 0.65)} 0 -${h}Q${w} -${Math.floor(h * 0.56)} 0 0Z`;
      art += `<g transform="translate(700 727) rotate(${i * 4 - 80})">${path(i % 2 ? "#103e38" : "#102939", leaf)}</g>`;
    }
  } else {
    const tilt = roll(20) - 32;
    for (let i = 0; i < 14; i++) {
      const wave = path(palette.waves[i % 2]!, "M-702 100Q-282 -278 0 -20T700 -10L700 810H-702Z");
      art += `<g transform="translate(${354 + i * 2} ${y + 32 + i * 23}) rotate(${tilt + i * 5})">${wave}</g>`;
    }
  }
  return art;
}

// A small repeat gives the paper a tooth without a noise filter or a bitmap dependency.
function paperGrain() {
  const roll = random(173);
  let grain = "";
  for (let i = 0; i < 128; i++) grain += bar(roll(72), roll(72), 1 + roll(3), 1);
  return (
    `<defs><pattern id="grain" patternUnits="userSpaceOnUse" width="72" height="72">${path("#fff", grain, 0.13)}<g transform="translate(2 2)">${path("#111934", grain, 0.1)}</g></pattern></defs>` +
    path("url(#grain)", bar(0, 0, 720, 720))
  );
}
const texture = paperGrain();

function compactCoverArtSvg(spec: Spec, input: CoverInput, size: number) {
  const hue = spec.hue;
  const name = (input.album || input.title || "Grace")
    .replace(/[\u0000-\u001f\ud800-\udfff\ufffe\uffff]/gu, " ")
    .trim();
  const first = Array.from(name)[0] ?? "G";
  const initial = first
    .toUpperCase()
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const cx = Math.round((spec.x * 72) / 720);
  const cy = Math.round((spec.y * 72) / 720);
  const r = Math.round((spec.radius * 72) / 720);
  const top = `hsl(${hue},42%,28%)`;
  const bottom = `hsl(${hue},46%,12%)`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 72 72">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0" stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/>` +
    `</linearGradient></defs><rect width="72" height="72" fill="url(#g)"/>` +
    `<circle cx="${cx}" cy="${cy}" r="${r}" fill="hsl(${hue},58%,72%)"/>` +
    `<text x="7" y="59" fill="hsl(${hue},45%,95%)" font-family="Georgia,serif" font-size="40" font-style="italic">${initial}</text></svg>`
  );
}

export function renderCoverArtSvg(input: CoverInput & { size?: number; compact?: boolean }) {
  const spec = coverArtSpec(input);
  const {
    style,
    palette: { ink },
  } = spec;
  const size =
    input.size && Number.isFinite(input.size)
      ? Math.max(1, Math.min(4096, Math.round(input.size)))
      : input.compact
        ? 128
        : 720;
  if (input.compact) return compactCoverArtSvg(spec, input, size);
  const name = input.album || input.title || "Grace";
  let art = style === "harbor" ? harbor(spec) : poster(spec);
  if (style === "harbor") {
    art +=
      lettering(name, ink, 40, 96, 67, 635) +
      lettering((input.artist ?? "").toUpperCase(), ink, 46, 142, 18, 610, true);
  } else if (style === "palm") {
    const split = name.indexOf(" ");
    if (split > 0) art += lettering(name.slice(0, split), ink, 34, 511, 124, 584);
    art += lettering(name.slice(split + 1), ink, 54, 631, 125, 600);
  } else {
    art += lettering(name, ink, 46, 100, 79, 620);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 720 720">${art}${texture}</svg>`;
}
