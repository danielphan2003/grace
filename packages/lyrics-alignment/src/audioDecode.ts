// @effect-diagnostics nodeBuiltinImport:off -- Audio PCM decoding runs ffmpeg in the isolated alignment worker.
import * as NodeChildProcess from "node:child_process";

export interface PcmAudio {
  /** Interleaved float32 PCM samples in [-1, 1]. */
  readonly samples: Float32Array;
  readonly sampleRate: number;
  readonly channels: number;
}

export const MMS_SAMPLE_RATE = 16_000;
export const HTDEMUCS_SAMPLE_RATE = 44_100;

export const assembleAlignedPcmSamples = (chunks: ReadonlyArray<Uint8Array>): Float32Array => {
  let totalBytes = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    totalBytes += chunks[i]!.byteLength;
  }
  const alignedBytes = totalBytes - (totalBytes % 4);
  const copy = new Uint8Array(alignedBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length && offset < alignedBytes; i += 1) {
    const chunk = chunks[i]!;
    const remaining = alignedBytes - offset;
    if (chunk.byteLength <= remaining) {
      copy.set(chunk, offset);
      offset += chunk.byteLength;
    } else {
      copy.set(chunk.subarray(0, remaining), offset);
      offset += remaining;
    }
  }
  return new Float32Array(copy.buffer);
};

export const decodeAudioFileToPcm = (
  audioPath: string,
  options: { readonly sampleRate: number; readonly channels: number; readonly ffmpegBin?: string },
): Promise<PcmAudio> =>
  new Promise((resolve, reject) => {
    const ffmpeg = options.ffmpegBin ?? "ffmpeg";
    const child = NodeChildProcess.spawn(
      ffmpeg,
      [
        "-v",
        "error",
        "-i",
        audioPath,
        "-vn",
        "-ac",
        String(options.channels),
        "-ar",
        String(options.sampleRate),
        "-f",
        "f32le",
        "-acodec",
        "pcm_f32le",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const chunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(new Error(stderr || `ffmpeg exited with code ${code ?? -1}`));
        return;
      }
      resolve({
        samples: assembleAlignedPcmSamples(chunks),
        sampleRate: options.sampleRate,
        channels: options.channels,
      });
    });
  });

export const downmixToMono = (audio: PcmAudio): PcmAudio => {
  if (audio.channels === 1) return audio;
  const frames = Math.floor(audio.samples.length / audio.channels);
  const mono = new Float32Array(frames);
  const invChannels = 1 / audio.channels;
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    const base = frame * audio.channels;
    for (let ch = 0; ch < audio.channels; ch += 1) {
      sum += audio.samples[base + ch] ?? 0;
    }
    mono[frame] = sum * invChannels;
  }
  return { samples: mono, sampleRate: audio.sampleRate, channels: 1 };
};

export const resampleMonoLinear = (audio: PcmAudio, targetSampleRate: number): PcmAudio => {
  const channels = audio.channels;
  const samples = audio.samples;

  if (channels === 1) {
    if (audio.sampleRate === targetSampleRate || samples.length === 0) {
      return audio;
    }
    const ratio = audio.sampleRate / targetSampleRate;
    const targetLength = Math.max(1, Math.round(samples.length / ratio));
    const out = new Float32Array(targetLength);
    const lastIdx = samples.length - 1;
    for (let i = 0; i < targetLength; i += 1) {
      const srcPos = i * ratio;
      const idx = Math.floor(srcPos);
      const frac = srcPos - idx;
      const a = samples[Math.min(idx, lastIdx)] ?? 0;
      const b = samples[Math.min(idx + 1, lastIdx)] ?? a;
      out[i] = a + (b - a) * frac;
    }
    return { samples: out, sampleRate: targetSampleRate, channels: 1 };
  }

  const frames = Math.floor(samples.length / channels);
  if (audio.sampleRate === targetSampleRate || frames === 0) {
    return downmixToMono(audio);
  }

  const ratio = audio.sampleRate / targetSampleRate;
  const targetLength = Math.max(1, Math.round(frames / ratio));
  const out = new Float32Array(targetLength);
  const lastIdx = frames - 1;

  if (channels === 2) {
    // Round at the downmix boundary (Math.fround) to stay bit-exact with downmixToMono -> resample.
    // Adding 0 first matches `let sum = 0; sum += l; sum += r;` for (-0, -0) pairs.
    for (let i = 0; i < targetLength; i += 1) {
      const srcPos = i * ratio;
      const idx = Math.floor(srcPos);
      const frac = srcPos - idx;
      const idxA = idx < lastIdx ? idx : lastIdx;
      const idxB = idx + 1 < lastIdx ? idx + 1 : lastIdx;
      const baseA = idxA * 2;
      const a = Math.fround((0 + samples[baseA]! + samples[baseA + 1]!) * 0.5);
      let b = a;
      if (idxB !== idxA) {
        const baseB = idxB * 2;
        b = Math.fround((0 + samples[baseB]! + samples[baseB + 1]!) * 0.5);
      }
      out[i] = a + (b - a) * frac;
    }
    return { samples: out, sampleRate: targetSampleRate, channels: 1 };
  }

  const invChannels = 1 / channels;
  for (let i = 0; i < targetLength; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const idxA = idx < lastIdx ? idx : lastIdx;
    const idxB = idx + 1 < lastIdx ? idx + 1 : lastIdx;
    let sumA = 0;
    const baseA = idxA * channels;
    for (let ch = 0; ch < channels; ch += 1) {
      sumA += samples[baseA + ch] ?? 0;
    }
    const a = Math.fround(sumA * invChannels);
    let b = a;
    if (idxB !== idxA) {
      let sumB = 0;
      const baseB = idxB * channels;
      for (let ch = 0; ch < channels; ch += 1) {
        sumB += samples[baseB + ch] ?? 0;
      }
      b = Math.fround(sumB * invChannels);
    }
    out[i] = a + (b - a) * frac;
  }
  return { samples: out, sampleRate: targetSampleRate, channels: 1 };
};

export const sliceMonoAudioWindow = (
  audio: PcmAudio,
  startMs: number,
  endMs: number,
): { readonly audio: PcmAudio; readonly actualStartMs: number } => {
  const totalFrames = audio.samples.length;
  const startFrame = Math.max(
    0,
    Math.min(totalFrames, Math.floor((startMs / 1000) * audio.sampleRate)),
  );
  const endFrame = Math.max(
    startFrame,
    Math.min(totalFrames, Math.ceil((endMs / 1000) * audio.sampleRate)),
  );
  return {
    audio: {
      samples: audio.samples.subarray(startFrame, endFrame),
      sampleRate: audio.sampleRate,
      channels: 1,
    },
    actualStartMs: (startFrame / audio.sampleRate) * 1000,
  };
};
