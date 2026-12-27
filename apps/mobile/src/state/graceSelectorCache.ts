import type { GraceClientSnapshot } from "@grace/client-runtime";

export interface GraceSelectorCacheRef<T> {
  current: {
    snapshot: GraceClientSnapshot;
    selector: (snapshot: GraceClientSnapshot) => T;
    selected: T;
  } | null;
}

export function selectGraceSnapshot<T>(
  cacheRef: GraceSelectorCacheRef<T>,
  snapshot: GraceClientSnapshot,
  selector: (snapshot: GraceClientSnapshot) => T,
  isEqual: (prev: T, next: T) => boolean,
): T {
  const cached = cacheRef.current;
  if (cached !== null && cached.snapshot === snapshot && cached.selector === selector) {
    return cached.selected;
  }
  const next = selector(snapshot);
  if (cached !== null && isEqual(cached.selected, next)) {
    cached.snapshot = snapshot;
    cached.selector = selector;
    return cached.selected;
  }
  cacheRef.current = { snapshot, selector, selected: next };
  return next;
}
