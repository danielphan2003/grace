// @effect-diagnostics nodeBuiltinImport:off -- Local TCP and filesystem fixtures exercise the Bun implementation.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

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

interface SlskMessageInstance {
  data: Buffer;
  pointer: number;
  writable: boolean;
  int8(): number;
  int8(val: number): SlskMessageInstance;
  int32(): number;
  int32(val: number): SlskMessageInstance;
  int64(): number;
  int64(val: number | bigint): SlskMessageInstance;
  str(): string;
  str(val: string): SlskMessageInstance;
  rawHexStr(size: number): string;
  rawHexStr(val: string): SlskMessageInstance;
  size(): number;
  remaining(): number;
  seek(val: number): void;
  write8(val: number): SlskMessageInstance;
  write32(val: number): SlskMessageInstance;
  write64(val: number | bigint): SlskMessageInstance;
  writeStr(val: string): SlskMessageInstance;
  writeRawHexStr(val: string): SlskMessageInstance;
  writeBuffer(buff: Buffer): SlskMessageInstance;
  read8(): number;
  read32(): number;
  read64(): number;
  read64Big(): bigint;
  readStr(): string;
  readBuffer(size: number): Buffer;
  readRawHexStr(size: number): string;
  getBuff(): Buffer;
}

interface SharedFileFixture {
  path: string;
  size: number;
  attribs?: Record<number, number>;
}

// Exact reference encoder matching upstream slsk-client@2.0.2 Buffer.concat implementation.
class ReferenceSlskMessage {
  data: Buffer;
  pointer = 0;
  writable: boolean;
  constructor(buffer?: Buffer) {
    if (buffer) {
      this.data = buffer;
      this.writable = false;
    } else {
      this.data = Buffer.alloc(0);
      this.writable = true;
    }
  }
  int8(val: number) {
    const b = Buffer.alloc(1);
    b.writeUInt8(val, 0);
    this.data = Buffer.concat([this.data, b]);
    this.pointer += 1;
    return this;
  }
  int32(val: number) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(val, 0);
    this.data = Buffer.concat([this.data, b]);
    this.pointer += 4;
    return this;
  }
  int64(val: number | bigint) {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(val), 0);
    this.data = Buffer.concat([this.data, b]);
    this.pointer += 8;
    return this;
  }
  str(val: string) {
    let b = Buffer.from(val, "utf8");
    const s = Buffer.alloc(4);
    s.writeUInt32LE(b.length, 0);
    b = Buffer.concat([s, b]);
    this.data = Buffer.concat([this.data, b]);
    return this;
  }
  rawHexStr(val: string) {
    const b = Buffer.from(val, "hex");
    this.data = Buffer.concat([this.data, b]);
    this.pointer += b.length;
    return this;
  }
  writeBuffer(buff: Buffer) {
    this.data = Buffer.concat([this.data, buff]);
    this.pointer += buff.length;
    return this;
  }
  getBuff() {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(this.data.length, 0);
    this.data = Buffer.concat([b, this.data]);
    this.writable = false;
    return this.data;
  }
}

function refByFolder(files: SharedFileFixture[]) {
  const folders = new Map<string, SharedFileFixture[]>();
  for (const file of files) {
    const idx = file.path.lastIndexOf("\\");
    const folder = idx === -1 ? "" : file.path.slice(0, idx);
    const entries = folders.get(folder);
    if (entries) entries.push(file);
    else folders.set(folder, [file]);
  }
  return folders;
}

function refWriteFile(msg: ReferenceSlskMessage, file: SharedFileFixture, name: string) {
  const attribs = file.attribs
    ? Object.keys(file.attribs)
        .map(Number)
        .filter((code) => typeof file.attribs?.[code] === "number")
        .sort((a, b) => a - b)
    : [];
  const base = file.path.slice(file.path.lastIndexOf("\\") + 1);
  const dot = base.lastIndexOf(".");
  const ext = dot <= 0 || dot === base.length - 1 ? "" : base.slice(dot + 1);
  msg.int8(1).str(name).int64(file.size).str(ext).int32(attribs.length);
  for (const code of attribs) {
    msg.int32(code).int32(file.attribs![code]!);
  }
}

function refWriteFolders(msg: ReferenceSlskMessage, folders: Map<string, SharedFileFixture[]>) {
  msg.int32(folders.size);
  for (const [folder, entries] of folders) {
    msg.str(folder).int32(entries.length);
    for (const file of entries) {
      refWriteFile(msg, file, file.path.slice(file.path.lastIndexOf("\\") + 1));
    }
  }
}

test("patched slsk-client Message preserves exact wire bytes for primitives, UTF-8, and framing", () => {
  const require = NodeModule.createRequire(import.meta.url);
  const SlskMessage = require("slsk-client/dist/utils/message").default as new (
    buffer?: Buffer,
  ) => SlskMessageInstance;

  // Empty message framing.
  const emptyActual = new SlskMessage();
  const emptyRef = new ReferenceSlskMessage();
  expect(emptyActual.size()).toBe(0);
  expect(Buffer.isBuffer(emptyActual.data)).toBe(true);
  expect(emptyActual.getBuff().equals(emptyRef.getBuff())).toBe(true);
  expect(emptyActual.writable).toBe(false);

  // Mixed writes including empty strings, CJK, astral emoji, lone surrogates, and >4KB payloads.
  const largeUtf8 = "音樂🎵track_".repeat(500);
  const loneSurrogate = "bad\uD800pair\uDFFFend";
  const rawBytes = Buffer.from([0x00, 0xff, 0x7f, 0x80, 0xde, 0xad, 0xbe, 0xef]);

  const actual = new SlskMessage();
  const expected = new ReferenceSlskMessage();
  actual
    .int8(0)
    .int8(255)
    .int32(5)
    .int32(0xffffffff)
    .int64(0)
    .int64(12345678901234n)
    .str("")
    .str("ascii/path\\file.flac")
    .str("日本語の曲名")
    .str("🔥🎧")
    .str(loneSurrogate)
    .str(largeUtf8)
    .rawHexStr("0102aabb")
    .rawHexStr("")
    .writeBuffer(Buffer.alloc(0))
    .writeBuffer(rawBytes);
  expected
    .int8(0)
    .int8(255)
    .int32(5)
    .int32(0xffffffff)
    .int64(0)
    .int64(12345678901234n)
    .str("")
    .str("ascii/path\\file.flac")
    .str("日本語の曲名")
    .str("🔥🎧")
    .str(loneSurrogate)
    .str(largeUtf8)
    .rawHexStr("0102aabb")
    .rawHexStr("")
    .writeBuffer(Buffer.alloc(0))
    .writeBuffer(rawBytes);

  expect(actual.size()).toBe(expected.data.length);
  expect(actual.pointer).toBe(expected.pointer);
  expect(Buffer.isBuffer(actual.data)).toBe(true);
  expect(actual.data.equals(expected.data)).toBe(true);

  const actualFrame = actual.getBuff();
  const expectedFrame = expected.getBuff();
  expect(Buffer.isBuffer(actualFrame)).toBe(true);
  expect(actualFrame.equals(expectedFrame)).toBe(true);
  expect(actual.data.equals(expectedFrame)).toBe(true);

  // Calling getBuff() a second time matches original double-framing behavior.
  expect(actual.getBuff().equals(expected.getBuff())).toBe(true);

  // Read-mode round-trip over the framed buffer.
  const reader = new SlskMessage(actualFrame);
  expect(reader.writable).toBe(false);
  expect(reader.int32()).toBe(expectedFrame.length - 4);
  expect(reader.int8()).toBe(0);
  expect(reader.int8()).toBe(255);
  expect(reader.int32()).toBe(5);
  expect(reader.int32()).toBe(0xffffffff);
  expect(reader.read64Big()).toBe(0n);
  expect(reader.read64Big()).toBe(12345678901234n);
  expect(reader.str()).toBe("");
  expect(reader.str()).toBe("ascii/path\\file.flac");
  expect(reader.str()).toBe("日本語の曲名");
  expect(reader.str()).toBe("🔥🎧");
  expect(reader.str()).toBe(Buffer.from(loneSurrogate, "utf8").toString("utf8"));
  expect(reader.str()).toBe(largeUtf8);
  expect(reader.rawHexStr(4)).toBe("0102aabb");
  expect(reader.readBuffer(rawBytes.length).equals(rawBytes)).toBe(true);
  expect(reader.remaining()).toBe(0);

  // Read-mode with an empty Buffer stays non-writable.
  const emptyReader = new SlskMessage(Buffer.alloc(0));
  expect(emptyReader.writable).toBe(false);
  expect(emptyReader.remaining()).toBe(0);
  expect(emptyReader.getBuff().equals(Buffer.from([0, 0, 0, 0]))).toBe(true);
});

test("patched slsk-client preserves byte-for-byte wire parity for share lists, folders, and search results", () => {
  const require = NodeModule.createRequire(import.meta.url);
  const peerMessages = require("slsk-client/dist/peer/default-peer/messages") as {
    default: {
      sharedFileList: (files: SharedFileFixture[]) => SlskMessageInstance;
      folderContentsResponse: (
        token: string,
        folder: string,
        files: SharedFileFixture[],
      ) => SlskMessageInstance;
      fileSearchResult: (
        files: SharedFileFixture[],
        token: string,
        user: string,
        options?: { slotsFree?: boolean; avgSpeed?: number; queueLength?: number },
      ) => SlskMessageInstance;
    };
    parseFileSearchResult: (buffer: Buffer) => {
      currentToken: string;
      files: Array<{ user: string; file: string; size: number; attribs: Record<number, number> }>;
      slots: number;
      speed: number;
      queueLength: number;
    };
  };

  const datasets: SharedFileFixture[][] = [
    [],
    [
      {
        path: "music\\Artist A\\Album 1\\01 - Intro.flac",
        size: 12_345_678,
        attribs: { 5: 16, 0: 950, 4: 44100, 1: 185 },
      },
      {
        path: "music\\Artist A\\Album 1\\02 - 夜の歌 🌙.flac",
        size: 42_000_000,
        attribs: { 0: 1411, 1: 240, 2: 0, 4: 48000, 5: 24 },
      },
      {
        path: "music\\Artist B\\Single\\no-ext",
        size: 9_876_543,
      },
      {
        path: "music\\Artist C\\Long\\" + "segment_".repeat(80) + ".mp3",
        size: 4_000_000,
        attribs: { 0: 320, 1: 210 },
      },
    ],
  ];

  for (const files of datasets) {
    // 1. SharedFileListResponse (code 5)
    const shareRefPayload = new ReferenceSlskMessage();
    refWriteFolders(shareRefPayload, refByFolder(files));
    shareRefPayload.int32(0).int32(0);
    const shareRef = new ReferenceSlskMessage()
      .int32(5)
      .writeBuffer(NodeZlib.deflateSync(shareRefPayload.data))
      .getBuff();
    const shareActual = peerMessages.default.sharedFileList(files).getBuff();
    expect(shareActual.equals(shareRef)).toBe(true);

    // 2. FolderContentsResponse (code 37)
    const token = "deadbeef";
    const folder = "music\\Artist A\\Album 1";
    const folderRefPayload = new ReferenceSlskMessage().rawHexStr(token).int32(1).str(folder);
    refWriteFolders(folderRefPayload, refByFolder(files));
    const folderRef = new ReferenceSlskMessage()
      .int32(37)
      .writeBuffer(NodeZlib.deflateSync(folderRefPayload.data))
      .getBuff();
    const folderActual = peerMessages.default
      .folderContentsResponse(token, folder, files)
      .getBuff();
    expect(folderActual.equals(folderRef)).toBe(true);

    // 3. FileSearchResponse (code 9)
    const searchRefPayload = new ReferenceSlskMessage()
      .str("grace-peer")
      .rawHexStr(token)
      .int32(files.length);
    for (const file of files) {
      refWriteFile(searchRefPayload, file, file.path);
    }
    searchRefPayload.int8(0).int32(512_000).int32(3).int32(0).int32(0);
    const searchRef = new ReferenceSlskMessage()
      .int32(9)
      .writeBuffer(NodeZlib.deflateSync(searchRefPayload.data))
      .getBuff();
    const searchActual = peerMessages.default
      .fileSearchResult(files, token, "grace-peer", {
        slotsFree: false,
        avgSpeed: 512_000,
        queueLength: 3,
      })
      .getBuff();
    expect(searchActual.equals(searchRef)).toBe(true);

    // Verify wire parse round-trip on the compressed FileSearchResponse payload.
    const parsed = peerMessages.parseFileSearchResult(NodeZlib.unzipSync(searchActual.subarray(8)));
    expect(parsed.currentToken).toBe(token);
    expect(parsed.slots).toBe(0);
    expect(parsed.speed).toBe(512_000);
    expect(parsed.queueLength).toBe(3);
    expect(parsed.files).toHaveLength(files.length);
    for (let i = 0; i < files.length; i += 1) {
      expect(parsed.files[i]!.file).toBe(files[i]!.path);
      expect(parsed.files[i]!.size).toBe(files[i]!.size);
    }
  }
});
