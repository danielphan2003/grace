// @effect-diagnostics nodeBuiltinImport:off -- Local TCP and filesystem fixtures exercise the Bun implementation.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { test, expect } from "bun:test";
import { Download, SlskClient, type DownloadOptions } from "slsk-client";
import { ProviderRegistry } from "./index.ts";
import {
  createSoulseekProvider,
  NativeSoulseekProvider,
  SlskrHttpProvider,
} from "./SoulseekProvider.ts";

const credentials = { SLSK_USERNAME: "fixture", SLSK_PASSWORD: "fixture" };
const http = { GRACE_SLSKR_URL: "http://localhost", GRACE_SLSKR_TOKEN: "fixture" };
test("mode selection fails closed on missing or inconsistent credentials", () => {
  const mode = (env: Record<string, string>) => createSoulseekProvider(env, ".")?.mode;
  expect(mode({})).toBeUndefined();
  expect(mode(credentials)).toBe("native");
  expect(mode({ ...credentials, GRACE_SLSKR_URL: http.GRACE_SLSKR_URL })).toBeUndefined();
  expect(mode({ ...credentials, ...http })).toBe("slskr");
  expect(mode({ ...credentials, ...http, GRACE_SLSK_MODE: "native" })).toBe("native");
  expect(mode({ ...credentials, GRACE_SLSK_MODE: "slskr" })).toBeUndefined();
  expect(mode({ ...http, GRACE_SLSK_MODE: "native" })).toBeUndefined();
  const provider = createSoulseekProvider(credentials, ".")!;
  expect(new ProviderRegistry("web", [provider]).active).toHaveLength(0);
  const status = new ProviderRegistry("server", [provider]).status();
  expect(status[0]?.health).toEqual({ state: "idle", mode: "native", sharing: false });
  expect(JSON.stringify(status)).not.toContain("fixture");
});

test("slskr preserves search, polling, transfer and authentication over HTTP", async () => {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (
        request.headers.get("authorization") !== "Bearer fixture" ||
        request.headers.get("origin") !== url.origin
      )
        return new Response(null, { status: 401 });
      requests.push(request.method + " " + url.pathname);
      return Response.json(request.method === "POST" ? await request.json() : {});
    },
  });
  const provider = new SlskrHttpProvider(server.url.href, "fixture");
  try {
    expect(await (await provider.search("query")).json()).toEqual({
      query: "query",
      target: "global",
    });
    await provider.searchStatus("123");
    expect(await (await provider.download("peer", "name")).json()).toEqual({
      peer_username: "peer",
      filename: "name",
      direction: "download",
    });
    await provider.status();
    await provider.status("456");
    expect(requests).toEqual([
      "POST /api/v0/searches",
      "GET /api/v0/searches/123",
      "POST /api/v0/transfers",
      "GET /api/v0/transfers",
      "GET /api/v0/transfers/456",
    ]);
  } finally {
    provider.dispose();
    await server.stop(true);
  }
});

test("slsk-client logs in to a mock TCP server once and shares only non-symlink files", async () => {
  let logins = 0;
  const server = NodeNet.createServer((socket) => {
    socket.once("data", (data) => {
      if (typeof data !== "string" && data.readUInt32LE(4) === 1) logins++;
      // Successful login with an empty greeting.
      socket.write(Buffer.from([9, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  const dir = await NodeFSP.mkdtemp(NodePath.resolve(".grace-share-"));
  const clients: SlskClient[] = [];
  const provider = new NativeSoulseekProvider(
    { username: "fixture", password: "fixture", downloadsDir: dir, musicDir: dir },
    (options) => {
      const client = new SlskClient({
        ...options,
        host: "127.0.0.1",
        port,
        incomingPort: 0,
        reconnect: false,
      });
      clients.push(client);
      client.search = async () => [
        {
          user: "peer",
          file: "folder\\demo.flac",
          size: 100,
          slots: true,
          speed: 1000,
          attribs: { 0: 800, 1: 180 },
        },
      ];
      return client;
    },
  );
  try {
    await NodeFSP.writeFile(NodePath.join(dir, "example.flac"), "fixture");
    await NodeFSP.symlink("example.flac", NodePath.join(dir, "other.flac"));
    const [search] = await Promise.all([provider.search("example"), provider.search("second")]);
    const { id } = (await search.json()) as { id: string };
    await clients[0]!.sharesReady;
    expect(clients[0]!.servesUploads).toBe(true);
    expect(clients[0]!.shares.files.map((file) => file.path)).toEqual(["music\\example.flac"]);
    expect(logins).toBe(1);
    expect(provider.health().state).toBe("ready");
    expect(await (await provider.searchStatus(id)).json()).toMatchObject({
      isComplete: true,
      results: [
        {
          username: "peer",
          filename: "folder\\demo.flac",
          bitrate: 800,
          length: 180,
          hasFreeUploadSlot: true,
        },
      ],
    });
    expect((await provider.searchStatus("unknown")).status).toBe(404);
  } finally {
    provider.dispose();
    server.close();
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

test("native transfers publish completed basenames atomically and reject unsafe paths", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.resolve(".grace-download-"));
  const client = new SlskClient();
  client.login = async () => {};
  client.download = (options: DownloadOptions) => {
    const task = new Download(options);
    queueMicrotask(() => {
      task.push(Buffer.from("fixture"));
      void task.end();
    });
    return task;
  };
  const provider = new NativeSoulseekProvider(
    { username: "fixture", password: "fixture", downloadsDir: dir },
    () => client,
  );
  try {
    expect((await provider.download("../peer", "track.flac")).status).toBe(400);
    expect((await provider.download("peer", "../track.flac")).status).toBe(400);
    expect((await provider.download("peer", "track.exe")).status).toBe(400);
    await NodeFSP.symlink(".", NodePath.join(dir, "linked"));
    const bad = (await (await provider.download("linked", "test.flac")).json()) as { id: string };
    const { id } = (await (await provider.download("peer", "folder\\track.flac")).json()) as {
      id: string;
    };
    await provider.drain();
    expect(await (await provider.status(bad.id)).json()).toMatchObject({ status: "failed" });
    expect(await (await provider.status(id)).json()).toMatchObject({
      status: "completed",
      bytes_transferred: 7,
    });
    expect(await NodeFSP.readdir(NodePath.join(dir, "peer", id))).toEqual(["track.flac"]);
  } finally {
    provider.dispose();
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});
