import { useRef, useSyncExternalStore } from "react";

export interface GraceSnapshotStore<Snapshot> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => Snapshot;
}

export function useGraceSnapshotSelector<Snapshot, Selected>(
  store: GraceSnapshotStore<Snapshot>,
  selector: (snapshot: Snapshot) => Selected,
  isEqual: (prev: Selected, next: Selected) => boolean = Object.is,
): Selected {
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;

  const cacheRef = useRef<{
    snapshot: Snapshot;
    selector: (snapshot: Snapshot) => Selected;
    selected: Selected;
  } | null>(null);
  const getSelected = (): Selected => {
    const snapshot = store.getSnapshot();
    const activeSelector = selectorRef.current;
    const cached = cacheRef.current;
    if (cached !== null && cached.snapshot === snapshot && cached.selector === activeSelector) {
      return cached.selected;
    }
    const next = activeSelector(snapshot);
    if (cached !== null && isEqualRef.current(cached.selected, next)) {
      cacheRef.current = { snapshot, selector: activeSelector, selected: cached.selected };
      return cached.selected;
    }
    cacheRef.current = { snapshot, selector: activeSelector, selected: next };
    return next;
  };
  return useSyncExternalStore(store.subscribe, getSelected);
}
