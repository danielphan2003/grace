import { describe, expect, it } from "vite-plus/test";
import {
  buildMobileLoginUrl,
  canSubmitPairingCode,
  canSubmitToken,
  formatPairingCountdown,
  formatPairingError,
  normalizeServerUrl,
  validateServerUrl,
} from "./pairing.logic.ts";

describe("pairing.logic", () => {
  it("normalizes server URLs consistently", () => {
    expect(normalizeServerUrl("https://grace.c-137.me///")).toBe("https://grace.c-137.me");
    expect(normalizeServerUrl("grace.c-137.me")).toBe("https://grace.c-137.me");
    expect(normalizeServerUrl("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
    expect(normalizeServerUrl("   ")).toBe("");
  });

  it("validates server URLs before making network calls", () => {
    expect(validateServerUrl("https://grace.c-137.me")).toBeNull();
    expect(validateServerUrl("http://127.0.0.1:18787")).toBeNull();
    expect(validateServerUrl("http://localhost:8787")).toBeNull();
    expect(validateServerUrl("")).not.toBeNull();
    expect(validateServerUrl("not-a-urld")).not.toBeNull();
    expect(validateServerUrl("http://bad host.example")).not.toBeNull();
    expect(validateServerUrl("http://127.0.0.1:99999")).not.toBeNull();
  });

  it("sanitizes raw Cronet and HTTP errors into user-friendly text", () => {
    expect(
      formatPairingError(
        new Error(
          "org.chromium.net.impl.NetworkExceptionImpl: Exception in CronetUrlRequest: net::ERR_NAME_NOT_RESOLVED\n  at CronetUrlRequest.onError(CronetUrlRequest.java:1)",
        ),
        "Fallback",
      ),
    ).toContain("Could not find that server");
    expect(formatPairingError(new Error("Unauthorized"), "Fallback")).toContain(
      "Invalid API token",
    );
    expect(
      formatPairingError(new Error("org.chromium.net.CronetException: unknown"), "Fallback"),
    ).toBe("Fallback");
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
