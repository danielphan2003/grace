import { NitroModules } from "react-native-nitro-modules";

import type { GraceStore } from "./GraceStore.nitro.ts";

export type { GraceStore } from "./GraceStore.nitro.ts";

let singleton: GraceStore | null = null;

export const getGraceStore = (): GraceStore => {
  if (singleton === null) {
    singleton = NitroModules.createHybridObject<GraceStore>("GraceStore");
  }
  return singleton;
};
