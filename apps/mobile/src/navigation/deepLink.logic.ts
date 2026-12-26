export type GraceDeepLink =
  | { readonly kind: "memory"; readonly memoryId: string }
  | { readonly kind: "search"; readonly initialQuery: string };

function safeDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function parseQueryParam(query: string, key: string): string | null {
  for (const part of query.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    if (rawKey !== key) continue;
    const rawVal = eq >= 0 ? part.slice(eq + 1) : "";
    const decoded = safeDecode(rawVal.replaceAll("+", " "));
    if (decoded === null) return null;
    const trimmed = decoded.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

/**
 * Parses internal `grace://` navigation deep links (for example from song recognition
 * notifications). Pairing and auth callback URLs return `null` so they continue through
 * their dedicated handlers.
 */
export function parseGraceDeepLink(rawUrl: string): GraceDeepLink | null {
  const trimmed = rawUrl.trim();
  if (!trimmed.toLowerCase().startsWith("grace://")) return null;

  const rest = trimmed.slice("grace://".length);
  const hashIdx = rest.indexOf("#");
  const withoutHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  const queryIdx = withoutHash.indexOf("?");
  const authorityAndPath = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  const query = queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : "";

  const slashIdx = authorityAndPath.indexOf("/");
  const host = (slashIdx >= 0 ? authorityAndPath.slice(0, slashIdx) : authorityAndPath)
    .trim()
    .toLowerCase();
  const rawPath = slashIdx >= 0 ? authorityAndPath.slice(slashIdx + 1) : "";

  if (host === "memory") {
    const pathSegment = rawPath.replace(/^\/+|\/+$/g, "");
    const decodedPath = pathSegment ? safeDecode(pathSegment)?.trim() : null;
    const memoryId = decodedPath || parseQueryParam(query, "id");
    if (!memoryId) return null;
    return { kind: "memory", memoryId };
  }

  if (host === "search") {
    const initialQuery = parseQueryParam(query, "q");
    if (!initialQuery) return null;
    return { kind: "search", initialQuery };
  }

  return null;
}
