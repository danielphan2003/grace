// @effect-diagnostics nodeBuiltinImport:off -- offline acoustic simulator and benchmark harness runs ffmpeg and songrec locally.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { RecognizedSong } from "./index.ts";
import { ShazamProvider, createSongRecTool } from "./Recognition.ts";

export const MAX_CLIP_BYTES = 5 * 1024 * 1024;
export const ACOUSTIC_SAMPLE_RATE = 44100;
const DEFAULT_CLIP_DURATION_SEC = 10;
const FLOOR_DBFS = -120;
const PCM16_MAX = 32768;
const PCM16_CLIP_THRESHOLD = 32767;
const FFMPEG_TIMEOUT_MS = 30_000;
const FFMPEG_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export type ProfileGroup = "internal" | "mic" | "negative";
export type CapturePath = "internal" | "mic";
export type ClipMimeType = "audio/wav" | "audio/mp4";

export type AcousticProfileId =
  | "internal_clean"
  | "internal_short_5s"
  | "internal_quiet_24db"
  | "internal_quiet_36db"
  | "internal_fade_in"
  | "internal_clipped"
  | "internal_silence_negative"
  | "mic_quiet_room_15db"
  | "mic_cafe_10db"
  | "mic_cafe_5db"
  | "mic_cafe_0db"
  | "mic_mall_pa_5db"
  | "mic_mall_pa_0db"
  | "mic_mall_pa_neg3db"
  | "mic_street_5db"
  | "mic_street_0db"
  | "mic_busy_street_0db"
  | "mic_busy_street_neg3db"
  | "mic_busy_street_neg6db"
  | "mic_pocket_muffled_0db"
  | "mic_distant_reverb_5db"
  | "mic_speech_interference_5db"
  | "mic_noise_only_negative";

export interface AcousticProfile {
  readonly id: AcousticProfileId;
  readonly label: string;
  readonly group: ProfileGroup;
  readonly capture: CapturePath;
  readonly mimeType: ClipMimeType;
  readonly extension: "wav" | "m4a";
  readonly defaultDurationSec: number;
  readonly expectMatch: boolean;
  readonly targetSnrDb?: number;
  readonly description: string;
}

export const ACOUSTIC_PROFILES: readonly AcousticProfile[] = [
  {
    id: "internal_clean",
    label: "Internal Clean (0 dB)",
    group: "internal",
    capture: "internal",
    mimeType: "audio/wav",
    extension: "wav",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    description: "Unattenuated 44.1kHz mono 16-bit PCM internal playback reference.",
  },
  {
    id: "internal_short_5s",
    label: "Internal Short (5s)",
    group: "internal",
    capture: "internal",
    mimeType: "audio/wav",
    extension: "wav",
    defaultDurationSec: 5,
    expectMatch: true,
    description: "5s clean internal capture to measure fast-path hit rate and latency.",
  },
  {
    id: "internal_quiet_24db",
    label: "Internal Quiet (-24 dB)",
    group: "internal",
    capture: "internal",
    mimeType: "audio/wav",
    extension: "wav",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    description: "Attenuated playback at -24 dB.",
  },
  {
    id: "internal_quiet_36db",
    label: "Internal Very Quiet (-36 dB)",
    group: "internal",
    capture: "internal",
    mimeType: "audio/wav",
    extension: "wav",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    description: "Very quiet playback at -36 dB.",
  },
  {
    id: "internal_fade_in",
    label: "Internal Fade-In (2s + 3s)",
    group: "internal",
    capture: "internal",
    mimeType: "audio/wav",
    extension: "wav",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    description: "2.0s near-silence (RMS < 20) followed by a 3.0s linear fade-in.",
  },
  {
    id: "internal_clipped",
    label: "Internal Clipped (+12 dB)",
    group: "internal",
    capture: "internal",
    mimeType: "audio/wav",
    extension: "wav",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    description: "Overdriven +12 dB playback clipped at 16-bit full scale.",
  },
  {
    id: "internal_silence_negative",
    label: "Internal Silence (Negative)",
    group: "negative",
    capture: "internal",
    mimeType: "audio/wav",
    extension: "wav",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: false,
    description: "Pure digital silence; expects null match.",
  },
  {
    id: "mic_quiet_room_15db",
    label: "Mic Quiet Room (+15 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: 15,
    description: "Room reverb + phone MEMS bandpass EQ + quiet HVAC/pink noise at +15 dB SNR.",
  },
  {
    id: "mic_cafe_10db",
    label: "Mic Cafe (+10 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: 10,
    description: "Coffee shop crowd babble and clatter impulses at +10 dB SNR.",
  },
  {
    id: "mic_cafe_5db",
    label: "Mic Cafe (+5 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: 5,
    description: "Noisy cafe crowd babble and clatter impulses at +5 dB SNR.",
  },
  {
    id: "mic_cafe_0db",
    label: "Mic Cafe (0 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: 0,
    description: "Loud cafe/bar ambient babble at 0 dB SNR.",
  },
  {
    id: "mic_mall_pa_5db",
    label: "Mic Mall PA (+5 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: 5,
    description:
      "Overhead mall ceiling PA with atrium reverb, crowd babble, and HVAC at +5 dB SNR.",
  },
  {
    id: "mic_mall_pa_0db",
    label: "Mic Mall PA (0 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: 0,
    description:
      "Overhead mall ceiling PA with atrium reverb and weekend crowd at equal loudness (0 dB SNR).",
  },
  {
    id: "mic_mall_pa_neg3db",
    label: "Mic Mall PA (-3 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: -3,
    description: "Crowded food court where mall crowd is 3 dB louder than the PA (-3 dB SNR).",
  },
  {
    id: "mic_street_5db",
    label: "Mic Street (+5 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: 5,
    description: "Street/car cabin brown+pink rumble and wind gusts at +5 dB SNR.",
  },
  {
    id: "mic_street_0db",
    label: "Mic Street (0 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: 0,
    description: "Loud street/car cabin rumble and wind gusts at 0 dB SNR.",
  },
  {
    id: "mic_busy_street_0db",
    label: "Mic Busy Street (0 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: 0,
    description:
      "Distant storefront/car speaker with street slapback echo and passing traffic at 0 dB SNR.",
  },
  {
    id: "mic_busy_street_neg3db",
    label: "Mic Busy Street (-3 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: -3,
    description: "Busy city street with heavy traffic 3 dB louder than the music (-3 dB SNR).",
  },
  {
    id: "mic_busy_street_neg6db",
    label: "Mic Busy Street (-6 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: -6,
    description: "Extreme stress test: heavy street traffic 6 dB louder than music (-6 dB SNR).",
  },
  {
    id: "mic_pocket_muffled_0db",
    label: "Mic Pocket Muffled (0 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: 0,
    description:
      "Phone muffled in a pocket/bag (1.8 kHz lowpass, -8 dB) with cloth rustle and ambient noise at 0 dB SNR.",
  },
  {
    id: "mic_distant_reverb_5db",
    label: "Mic Distant Reverb (+5 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: 5,
    description: "Distant speaker across a resonant room with strong echoes at +5 dB SNR.",
  },
  {
    id: "mic_speech_interference_5db",
    label: "Mic Speech Interference (+5 dB)",
    group: "mic",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: true,
    targetSnrDb: 5,
    description: "Speech-band formant bursts (300Hz-3.4kHz) competing with music at +5 dB SNR.",
  },
  {
    id: "mic_noise_only_negative",
    label: "Mic Noise Only (Negative)",
    group: "negative",
    capture: "mic",
    mimeType: "audio/mp4",
    extension: "m4a",
    defaultDurationSec: DEFAULT_CLIP_DURATION_SEC,
    expectMatch: false,
    description: "Pure cafe/street noise with no music; expects null match.",
  },
];

const PROFILE_BY_ID = new Map<string, AcousticProfile>(
  ACOUSTIC_PROFILES.map((profile) => [profile.id, profile]),
);

export function getAcousticProfile(id: string): AcousticProfile {
  const profile = PROFILE_BY_ID.get(id);
  if (!profile) throw new Error(`Unknown acoustic profile: ${id}`);
  return profile;
}

export function isExecutableFile(filePath: string): boolean {
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile()) return false;
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInNixStore(pattern: RegExp, binaryName: string): string | undefined {
  try {
    const entries = NodeFS.readdirSync("/nix/store")
      .filter((entry) => pattern.test(entry))
      .sort()
      .reverse();
    for (const entry of entries) {
      const candidate = NodePath.join("/nix/store", entry, "bin", binaryName);
      if (isExecutableFile(candidate)) return candidate;
    }
  } catch {
    // Ignore missing or unreadable /nix/store on non-Nix hosts.
  }
  return undefined;
}

export function resolveSongRecBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const explicit = env.SONGREC_PATH?.trim();
  if (explicit && isExecutableFile(explicit)) return explicit;

  const fromPath = Bun.which("songrec");
  if (fromPath && isExecutableFile(fromPath)) return fromPath;

  return findInNixStore(/songrec/u, "songrec");
}

export function resolveFfmpegBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const explicit = env.FFMPEG_PATH?.trim();
  if (explicit && isExecutableFile(explicit)) return explicit;

  const fromPath = Bun.which("ffmpeg");
  if (fromPath && isExecutableFile(fromPath)) return fromPath;

  const fallback = "/usr/bin/ffmpeg";
  if (isExecutableFile(fallback)) return fallback;

  return findInNixStore(/ffmpeg/u, "ffmpeg");
}

export function createSongRecProvider(
  songrecPath = resolveSongRecBinary(),
  ffmpegPath = resolveFfmpegBinary(),
): ShazamProvider {
  return new ShazamProvider(createSongRecTool(songrecPath, ffmpegPath));
}

function runFfmpeg(ffmpegPath: string, args: ReadonlyArray<string>, input?: Uint8Array) {
  return new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      ffmpegPath,
      [...args],
      {
        timeout: FFMPEG_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: FFMPEG_MAX_BUFFER_BYTES,
      },
      (error, _stdout, stderr) => {
        if (error) {
          const detail = stderr.trim();
          reject(
            new Error(detail ? `ffmpeg failed: ${detail}` : `ffmpeg failed: ${error.message}`),
          );
          return;
        }
        resolve();
      },
    );
    child.stdin?.on("error", () => {
      // Ignore EPIPE when ffmpeg exits early on malformed input; exit callback reports the error.
    });
    child.stdin?.end(input);
  });
}

export interface WavHeaderInfo {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly dataBytes: number;
  readonly samples: Int16Array;
}

export function parsePcmWav(bytes: Uint8Array): WavHeaderInfo {
  if (bytes.byteLength < 44) throw new Error("WAV buffer is too short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riff = readAscii(bytes, 0, 4);
  const wave = readAscii(bytes, 8, 4);
  if (riff !== "RIFF" || wave !== "WAVE") throw new Error("Invalid RIFF/WAVE header");

  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataBytes = 0;

  while (offset + 8 <= bytes.byteLength) {
    const chunkId = readAscii(bytes, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const payloadStart = offset + 8;
    const payloadEnd = Math.min(payloadStart + chunkSize, bytes.byteLength);

    if (chunkId === "fmt " && chunkSize >= 16 && payloadStart + 16 <= bytes.byteLength) {
      audioFormat = view.getUint16(payloadStart, true);
      channels = view.getUint16(payloadStart + 2, true);
      sampleRate = view.getUint32(payloadStart + 4, true);
      bitsPerSample = view.getUint16(payloadStart + 14, true);
    } else if (chunkId === "data") {
      dataStart = payloadStart;
      dataBytes = payloadEnd - payloadStart;
    }

    offset = payloadStart + chunkSize + (chunkSize % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || sampleRate <= 0 || channels <= 0) {
    throw new Error("Expected 16-bit PCM WAV format");
  }
  if (dataStart < 0) throw new Error("WAV buffer is missing data chunk");

  const sampleCount = Math.floor(dataBytes / 2);
  let samples: Int16Array;
  if (IS_LITTLE_ENDIAN) {
    const copyStart = bytes.byteOffset + dataStart;
    const copy = bytes.buffer.slice(copyStart, copyStart + sampleCount * 2);
    samples = new Int16Array(copy);
  } else {
    samples = new Int16Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      samples[i] = view.getInt16(dataStart + i * 2, true);
    }
  }

  return { sampleRate, channels, bitsPerSample, dataBytes, samples };
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i] ?? 0);
  }
  return out;
}

export interface PcmMetrics {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly sampleCount: number;
  readonly durationSec: number;
  readonly rms: number;
  readonly rmsNormalized: number;
  readonly rmsDbfs: number;
  readonly peak: number;
  readonly peakDbfs: number;
  readonly clippedSamples: number;
  readonly clippedFraction: number;
}

function toDbfs(amplitude: number): number {
  if (amplitude <= 0) return FLOOR_DBFS;
  return Math.max(FLOOR_DBFS, 20 * Math.log10(amplitude / PCM16_MAX));
}

export function measureSnrDb(signalRms: number, noiseRms: number): number {
  if (noiseRms <= 0) return 120;
  if (signalRms <= 0) return FLOOR_DBFS;
  return 20 * Math.log10(signalRms / noiseRms);
}

export function measurePcmMetrics(
  wavBytes: Uint8Array,
  options?: { readonly startSec?: number; readonly endSec?: number },
): PcmMetrics {
  const wav = parsePcmWav(wavBytes);
  const framesTotal = Math.floor(wav.samples.length / wav.channels);
  const startFrame = Math.max(
    0,
    Math.min(framesTotal, Math.floor((options?.startSec ?? 0) * wav.sampleRate)),
  );
  const endFrame =
    options?.endSec === undefined
      ? framesTotal
      : Math.max(startFrame, Math.min(framesTotal, Math.floor(options.endSec * wav.sampleRate)));

  const startSample = startFrame * wav.channels;
  const endSample = endFrame * wav.channels;
  const sampleCount = endSample - startSample;

  let sumSq = 0;
  let peak = 0;
  let clippedSamples = 0;

  for (let i = startSample; i < endSample; i++) {
    const sample = wav.samples[i] ?? 0;
    const abs = Math.abs(sample);
    sumSq += sample * sample;
    if (abs > peak) peak = abs;
    if (abs >= PCM16_CLIP_THRESHOLD) clippedSamples++;
  }

  const rms = sampleCount > 0 ? Math.sqrt(sumSq / sampleCount) : 0;
  return {
    sampleRate: wav.sampleRate,
    channels: wav.channels,
    bitsPerSample: wav.bitsPerSample,
    sampleCount,
    durationSec: (endFrame - startFrame) / wav.sampleRate,
    rms,
    rmsNormalized: rms / PCM16_MAX,
    rmsDbfs: toDbfs(rms),
    peak,
    peakDbfs: toDbfs(peak),
    clippedSamples,
    clippedFraction: sampleCount > 0 ? clippedSamples / sampleCount : 0,
  };
}

export async function decodeAudioToWav(
  bytes: Uint8Array,
  mimeType: ClipMimeType,
  ffmpegPath = resolveFfmpegBinary(),
): Promise<Uint8Array> {
  if (!ffmpegPath) throw new Error("ffmpeg binary not found");
  const format = mimeType === "audio/mp4" ? "mov" : "wav";
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-decode-"));
  try {
    const inputPath = NodePath.join(dir, format === "mov" ? "input.m4a" : "input.wav");
    const outPath = NodePath.join(dir, "decoded.wav");
    await NodeFSP.writeFile(inputPath, bytes);
    await runFfmpeg(ffmpegPath, [
      "-v",
      "error",
      "-y",
      "-i",
      inputPath,
      "-ac",
      "1",
      "-ar",
      String(ACOUSTIC_SAMPLE_RATE),
      "-c:a",
      "pcm_s16le",
      outPath,
    ]);
    return new Uint8Array(await NodeFSP.readFile(outPath));
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}

export interface SimulateClipOptions {
  readonly sourcePath: string;
  readonly profileId: AcousticProfileId;
  readonly startSec?: number;
  readonly durationSec?: number;
  readonly ffmpegPath?: string;
}

export interface SimulatedClip {
  readonly profile: AcousticProfile;
  readonly bytes: Uint8Array;
  readonly mimeType: ClipMimeType;
  readonly durationSec: number;
  readonly byteLength: number;
  readonly withinSizeLimit: boolean;
  readonly metrics: PcmMetrics;
  readonly signalRmsDbfs?: number;
  readonly noiseRmsDbfs?: number;
  readonly targetSnrDb?: number;
  readonly actualSnrDb?: number;
}

function internalFilterFor(profileId: AcousticProfileId): string | undefined {
  switch (profileId) {
    case "internal_clean":
    case "internal_short_5s":
      return undefined;
    case "internal_quiet_24db":
      return "volume=-24dB";
    case "internal_quiet_36db":
      return "volume=-36dB";
    case "internal_fade_in":
      // Amplitude 0.0004 keeps the first 2.0s below the Android RMS < 20.0 silence threshold.
      return "volume='if(lt(t,2.0),0.0004,if(lt(t,5.0),0.0004+(1-0.0004)*((t-2.0)/3.0),1.0))':eval=frame";
    case "internal_clipped":
      return "volume=12dB";
    default:
      throw new Error(`Unsupported internal profile: ${profileId}`);
  }
}

function micSignalFilterFor(profileId: AcousticProfileId): string {
  // Emulate speaker rolloff -> room reflections -> phone MEMS mic EQ + presence peak -> mild AGC.
  if (
    profileId === "mic_mall_pa_5db" ||
    profileId === "mic_mall_pa_0db" ||
    profileId === "mic_mall_pa_neg3db"
  ) {
    return [
      "highpass=f=260",
      "lowpass=f=5200",
      "equalizer=f=1800:t=q:w=1.4:g=4.5",
      "aecho=0.8:0.86:65|145|260|410:0.52|0.42|0.32|0.22",
      "highpass=f=180",
      "lowpass=f=6800",
      "equalizer=f=2400:t=q:w=1.8:g=3.5",
      "acompressor=threshold=-22dB:ratio=2.8:attack=12:release=160:makeup=2dB",
    ].join(",");
  }

  if (
    profileId === "mic_busy_street_0db" ||
    profileId === "mic_busy_street_neg3db" ||
    profileId === "mic_busy_street_neg6db"
  ) {
    return [
      "highpass=f=180",
      "lowpass=f=7600",
      "volume=-6dB",
      "aecho=0.8:0.84:45|110|195:0.42|0.28|0.16",
      "highpass=f=180",
      "lowpass=f=6800",
      "equalizer=f=2400:t=q:w=1.8:g=3.5",
      "acompressor=threshold=-24dB:ratio=2.8:attack=12:release=180:makeup=2dB",
    ].join(",");
  }

  if (profileId === "mic_pocket_muffled_0db") {
    return [
      "highpass=f=140",
      "lowpass=f=9000",
      "volume=-8dB",
      "aecho=0.8:0.82:20|48|95:0.34|0.24|0.14",
      "highpass=f=180",
      "equalizer=f=2400:t=q:w=1.8:g=3.5",
      "lowpass=f=1800",
      "acompressor=threshold=-24dB:ratio=2.8:attack=12:release=180:makeup=2dB",
    ].join(",");
  }

  if (profileId === "mic_distant_reverb_5db") {
    return [
      "highpass=f=160",
      "lowpass=f=5400",
      "volume=-10dB",
      "aecho=0.8:0.88:35|75|140|230:0.48|0.38|0.28|0.20",
      "highpass=f=180",
      "lowpass=f=6800",
      "equalizer=f=2400:t=q:w=1.6:g=4.0",
      "acompressor=threshold=-26dB:ratio=3.0:attack=15:release=220:makeup=4dB",
    ].join(",");
  }

  return [
    "highpass=f=120",
    "lowpass=f=10000",
    "aecho=0.8:0.82:18|42|85:0.32|0.22|0.14",
    "highpass=f=180",
    "lowpass=f=6800",
    "equalizer=f=2400:t=q:w=1.8:g=3.5",
    "acompressor=threshold=-22dB:ratio=2.8:attack=12:release=160:makeup=2dB",
  ].join(",");
}

function micPostProcessArgs(): ReadonlyArray<string> {
  return [
    "-ac",
    "1",
    "-ar",
    String(ACOUSTIC_SAMPLE_RATE),
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
  ];
}

async function renderNoiseBed(
  ffmpegPath: string,
  profileId: AcousticProfileId,
  durationSec: number,
  outPath: string,
): Promise<void> {
  const dur = durationSec.toFixed(3);
  let filterGraph: string;

  switch (profileId) {
    case "mic_quiet_room_15db":
    case "mic_distant_reverb_5db": {
      const seed = profileId === "mic_quiet_room_15db" ? 101 : 405;
      filterGraph = [
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.4:seed=${seed},highpass=f=65,lowpass=f=4200[pink]`,
        `sine=f=60:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur},volume=0.05[hum]`,
        "[pink][hum]amix=inputs=2:duration=first:normalize=0[out]",
      ].join(";");
      break;
    }
    case "mic_cafe_10db":
    case "mic_cafe_5db":
    case "mic_cafe_0db": {
      const seed = profileId === "mic_cafe_10db" ? 210 : profileId === "mic_cafe_5db" ? 205 : 200;
      filterGraph = [
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.55:seed=${seed},highpass=f=220,lowpass=f=900,tremolo=f=1.6:d=0.4[murmur]`,
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.55:seed=${seed + 1},highpass=f=900,lowpass=f=2600,tremolo=f=4.2:d=0.72[babble]`,
        `anoisesrc=color=white:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.18:seed=${seed + 2},highpass=f=2800,lowpass=f=5800,tremolo=f=7.5:d=0.95[clatter]`,
        "[murmur][babble][clatter]amix=inputs=3:duration=first:normalize=0[out]",
      ].join(";");
      break;
    }
    case "mic_mall_pa_5db":
    case "mic_mall_pa_0db":
    case "mic_mall_pa_neg3db": {
      const seed =
        profileId === "mic_mall_pa_5db" ? 605 : profileId === "mic_mall_pa_0db" ? 600 : 603;
      filterGraph = [
        `anoisesrc=color=brown:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.35:seed=${seed},lowpass=f=180[hvac]`,
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.32:seed=${seed + 1},highpass=f=200,lowpass=f=850,tremolo=f=1.4:d=0.45[murmur]`,
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.34:seed=${seed + 2},highpass=f=850,lowpass=f=2900,tremolo=f=3.7:d=0.72[babble]`,
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.28:seed=${seed + 3},highpass=f=320,lowpass=f=3600,tremolo=f=6.5:d=0.85,volume='if(lt(mod(t,2.1),0.55),1.0,0.08)':eval=frame[bursts]`,
        "[hvac][murmur][babble][bursts]amix=inputs=4:duration=first:normalize=0[out]",
      ].join(";");
      break;
    }
    case "mic_street_5db":
    case "mic_street_0db": {
      const seed = profileId === "mic_street_5db" ? 305 : 300;
      filterGraph = [
        `anoisesrc=color=brown:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.85:seed=${seed},lowpass=f=420[rumble]`,
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.45:seed=${seed + 1},highpass=f=180,lowpass=f=3200,tremolo=f=0.45:d=0.75[wind]`,
        "[rumble][wind]amix=inputs=2:duration=first:normalize=0[out]",
      ].join(";");
      break;
    }
    case "mic_busy_street_0db":
    case "mic_busy_street_neg3db":
    case "mic_busy_street_neg6db": {
      const seed =
        profileId === "mic_busy_street_0db"
          ? 700
          : profileId === "mic_busy_street_neg3db"
            ? 703
            : 706;
      filterGraph = [
        `anoisesrc=color=brown:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.48:seed=${seed},lowpass=f=380[engine]`,
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.38:seed=${seed + 1},highpass=f=400,lowpass=f=4200,tremolo=f=0.32:d=0.85[tire]`,
        `anoisesrc=color=brown:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.30:seed=${seed + 2},lowpass=f=140,tremolo=f=0.55:d=0.80[buffet]`,
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.30:seed=${seed + 3},highpass=f=550,lowpass=f=1200,volume='if(lt(mod(t,3.1),0.45),0.9,0.0)':eval=frame[hornnoise]`,
        `sine=f=740:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur},highpass=f=550,lowpass=f=1200,volume='if(lt(mod(t,3.1),0.45),0.06,0.0)':eval=frame[horntone]`,
        "[engine][tire][buffet][hornnoise][horntone]amix=inputs=5:duration=first:normalize=0[out]",
      ].join(";");
      break;
    }
    case "mic_pocket_muffled_0db": {
      filterGraph = [
        `anoisesrc=color=brown:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.42:seed=800,lowpass=f=320[ambient_low]`,
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.28:seed=801,highpass=f=220,lowpass=f=2200,tremolo=f=2.1:d=0.55[ambient_mid]`,
        `anoisesrc=color=white:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.24:seed=802,highpass=f=250,lowpass=f=3600,tremolo=f=1.9:d=0.90,volume='if(lt(mod(t,1.1),0.28),1.0,0.12)':eval=frame[rustle]`,
        "[ambient_low][ambient_mid][rustle]amix=inputs=3:duration=first:normalize=0[out]",
      ].join(";");
      break;
    }
    case "mic_speech_interference_5db": {
      filterGraph = [
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.6:seed=501,highpass=f=300,lowpass=f=950,tremolo=f=3.8:d=0.85[f1]`,
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.55:seed=502,highpass=f=1000,lowpass=f=2200,tremolo=f=5.4:d=0.9[f2]`,
        `anoisesrc=color=white:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.25:seed=503,highpass=f=2200,lowpass=f=3400,tremolo=f=6.7:d=0.92[f3]`,
        "[f1][f2][f3]amix=inputs=3:duration=first:normalize=0,tremolo=f=1.1:d=0.65[out]",
      ].join(";");
      break;
    }
    case "mic_noise_only_negative": {
      filterGraph = [
        `anoisesrc=color=pink:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.45:seed=901,highpass=f=220,lowpass=f=2600,tremolo=f=3.9:d=0.72[cafe]`,
        `anoisesrc=color=brown:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.55:seed=902,lowpass=f=420[street]`,
        `anoisesrc=color=white:r=${ACOUSTIC_SAMPLE_RATE}:d=${dur}:a=0.14:seed=903,highpass=f=2800,lowpass=f=5800,tremolo=f=7.1:d=0.95[clink]`,
        "[cafe][street][clink]amix=inputs=3:duration=first:normalize=0[out]",
      ].join(";");
      break;
    }
    default:
      throw new Error(`No noise model defined for profile: ${profileId}`);
  }

  await runFfmpeg(ffmpegPath, [
    "-v",
    "error",
    "-y",
    "-filter_complex",
    filterGraph,
    "-map",
    "[out]",
    "-t",
    dur,
    "-ac",
    "1",
    "-ar",
    String(ACOUSTIC_SAMPLE_RATE),
    "-c:a",
    "pcm_s16le",
    outPath,
  ]);
}

export async function simulateClip(options: SimulateClipOptions): Promise<SimulatedClip> {
  const profile = getAcousticProfile(options.profileId);
  const ffmpegPath = options.ffmpegPath ?? resolveFfmpegBinary();
  if (!ffmpegPath) throw new Error("ffmpeg binary not found");

  const startSec = options.startSec ?? 0;
  const durationSec = options.durationSec ?? profile.defaultDurationSec;
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(`Invalid clip duration: ${durationSec}`);
  }
  const dur = durationSec.toFixed(3);
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-sim-"));

  try {
    if (profile.id === "internal_silence_negative") {
      const outPath = NodePath.join(dir, "silence.wav");
      await runFfmpeg(ffmpegPath, [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        `anullsrc=r=${ACOUSTIC_SAMPLE_RATE}:cl=mono`,
        "-t",
        dur,
        "-ac",
        "1",
        "-ar",
        String(ACOUSTIC_SAMPLE_RATE),
        "-c:a",
        "pcm_s16le",
        outPath,
      ]);
      const bytes = new Uint8Array(await NodeFSP.readFile(outPath));
      const metrics = measurePcmMetrics(bytes);
      return {
        profile,
        bytes,
        mimeType: profile.mimeType,
        durationSec: metrics.durationSec,
        byteLength: bytes.byteLength,
        withinSizeLimit: bytes.byteLength <= MAX_CLIP_BYTES,
        metrics,
      };
    }

    if (profile.capture === "internal") {
      const outPath = NodePath.join(dir, `${profile.id}.wav`);
      const filter = internalFilterFor(profile.id);
      const args = [
        "-v",
        "error",
        "-y",
        ...(startSec > 0 ? ["-ss", String(startSec)] : []),
        "-i",
        options.sourcePath,
        "-t",
        dur,
        "-map",
        "0:a:0",
        ...(filter ? ["-af", filter] : []),
        "-ac",
        "1",
        "-ar",
        String(ACOUSTIC_SAMPLE_RATE),
        "-c:a",
        "pcm_s16le",
        outPath,
      ];
      await runFfmpeg(ffmpegPath, args);
      const bytes = new Uint8Array(await NodeFSP.readFile(outPath));
      const metrics = measurePcmMetrics(bytes);
      return {
        profile,
        bytes,
        mimeType: profile.mimeType,
        durationSec: metrics.durationSec,
        byteLength: bytes.byteLength,
        withinSizeLimit: bytes.byteLength <= MAX_CLIP_BYTES,
        metrics,
      };
    }

    const noiseWavPath = NodePath.join(dir, "noise.wav");
    await renderNoiseBed(ffmpegPath, profile.id, durationSec, noiseWavPath);
    const outPath = NodePath.join(dir, `${profile.id}.m4a`);

    if (profile.id === "mic_noise_only_negative") {
      const noiseWav = new Uint8Array(await NodeFSP.readFile(noiseWavPath));
      const noiseMetrics = measurePcmMetrics(noiseWav);
      const targetAmbientRms = PCM16_MAX * 10 ** (-26 / 20);
      const gain = noiseMetrics.rms > 0 ? targetAmbientRms / noiseMetrics.rms : 1;
      await runFfmpeg(ffmpegPath, [
        "-v",
        "error",
        "-y",
        "-i",
        noiseWavPath,
        "-af",
        `volume=${gain.toFixed(6)},highpass=f=180,lowpass=f=6800,equalizer=f=2400:t=q:w=1.8:g=3.5,acompressor=threshold=-22dB:ratio=2.8:attack=12:release=160:makeup=2dB,alimiter=limit=0.98:attack=5:release=50:level=disabled`,
        "-t",
        dur,
        ...micPostProcessArgs(),
        outPath,
      ]);
      const bytes = new Uint8Array(await NodeFSP.readFile(outPath));
      const decodedWav = await decodeAudioToWav(bytes, profile.mimeType, ffmpegPath);
      const metrics = measurePcmMetrics(decodedWav);
      return {
        profile,
        bytes,
        mimeType: profile.mimeType,
        durationSec: metrics.durationSec,
        byteLength: bytes.byteLength,
        withinSizeLimit: bytes.byteLength <= MAX_CLIP_BYTES,
        metrics,
        noiseRmsDbfs: metrics.rmsDbfs,
      };
    }

    const signalWavPath = NodePath.join(dir, "signal.wav");
    await runFfmpeg(ffmpegPath, [
      "-v",
      "error",
      "-y",
      ...(startSec > 0 ? ["-ss", String(startSec)] : []),
      "-i",
      options.sourcePath,
      "-t",
      dur,
      "-map",
      "0:a:0",
      "-af",
      micSignalFilterFor(profile.id),
      "-ac",
      "1",
      "-ar",
      String(ACOUSTIC_SAMPLE_RATE),
      "-c:a",
      "pcm_s16le",
      signalWavPath,
    ]);

    const signalWavBytes = new Uint8Array(await NodeFSP.readFile(signalWavPath));
    const noiseWavBytes = new Uint8Array(await NodeFSP.readFile(noiseWavPath));
    const signalMetrics = measurePcmMetrics(signalWavBytes);
    const noiseMetrics = measurePcmMetrics(noiseWavBytes);
    const targetSnrDb = profile.targetSnrDb ?? 10;
    const targetNoiseRms = signalMetrics.rms / 10 ** (targetSnrDb / 20);
    const noiseGain = noiseMetrics.rms > 0 ? targetNoiseRms / noiseMetrics.rms : 0;

    // Scale both signal and noise uniformly when the linear mix would exceed headroom,
    // preserving exact SNR (including at negative targetSnrDb) without engaging the limiter.
    const signalWav = parsePcmWav(signalWavBytes);
    const noiseWav = parsePcmWav(noiseWavBytes);
    const overlapLen = Math.min(signalWav.samples.length, noiseWav.samples.length);
    let predictedMixPeak = 0;
    for (let i = 0; i < overlapLen; i++) {
      const combined = Math.abs(
        (signalWav.samples[i] ?? 0) + (noiseWav.samples[i] ?? 0) * noiseGain,
      );
      if (combined > predictedMixPeak) predictedMixPeak = combined;
    }
    const maxLinearPeak = 0.95 * PCM16_MAX;
    const mixGain = predictedMixPeak > maxLinearPeak ? maxLinearPeak / predictedMixPeak : 1;
    const effectiveSignalGain = mixGain;
    const effectiveNoiseGain = noiseGain * mixGain;
    const effectiveSignalRms = signalMetrics.rms * effectiveSignalGain;
    const effectiveNoiseRms = noiseMetrics.rms * effectiveNoiseGain;
    const actualSnrDb = measureSnrDb(effectiveSignalRms, effectiveNoiseRms);

    await runFfmpeg(ffmpegPath, [
      "-v",
      "error",
      "-y",
      "-i",
      signalWavPath,
      "-i",
      noiseWavPath,
      "-filter_complex",
      `[0:a]volume=${effectiveSignalGain.toFixed(6)}[s];[1:a]volume=${effectiveNoiseGain.toFixed(6)}[n];[s][n]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.98:attack=5:release=50:level=disabled[mix]`,
      "-map",
      "[mix]",
      "-t",
      dur,
      ...micPostProcessArgs(),
      outPath,
    ]);

    const bytes = new Uint8Array(await NodeFSP.readFile(outPath));
    const decodedWav = await decodeAudioToWav(bytes, profile.mimeType, ffmpegPath);
    const metrics = measurePcmMetrics(decodedWav);

    return {
      profile,
      bytes,
      mimeType: profile.mimeType,
      durationSec: metrics.durationSec,
      byteLength: bytes.byteLength,
      withinSizeLimit: bytes.byteLength <= MAX_CLIP_BYTES,
      metrics,
      signalRmsDbfs: toDbfs(effectiveSignalRms),
      noiseRmsDbfs: toDbfs(effectiveNoiseRms),
      targetSnrDb,
      actualSnrDb,
    };
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}

export interface ExpectedTrack {
  readonly title: string;
  readonly artist: string;
}

export interface SongMatchResult {
  readonly matched: boolean;
  readonly titleMatch: boolean;
  readonly artistMatch: boolean;
  readonly titleScore: number;
  readonly artistScore: number;
  readonly normalizedExpectedTitle: string;
  readonly normalizedActualTitle: string;
  readonly normalizedExpectedArtist: string;
  readonly normalizedActualArtist: string;
  readonly reason: string;
}

const EDITION_PATTERN =
  /\b(?:remaster(?:ed)?|deluxe|radio edit|single version|album version|explicit|clean|official(?: music)? (?:video|audio|lyric video|visualizer)|lyrics?|hd|4k|mono|stereo|live|bonus track|anniversary|version|original mix|mix|edit|extended|from .*?)\b/iu;

function stripDiacritics(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/gu, "");
}

function collapsePunctuation(value: string): string {
  return value
    .replace(/&/gu, " and ")
    .replace(/['’`]/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
}

function normalizeTitle(raw: string): string {
  const base = stripDiacritics(raw).toLowerCase();
  const withoutFeat = base
    .replace(/\(\s*(?:feat\.?|ft\.?|featuring|with)\s+[^)]*\)/gu, " ")
    .replace(/\[\s*(?:feat\.?|ft\.?|featuring|with)\s+[^\]]*\]/gu, " ")
    .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.+$/u, " ");
  const withoutEditions = withoutFeat
    .replace(/\(([^)]*)\)/gu, (match, inner: string) => (EDITION_PATTERN.test(inner) ? " " : match))
    .replace(/\[([^\]]*)\]/gu, (match, inner: string) =>
      EDITION_PATTERN.test(inner) ? " " : match,
    )
    .replace(/\s+[-–]\s+(.+)$/u, (match, suffix: string) =>
      EDITION_PATTERN.test(suffix) || /^\d{4}\b/u.test(suffix.trim()) ? " " : match,
    );
  const collapsed = collapsePunctuation(withoutEditions);
  return collapsed || collapsePunctuation(base);
}

function splitArtistSegments(raw: string): ReadonlyArray<string> {
  const base = stripDiacritics(raw).toLowerCase();
  const parts = base
    .split(
      /\s*(?:,|;|\/|\s+&\s+|\s+and\s+|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+|\s+with\s+|\s+x\s+)\s*/iu,
    )
    .map(collapsePunctuation)
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : [collapsePunctuation(base)].filter((part) => part.length > 0);
}

function normalizeArtist(raw: string): string {
  return collapsePunctuation(stripDiacritics(raw).toLowerCase());
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = chA === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }

  return prev[b.length] ?? Math.max(a.length, b.length);
}

function similarityScore(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const shorter = a.length <= b.length ? a : b;
  const longer = a.length > b.length ? a : b;
  if (longer.includes(shorter) && shorter.length / longer.length >= 0.5) {
    return 0.92;
  }

  const tokensA = new Set(a.split(" "));
  const tokensB = new Set(b.split(" "));
  let overlap = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) overlap++;
  }
  const union = tokensA.size + tokensB.size - overlap;
  const jaccard = union > 0 ? overlap / union : 0;
  const maxLen = Math.max(a.length, b.length);
  const editSim = 1 - levenshtein(a, b) / maxLen;
  return Math.max(jaccard, editSim);
}

function scoreArtist(expectedRaw: string, actualRaw: string): number {
  const expectedNorm = normalizeArtist(expectedRaw);
  const actualNorm = normalizeArtist(actualRaw);
  const fullScore = similarityScore(expectedNorm, actualNorm);
  if (fullScore >= 0.95) return fullScore;

  const expectedSegments = splitArtistSegments(expectedRaw);
  const actualSegments = splitArtistSegments(actualRaw);
  const primaryExpected = expectedSegments[0];
  if (!primaryExpected) return fullScore;

  let bestSegmentScore = 0;
  for (const actualSeg of actualSegments) {
    const score = similarityScore(primaryExpected, actualSeg);
    if (score > bestSegmentScore) bestSegmentScore = score;
  }

  const segmentAdjusted =
    bestSegmentScore >= 0.92 ? Math.min(0.95, bestSegmentScore) : bestSegmentScore;
  return Math.max(fullScore, segmentAdjusted);
}

export function matchRecognizedSong(
  expected: ExpectedTrack,
  actual: RecognizedSong | null,
): SongMatchResult {
  const normalizedExpectedTitle = normalizeTitle(expected.title);
  const normalizedExpectedArtist = normalizeArtist(expected.artist);

  if (!actual) {
    return {
      matched: false,
      titleMatch: false,
      artistMatch: false,
      titleScore: 0,
      artistScore: 0,
      normalizedExpectedTitle,
      normalizedActualTitle: "",
      normalizedExpectedArtist,
      normalizedActualArtist: "",
      reason: "no match returned",
    };
  }

  const normalizedActualTitle = normalizeTitle(actual.title);
  const normalizedActualArtist = normalizeArtist(actual.artist);
  const titleScore = similarityScore(normalizedExpectedTitle, normalizedActualTitle);
  const artistScore = scoreArtist(expected.artist, actual.artist);
  const titleMatch = titleScore >= 0.8;
  const artistMatch = artistScore >= 0.72;
  const matched = titleMatch && artistMatch;

  let reason = "exact/fuzzy match";
  if (!titleMatch && !artistMatch) {
    reason = "title and artist mismatch";
  } else if (!titleMatch) {
    reason = "title mismatch";
  } else if (!artistMatch) {
    reason = "artist mismatch";
  }

  return {
    matched,
    titleMatch,
    artistMatch,
    titleScore,
    artistScore,
    normalizedExpectedTitle,
    normalizedActualTitle,
    normalizedExpectedArtist,
    normalizedActualArtist,
    reason,
  };
}

export interface BenchmarkRunResult {
  readonly trackId: string;
  readonly expectedTitle: string;
  readonly expectedArtist: string;
  readonly profileId: AcousticProfileId;
  readonly group: ProfileGroup;
  readonly capture: CapturePath;
  readonly expectMatch: boolean;
  readonly durationSec: number;
  readonly byteLength: number;
  readonly withinSizeLimit: boolean;
  readonly targetSnrDb?: number;
  readonly actualSnrDb?: number;
  readonly rmsDbfs: number;
  readonly latencyMs: number;
  readonly recognized: RecognizedSong | null;
  readonly match?: SongMatchResult;
  readonly passed: boolean;
  readonly missed: boolean;
  readonly noMatch?: boolean;
  readonly wrongMatch: boolean;
  readonly falsePositive: boolean;
  readonly throttled?: boolean;
  readonly error?: string;
}

export interface ProfileScorecard {
  readonly profileId: AcousticProfileId;
  readonly group: ProfileGroup;
  readonly capture: CapturePath;
  readonly expectMatch: boolean;
  readonly durationSec: number;
  readonly total: number;
  readonly acousticTotal: number;
  readonly passed: number;
  readonly missed: number;
  readonly noMatch: number;
  readonly wrongMatch: number;
  readonly falsePositives: number;
  readonly falseIds: number;
  readonly throttled: number;
  readonly errors: number;
  readonly hitRate: number;
  readonly rawHitRate: number;
  readonly acousticHitRate: number;
  readonly falsePositiveRate: number;
  readonly avgLatencyMs: number;
  readonly p95LatencyMs: number;
  readonly maxLatencyMs: number;
  readonly avgSnrDb?: number;
  readonly avgRmsDbfs: number;
  readonly avgByteLength: number;
}

export interface GroupSummary {
  readonly total: number;
  readonly acousticTotal: number;
  readonly passed: number;
  readonly missed: number;
  readonly noMatch: number;
  readonly wrongMatch: number;
  readonly falsePositives: number;
  readonly falseIds: number;
  readonly throttled: number;
  readonly errors: number;
  readonly hitRate: number;
  readonly rawHitRate: number;
  readonly acousticHitRate: number;
  readonly falsePositiveRate: number;
  readonly avgLatencyMs: number;
  readonly p95LatencyMs: number;
  readonly maxLatencyMs: number;
}

export interface ScorecardSummary {
  readonly byProfile: readonly ProfileScorecard[];
  readonly internal: GroupSummary;
  readonly mic: GroupSummary;
  readonly negative: GroupSummary;
  readonly overall: GroupSummary;
}

function average(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function percentile95(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[index] ?? 0;
}

function summarizeGroup(rows: ReadonlyArray<BenchmarkRunResult>): GroupSummary {
  const total = rows.length;
  let acousticTotal = 0;
  let passed = 0;
  let missed = 0;
  let noMatch = 0;
  let wrongMatch = 0;
  let falsePositives = 0;
  let throttled = 0;
  let errors = 0;
  let negativeAcousticTotal = 0;

  for (const row of rows) {
    const isThrottled = row.throttled === true;
    const isError = !isThrottled && row.error !== undefined;
    if (row.passed) passed++;
    if (isThrottled) {
      throttled++;
    } else if (isError) {
      errors++;
    } else {
      acousticTotal++;
      if (!row.expectMatch) negativeAcousticTotal++;
      if (row.missed || row.noMatch) {
        missed++;
        noMatch++;
      }
      if (row.wrongMatch) wrongMatch++;
      if (row.falsePositive) falsePositives++;
    }
  }

  const falseIds = wrongMatch + falsePositives;
  const rawHitRate = total > 0 ? passed / total : 0;
  const acousticHitRate = acousticTotal > 0 ? passed / acousticTotal : 0;
  const latencies = rows.map((row) => row.latencyMs);
  const maxLatencyMs = latencies.length > 0 ? Math.max(...latencies) : 0;
  return {
    total,
    acousticTotal,
    passed,
    missed,
    noMatch,
    wrongMatch,
    falsePositives,
    falseIds,
    throttled,
    errors,
    hitRate: rawHitRate,
    rawHitRate,
    acousticHitRate,
    falsePositiveRate: negativeAcousticTotal > 0 ? falsePositives / negativeAcousticTotal : 0,
    avgLatencyMs: average(latencies),
    p95LatencyMs: percentile95(latencies),
    maxLatencyMs,
  };
}

export function aggregateScorecard(results: ReadonlyArray<BenchmarkRunResult>): ScorecardSummary {
  const groups = new Map<string, Array<BenchmarkRunResult>>();
  for (const row of results) {
    const key = `${row.profileId}@${Math.round(row.durationSec)}`;
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(row);
    } else {
      groups.set(key, [row]);
    }
  }

  const byProfile: Array<ProfileScorecard> = [];
  for (const rows of groups.values()) {
    const first = rows[0];
    if (!first) continue;
    const summary = summarizeGroup(rows);
    const snrs = rows
      .map((row) => row.actualSnrDb)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    byProfile.push({
      profileId: first.profileId,
      group: first.group,
      capture: first.capture,
      expectMatch: first.expectMatch,
      durationSec: Math.round(first.durationSec),
      total: summary.total,
      acousticTotal: summary.acousticTotal,
      passed: summary.passed,
      missed: summary.missed,
      noMatch: summary.noMatch,
      wrongMatch: summary.wrongMatch,
      falsePositives: summary.falsePositives,
      falseIds: summary.falseIds,
      throttled: summary.throttled,
      errors: summary.errors,
      hitRate: summary.hitRate,
      rawHitRate: summary.rawHitRate,
      acousticHitRate: summary.acousticHitRate,
      falsePositiveRate: summary.falsePositiveRate,
      avgLatencyMs: summary.avgLatencyMs,
      p95LatencyMs: summary.p95LatencyMs,
      maxLatencyMs: summary.maxLatencyMs,
      ...(snrs.length > 0 ? { avgSnrDb: average(snrs) } : {}),
      avgRmsDbfs: average(rows.map((row) => row.rmsDbfs)),
      avgByteLength: average(rows.map((row) => row.byteLength)),
    });
  }

  return {
    byProfile,
    internal: summarizeGroup(results.filter((row) => row.group === "internal")),
    mic: summarizeGroup(results.filter((row) => row.group === "mic")),
    negative: summarizeGroup(results.filter((row) => row.group === "negative")),
    overall: summarizeGroup(results),
  };
}

function padRight(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function padLeft(value: string, width: number): string {
  return value.length >= width ? value : " ".repeat(width - value.length) + value;
}

function formatPct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(0)} KB`;
}

export function formatScorecardTable(
  scorecard: ScorecardSummary,
  results: ReadonlyArray<BenchmarkRunResult>,
  options?: { readonly dryRun?: boolean },
): string {
  const dryRun = options?.dryRun ?? false;
  const lines: Array<string> = [];
  const header = [
    padRight("Profile", 29),
    padLeft("Dur", 4),
    padLeft(dryRun ? "OK/Tot" : "Pass/Tot", 8),
    padLeft(dryRun ? "Rate" : "Raw", 6),
    padLeft("Acoust", 6),
    padLeft("Avg ms", 7),
    padLeft("p95 ms", 7),
    padLeft("Max ms", 7),
    padLeft("429s", 5),
    padLeft("False", 5),
    padLeft("SNR dB", 7),
    padLeft("RMS", 7),
    padLeft("Size", 8),
    "  Notes",
  ].join(" ");
  const divider = "-".repeat(header.length + 18);

  const sections: ReadonlyArray<{
    readonly title: string;
    readonly group: ProfileGroup;
    readonly summary: GroupSummary;
  }> = [
    {
      title: "Internal Audio (audio/wav, 44.1kHz mono 16-bit PCM)",
      group: "internal",
      summary: scorecard.internal,
    },
    {
      title: "Emulated Microphone (audio/mp4, 44.1kHz mono 128kbps AAC)",
      group: "mic",
      summary: scorecard.mic,
    },
    {
      title: "Negative Controls (expect null match)",
      group: "negative",
      summary: scorecard.negative,
    },
  ];

  for (const section of sections) {
    const profileRows = scorecard.byProfile.filter((row) => row.group === section.group);
    if (profileRows.length === 0) continue;
    lines.push("");
    lines.push(`=== ${section.title} ===`);
    lines.push(header);
    lines.push(divider);

    for (const row of profileRows) {
      const matchingResults = results.filter(
        (item) =>
          item.profileId === row.profileId && Math.round(item.durationSec) === row.durationSec,
      );
      let notes = "";
      if (dryRun) {
        const oversized = matchingResults.some((item) => !item.withinSizeLimit);
        notes = oversized ? "OVER 5 MiB LIMIT" : "dry-run ok";
      } else if (row.group === "negative") {
        const noteParts: Array<string> = [];
        if (row.falsePositives > 0) {
          noteParts.push(
            `FP=${row.falsePositives} (${matchingResults
              .filter((item) => item.falsePositive && item.recognized)
              .map((item) => `${item.recognized?.title} - ${item.recognized?.artist}`)
              .join(", ")})`,
          );
        }
        if (row.throttled > 0) noteParts.push(`throttled=${row.throttled}`);
        if (row.errors > 0) noteParts.push(`timeout/error=${row.errors}`);
        if (row.falsePositives === 0 && row.errors === 0 && row.throttled === 0 && row.total > 0) {
          notes = "clean negative";
        } else {
          notes = noteParts.join(" ");
        }
      } else {
        const detailParts: Array<string> = [];
        if (row.missed > 0) detailParts.push(`miss=${row.missed}`);
        if (row.wrongMatch > 0) detailParts.push(`wrong=${row.wrongMatch}`);
        if (row.throttled > 0) detailParts.push(`throttled=${row.throttled}`);
        if (row.errors > 0) detailParts.push(`err=${row.errors}`);
        const firstHit = matchingResults.find((item) => item.passed && item.recognized)?.recognized;
        if (detailParts.length === 0 && firstHit) {
          notes = `${firstHit.title} - ${firstHit.artist}`;
        } else {
          notes = detailParts.join(" ");
        }
      }

      lines.push(
        [
          padRight(row.profileId, 29),
          padLeft(`${row.durationSec}s`, 4),
          padLeft(`${row.passed}/${row.total}`, 8),
          padLeft(formatPct(row.rawHitRate), 6),
          padLeft(row.acousticTotal > 0 ? formatPct(row.acousticHitRate) : "-", 6),
          padLeft(row.avgLatencyMs.toFixed(0), 7),
          padLeft(row.p95LatencyMs.toFixed(0), 7),
          padLeft(row.maxLatencyMs.toFixed(0), 7),
          padLeft(String(row.throttled), 5),
          padLeft(String(row.falseIds), 5),
          padLeft(row.avgSnrDb !== undefined ? row.avgSnrDb.toFixed(1) : "-", 7),
          padLeft(row.avgRmsDbfs.toFixed(1), 7),
          padLeft(formatKb(row.avgByteLength), 8),
          `  ${notes}`,
        ].join(" "),
      );
    }

    lines.push(divider);
    const summaryLabel =
      section.group === "negative"
        ? `Summary: ${section.summary.passed}/${section.summary.total} clean negatives (FP rate ${formatPct(section.summary.falsePositiveRate)}, throttled ${section.summary.throttled}, err ${section.summary.errors}, avg ${section.summary.avgLatencyMs.toFixed(0)}ms, p95 ${section.summary.p95LatencyMs.toFixed(0)}ms, max ${section.summary.maxLatencyMs.toFixed(0)}ms)`
        : `Summary: ${section.summary.passed}/${section.summary.total} raw ${formatPct(section.summary.rawHitRate)} | acoustic ${section.summary.acousticTotal > 0 ? formatPct(section.summary.acousticHitRate) : "-"} (${section.summary.passed}/${section.summary.acousticTotal}) | throttled ${section.summary.throttled} | err ${section.summary.errors} | falseIds ${section.summary.falseIds} | avg ${section.summary.avgLatencyMs.toFixed(0)}ms, p95 ${section.summary.p95LatencyMs.toFixed(0)}ms, max ${section.summary.maxLatencyMs.toFixed(0)}ms`;
    lines.push(summaryLabel);
  }

  lines.push("");
  lines.push(
    `Overall: ${scorecard.overall.passed}/${scorecard.overall.total} raw ${formatPct(scorecard.overall.rawHitRate)} | acoustic ${scorecard.overall.acousticTotal > 0 ? formatPct(scorecard.overall.acousticHitRate) : "-"} | Internal: ${formatPct(scorecard.internal.acousticHitRate)} (raw ${formatPct(scorecard.internal.rawHitRate)}) | Mic: ${formatPct(scorecard.mic.acousticHitRate)} (raw ${formatPct(scorecard.mic.rawHitRate)}) | Negative FP: ${formatPct(scorecard.negative.falsePositiveRate)} | Throttled: ${scorecard.overall.throttled} | Errors: ${scorecard.overall.errors} | False IDs: ${scorecard.overall.falseIds} | Max ms: ${scorecard.overall.maxLatencyMs.toFixed(0)}`,
  );
  return lines.join("\n");
}
