import { getGraceAudio } from "@grace/mobile-audio-native";
import { getGraceStore } from "@grace/mobile-store-native";

import { createMobileGraceController, type MobileGraceController } from "./MobileGraceStore.ts";

let defaultController: MobileGraceController | null = null;

export const getMobileGraceController = (): MobileGraceController => {
  if (defaultController === null) {
    defaultController = createMobileGraceController({
      audio: getGraceAudio(),
      store: getGraceStore(),
    });
  }
  return defaultController;
};
