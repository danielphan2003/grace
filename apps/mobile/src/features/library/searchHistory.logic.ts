import type { GraceStorageHost } from "@grace/client-runtime";

const SEARCH_HISTORY_KEY = "grace.search.history.v1";
const MAX_SEARCH_HISTORY = 1_000;
const MAX_QUERY_LENGTH = 200;

export function readSearchHistory(storage: GraceStorageHost): ReadonlyArray<string> {
  try {
    const value: unknown = JSON.parse(storage.getItem(SEARCH_HISTORY_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    const result: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
      if (typeof item !== "string") continue;
      const query = item.trim();
      const key = query.toLocaleLowerCase();
      if (!query || query.length > MAX_QUERY_LENGTH || seen.has(key)) continue;
      seen.add(key);
      result.push(query);
      if (result.length === MAX_SEARCH_HISTORY) break;
    }
    return result;
  } catch {
    return [];
  }
}

export function recordSearchQuery(storage: GraceStorageHost, query: string): ReadonlyArray<string> {
  const trimmed = query.trim();
  const previous = readSearchHistory(storage);
  if (!trimmed || trimmed.length > MAX_QUERY_LENGTH) return previous;
  const key = trimmed.toLocaleLowerCase();
  const next = [trimmed, ...previous.filter((item) => item.toLocaleLowerCase() !== key)].slice(
    0,
    MAX_SEARCH_HISTORY,
  );
  try {
    storage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(next));
  } catch {
    // A storage failure must not prevent the user from opening a search result.
  }
  return next;
}

export function clearSearchHistory(storage: GraceStorageHost): void {
  storage.removeItem(SEARCH_HISTORY_KEY);
}

export function removeSearchQuery(storage: GraceStorageHost, query: string): ReadonlyArray<string> {
  const key = query.toLocaleLowerCase();
  const next = readSearchHistory(storage).filter((item) => item.toLocaleLowerCase() !== key);
  storage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(next));
  return next;
}
