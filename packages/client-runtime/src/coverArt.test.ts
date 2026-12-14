import { describe, expect, it } from "@effect/vitest";

import { coverArtHue, coverArtSpec, renderCoverArtSvg } from "./index.ts";

describe("record sleeves", () => {
  it.each([
    ["Still Waters", "Minh An", 2099245816, "harbor", 232, 510, 272, 120],
    ["Đón nắng", "Linh Chi", 1761816735, "palm", 13, 231, 282, 218],
    ["青の時間", "水野 凛", 2346296631, "tide", 222, 407, 358, 241],
    ["Paper Sun", "June Ash", 2170073063, "tide", 6, 389, 366, 250],
    ["Field Notes", "Lena Park", 396309476, "palm", 347, 183, 262, 210],
    ["Bên thềm", "Hải Anh", 1373174336, "harbor", 173, 478, 273, 92],
  ] as const)(
    "keeps the palette and disc geometry of %s",
    (album, artist, seed, style, hue, x, y, radius) => {
      const input = { album, artist };
      const spec = coverArtSpec(input);
      expect(spec).toMatchObject({ seed, style, hue, x, y, radius });
      expect(coverArtHue(album, artist)).toBe(hue);
      const svg = renderCoverArtSvg(input);
      expect(svg).toContain(
        `<circle fill="${spec.palette.sun}" cx="${x}" cy="${y}" r="${radius}"/>`,
      );
      expect(svg).toBe(renderCoverArtSvg({ ...input, title: "Other track" }));
      expect(svg).toBe(renderCoverArtSvg(input));
    },
  );

  it("seeds untitled records by track and hashes surrogate pairs as two UTF-16 units", () => {
    const single = { album: "", artist: "A 🌒", title: "Late ⛵" };
    expect(coverArtSpec(single)).toMatchObject({
      seed: 2370558007,
      hue: 222,
      x: 331,
      y: 408,
      radius: 235,
    });
    expect(renderCoverArtSvg(single)).not.toBe(renderCoverArtSvg({ ...single, title: "Early" }));
    expect(coverArtSpec({ album: "Paper Sun" }).seed).not.toBe(
      coverArtSpec({ album: "Paper Sun", artist: "June Ash" }).seed,
    );
  });

  it("produces a self-contained SVG and confines untrusted metadata to XML text", () => {
    const svg = renderCoverArtSvg({ album: "<&></text><script>\u0000\ud800", size: 128 });
    expect(svg).toMatch(
      /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="128" height="128" viewBox="0 0 720 720">.*<\/svg>$/,
    );
    expect(svg).toContain("&lt;&amp;&gt;&lt;/text&gt;&lt;script&gt;");
    expect(svg).not.toMatch(/<script|href=|\u0000|\ud800|NaN|undefined|Infinity/);
    for (const [, id] of svg.matchAll(/url\(#(\w+)\)/g)) expect(svg).toContain(`id="${id}"`);
    expect(renderCoverArtSvg({ album: "Grace", size: NaN })).toBe(
      renderCoverArtSvg({ album: "Grace" }),
    );
  });
});
