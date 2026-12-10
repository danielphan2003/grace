import { NitroModules } from "react-native-nitro-modules";

import type { GraceAudio } from "./GraceAudio.nitro.ts";

export type {
  AudioPlaybackSnapshot,
  AudioPlaybackState,
  AudioQueueItem,
  AudioStreamQuality,
  GraceAudio,
  ReplayGainMode,
} from "./GraceAudio.nitro.ts";

let singleton: GraceAudio | null = null;

export const getGraceAudio = (): GraceAudio => {
  if (singleton === null) {
    singleton = NitroModules.createHybridObject<GraceAudio>("GraceAudio");
  }
  return singleton;
};
