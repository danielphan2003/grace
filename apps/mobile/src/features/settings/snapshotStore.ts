export interface SnapshotStore<T> {
  emit(next: T): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): T;
  hasListeners(): boolean;
}

export function createSnapshotStore<T>(
  initial: T,
  options: {
    readonly onFirstListener?: () => void;
    readonly onLastListener?: () => void;
  } = {},
): SnapshotStore<T> {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    emit(next: T): void {
      snapshot = next;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      if (listeners.size === 1) {
        options.onFirstListener?.();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          options.onLastListener?.();
        }
      };
    },
    getSnapshot(): T {
      return snapshot;
    },
    hasListeners(): boolean {
      return listeners.size > 0;
    },
  };
}
