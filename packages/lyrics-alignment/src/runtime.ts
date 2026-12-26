/**
 * Desktop and server runtime + GGUF model manifests for `@grace/lyrics-alignment`.
 *
 * Uses `pingdotgg/audio.cpp` (ggml C++ engine) shared libraries pinned by SHA-256
 * alongside pinned GGUF checkpoints for Meta MMS-300M forced alignment and HTDemucs
 * vocal separation. Mobile and browser runtimes are intentionally unsupported.
 */

export const AUDIO_CPP_VERSION = "t3-2026.12.19-signed";

export type AudioCppBackend = "metal" | "vulkan" | "cpu";

export interface AudioCppRuntime {
  readonly platformKey: string;
  readonly filename: string;
  readonly archiveFormat: "tar.gz" | "zip";
  readonly url: string;
  readonly size: number;
  readonly sha256: string;
  /** Real shared library path inside the extracted runtime directory. */
  readonly library: string;
  /** Primary accelerated backend; every build falls back to CPU when unavailable. */
  readonly backend: AudioCppBackend;
  readonly minimumGlibc?: string;
}

export interface AlignmentModelSpec {
  readonly id: "mms-forced-aligner" | "htdemucs";
  readonly repo: string;
  readonly revision: string;
  readonly repoPath: string;
  readonly filename: string;
  readonly url: string;
  readonly size: number;
  readonly sha256: string;
}

const makeRuntime = (
  platformKey: string,
  archiveName: string,
  archiveFormat: "tar.gz" | "zip",
  size: number,
  sha256: string,
  library: string,
  backend: AudioCppBackend,
  minimumGlibc?: string,
): AudioCppRuntime => {
  const filename = `audio-${AUDIO_CPP_VERSION}-lib-${archiveName}`;
  return {
    platformKey,
    filename,
    archiveFormat,
    url: `https://github.com/pingdotgg/audio.cpp/releases/download/${AUDIO_CPP_VERSION}/${filename}`,
    size,
    sha256,
    library,
    backend,
    ...(minimumGlibc !== undefined ? { minimumGlibc } : {}),
  };
};

const RUNTIMES: Readonly<Record<string, AudioCppRuntime>> = {
  "darwin-arm64": makeRuntime(
    "darwin-arm64",
    "macos-arm64-metal.tar.gz",
    "tar.gz",
    18_911_249,
    "37d9ae87c67f36c4953d1cd61ad9c0d75b9ef2c978c25a30303fb82a891c42a0",
    "libs/libaudiocpp.0.1.0.dylib",
    "metal",
  ),
  "darwin-x64": makeRuntime(
    "darwin-x64",
    "macos-x64-cpu.tar.gz",
    "tar.gz",
    20_226_509,
    "5fe651ea41a827906f181dad289c32455d5c1abf5f6292c62aa0503efa573be3",
    "libs/libaudiocpp.0.1.0.dylib",
    "cpu",
  ),
  "linux-x64": makeRuntime(
    "linux-x64",
    "linux-x64-vulkan.tar.gz",
    "tar.gz",
    53_106_969,
    "f8d7a4c78de278fa972f20e9056ed42f5195620c138c7e347cc058024913d1ab",
    "libs/libaudiocpp.so.0.1.0",
    "vulkan",
    "2.28",
  ),
  "linux-arm64": makeRuntime(
    "linux-arm64",
    "linux-arm64-vulkan.tar.gz",
    "tar.gz",
    45_222_107,
    "6915591a52fdad26d7cb1facb307100fce97343d9bac8bff3ec729920437914e",
    "libs/libaudiocpp.so.0.1.0",
    "vulkan",
    "2.28",
  ),
  "win32-arm64": makeRuntime(
    "win32-arm64",
    "windows-arm64-vulkan.zip",
    "zip",
    38_489_593,
    "a72813d7d403afcc16a5124189c2be02a59f80734dc8c103a76b0b892548f677",
    "libs/audiocpp.dll",
    "vulkan",
  ),
  "win32-x64": makeRuntime(
    "win32-x64",
    "windows-x64-vulkan.zip",
    "zip",
    37_905_668,
    "06cef7c5902f52ff06cc27a8cd58a42aa149fa12db14c97520d3b5f5e90cc715",
    "libs/audiocpp.dll",
    "vulkan",
  ),
};

export const MMS_FORCED_ALIGNER_MODEL: AlignmentModelSpec = {
  id: "mms-forced-aligner",
  repo: "audio-cpp/audio.cpp-gguf",
  revision: "b0cc520b36ebcf0434a97184224a670677379895",
  repoPath: "MMS-Forced-Aligner-GGUF/mms-forced-aligner-f16.gguf",
  filename: "mms-forced-aligner-f16.gguf",
  url: "https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/b0cc520b36ebcf0434a97184224a670677379895/MMS-Forced-Aligner-GGUF/mms-forced-aligner-f16.gguf",
  size: 631_019_392,
  sha256: "3faf596c743b5b1e6f959ca4f73be045fddd0068aeafff9da24295253f561e97",
};

export const HTDEMUCS_MODEL: AlignmentModelSpec = {
  id: "htdemucs",
  repo: "audio-cpp/audio.cpp-gguf",
  revision: "b0cc520b36ebcf0434a97184224a670677379895",
  repoPath: "HTDemucs-GGUF/htdemucs-q8_0.gguf",
  filename: "htdemucs-q8_0.gguf",
  url: "https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/b0cc520b36ebcf0434a97184224a670677379895/HTDemucs-GGUF/htdemucs-q8_0.gguf",
  size: 61_940_768,
  sha256: "b0f532ac6e5f373aeb11fa0df73253251e133832d9c8b9942dc58f50bc5b4388",
};

export const resolveAudioCppRuntime = (
  platform: string,
  architecture: string,
): AudioCppRuntime | undefined => RUNTIMES[`${platform}-${architecture}`];

export const isLyricsAlignmentSupportedPlatform = (
  platform: string,
  architecture: string,
): boolean => resolveAudioCppRuntime(platform, architecture) !== undefined;
