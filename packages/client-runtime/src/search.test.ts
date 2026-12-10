import { describe, expect, it } from "@effect/vitest";

import { buildFtsPrefixQuery, foldSearchText, nextReconnectDelayMs } from "./index.ts";

describe("@grace/client-runtime search and reconnect", () => {
  it("folds diacritics, stroke letters, and curly quotes consistently", () => {
    expect(foldSearchText("Café del Mar")).toBe("cafe del mar");
    expect(foldSearchText("Đêm Đông Hà Nội")).toBe("dem dong ha noi");
    expect(foldSearchText("Łódź & Søren")).toBe("lodz & soren");
    expect(foldSearchText("İstanbul Diyarbakır")).toBe("istanbul diyarbakir");
    expect(foldSearchText("Große Straße")).toBe("grosse strasse");
    expect(foldSearchText("Don’t Look ‘Back’")).toBe("don't look 'back'");
    expect(foldSearchText("  “Tau   Ceti”  ")).toBe('"tau ceti"');
  });

  it("builds safe FTS5 prefix queries from folded terms", () => {
    expect(buildFtsPrefixQuery("")).toBe("");
    expect(buildFtsPrefixQuery('   "" ---  ')).toBe("");
    expect(buildFtsPrefixQuery("Đêm Café")).toBe('"dem"* AND "cafe"*');
    expect(buildFtsPrefixQuery('O’Connor "Live"')).toBe('"o\'connor"* AND "live"*');
    expect(buildFtsPrefixQuery("星を聴く")).toBe('"星を聴く"*');
  });

  it("computes deterministic exponential backoff capped at 300000ms", () => {
    expect(nextReconnectDelayMs(0)).toBe(1_000);
    expect(nextReconnectDelayMs(-3)).toBe(1_000);
    expect(nextReconnectDelayMs(1)).toBe(2_000);
    expect(nextReconnectDelayMs(2)).toBe(4_000);
    expect(nextReconnectDelayMs(0, 0)).toBe(1_000);
    expect(nextReconnectDelayMs(0, 1)).toBe(1_250);
    expect(nextReconnectDelayMs(0, 0.5)).toBe(1_125);
    expect(nextReconnectDelayMs(2, 2)).toBe(5_000);
    expect(nextReconnectDelayMs(12, 0)).toBe(300_000);
    expect(nextReconnectDelayMs(12, 1)).toBe(300_000);
    expect(nextReconnectDelayMs(Number.NaN, Number.NaN)).toBe(1_000);
  });
});
