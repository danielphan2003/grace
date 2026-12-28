import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as CoverStorage from "./CoverStorage.ts";
import * as CoverVariants from "./CoverVariants.ts";

const pngHeader = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
};

describe("@grace/server/library/CoverResolution", () => {
  it("parses 2048 and 3000 cover width tiers", () => {
    expect(CoverVariants.CANONICAL_COVER_MAX_WIDTH).toBe(3000);
    expect(CoverVariants.parseCoverWidth("512")).toBe(512);
    expect(CoverVariants.parseCoverWidth("1024")).toBe(1024);
    expect(CoverVariants.parseCoverWidth("1500")).toBe(2048);
    expect(CoverVariants.parseCoverWidth("2048")).toBe(2048);
    expect(CoverVariants.parseCoverWidth("3000")).toBe(3000);
    expect(CoverVariants.parseCoverWidth("4096")).toBe(3000);
  });

  it("only replaces a canonical cover when the source has more pixels", () => {
    expect(CoverVariants.shouldReplaceCanonicalCover(undefined, pngHeader(3000, 3000))).toBe(false);
    expect(
      CoverVariants.shouldReplaceCanonicalCover(
        { width: 3000, height: 3000 },
        pngHeader(1024, 1024),
      ),
    ).toBe(false);
    expect(
      CoverVariants.shouldReplaceCanonicalCover(
        { width: 1024, height: 1024 },
        pngHeader(3000, 3000),
      ),
    ).toBe(true);
    expect(
      CoverVariants.shouldReplaceCanonicalCover(
        { width: 3000, height: 3000 },
        pngHeader(1500, 1500),
      ),
    ).toBe(false);
    // Manual metadata selection may replace an equal-resolution different cover.
    expect(
      CoverVariants.shouldReplaceCanonicalCover(
        { width: 1000, height: 1000 },
        pngHeader(1000, 1000),
        { allowEqual: true },
      ),
    ).toBe(true);
    expect(
      CoverVariants.shouldReplaceCanonicalCover(
        { width: 1000, height: 1000 },
        pngHeader(1000, 1000),
      ),
    ).toBe(false);
    // Explicit manual selection may replace a larger wrong cover with a smaller correct cover.
    expect(
      CoverVariants.shouldReplaceCanonicalCover(
        { width: 2600, height: 2560 },
        pngHeader(621, 620),
        { allowEqual: true, allowLower: true, replaceUnknown: true },
      ),
    ).toBe(true);
    expect(
      CoverVariants.shouldReplaceCanonicalCover(
        { width: 2600, height: 2560 },
        pngHeader(621, 620),
        { allowEqual: true, replaceUnknown: true },
      ),
    ).toBe(false);
  });

  it.effect("upgrades an existing smaller canonical cover to a fresh hash", () =>
    Effect.gen(function* () {
      const source = new Uint8Array(32);
      source.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      const view = new DataView(source.buffer);
      view.setUint32(16, 3000, false);
      view.setUint32(20, 3000, false);
      const covers = new Map<string, { readonly width: number; readonly height: number }>();
      const inserted: Array<string> = [];
      const replaced: Array<string> = [];
      const store = {
        getCoverMeta: (hash: string) => {
          const meta = covers.get(hash);
          return Effect.succeed(meta === undefined ? Option.none() : Option.some(meta));
        },
        upsertCover: (input: { readonly hash: string }) =>
          Effect.sync(() => {
            inserted.push(input.hash);
            covers.set(input.hash, { width: 3000, height: 3000 });
          }),
        replaceCover: (input: { readonly hash: string }) =>
          Effect.sync(() => {
            replaced.push(input.hash);
            covers.set(input.hash, { width: 3000, height: 3000 });
          }),
      } as never;
      const first = yield* CoverStorage.storeCanonicalCoverFromSource(store, source, "image/png");
      expect(first.length).toBe(24);
      expect(inserted).toContain(first);

      // If the legacy cover already exists under the source hash at 1024px, the upgrade gets a new URL hash.
      const sourceHash = first;
      covers.set(sourceHash, { width: 1024, height: 1024 });
      const upgraded = yield* CoverStorage.storeCanonicalCoverFromSource(
        store,
        source,
        "image/png",
      );
      expect(upgraded).not.toBe(sourceHash);
      expect(inserted.concat(replaced)).toContain(upgraded);
    }),
  );
});
