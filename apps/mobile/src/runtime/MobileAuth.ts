// @effect-diagnostics globalFetch:off -- native sign-in, server checks and session exchange.
import {
  META_SERVER_URL,
  META_AUTH_TOKEN,
  normalizeServerUrl,
  sanitizeErrorMessage,
  type MobileConnectionState,
  type RuntimeContext,
} from "./MobileState.ts";
import type { MobileSync } from "./MobileSync.ts";
interface PendingPkceChallenge {
  readonly state: string;
  readonly codeVerifier: string;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const toBase64Url = (base64: string): string =>
  base64.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");

const bytesToBase64Url = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >> 18) & 63] ?? "";
    out += BASE64_ALPHABET[(triple >> 12) & 63] ?? "";
    if (i + 1 < bytes.length) {
      out += BASE64_ALPHABET[(triple >> 6) & 63] ?? "";
    }
    if (i + 2 < bytes.length) {
      out += BASE64_ALPHABET[triple & 63] ?? "";
    }
  }
  return toBase64Url(out);
};

const parseCallbackUri = (
  rawUrl: string,
): { readonly kind: "auth-callback" | "pair"; readonly params: Record<string, string> } | null => {
  const trimmed = rawUrl.trim();
  const [withoutHash] = trimmed.split("#", 1);
  if (withoutHash === undefined) return null;
  const qIndex = withoutHash.indexOf("?");
  const base = qIndex === -1 ? withoutHash : withoutHash.slice(0, qIndex);
  const query = qIndex === -1 ? "" : withoutHash.slice(qIndex + 1);
  let kind: "auth-callback" | "pair" | null = null;
  if (/^grace:\/\/auth\/callback\/?$/iu.test(base)) {
    kind = "auth-callback";
  } else if (/^grace:\/\/pair\/?$/iu.test(base)) {
    kind = "pair";
  } else {
    return null;
  }
  const params: Record<string, string> = {};
  if (query.length > 0) {
    for (const part of query.split("&")) {
      if (part.length === 0) continue;
      const eqIndex = part.indexOf("=");
      const rawKey = eqIndex === -1 ? part : part.slice(0, eqIndex);
      const rawVal = eqIndex === -1 ? "" : part.slice(eqIndex + 1);
      try {
        const key = decodeURIComponent(rawKey.replace(/\+/gu, " "));
        const val = decodeURIComponent(rawVal.replace(/\+/gu, " "));
        params[key] = val;
      } catch {
        // Ignore malformed percent-encoding in callback parameters.
      }
    }
  }
  return { kind, params };
};

export class MobileAuth {
  private readonly context: RuntimeContext;
  private readonly sync: MobileSync;
  constructor(context: RuntimeContext, sync: MobileSync) {
    this.context = context;
    this.sync = sync;
  }
  private get state() {
    return this.context.state;
  }
  private get deps() {
    return this.context.deps;
  }
  private pendingPkce: PendingPkceChallenge | null = null;
  async probeServer(options?: { readonly notify?: boolean }): Promise<boolean> {
    const notify = options?.notify === true;
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    if (baseUrl.length === 0) {
      this.context.setState({
        connectionState: "offline",
        ...(notify ? { statusMessage: "Enter a server URL first." } : {}),
      });
      return false;
    }
    try {
      const healthRes = await this.deps.fetcher(`${baseUrl}/api/health`, {
        method: "GET",
        cache: "no-store",
      });
      if (!healthRes.ok) {
        this.context.setState({
          connectionState: "offline",
          ...(notify ? { statusMessage: `Server returned HTTP ${healthRes.status}.` } : {}),
        });
        return false;
      }
      if (this.state.authToken.trim().length > 0) {
        this.context.setState({
          connectionState: "online",
          ...(notify ? { statusMessage: "Connected to Grace server." } : {}),
        });
        return true;
      }
      try {
        const meRes = await this.deps.fetcher(`${baseUrl}/api/me`, {
          method: "GET",
          cache: "no-store",
        });
        this.context.setState({
          connectionState: meRes.ok ? "online" : "unauthenticated",
          ...(notify
            ? {
                statusMessage: meRes.ok
                  ? "Connected to Grace server."
                  : "Server reachable. Sign in to sync.",
              }
            : {}),
        });
      } catch {
        this.context.setState({
          connectionState: "unauthenticated",
          ...(notify ? { statusMessage: "Server reachable. Sign in to sync." } : {}),
        });
      }
      return true;
    } catch (error) {
      this.context.setState({
        connectionState: "offline",
        ...(notify
          ? { statusMessage: sanitizeErrorMessage(error, "Could not connect to the Grace server.") }
          : {}),
      });
      return false;
    }
  }

  async createPkceLoginRequest(): Promise<{
    readonly url: string;
    readonly state: string;
    readonly codeVerifier: string;
  }> {
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    let codeVerifier = "";
    let state = "";
    let codeChallenge = "";

    try {
      const expoCrypto = await import("expo-crypto");
      codeVerifier = bytesToBase64Url(expoCrypto.getRandomBytes(32));
      state = bytesToBase64Url(expoCrypto.getRandomBytes(16));
      const challengeBase64 = await expoCrypto.digestStringAsync(
        expoCrypto.CryptoDigestAlgorithm.SHA256,
        codeVerifier,
        { encoding: expoCrypto.CryptoEncoding.BASE64 },
      );
      codeChallenge = toBase64Url(challengeBase64);
    } catch {
      const webCrypto = globalThis.crypto;
      if (
        webCrypto === undefined ||
        typeof webCrypto.getRandomValues !== "function" ||
        webCrypto.subtle === undefined
      ) {
        throw new Error("Cryptographic random and SHA-256 support unavailable.");
      }
      const verifierBytes = new Uint8Array(32);
      webCrypto.getRandomValues(verifierBytes);
      const stateBytes = new Uint8Array(16);
      webCrypto.getRandomValues(stateBytes);
      codeVerifier = bytesToBase64Url(verifierBytes);
      state = bytesToBase64Url(stateBytes);
      const digest = await webCrypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(codeVerifier),
      );
      codeChallenge = bytesToBase64Url(new Uint8Array(digest));
    }

    this.pendingPkce = { state, codeVerifier };
    const url = `${baseUrl}/api/auth/mobile-login?code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&state=${encodeURIComponent(state)}`;
    return { url, state, codeVerifier };
  }

  async completeAuthCallbackUrl(url: string): Promise<boolean> {
    const parsed = parseCallbackUri(url);
    if (parsed === null) return false;
    const code = parsed.params.code?.trim() ?? "";
    if (code.length === 0) return false;

    if (parsed.kind === "pair") {
      const server = parsed.params.server?.trim() ?? "";
      if (server.length > 0 && /^https?:\/\//iu.test(server)) {
        this.setServerUrl(normalizeServerUrl(server));
      }
      this.pendingPkce = null;
      return this.exchangeMobileLoginCode(code);
    }

    const callbackState = parsed.params.state?.trim();
    const pending = this.pendingPkce;
    this.pendingPkce = null;
    if (pending !== null) {
      if (callbackState !== pending.state) {
        this.context.setState({ statusMessage: "Sign-in state mismatch. Try again." });
        return false;
      }
      return this.exchangeMobileLoginCode(code, {
        codeVerifier: pending.codeVerifier,
        state: pending.state,
      });
    }

    return this.exchangeMobileLoginCode(
      code,
      callbackState !== undefined && callbackState.length > 0
        ? { state: callbackState }
        : undefined,
    );
  }

  async signOut(): Promise<void> {
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    if (this.state.authToken.trim().length > 0) {
      try {
        await this.deps.fetcher(`${baseUrl}/api/auth/logout`, {
          method: "POST",
          headers: this.sync.authHeaders(),
        });
      } catch {
        // Network errors during sign-out should not block local credential removal.
      }
    }
    this.pendingPkce = null;
    this.sync.suspend();
    this.setAuthToken("");
    this.context.setState({
      connectionState: "unauthenticated",
      statusMessage: "Signed out.",
    });
  }

  setServerUrl(url: string): void {
    if (url !== this.state.serverUrl) this.sync.suspend();
    this.context.setState({ serverUrl: url });
    try {
      this.deps.store.setMeta(META_SERVER_URL, url.trim());
    } catch {
      // Ignore if store has not opened yet.
    }
  }

  setAuthToken(token: string): void {
    const trimmed = token.trim();
    const nextConnection: MobileConnectionState =
      trimmed.length === 0
        ? "unauthenticated"
        : this.state.connectionState === "unauthenticated" ||
            this.state.connectionState === "auth-expired"
          ? "connecting"
          : this.state.connectionState;
    if (token !== this.state.authToken) this.sync.suspend();
    this.context.setState({ authToken: token, connectionState: nextConnection });
    this.deps.audio.setAuthHeader(trimmed.length > 0 ? `Bearer ${trimmed}` : "");
    try {
      this.deps.store.setMeta(META_AUTH_TOKEN, trimmed);
    } catch {
      // Ignore if store has not opened yet.
    }
  }

  getMobileLoginUrl(): string {
    return `${normalizeServerUrl(this.state.serverUrl)}/api/auth/mobile-login`;
  }

  async exchangeMobileLoginCode(
    code: string,
    pkce?: { readonly codeVerifier?: string; readonly state?: string },
  ): Promise<boolean> {
    const trimmed = code.trim();
    if (trimmed.length === 0) return false;
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    this.context.setState({
      connectionState: "connecting",
      statusMessage: "Signing in with Authelia...",
    });
    try {
      const res = await this.deps.fetcher(`${baseUrl}/api/auth/mobile-exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: trimmed,
          label: "Grace Android",
          ...(pkce?.codeVerifier !== undefined ? { codeVerifier: pkce.codeVerifier } : {}),
          ...(pkce?.state !== undefined ? { state: pkce.state } : {}),
        }),
      });
      if (!res.ok) {
        this.context.setState({
          connectionState:
            this.state.authToken.trim().length > 0 ? "auth-expired" : "unauthenticated",
          statusMessage: `Sign-in failed (${res.status}). Try again.`,
        });
        return false;
      }
      const data = (await res.json()) as {
        readonly token?: string;
        readonly user?: { readonly displayName?: string };
      };
      if (typeof data.token !== "string" || data.token.length === 0) {
        this.context.setState({
          connectionState: "unauthenticated",
          statusMessage: "Sign-in response missing token.",
        });
        return false;
      }
      this.setAuthToken(data.token);
      this.context.setState({
        connectionState: "online",
        statusMessage: `Signed in${data.user?.displayName ? ` as ${data.user.displayName}` : ""}. Syncing library...`,
      });
      await this.sync.syncLibrary();
      await this.sync.connectWebSocket();
      return true;
    } catch (error) {
      this.context.setState({
        connectionState: "offline",
        statusMessage: sanitizeErrorMessage(error, "Could not complete sign-in."),
      });
      return false;
    }
  }
}
