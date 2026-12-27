// @effect-diagnostics nodeBuiltinImport:off -- Bun native FFI binding for pingdotgg/audio.cpp C ABI (v0.x).
import { CString, FFIType, type Pointer, dlopen, ptr, toArrayBuffer } from "bun:ffi";

import { type PcmAudio, resampleMonoLinear } from "./audioDecode.ts";
import type { RawAlignedWord } from "./romanize.ts";

export interface AudioCppAlignerSession {
  readonly backend: string;
  readonly align: (request: {
    readonly audio: PcmAudio;
    readonly text: string;
    readonly language: string;
    readonly preRomanized?: boolean;
    readonly starFrequency?: "segment" | "edges";
  }) => ReadonlyArray<RawAlignedWord>;
  readonly dispose: () => void;
}

export interface AudioCppSeparatorSession {
  readonly backend: string;
  readonly separateVocals: (audio: PcmAudio) => PcmAudio;
  readonly separateVocalsMono?: (audio: PcmAudio, targetSampleRate: number) => PcmAudio;
  readonly dispose: () => void;
}

export interface AudioCppFfiLibrary {
  readonly abiVersion: string;
  readonly buildVersion: string;
  readonly loadAligner: (
    modelPath: string,
    options: {
      readonly backend: string;
      readonly threads: number;
      readonly sessionOptions?: Readonly<Record<string, string>>;
    },
  ) => AudioCppAlignerSession;
  readonly loadSeparator: (
    modelPath: string,
    options: {
      readonly backend: string;
      readonly threads: number;
      readonly sessionOptions?: Readonly<Record<string, string>>;
    },
  ) => AudioCppSeparatorSession;
  readonly dispose: () => void;
}

const encodeCString = (value: string): Uint8Array => Buffer.from(`${value}\0`, "utf8");

const readCStringPtr = (address: bigint): string => {
  if (address === 0n) return "";
  return new CString(Number(address) as Pointer).toString();
};

const encodeBackendConfig = (
  backend: string,
  device: number,
  threads: number,
): { readonly structBuf: ArrayBuffer; readonly keepAlive: Uint8Array } => {
  const backendCstr = encodeCString(backend);
  // Layout on 64-bit platforms: { const char * backend (8B); int device (4B); int threads (4B); }
  const structBuf = new ArrayBuffer(16);
  const u64 = new BigUint64Array(structBuf);
  const i32 = new Int32Array(structBuf);
  u64[0] = BigInt(ptr(backendCstr));
  i32[2] = device;
  i32[3] = threads;
  return { structBuf, keepAlive: backendCstr };
};

export const bindAudioCppFfi = (libraryPath: string): AudioCppFfiLibrary => {
  const lib = dlopen(libraryPath, {
    audiocpp_abi_version: { args: [], returns: FFIType.u32 },
    audiocpp_build_version: { args: [], returns: FFIType.cstring },
    audiocpp_last_error: { args: [], returns: FFIType.cstring },
    audiocpp_status_string: { args: [FFIType.i32], returns: FFIType.cstring },
    audiocpp_registry_create: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    audiocpp_registry_free: { args: [FFIType.ptr], returns: FFIType.void },
    audiocpp_options_create: { args: [], returns: FFIType.ptr },
    audiocpp_options_set: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    audiocpp_options_free: { args: [FFIType.ptr], returns: FFIType.void },
    audiocpp_model_load: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    audiocpp_model_free: { args: [FFIType.ptr], returns: FFIType.void },
    audiocpp_model_supports: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    audiocpp_session_create: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    audiocpp_session_free: { args: [FFIType.ptr], returns: FFIType.void },
    audiocpp_session_run: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    audiocpp_request_create: { args: [], returns: FFIType.ptr },
    audiocpp_request_free: { args: [FFIType.ptr], returns: FFIType.void },
    audiocpp_request_set_text: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    audiocpp_request_set_option: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    audiocpp_request_set_audio: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.i32],
      returns: FFIType.i32,
    },
    audiocpp_result_free: { args: [FFIType.ptr], returns: FFIType.void },
    audiocpp_result_word_count: { args: [FFIType.ptr], returns: FFIType.u64 },
    audiocpp_result_word: {
      args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    audiocpp_result_named_audio_count: { args: [FFIType.ptr], returns: FFIType.u64 },
    audiocpp_result_named_audio: {
      args: [
        FFIType.ptr,
        FFIType.u64,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
      ],
      returns: FFIType.i32,
    },
    audiocpp_result_audio: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
  });

  const syms = lib.symbols;
  const packedAbi = syms.audiocpp_abi_version();
  const abiMajor = packedAbi >>> 16;
  const abiMinor = (packedAbi >>> 8) & 0xff;
  const abiPatch = packedAbi & 0xff;
  if (abiMajor !== 0) {
    lib.close();
    throw new Error(`Unsupported audio.cpp ABI major version: ${abiMajor}`);
  }

  const check = (status: number, operation: string): void => {
    if (status === 0) return;
    const statusLabel = syms.audiocpp_status_string(status)?.toString() ?? String(status);
    const detail = syms.audiocpp_last_error()?.toString() ?? "";
    throw new Error(`audio.cpp ${operation} failed (${statusLabel})${detail ? `: ${detail}` : ""}`);
  };

  const registryOut = new BigUint64Array(1);
  check(syms.audiocpp_registry_create(null, ptr(registryOut)), "registry creation");
  const registryPtr = Number(registryOut[0]) as Pointer;
  let disposed = false;

  const openModelAndSession = (
    modelPath: string,
    task: "align" | "sep",
    options: {
      readonly backend: string;
      readonly threads: number;
      readonly sessionOptions?: Readonly<Record<string, string>>;
    },
  ): { readonly modelPtr: Pointer; readonly sessionPtr: Pointer; readonly backend: string } => {
    const pathBuf = encodeCString(modelPath);
    const modelOut = new BigUint64Array(1);
    check(
      syms.audiocpp_model_load(registryPtr, ptr(pathBuf), null, null, ptr(modelOut)),
      "model load",
    );
    const modelPtr = Number(modelOut[0]) as Pointer;
    const taskBuf = encodeCString(task);
    const modeBuf = encodeCString("offline");

    const createForBackend = (targetBackend: string): Pointer => {
      const cfg = encodeBackendConfig(targetBackend, 0, options.threads);
      const sessionOut = new BigUint64Array(1);
      const entries = Object.entries(options.sessionOptions ?? {});
      let optionsPtr: Pointer | null = null;
      const keepAliveBufs: Uint8Array[] = [cfg.keepAlive];
      try {
        if (entries.length > 0) {
          const rawOpts = syms.audiocpp_options_create();
          if (!rawOpts) {
            throw new Error("audio.cpp could not allocate session options");
          }
          optionsPtr = Number(rawOpts) as Pointer;
          for (const [key, value] of entries) {
            const keyBuf = encodeCString(key);
            const valBuf = encodeCString(value);
            keepAliveBufs.push(keyBuf, valBuf);
            check(
              syms.audiocpp_options_set(optionsPtr, ptr(keyBuf), ptr(valBuf)),
              `session option ${key}`,
            );
          }
        }
        check(
          syms.audiocpp_session_create(
            modelPtr,
            ptr(taskBuf),
            ptr(modeBuf),
            ptr(cfg.structBuf),
            optionsPtr,
            ptr(sessionOut),
          ),
          `${targetBackend} ${task} session creation`,
        );
        // Keep C-strings alive across the native call.
        void keepAliveBufs;
        return Number(sessionOut[0]) as Pointer;
      } finally {
        if (optionsPtr !== null) {
          syms.audiocpp_options_free(optionsPtr);
        }
      }
    };

    try {
      if (syms.audiocpp_model_supports(modelPtr, ptr(taskBuf), ptr(modeBuf)) !== 1) {
        throw new Error(`Model at '${modelPath}' does not support offline '${task}'`);
      }
      try {
        const sessionPtr = createForBackend(options.backend);
        return { modelPtr, sessionPtr, backend: options.backend };
      } catch (error) {
        if (options.backend === "cpu") throw error;
        const sessionPtr = createForBackend("cpu");
        return { modelPtr, sessionPtr, backend: "cpu" };
      }
    } catch (error) {
      syms.audiocpp_model_free(modelPtr);
      throw error;
    }
  };

  const setOption = (requestPtr: Pointer, key: string, value: string): void => {
    const keyBuf = encodeCString(key);
    const valBuf = encodeCString(value);
    check(
      syms.audiocpp_request_set_option(requestPtr, ptr(keyBuf), ptr(valBuf)),
      `request option ${key}`,
    );
  };

  const copyAudioFromPointer = (
    samplesAddress: bigint,
    frames: number,
    sampleRate: number,
    channels: number,
  ): PcmAudio => {
    const length = frames * channels;
    if (samplesAddress === 0n || length <= 0) {
      return { samples: new Float32Array(0), sampleRate, channels };
    }
    const view = new Float32Array(
      toArrayBuffer(Number(samplesAddress) as Pointer, 0, length * Float32Array.BYTES_PER_ELEMENT),
    );
    const copy = new Float32Array(length);
    copy.set(view);
    return { samples: copy, sampleRate, channels };
  };

  const prepareVocalsMonoFromPointer = (
    samplesAddress: bigint,
    frames: number,
    sampleRate: number,
    channels: number,
    targetSampleRate: number,
  ): PcmAudio => {
    const length = frames * channels;
    if (samplesAddress === 0n || frames <= 0 || channels <= 0 || length <= 0) {
      return { samples: new Float32Array(0), sampleRate, channels: 1 };
    }
    const view = new Float32Array(
      toArrayBuffer(Number(samplesAddress) as Pointer, 0, length * Float32Array.BYTES_PER_ELEMENT),
    );
    const resampled = resampleMonoLinear({ samples: view, sampleRate, channels }, targetSampleRate);
    // Guarantee an owned buffer before audiocpp_result_free invalidates the native view.
    if (resampled.samples.buffer === view.buffer) {
      return { samples: resampled.samples.slice(), sampleRate: resampled.sampleRate, channels: 1 };
    }
    return resampled;
  };

  return {
    abiVersion: `${abiMajor}.${abiMinor}.${abiPatch}`,
    buildVersion: syms.audiocpp_build_version()?.toString() ?? "unknown",
    loadAligner(modelPath, options) {
      const { modelPtr, sessionPtr, backend } = openModelAndSession(modelPath, "align", options);
      let sessionDisposed = false;
      return {
        backend,
        align({ audio, text, language, preRomanized = true, starFrequency = "segment" }) {
          const rawRequestPtr = syms.audiocpp_request_create();
          if (!rawRequestPtr) {
            throw new Error("audio.cpp could not allocate alignment request");
          }
          const requestPtr = Number(rawRequestPtr) as Pointer;
          const resultOut = new BigUint64Array(1);
          try {
            const textBuf = encodeCString(text);
            const langBuf = encodeCString(language);
            check(
              syms.audiocpp_request_set_text(requestPtr, ptr(textBuf), ptr(langBuf)),
              "request text",
            );
            const frames = Math.floor(audio.samples.length / audio.channels);
            check(
              syms.audiocpp_request_set_audio(
                requestPtr,
                ptr(audio.samples),
                BigInt(frames),
                audio.sampleRate,
                audio.channels,
              ),
              "request audio",
            );
            setOption(requestPtr, "text_normalization", preRomanized ? "pre_romanized" : "latin");
            setOption(requestPtr, "star_frequency", starFrequency);
            check(syms.audiocpp_session_run(sessionPtr, requestPtr, ptr(resultOut)), "alignment");
            const resultPtr = Number(resultOut[0]) as Pointer;
            const count = Number(syms.audiocpp_result_word_count(resultPtr));
            const words: RawAlignedWord[] = [];
            const wordOut = new BigUint64Array(1);
            const startOut = new BigInt64Array(1);
            const endOut = new BigInt64Array(1);
            const confOut = new Float32Array(1);
            for (let i = 0; i < count; i += 1) {
              check(
                syms.audiocpp_result_word(
                  resultPtr,
                  BigInt(i),
                  ptr(wordOut),
                  ptr(startOut),
                  ptr(endOut),
                  ptr(confOut),
                ),
                "word read",
              );
              words.push({
                word: readCStringPtr(wordOut[0]!),
                startSeconds: Number(startOut[0]!) / audio.sampleRate,
                endSeconds: Number(endOut[0]!) / audio.sampleRate,
                confidence: confOut[0]!,
              });
            }
            return words;
          } finally {
            if (resultOut[0]! !== 0n) {
              syms.audiocpp_result_free(Number(resultOut[0]!) as Pointer);
            }
            syms.audiocpp_request_free(requestPtr);
          }
        },
        dispose() {
          if (sessionDisposed) return;
          sessionDisposed = true;
          syms.audiocpp_session_free(sessionPtr);
          syms.audiocpp_model_free(modelPtr);
        },
      };
    },
    loadSeparator(modelPath, options) {
      const { modelPtr, sessionPtr, backend } = openModelAndSession(modelPath, "sep", options);
      let sessionDisposed = false;
      const runSeparateVocals = <T>(
        audio: PcmAudio,
        readResult: (
          samplesAddress: bigint,
          frames: number,
          sampleRate: number,
          channels: number,
        ) => T,
      ): T => {
        const rawRequestPtr = syms.audiocpp_request_create();
        if (!rawRequestPtr) {
          throw new Error("audio.cpp could not allocate separation request");
        }
        const requestPtr = Number(rawRequestPtr) as Pointer;
        const resultOut = new BigUint64Array(1);
        try {
          const frames = Math.floor(audio.samples.length / audio.channels);
          check(
            syms.audiocpp_request_set_audio(
              requestPtr,
              ptr(audio.samples),
              BigInt(frames),
              audio.sampleRate,
              audio.channels,
            ),
            "separation audio",
          );
          check(syms.audiocpp_session_run(sessionPtr, requestPtr, ptr(resultOut)), "separation");
          const resultPtr = Number(resultOut[0]) as Pointer;
          const streamCount = Number(syms.audiocpp_result_named_audio_count(resultPtr));
          const idOut = new BigUint64Array(1);
          const samplesOut = new BigUint64Array(1);
          const framesOut = new BigUint64Array(1);
          const sampleRateOut = new Int32Array(1);
          const channelsOut = new Int32Array(1);

          if (streamCount > 0) {
            for (let i = 0; i < streamCount; i += 1) {
              check(
                syms.audiocpp_result_named_audio(
                  resultPtr,
                  BigInt(i),
                  ptr(idOut),
                  ptr(samplesOut),
                  ptr(framesOut),
                  ptr(sampleRateOut),
                  ptr(channelsOut),
                ),
                "named audio read",
              );
              const streamName = readCStringPtr(idOut[0]!).toLowerCase();
              if (streamName === "vocals" || streamName.includes("vocal")) {
                return readResult(
                  samplesOut[0]!,
                  Number(framesOut[0]!),
                  sampleRateOut[0]!,
                  channelsOut[0]!,
                );
              }
            }
            throw new Error("HTDemucs separation output did not include a vocals stem");
          }

          check(
            syms.audiocpp_result_audio(
              resultPtr,
              ptr(samplesOut),
              ptr(framesOut),
              ptr(sampleRateOut),
              ptr(channelsOut),
            ),
            "audio read",
          );
          return readResult(
            samplesOut[0]!,
            Number(framesOut[0]!),
            sampleRateOut[0]!,
            channelsOut[0]!,
          );
        } finally {
          if (resultOut[0]! !== 0n) {
            syms.audiocpp_result_free(Number(resultOut[0]!) as Pointer);
          }
          syms.audiocpp_request_free(requestPtr);
        }
      };
      return {
        backend,
        separateVocals(audio) {
          return runSeparateVocals(audio, copyAudioFromPointer);
        },
        separateVocalsMono(audio, targetSampleRate) {
          return runSeparateVocals(audio, (samplesAddress, frames, sampleRate, channels) =>
            prepareVocalsMonoFromPointer(
              samplesAddress,
              frames,
              sampleRate,
              channels,
              targetSampleRate,
            ),
          );
        },
        dispose() {
          if (sessionDisposed) return;
          sessionDisposed = true;
          syms.audiocpp_session_free(sessionPtr);
          syms.audiocpp_model_free(modelPtr);
        },
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      syms.audiocpp_registry_free(registryPtr);
      lib.close();
    },
  };
};
