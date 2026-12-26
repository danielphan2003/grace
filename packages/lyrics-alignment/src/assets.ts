// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Verified download and extraction of audio.cpp shared libraries and GGUF checkpoints.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  AUDIO_CPP_VERSION,
  type AlignmentModelSpec,
  type AudioCppRuntime,
  HTDEMUCS_MODEL,
  MMS_FORCED_ALIGNER_MODEL,
  resolveAudioCppRuntime,
} from "./runtime.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const ALLOWED_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "huggingface.co",
  "cas-bridge.xethub.hf.co",
  "cdn-lfs.hf.co",
  "cdn-lfs-us-1.hf.co",
  "cdn-lfs-eu-1.hf.co",
]);

const MAX_REDIRECTS = 5;

export interface InstalledLyricsAlignmentAssets {
  readonly runtime: AudioCppRuntime;
  readonly runtimeDir: string;
  readonly libraryPath: string;
  readonly libraryInstalled: boolean;
  readonly mmsModelPath: string;
  readonly mmsModelInstalled: boolean;
  readonly htdemucsModelPath: string;
  readonly htdemucsModelInstalled: boolean;
}

const assertAllowedUrl = (rawUrl: string): URL => {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS download URL: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !ALLOWED_DOWNLOAD_HOSTS.has(host) &&
    !host.endsWith(".xethub.hf.co") &&
    !host.endsWith(".githubusercontent.com")
  ) {
    throw new Error(`Disallowed download host: ${host}`);
  }
  return parsed;
};

const fetchWithRedirects = async (
  rawUrl: string,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<Response> => {
  let current = assertAllowedUrl(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const init: RequestInit = {
      method: "GET",
      redirect: "manual",
      ...(signal !== undefined ? { signal } : {}),
    };
    const response = await fetchFn(current, init);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      void response.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`Redirect response missing Location header (${response.status})`);
      }
      current = assertAllowedUrl(new URL(location, current).href);
      continue;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Download failed (${response.status}) for ${current.href}`);
    }
    return response;
  }
  throw new Error(`Too many redirects downloading ${rawUrl}`);
};

const downloadVerifiedFile = async (options: {
  readonly url: string;
  readonly destination: string;
  readonly expectedSha256: string;
  readonly maxBytes: number;
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<void> => {
  const fetchFn = options.fetchFn ?? fetch;
  const dir = NodePath.dirname(options.destination);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tempPath = `${options.destination}.part-${NodeCrypto.randomUUID()}`;
  const response = await fetchWithRedirects(options.url, fetchFn, options.signal);
  const hash = NodeCrypto.createHash("sha256");
  const handle = await NodeFSP.open(tempPath, "w", 0o644);
  let written = 0;

  try {
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          written += value.byteLength;
          if (written > options.maxBytes) {
            throw new Error(`Downloaded payload exceeds limit (${options.maxBytes} bytes)`);
          }
          hash.update(value);
          await handle.write(value);
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength > options.maxBytes) {
        throw new Error(`Downloaded payload exceeds limit (${options.maxBytes} bytes)`);
      }
      hash.update(buf);
      await handle.write(buf);
    }
    await handle.close();

    const actualSha256 = hash.digest("hex");
    if (actualSha256 !== options.expectedSha256.toLowerCase()) {
      throw new Error(
        `SHA-256 mismatch for ${NodePath.basename(options.destination)}: expected ${options.expectedSha256}, got ${actualSha256}`,
      );
    }
    await NodeFSP.rename(tempPath, options.destination);
  } catch (error) {
    await handle.close().catch(() => {});
    await NodeFSP.unlink(tempPath).catch(() => {});
    throw error;
  }
};

const extractRuntimeArchive = async (
  archivePath: string,
  format: AudioCppRuntime["archiveFormat"],
  destinationDir: string,
): Promise<void> => {
  const stagingDir = `${destinationDir}.stage-${NodeCrypto.randomUUID()}`;
  await NodeFSP.mkdir(stagingDir, { recursive: true });
  try {
    if (format === "tar.gz") {
      await execFileAsync("tar", ["-xzf", archivePath, "-C", stagingDir], { timeout: 60_000 });
    } else {
      await execFileAsync("unzip", ["-oq", archivePath, "-d", stagingDir], { timeout: 60_000 });
    }
    await NodeFSP.rm(destinationDir, { recursive: true, force: true });
    await NodeFSP.rename(stagingDir, destinationDir);
  } catch (error) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
};

export const alignmentRootDir = (dataDir: string): string =>
  NodePath.join(dataDir, "lyrics-alignment");

export const readHostPlatform = (): NodeJS.Platform =>
  // oxlint-disable-next-line grace/no-global-process-runtime -- Desktop/server alignment selects prebuilt native audio.cpp archives for the current OS.
  NodeOS.platform();

export const readHostArchitecture = (): string =>
  // oxlint-disable-next-line grace/no-global-process-runtime -- Desktop/server alignment selects prebuilt native audio.cpp archives for the current CPU architecture.
  NodeOS.arch();

export const resolveInstalledAssets = (
  dataDir: string,
  runtimeOverride?: AudioCppRuntime,
  platform: string = readHostPlatform(),
  architecture: string = readHostArchitecture(),
): InstalledLyricsAlignmentAssets | undefined => {
  const runtime = runtimeOverride ?? resolveAudioCppRuntime(platform, architecture);
  if (runtime === undefined) return undefined;

  const root = alignmentRootDir(dataDir);
  const runtimeDir = NodePath.join(root, "runtime", `${AUDIO_CPP_VERSION}-${runtime.platformKey}`);
  const libraryPath = NodePath.join(runtimeDir, runtime.library);
  const modelsDir = NodePath.join(root, "models");
  const mmsModelPath = NodePath.join(modelsDir, MMS_FORCED_ALIGNER_MODEL.filename);
  const htdemucsModelPath = NodePath.join(modelsDir, HTDEMUCS_MODEL.filename);

  return {
    runtime,
    runtimeDir,
    libraryPath,
    libraryInstalled: NodeFS.existsSync(libraryPath),
    mmsModelPath,
    mmsModelInstalled: NodeFS.existsSync(mmsModelPath),
    htdemucsModelPath,
    htdemucsModelInstalled: NodeFS.existsSync(htdemucsModelPath),
  };
};

const ensureModelFile = async (
  modelsDir: string,
  spec: AlignmentModelSpec,
  fetchFn?: typeof fetch,
  signal?: AbortSignal,
): Promise<string> => {
  const destination = NodePath.join(modelsDir, spec.filename);
  if (NodeFS.existsSync(destination)) return destination;
  await downloadVerifiedFile({
    url: spec.url,
    destination,
    expectedSha256: spec.sha256,
    maxBytes: spec.size + 64 * 1024 * 1024,
    ...(fetchFn !== undefined ? { fetchFn } : {}),
    ...(signal !== undefined ? { signal } : {}),
  });
  return destination;
};

export const ensureLyricsAlignmentAssets = async (options: {
  readonly dataDir: string;
  readonly includeVocalsSeparator?: boolean;
  readonly runtimeOverride?: AudioCppRuntime;
  readonly platform?: string;
  readonly architecture?: string;
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<InstalledLyricsAlignmentAssets> => {
  const platform = options.platform ?? readHostPlatform();
  const architecture = options.architecture ?? readHostArchitecture();
  const installed = resolveInstalledAssets(
    options.dataDir,
    options.runtimeOverride,
    platform,
    architecture,
  );
  if (installed === undefined) {
    throw new Error(`Lyrics alignment runtime is unsupported on ${platform}/${architecture}.`);
  }

  const root = alignmentRootDir(options.dataDir);
  const modelsDir = NodePath.join(root, "models");
  await NodeFSP.mkdir(modelsDir, { recursive: true });

  if (!installed.libraryInstalled) {
    const archivePath = NodePath.join(root, "downloads", installed.runtime.filename);
    try {
      await downloadVerifiedFile({
        url: installed.runtime.url,
        destination: archivePath,
        expectedSha256: installed.runtime.sha256,
        maxBytes: installed.runtime.size + 32 * 1024 * 1024,
        ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      await extractRuntimeArchive(
        archivePath,
        installed.runtime.archiveFormat,
        installed.runtimeDir,
      );
    } finally {
      await NodeFSP.unlink(archivePath).catch(() => {});
    }
    if (!NodeFS.existsSync(installed.libraryPath)) {
      throw new Error(`Extracted audio.cpp runtime missing ${installed.runtime.library}`);
    }
  }

  await ensureModelFile(modelsDir, MMS_FORCED_ALIGNER_MODEL, options.fetchFn, options.signal);
  if (options.includeVocalsSeparator) {
    await ensureModelFile(modelsDir, HTDEMUCS_MODEL, options.fetchFn, options.signal);
  }

  const verified = resolveInstalledAssets(options.dataDir, installed.runtime);
  if (verified === undefined) {
    throw new Error("Could not resolve installed lyrics alignment assets");
  }
  return verified;
};
