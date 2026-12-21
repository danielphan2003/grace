import { describe, expect, it } from "vite-plus/test";
import {
  buildMobileLoginUrl,
  canSubmitPairingCode,
  canSubmitToken,
  formatPairingCountdown,
  normalizeServerUrl,
} from "./pairing.logic.ts";

describe("pairing.logic", () => {
  it("normalizes server URLs consistently", () => {
    expect(normalizeServerUrl("https://grace.c-137.me///")).toBe("https://grace.c-137.me");
    expect(normalizeServerUrl("grace.c-137.me")).toBe("https://grace.c-137.me");
    expect(normalizeServerUrl("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
    expect(normalizeServerUrl("   ")).toBe("");
  });

  it("formats countdown and validates submission states", () => {
    expect(formatPairingCountdown(0)).toBe("Expired");
    expect(formatPairingCountdown(61_000)).toBe("1:01");
    expect(canSubmitPairingCode("https://grace.c-137.me", "ABCD", false)).toBe(true);
    expect(canSubmitPairingCode("https://grace.c-137.me", "ABCD", true)).toBe(false);
    expect(canSubmitToken("https://grace.c-137.me", "tok", false)).toBe(true);
    expect(buildMobileLoginUrl("grace.c-137.me/")).toBe(
      "https://grace.c-137.me/api/auth/mobile-login",
    );
  });
});
