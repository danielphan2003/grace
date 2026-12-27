// @effect-diagnostics nodeBuiltinImport:off -- hashes fetched cover bytes and stores canonical cover assets.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as LibraryStore from "./LibraryStore.ts";
import * as CoverVariants from "./CoverVariants.ts";

const contentHash = (bytes: Uint8Array, suffix = ""): string =>
  NodeCrypto.createHash("sha256").update(bytes).update(suffix).digest("hex").slice(0, 24);

/**
 * Stores a fetched cover and returns the cover hash that tracks should reference.
 * Re-picking a higher-resolution source replaces an older smaller canonical cover with a
 * content-derived hash so clients and HTTP caches see a new cover URL.
 */
export const storeCanonicalCoverFromSource = Effect.fn(
  "CoverStorage.storeCanonicalCoverFromSource",
)(function* (
  store: LibraryStore.LibraryStore["Service"],
  sourceBytes: Uint8Array,
  sourceMimeType: string,
  options?: {
    readonly deferOptimization?: boolean;
    readonly optimizationDisabled?: boolean;
  },
) {
  const sourceHash = contentHash(sourceBytes);
  const existing = yield* store.getCoverMeta(sourceHash);
  const existingMeta = Option.getOrUndefined(existing);
  const needsUpgrade = CoverVariants.shouldReplaceCanonicalCover(existingMeta, sourceBytes);
  if (Option.isSome(existing) && !needsUpgrade) {
    return sourceHash;
  }

  const optimizationDisabled = options?.optimizationDisabled === true;
  const deferOptimization = options?.deferOptimization ?? true;
  if (optimizationDisabled || deferOptimization) {
    const rawCover = {
      mimeType: sourceMimeType,
      data: sourceBytes,
      sizeBytes: sourceBytes.byteLength,
      optimizeAttempted: !CoverVariants.isCanonicalCoverOptimizable(
        sourceMimeType,
        sourceBytes.byteLength,
      ),
    };
    if (!needsUpgrade) {
      yield* store.upsertCover({ hash: sourceHash, ...rawCover });
      return sourceHash;
    }
    // Derive a fresh hash from the raw source so clients holding the previous cover URL
    // fetch the upgraded image immediately; the background optimizer later replaces the
    // bytes under the same stable hash and bumps the cover content version for ETags.
    const upgradedHash = contentHash(sourceBytes, ":canonical-upgrade");
    const existingUpgraded = yield* store.getCoverMeta(upgradedHash);
    if (Option.isNone(existingUpgraded)) {
      yield* store.upsertCover({ hash: upgradedHash, ...rawCover });
    } else if (
      CoverVariants.shouldReplaceCanonicalCover(
        Option.getOrUndefined(existingUpgraded),
        sourceBytes,
      )
    ) {
      yield* store.replaceCover({ hash: upgradedHash, ...rawCover });
    }
    return upgradedHash;
  }

  const optimized = yield* Effect.promise(() =>
    CoverVariants.optimizeCanonicalCover(sourceBytes, sourceMimeType),
  );
  const cover = {
    mimeType: optimized.mimeType,
    data: optimized.data,
    sizeBytes: optimized.data.byteLength,
    optimizeAttempted: optimized.attempted,
  };
  if (!needsUpgrade) {
    yield* store.upsertCover({ hash: sourceHash, ...cover });
    return sourceHash;
  }
  // Derive a fresh hash even when the optimized bytes equal the raw source bytes so
  // clients holding the previous 1024px cover URL always fetch the upgraded image.
  const upgradedHash = contentHash(optimized.data, ":canonical-upgrade");
  const existingUpgraded = yield* store.getCoverMeta(upgradedHash);
  if (Option.isNone(existingUpgraded)) {
    yield* store.upsertCover({ hash: upgradedHash, ...cover });
  } else if (
    CoverVariants.shouldReplaceCanonicalCover(Option.getOrUndefined(existingUpgraded), sourceBytes)
  ) {
    yield* store.replaceCover({ hash: upgradedHash, ...cover });
  }
  return upgradedHash;
});
