import { describe, expect, it } from "vite-plus/test";
import { evaluateGlassPixel, roundedBoxSdf } from "./MaterialGlass.tsx";

describe("MaterialGlass shader port", () => {
  it("computes rounded box SDF inside, on edge, and outside", () => {
    const inside = roundedBoxSdf(100, 32, 100, 32, 100, 32, 24);
    expect(inside.dist).toBeLessThan(0);

    const rightEdge = roundedBoxSdf(200, 32, 100, 32, 100, 32, 24);
    expect(Math.abs(rightEdge.dist)).toBeLessThan(0.01);
    expect(rightEdge.gx).toBeCloseTo(1, 3);
    expect(rightEdge.gy).toBeCloseTo(0, 3);

    const outside = roundedBoxSdf(210, 32, 100, 32, 100, 32, 24);
    expect(outside.dist).toBeGreaterThan(0);
  });

  it("keeps the flat interior neutral and bends rays inward on the bevel", () => {
    const center = evaluateGlassPixel(150, 32, 300, 64, 24);
    expect(center.bendX).toBe(0);
    expect(center.bendY).toBe(0);
    expect(center.specular).toBe(0);
    expect(center.coverage).toBe(1);

    const leftRim = evaluateGlassPixel(2, 32, 300, 64, 24);
    expect(leftRim.bendX).toBeGreaterThan(0);
    expect(leftRim.specular).toBeGreaterThan(0);

    const rightRim = evaluateGlassPixel(298, 32, 300, 64, 24);
    expect(rightRim.bendX).toBeLessThan(0);
    expect(rightRim.specular).toBeGreaterThan(0);

    const topRim = evaluateGlassPixel(150, 2, 300, 64, 24);
    expect(topRim.bendY).toBeGreaterThan(0);
  });

  it("peaks diagonal Fresnel specular stronger than cardinal edges", () => {
    const cardinal = evaluateGlassPixel(2, 32, 300, 64, 24);
    // Corner at 45 degrees along the top-left rounded arc (center at (24, 24), radius 24).
    const diagX = 24 - Math.SQRT1_2 * 22.5;
    const diagY = 24 - Math.SQRT1_2 * 22.5;
    const diagonal = evaluateGlassPixel(diagX, diagY, 300, 64, 24);
    expect(diagonal.specular).toBeGreaterThan(cardinal.specular);
  });
});
