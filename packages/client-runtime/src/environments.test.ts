import { describe, expect, it } from "@effect/vitest";
import { TrackId, UserId } from "@grace/contracts";

import {
  encodeTrackRef,
  generateRelayKey,
  GraceApiClient,
  LOCAL_ENVIRONMENT_CAPABILITIES,
  LOCAL_ENVIRONMENT_ID,
  mergeEnvironmentCapabilities,
  normalizeServerUrl,
  parseEnvironmentCapabilities,
  parseTrackRef,
  parseWsServerMessage,
  readEnvironmentFilter,
  readLinkedEnvironments,
  removeLinkedEnvironment,
  scopedStorageKey,
  STORAGE_KEY_ENVIRONMENT_FILTER,
  STORAGE_KEY_LINKED_ENVIRONMENTS,
  upsertLinkedEnvironment,
  writeEnvironmentFilter,
  writeLinkedEnvironments,
  type EnvironmentCapabilities,
  type GraceHttpHost,
  type GraceHttpRequestInit,
  type GraceHttpResponse,
  type GraceStorageHost,
  type LinkedEnvironmentConfig,
} from "./index.ts";

const FIXED_TS_MS = 1_796_880_000_000;

const makeStorage = (initial?: Record<string, string>): GraceStorageHost => {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
};

const makeCapabilities = (
  overrides?: Partial<Omit<EnvironmentCapabilities, "features">> & {
    readonly features?: Partial<EnvironmentCapabilities["features"]>;
  },
): EnvironmentCapabilities => ({
  environmentId: overrides?.environmentId ?? "env_home",
  name: overrides?.name ?? "Home Server",
  kind: overrides?.kind ?? "remote",
  version: overrides?.version ?? "1.2.0",
  features: {
    streaming: true,
    transcode: true,
    liveSync: true,
    acquisition: false,
    sonicRadio: false,
    scan: true,
    openSubsonic: true,
    ...overrides?.features,
  },
});

const makeQueuePayload = () => ({
  userId: UserId.make("usr_1"),
  trackIds: [TrackId.make("trk_1")],
  currentIndex: 0,
  positionMs: 1_200,
  isPlaying: false,
  revision: 3,
  membershipRevision: 2,
  updatedAtMs: FIXED_TS_MS,
});

const makeJsonResponse = (body: unknown, status = 200): GraceHttpResponse => {
  const textBody = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => textBody,
  };
};

describe("@grace/client-runtime environments", () => {
  it("parses valid local and remote capabilities and rejects invalid payloads", () => {
    expect(parseEnvironmentCapabilities(LOCAL_ENVIRONMENT_CAPABILITIES)).toEqual(
      LOCAL_ENVIRONMENT_CAPABILITIES,
    );

    const remote = makeCapabilities();
    expect(parseEnvironmentCapabilities(remote)).toEqual(remote);

    const relayed = {
      ...remote,
      relay: {
        relayUrl: "https://relay.c-137.me",
        nodeId: "node_home",
      },
    };
    expect(parseEnvironmentCapabilities(relayed)).toEqual(relayed);

    const invalidInputs: Array<unknown> = [
      null,
      undefined,
      "remote",
      [],
      { ...remote, environmentId: "" },
      { ...remote, name: 42 },
      { ...remote, kind: "cloud" },
      { ...remote, version: "" },
      { ...remote, features: null },
      { ...remote, features: { ...remote.features, streaming: "yes" } },
      { ...remote, relay: { relayUrl: "", nodeId: "node_home" } },
      { ...remote, relay: { relayUrl: "https://relay.c-137.me", nodeId: "" } },
      {
        ...remote,
        features: {
          streaming: true,
          transcode: true,
          liveSync: true,
          acquisition: false,
          sonicRadio: false,
          scan: true,
        },
      },
    ];
    for (const invalid of invalidInputs) {
      expect(() => parseEnvironmentCapabilities(invalid)).toThrow("Invalid capabilities payload");
    }
  });

  it("validates Hello WS messages with and without optional environmentId and capabilities", () => {
    const baseHello = {
      _tag: "Hello",
      user: {
        id: UserId.make("usr_1"),
        username: "daniel",
        displayName: "Daniel",
        role: "admin",
      },
      syncCursor: 10,
      queue: makeQueuePayload(),
    };

    expect(parseWsServerMessage(baseHello)).toEqual(baseHello);

    const caps = makeCapabilities();
    const enrichedHello = {
      ...baseHello,
      environmentId: "env_home",
      capabilities: caps,
    };
    expect(parseWsServerMessage(enrichedHello)).toEqual(enrichedHello);

    expect(() => parseWsServerMessage({ ...baseHello, environmentId: "" })).toThrow(
      "Invalid Hello frame",
    );
    expect(() => parseWsServerMessage({ ...baseHello, environmentId: 123 })).toThrow(
      "Invalid Hello frame",
    );
    expect(() =>
      parseWsServerMessage({
        ...baseHello,
        capabilities: { ...caps, kind: "invalid" },
      }),
    ).toThrow("Invalid capabilities payload");
  });

  it("merges capabilities across environments using logical OR", () => {
    expect(mergeEnvironmentCapabilities([])).toEqual({
      streaming: false,
      transcode: false,
      liveSync: false,
      acquisition: false,
      sonicRadio: false,
      scan: false,
      openSubsonic: false,
    });

    const envA = makeCapabilities({
      environmentId: "a",
      features: {
        streaming: true,
        transcode: false,
        liveSync: false,
        acquisition: false,
        sonicRadio: false,
        scan: false,
        openSubsonic: false,
      },
    });
    const envB = makeCapabilities({
      environmentId: "b",
      features: {
        streaming: false,
        transcode: true,
        liveSync: false,
        acquisition: true,
        sonicRadio: true,
        scan: false,
        openSubsonic: false,
      },
    });

    expect(mergeEnvironmentCapabilities([LOCAL_ENVIRONMENT_CAPABILITIES, envA, envB])).toEqual({
      streaming: true,
      transcode: true,
      liveSync: false,
      acquisition: true,
      sonicRadio: true,
      scan: false,
      openSubsonic: false,
    });
  });

  it("encodes and parses track refs safely including colons in track IDs and env IDs", () => {
    const simpleRef = encodeTrackRef(LOCAL_ENVIRONMENT_ID, "trk_123");
    expect(parseTrackRef(simpleRef)).toEqual({
      environmentId: "local",
      trackId: "trk_123",
    });

    const colonTrackRef = encodeTrackRef("env_home", "sub:artist:track:999");
    expect(parseTrackRef(colonTrackRef)).toEqual({
      environmentId: "env_home",
      trackId: "sub:artist:track:999",
    });

    const colonEnvRef = encodeTrackRef("env:100%", "trk:a:b");
    expect(parseTrackRef(colonEnvRef)).toEqual({
      environmentId: "env:100%",
      trackId: "trk:a:b",
    });

    expect(parseTrackRef("legacy_bare_id")).toEqual({
      environmentId: LOCAL_ENVIRONMENT_ID,
      trackId: "legacy_bare_id",
    });

    expect(() => encodeTrackRef("", "trk_1")).toThrow("Invalid track reference");
    expect(() => encodeTrackRef("env_1", "")).toThrow("Invalid track reference");
    expect(() => parseTrackRef("")).toThrow("Invalid track reference");
    expect(() => parseTrackRef(":trk_1")).toThrow("Invalid track reference");
    expect(() => parseTrackRef("env_1:")).toThrow("Invalid track reference");
  });

  it("normalizes server URLs and scopes storage keys cleanly", () => {
    expect(normalizeServerUrl("  https://grace.c-137.me///  ")).toBe("https://grace.c-137.me");
    expect(normalizeServerUrl("http://localhost:3000/")).toBe("http://localhost:3000");
    expect(normalizeServerUrl("   ")).toBe("");

    const k1 = scopedStorageKey("env_a", "grace.catalog.v1");
    const k2 = scopedStorageKey("env_b", "grace.catalog.v1");
    expect(k1).not.toBe(k2);
    expect(scopedStorageKey("a:b", "c")).not.toBe(scopedStorageKey("a", "b:c"));
  });

  it("upserts and removes linked environments by id or normalized serverUrl", () => {
    const first: LinkedEnvironmentConfig = {
      id: "env_1",
      name: "Home",
      serverUrl: "https://grace.c-137.me///",
      authKind: "bearer",
      token: "tok_1",
      addedAtMs: FIXED_TS_MS,
    };
    const second: LinkedEnvironmentConfig = {
      id: "env_2",
      name: "Studio",
      serverUrl: "https://studio.example.com",
      authKind: "bearer",
      addedAtMs: FIXED_TS_MS + 1_000,
    };

    const added = upsertLinkedEnvironment(upsertLinkedEnvironment([], first), second);
    expect(added).toHaveLength(2);
    expect(added[0]?.serverUrl).toBe("https://grace.c-137.me");

    const updatedByUrl = upsertLinkedEnvironment(added, {
      id: "env_home_new",
      name: "Home Renamed",
      serverUrl: "https://grace.c-137.me/",
      authKind: "bearer",
      token: "tok_2",
      addedAtMs: FIXED_TS_MS + 2_000,
    });
    expect(updatedByUrl).toHaveLength(2);
    expect(updatedByUrl[0]).toEqual({
      id: "env_home_new",
      name: "Home Renamed",
      serverUrl: "https://grace.c-137.me",
      authKind: "bearer",
      token: "tok_2",
      addedAtMs: FIXED_TS_MS + 2_000,
    });

    const updatedById = upsertLinkedEnvironment(updatedByUrl, {
      ...second,
      name: "Studio Moved",
      serverUrl: "https://studio-v2.example.com/",
    });
    expect(updatedById).toHaveLength(2);
    expect(updatedById[1]?.serverUrl).toBe("https://studio-v2.example.com");

    const removed = removeLinkedEnvironment(updatedById, "env_home_new");
    expect(removed).toHaveLength(1);
    expect(removed[0]?.id).toBe("env_2");
  });

  it("round-trips linked environments and filter in storage while ignoring corrupt entries", () => {
    const storage = makeStorage();
    expect(readLinkedEnvironments(storage)).toEqual([]);
    expect(readEnvironmentFilter(storage)).toBe("all");

    const caps = makeCapabilities();
    const relayKey = generateRelayKey((len) => new Uint8Array(len).fill(3));
    const valid: LinkedEnvironmentConfig = {
      id: "env_1",
      name: "Home",
      serverUrl: "https://grace.c-137.me",
      authKind: "bearer",
      token: "grc_access_tok",
      relay: {
        relayUrl: "https://relay.c-137.me",
        nodeId: "node_1",
        e2eeKey: relayKey,
      },
      lastCapabilities: caps,
      addedAtMs: FIXED_TS_MS,
    };

    writeLinkedEnvironments(storage, [valid]);
    expect(readLinkedEnvironments(storage)).toEqual([valid]);

    writeEnvironmentFilter(storage, "env_1");
    expect(readEnvironmentFilter(storage)).toBe("env_1");
    writeEnvironmentFilter(storage, "  ");
    expect(readEnvironmentFilter(storage)).toBe("all");

    const corruptStorage = makeStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: JSON.stringify([
        null,
        { id: "", name: "Bad", serverUrl: "https://a.com", authKind: "bearer", addedAtMs: 1 },
        { id: "x", name: "BadAuth", serverUrl: "https://a.com", authKind: "basic", addedAtMs: 1 },
        {
          id: "x2",
          name: "BadTime",
          serverUrl: "https://a.com",
          authKind: "bearer",
          addedAtMs: -5,
        },
        {
          id: "x3",
          name: "BadRelay",
          serverUrl: "https://grace-relay.local/node_bad",
          authKind: "bearer",
          relay: { relayUrl: "https://relay.c-137.me", nodeId: "node_bad", e2eeKey: "bad" },
          addedAtMs: FIXED_TS_MS,
        },
        {
          id: "env_ok_stale_caps",
          name: "Recovered",
          serverUrl: "https://ok.example.com///",
          authKind: "bearer",
          token: "tok",
          lastCapabilities: { invalid: true },
          addedAtMs: FIXED_TS_MS,
        },
      ]),
      [STORAGE_KEY_ENVIRONMENT_FILTER]: "",
    });

    expect(readLinkedEnvironments(corruptStorage)).toEqual([
      {
        id: "env_ok_stale_caps",
        name: "Recovered",
        serverUrl: "https://ok.example.com",
        authKind: "bearer",
        token: "tok",
        addedAtMs: FIXED_TS_MS,
      },
    ]);
    expect(readEnvironmentFilter(corruptStorage)).toBe("all");

    const brokenJsonStorage = makeStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: "{not-json",
    });
    expect(readLinkedEnvironments(brokenJsonStorage)).toEqual([]);
  });

  it("fetches capabilities via GraceApiClient", async () => {
    const calls: Array<{ readonly url: string; readonly init: GraceHttpRequestInit | undefined }> =
      [];
    const caps = makeCapabilities();

    let nextPayload: unknown = caps;
    const host: GraceHttpHost = {
      getConnection: () => ({ serverUrl: "https://grace.c-137.me/", token: "secret-tok" }),
      fetch: async (input, init) => {
        calls.push({ url: input, init });
        return makeJsonResponse(nextPayload);
      },
    };

    const api = new GraceApiClient(host);
    const signal = { aborted: false };
    const fetchedCaps = await api.getCapabilities(signal);
    expect(fetchedCaps).toEqual(caps);
    expect(calls[0]?.url).toBe("https://grace.c-137.me/api/capabilities");
    expect(calls[0]?.init?.headers?.Authorization).toBe("Bearer secret-tok");
    expect(calls[0]?.init?.signal).toBe(signal);

    nextPayload = { invalid: true };
    await expect(api.getCapabilities()).rejects.toThrow("Invalid capabilities payload");
  });
});
