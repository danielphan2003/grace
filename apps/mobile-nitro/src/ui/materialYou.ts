import { Platform } from "nitro-ui-core";
import { type MaterialYouPalettes, parseMaterialYouPalettes } from "./materialYou.logic.ts";
import { graceUIKit } from "./uikit.ts";

export function readSystemColorPalettes(): MaterialYouPalettes | null {
  if (Platform.OS !== "android") return null;
  try {
    const uikit = graceUIKit();
    if (!uikit.isSystemColorsAvailable()) return null;
    return parseMaterialYouPalettes(uikit.getSystemColorPalettesJson());
  } catch {
    return null;
  }
}
