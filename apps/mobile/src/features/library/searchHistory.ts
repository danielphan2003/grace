import { useSyncExternalStore } from "react";
import { createNativeStorageHost } from "../../platform/native.ts";
import {
  clearSearchHistory,
  readSearchHistory,
  recordSearchQuery,
  removeSearchQuery,
} from "./searchHistory.logic.ts";

let snapshot: ReadonlyArray<string> | undefined;
const listeners = new Set<() => void>();

function getSnapshot(): ReadonlyArray<string> {
  snapshot ??= readSearchHistory(createNativeStorageHost());
  return snapshot;
}

function publish(next: ReadonlyArray<string>): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

export function useSearchHistory(): ReadonlyArray<string> {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, getSnapshot);
}

export function rememberSearch(query: string): void {
  publish(recordSearchQuery(createNativeStorageHost(), query));
}

export function forgetSearch(query: string): void {
  publish(removeSearchQuery(createNativeStorageHost(), query));
}

export function forgetAllSearches(): void {
  clearSearchHistory(createNativeStorageHost());
  publish([]);
}
