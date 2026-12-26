import { describe, expect, it } from "vite-plus/test";
import { parseGraceDeepLink } from "./deepLink.logic.ts";

describe("parseGraceDeepLink", () => {
  it("parses grace://memory/<id> deep links", () => {
    expect(parseGraceDeepLink("grace://memory/mem_123-abc")).toEqual({
      kind: "memory",
      memoryId: "mem_123-abc",
    });
    expect(parseGraceDeepLink("grace://memory/mem%20with%20space%2Fslash")).toEqual({
      kind: "memory",
      memoryId: "mem with space/slash",
    });
    expect(parseGraceDeepLink("grace://memory/mem_456/")).toEqual({
      kind: "memory",
      memoryId: "mem_456",
    });
  });

  it("parses grace://memory?id=<id> deep links", () => {
    expect(parseGraceDeepLink("grace://memory?id=mem_789")).toEqual({
      kind: "memory",
      memoryId: "mem_789",
    });
  });

  it("parses grace://search?q=<query> fallback deep links", () => {
    expect(parseGraceDeepLink("grace://search?q=Sugarcoat%20KISS%20OF%20LIFE")).toEqual({
      kind: "search",
      initialQuery: "Sugarcoat KISS OF LIFE",
    });
    expect(parseGraceDeepLink("grace://search?q=Sugarcoat+Natty")).toEqual({
      kind: "search",
      initialQuery: "Sugarcoat Natty",
    });
  });

  it("ignores pairing, auth, empty, and non-grace URLs", () => {
    expect(parseGraceDeepLink("grace://pair?code=ABCD-1234")).toBeNull();
    expect(parseGraceDeepLink("grace://auth/callback?token=grc_1")).toBeNull();
    expect(parseGraceDeepLink("grace://memory/")).toBeNull();
    expect(parseGraceDeepLink("grace://memory?id=%20%20")).toBeNull();
    expect(parseGraceDeepLink("grace://search?q=")).toBeNull();
    expect(parseGraceDeepLink("grace://memory/%E0%A4%A")).toBeNull();
    expect(parseGraceDeepLink("https://grace.c-137.me/memory/mem_123")).toBeNull();
  });
});
