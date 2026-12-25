import { describe, expect, it } from "vite-plus/test";
import {
  canSubmitPairingCode,
  formatPairingCountdown,
  formatPairingError,
  normalizeServerUrl,
  parseGracePairingUri,
  validateServerUrl,
} from "./pairing.logic.ts";

const TEST_KEY_32 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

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
    expect(validateServerUrl("http://[]")).not.toBeNull();
    expect(validateServerUrl("http://[abcd]")).not.toBeNull();
    expect(validateServerUrl("http://999.999.999.999")).not.toBeNull();
    expect(validateServerUrl("http://256.1.1.1")).not.toBeNull();
    expect(validateServerUrl("http://[::1]")).toBeNull();
    expect(validateServerUrl("http://[::1]:8787")).toBeNull();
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
      "invalid or expired",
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
    expect(canSubmitPairingCode("", "ABCD", false)).toBe(false);
  });

  it("parses direct and E2EE relayed pairing URIs", () => {
    expect(
      parseGracePairingUri(
        "grace://pair?server=https%3A%2F%2Fgrace.c-137.me&code=ABCD-1234&state=s1",
      ),
    ).toEqual({
      serverUrl: "https://grace.c-137.me",
      code: "ABCD-1234",
      state: "s1",
    });

    expect(
      parseGracePairingUri(
        `grace://pair?code=REL-1&relay=https%3A%2F%2Frelay.c-137.me%2F&node=mac-studio&e2ee=${TEST_KEY_32}`,
      ),
    ).toEqual({
      serverUrl: "https://grace-relay.local/mac-studio",
      code: "REL-1",
      relay: {
        relayUrl: "https://relay.c-137.me",
        nodeId: "mac-studio",
        e2eeKey: TEST_KEY_32,
      },
    });

    expect(
      parseGracePairingUri(
        `https://grace.c-137.me/#pair=WEB-2&relay=https%3A%2F%2Frelay.c-137.me&node=desktop-1&e2ee=${TEST_KEY_32}`,
      ),
    ).toEqual({
      serverUrl: "https://grace-relay.local/desktop-1",
      code: "WEB-2",
      relay: {
        relayUrl: "https://relay.c-137.me",
        nodeId: "desktop-1",
        e2eeKey: TEST_KEY_32,
      },
    });

    expect(parseGracePairingUri("https://grace.c-137.me/#pair=WEB-1")).toEqual({
      serverUrl: "https://grace.c-137.me",
      code: "WEB-1",
    });

    expect(
      parseGracePairingUri("grace://auth/callback?server=https%3A%2F%2Fgrace.c-137.me&token=grc_1"),
    ).toBeNull();

    expect(parseGracePairingUri("https://grace.c-137.me")).toBeNull();
    expect(parseGracePairingUri("grace://pair?server=banana&code=ABCD")).toBeNull();
    expect(parseGracePairingUri("grace://pair?server=http%3A%2F%2F&code=ABCD")).toBeNull();
    expect(
      parseGracePairingUri("grace://pair?server=http%3A%2F%2F%5B%3A%3A1%5D%3A8787&code=ABCD-1234"),
    ).toEqual({
      serverUrl: "http://[::1]:8787",
      code: "ABCD-1234",
    });
    expect(
      parseGracePairingUri("grace://pair?code=BAD-1&relay=https%3A%2F%2Frelay.c-137.me&node=n1"),
    ).toBeNull();
    expect(
      canSubmitPairingCode(
        "",
        `grace://pair?code=REL-1&relay=https%3A%2F%2Frelay.c-137.me&node=mac&e2ee=${TEST_KEY_32}`,
        false,
      ),
    ).toBe(true);
  });
});
