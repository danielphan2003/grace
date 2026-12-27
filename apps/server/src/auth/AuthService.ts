// @effect-diagnostics nodeBuiltinImport:off -- OpenSubsonic token auth specifies MD5(password + salt) with constant-time compare.
import * as NodeCrypto from "node:crypto";

import { UserIdentity, type TrackId, type UserRole } from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as HttpConditional from "../http/HttpConditional.ts";
import * as LibraryStore from "../library/LibraryStore.ts";

export class UnauthorizedError extends Schema.TaggedError<UnauthorizedError>()(
  "UnauthorizedError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return "Authentication is required.";
  }
}

export class ForbiddenError extends Schema.TaggedError<ForbiddenError>()("ForbiddenError", {
  requiredRole: Schema.String,
}) {
  override get message(): string {
    return "Insufficient permissions for this action.";
  }
}

const timingSafeEqualText = (
  left: string,
  right: string,
  options?: { readonly lowercase?: boolean },
): boolean => {
  const normalize = (value: string): string =>
    options?.lowercase === true ? value.toLowerCase() : value;
  const a = Buffer.from(normalize(left), "utf8");
  const b = Buffer.from(normalize(right), "utf8");
  if (a.length !== b.length) return false;
  return NodeCrypto.timingSafeEqual(a, b);
};

const trimToUndefined = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

const decodeSubsonicPassword = (raw: string): string => {
  if (!raw.startsWith("enc:")) return raw;
  const hex = raw.slice(4);
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(hex)) return "";
  return Buffer.from(hex, "hex").toString("utf8");
};

export interface IssueMobileLoginCodeOptions {
  readonly codeChallenge?: string | undefined;
  readonly codeChallengeMethod?: string | undefined;
  readonly state?: string | undefined;
  readonly short?: boolean | undefined;
}

const SHORT_PAIR_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

const generateShortPairCode = (): string => {
  const bytes = NodeCrypto.randomBytes(6);
  let raw = "";
  for (let i = 0; i < 6; i += 1) {
    raw += SHORT_PAIR_ALPHABET[bytes[i]! & 31]!;
  }
  return `${raw.slice(0, 3)}-${raw.slice(3)}`;
};

const normalizeShortPairCode = (input: string): string | null => {
  const compact = input
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/gu, "");
  if (!/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/u.test(compact)) {
    return null;
  }
  return `${compact.slice(0, 3)}-${compact.slice(3)}`;
};

export interface ExchangeMobileLoginCodeOptions {
  readonly codeVerifier?: string | undefined;
  readonly state?: string | undefined;
}

export class AuthService extends Context.Service<
  AuthService,
  {
    readonly authenticateRequest: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<UserIdentity, UnauthorizedError | LibraryStore.LibraryStoreError>;
    readonly authenticateSubsonicParams: (
      params: URLSearchParams,
    ) => Effect.Effect<UserIdentity, UnauthorizedError | LibraryStore.LibraryStoreError>;
    readonly createApiToken: (
      user: UserIdentity,
      label: string,
    ) => Effect.Effect<
      { readonly token: string; readonly record: LibraryStore.ApiTokenSummary },
      LibraryStore.LibraryStoreError
    >;
    readonly revokePresentingToken: (
      rawToken: string,
    ) => Effect.Effect<boolean, LibraryStore.LibraryStoreError>;
    readonly issueMobileLoginCode: (
      user: UserIdentity,
      options?: IssueMobileLoginCodeOptions,
    ) => Effect.Effect<
      { readonly code: string; readonly expiresAtMs: number },
      UnauthorizedError | LibraryStore.LibraryStoreError
    >;
    readonly exchangeMobileLoginCode: (
      code: string,
      label: string,
      options?: ExchangeMobileLoginCodeOptions,
    ) => Effect.Effect<
      {
        readonly token: string;
        readonly user: UserIdentity;
        readonly record: LibraryStore.ApiTokenSummary;
      },
      UnauthorizedError | LibraryStore.LibraryStoreError
    >;
    readonly issueDevicePairCode: (
      label?: string,
    ) => Effect.Effect<
      { readonly code: string; readonly secret: string; readonly expiresAtMs: number },
      LibraryStore.LibraryStoreError
    >;
    readonly approveDevicePairCode: (
      user: UserIdentity,
      code: string,
    ) => Effect.Effect<
      { readonly label: string },
      UnauthorizedError | LibraryStore.LibraryStoreError
    >;
    readonly pollDevicePairCode: (secret: string) => Effect.Effect<
      | { readonly status: "pending"; readonly expiresAtMs: number }
      | { readonly status: "expired" }
      | {
          readonly status: "approved";
          readonly token: string;
          readonly user: UserIdentity;
          readonly record: LibraryStore.ApiTokenSummary;
        },
      LibraryStore.LibraryStoreError
    >;
    readonly issueWsTicket: (
      user: UserIdentity,
    ) => Effect.Effect<
      { readonly ticket: string; readonly expiresAtMs: number },
      LibraryStore.LibraryStoreError
    >;
    readonly consumeWsTicket: (
      rawTicket: string,
    ) => Effect.Effect<UserIdentity, UnauthorizedError | LibraryStore.LibraryStoreError>;
    readonly issueStreamTicket: (
      user: UserIdentity,
      trackId: TrackId,
    ) => Effect.Effect<
      { readonly ticket: string; readonly expiresAtMs: number },
      LibraryStore.LibraryStoreError
    >;
    readonly resolveStreamTicket: (
      rawTicket: string,
      trackId: TrackId,
    ) => Effect.Effect<UserIdentity, UnauthorizedError | LibraryStore.LibraryStoreError>;
    readonly requireAdmin: (user: UserIdentity) => Effect.Effect<UserIdentity, ForbiddenError>;
  }
>()("@grace/server/auth/AuthService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const store = yield* LibraryStore.LibraryStore;
  const adminGroups = new Set(config.adminGroups.map((group) => group.toLowerCase()));
  const MOBILE_CODE_TTL_MS = 120_000;
  const SHORT_PAIR_CODE_TTL_MS = 300_000;
  const WS_TICKET_TTL_MS = 60_000;
  const STREAM_TICKET_TTL_MS = 60_000;
  const VERIFIED_USERS_CACHE_TTL_MS = 60_000;
  const MAX_VERIFIED_USERS_CACHE = 256;
  const verifiedUsersCache = new Map<
    string,
    { readonly identity: UserIdentity; readonly expiresAtMs: number }
  >();
  const API_TOKEN_CACHE_TTL_MS = 30_000;
  const MAX_API_TOKEN_CACHE = 256;
  const apiTokenUsersCache = new Map<
    string,
    { readonly identity: UserIdentity; readonly expiresAtMs: number }
  >();
  let lastKnownUserMutationEpoch = store.getUserMutationEpoch();
  let lastKnownApiTokenMutationEpoch = store.getApiTokenMutationEpoch();

  const syncUserMutationEpoch = (): void => {
    const currentEpoch = store.getUserMutationEpoch();
    if (currentEpoch !== lastKnownUserMutationEpoch) {
      verifiedUsersCache.clear();
      apiTokenUsersCache.clear();
      lastKnownUserMutationEpoch = currentEpoch;
    }
  };

  const syncApiTokenMutationEpoch = (): void => {
    const currentEpoch = store.getApiTokenMutationEpoch();
    if (currentEpoch !== lastKnownApiTokenMutationEpoch) {
      apiTokenUsersCache.clear();
      lastKnownApiTokenMutationEpoch = currentEpoch;
    }
  };

  const cacheApiTokenUser = (
    tokenHash: string,
    identity: UserIdentity,
    expiresAtMs: number,
  ): UserIdentity => {
    if (apiTokenUsersCache.has(tokenHash)) {
      apiTokenUsersCache.delete(tokenHash);
    } else if (apiTokenUsersCache.size >= MAX_API_TOKEN_CACHE) {
      const oldest = apiTokenUsersCache.keys().next().value;
      if (oldest !== undefined) {
        apiTokenUsersCache.delete(oldest);
      }
    }
    apiTokenUsersCache.set(tokenHash, { identity, expiresAtMs });
    return identity;
  };

  const cacheVerifiedUser = (identity: UserIdentity, expiresAtMs: number): UserIdentity => {
    if (verifiedUsersCache.has(identity.username)) {
      verifiedUsersCache.delete(identity.username);
    } else if (verifiedUsersCache.size >= MAX_VERIFIED_USERS_CACHE) {
      const oldest = verifiedUsersCache.keys().next().value;
      if (oldest !== undefined) {
        verifiedUsersCache.delete(oldest);
      }
    }
    verifiedUsersCache.set(identity.username, { identity, expiresAtMs });
    return identity;
  };

  const resolveOrUpsertUser = Effect.fnUntraced(function* (input: {
    readonly username: string;
    readonly displayName: string;
    readonly role: UserRole;
  }) {
    syncUserMutationEpoch();
    const now = yield* Clock.currentTimeMillis;
    const cached = verifiedUsersCache.get(input.username);
    if (cached !== undefined) {
      if (
        cached.expiresAtMs > now &&
        cached.identity.displayName === input.displayName &&
        cached.identity.role === input.role
      ) {
        return cacheVerifiedUser(cached.identity, cached.expiresAtMs);
      }
      verifiedUsersCache.delete(input.username);
    }

    const existing = yield* store.getUserByUsername(input.username);
    if (
      Option.isSome(existing) &&
      existing.value.displayName === input.displayName &&
      existing.value.role === input.role
    ) {
      return cacheVerifiedUser(
        UserIdentity.make({
          id: existing.value.id,
          username: existing.value.username,
          displayName: existing.value.displayName,
          role: existing.value.role,
        }),
        now + VERIFIED_USERS_CACHE_TTL_MS,
      );
    }

    const upserted = yield* store.upsertUser(input);
    // Re-sync after our own upsertUser so we do not invalidate the newly written entry on next read.
    syncUserMutationEpoch();
    return cacheVerifiedUser(
      UserIdentity.make({
        id: upserted.id,
        username: upserted.username,
        displayName: upserted.displayName,
        role: upserted.role,
      }),
      now + VERIFIED_USERS_CACHE_TTL_MS,
    );
  });

  const resolveProxyRole = (groupsHeader: string | undefined): UserRole => {
    if (groupsHeader === undefined) return "member";
    const groups = groupsHeader
      .split(",")
      .map((group) => group.trim().toLowerCase())
      .filter((group) => group.length > 0);
    return groups.some((group) => adminGroups.has(group)) ? "admin" : "member";
  };

  const hashApiToken = (token: string): string =>
    NodeCrypto.createHash("sha256").update(token, "utf8").digest("hex");

  const authenticateRequest = Effect.fn("AuthService.authenticateRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const authHeader = HttpConditional.readHeaderValue(request.headers, "authorization");
    if (authHeader !== undefined && /^bearer\s+/iu.test(authHeader)) {
      const token = authHeader.replace(/^bearer\s+/iu, "").trim();
      if (token.length === 0) {
        return yield* new UnauthorizedError({ reason: "empty_bearer_token" });
      }
      syncUserMutationEpoch();
      syncApiTokenMutationEpoch();
      const tokenHash = hashApiToken(token);
      const cached = apiTokenUsersCache.get(tokenHash);
      if (cached !== undefined) {
        const now = yield* Clock.currentTimeMillis;
        if (cached.expiresAtMs > now) {
          return cacheApiTokenUser(tokenHash, cached.identity, cached.expiresAtMs);
        }
        apiTokenUsersCache.delete(tokenHash);
      }
      const matched = yield* store.findUserByTokenHash(tokenHash);
      if (Option.isSome(matched)) {
        const now = yield* Clock.currentTimeMillis;
        return cacheApiTokenUser(tokenHash, matched.value, now + API_TOKEN_CACHE_TTL_MS);
      }
      // Never fall through to proxy or dev headers when an invalid Bearer token is presented.
      return yield* new UnauthorizedError({ reason: "invalid_bearer_token" });
    }

    if (config.trustProxyAuth) {
      const remoteUser = HttpConditional.readHeaderValue(request.headers, "remote-user");
      if (remoteUser !== undefined) {
        const displayName =
          HttpConditional.readHeaderValue(request.headers, "remote-name") ?? remoteUser;
        const role = resolveProxyRole(
          HttpConditional.readHeaderValue(request.headers, "remote-groups"),
        );
        return yield* resolveOrUpsertUser({
          username: remoteUser,
          displayName,
          role,
        });
      }
    }

    if (Option.isSome(config.devUser)) {
      const username = config.devUser.value;
      return yield* resolveOrUpsertUser({
        username,
        displayName: username,
        role: "admin",
      });
    }

    return yield* new UnauthorizedError({ reason: "missing_identity" });
  });

  const authenticateSubsonicParams = Effect.fn("AuthService.authenticateSubsonicParams")(function* (
    params: URLSearchParams,
  ) {
    const username = params.get("u")?.trim();
    if (username === undefined || username.length === 0) {
      if (Option.isSome(config.devUser)) {
        return yield* resolveOrUpsertUser({
          username: config.devUser.value,
          displayName: config.devUser.value,
          role: "admin",
        });
      }
      return yield* new UnauthorizedError({ reason: "missing_subsonic_user" });
    }

    const verifySubsonicPassword = Effect.fn("AuthService.verifySubsonicPassword")(function* (
      expectedPassword: string,
    ) {
      const token = params.get("t")?.trim();
      const salt = params.get("s")?.trim();
      const passwordParam = params.get("p");
      if (token !== undefined && token.length > 0 && salt !== undefined && salt.length > 0) {
        const expected = NodeCrypto.createHash("md5")
          .update(`${expectedPassword}${salt}`)
          .digest("hex");
        if (!timingSafeEqualText(token, expected, { lowercase: true })) {
          return yield* new UnauthorizedError({ reason: "invalid_subsonic_token" });
        }
        return;
      }
      if (passwordParam !== null) {
        const supplied = decodeSubsonicPassword(passwordParam);
        if (!timingSafeEqualText(supplied, expectedPassword)) {
          return yield* new UnauthorizedError({ reason: "invalid_subsonic_password" });
        }
        return;
      }
      return yield* new UnauthorizedError({ reason: "missing_subsonic_credentials" });
    });

    if (
      Option.isSome(config.subsonicServiceUser) &&
      Option.isSome(config.subsonicServicePassword) &&
      config.subsonicServiceUser.value.length > 0 &&
      config.subsonicServicePassword.value.length > 0 &&
      username === config.subsonicServiceUser.value
    ) {
      yield* verifySubsonicPassword(config.subsonicServicePassword.value);
      return yield* resolveOrUpsertUser({
        username,
        displayName: username,
        role: "member",
      });
    }

    const userOption = yield* store.getUserByUsername(username);
    if (Option.isNone(userOption)) {
      return yield* new UnauthorizedError({ reason: "unknown_subsonic_user" });
    }
    const user = userOption.value;
    const storedPassword = user.subsonicPassword;
    if (storedPassword === undefined || storedPassword.length === 0) {
      return yield* new UnauthorizedError({ reason: "subsonic_password_not_set" });
    }

    yield* verifySubsonicPassword(storedPassword);

    return UserIdentity.make({
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
    });
  });

  const createApiToken = Effect.fn("AuthService.createApiToken")(function* (
    user: UserIdentity,
    label: string,
  ) {
    const normalizedLabel = label.trim().slice(0, 64) || "Mobile device";
    const id = `tok_${NodeCrypto.randomBytes(8).toString("hex")}`;
    const token = `grc_${NodeCrypto.randomBytes(24).toString("base64url")}`;
    const record = yield* store.createApiToken({
      id,
      userId: user.id,
      label: normalizedLabel,
      tokenHash: hashApiToken(token),
    });
    return { token, record };
  });

  const revokePresentingToken = Effect.fn("AuthService.revokePresentingToken")(function* (
    rawToken: string,
  ) {
    const trimmed = rawToken.trim();
    if (trimmed.length === 0) return false;
    return yield* store.revokeApiTokenByHash(hashApiToken(trimmed));
  });

  const issueMobileLoginCode = Effect.fn("AuthService.issueMobileLoginCode")(function* (
    user: UserIdentity,
    options?: IssueMobileLoginCodeOptions,
  ) {
    const codeChallenge = trimToUndefined(options?.codeChallenge);
    const codeChallengeMethod = trimToUndefined(options?.codeChallengeMethod);
    const state = trimToUndefined(options?.state);

    if (codeChallengeMethod !== undefined && codeChallengeMethod !== "S256") {
      return yield* new UnauthorizedError({ reason: "unsupported_code_challenge_method" });
    }
    if (codeChallengeMethod !== undefined && codeChallenge === undefined) {
      return yield* new UnauthorizedError({ reason: "missing_code_challenge" });
    }

    const now = yield* Clock.currentTimeMillis;
    const useShort = options?.short === true && codeChallenge === undefined && state === undefined;
    const code = useShort
      ? generateShortPairCode()
      : NodeCrypto.randomBytes(24).toString("base64url");
    const expiresAtMs = now + (useShort ? SHORT_PAIR_CODE_TTL_MS : MOBILE_CODE_TTL_MS);
    yield* store.createMobileAuthCode({
      codeHash: hashApiToken(code),
      user,
      codeChallenge,
      state,
      expiresAtMs,
      createdAtMs: now,
    });
    return { code, expiresAtMs };
  });

  const exchangeMobileLoginCode = Effect.fn("AuthService.exchangeMobileLoginCode")(function* (
    code: string,
    label: string,
    options?: ExchangeMobileLoginCodeOptions,
  ) {
    const trimmed = code.trim();
    if (trimmed.length === 0) {
      return yield* new UnauthorizedError({ reason: "invalid_or_expired_mobile_code" });
    }
    const normalizedShort =
      options?.codeVerifier === undefined && options?.state === undefined
        ? normalizeShortPairCode(trimmed)
        : null;
    const lookupCode = normalizedShort ?? trimmed;
    const now = yield* Clock.currentTimeMillis;
    const consumed = yield* store.consumeMobileAuthCode(hashApiToken(lookupCode), now);
    if (Option.isNone(consumed)) {
      return yield* new UnauthorizedError({ reason: "invalid_or_expired_mobile_code" });
    }
    const entry = consumed.value;

    if (entry.codeChallenge !== undefined) {
      const verifier = options?.codeVerifier?.trim();
      if (verifier === undefined || verifier.length === 0) {
        return yield* new UnauthorizedError({ reason: "missing_code_verifier" });
      }
      const computedChallenge = NodeCrypto.createHash("sha256")
        .update(verifier, "utf8")
        .digest("base64url");
      if (!timingSafeEqualText(computedChallenge, entry.codeChallenge)) {
        return yield* new UnauthorizedError({ reason: "invalid_code_verifier" });
      }
    }

    if (entry.state !== undefined) {
      const suppliedState = options?.state?.trim();
      if (suppliedState === undefined || !timingSafeEqualText(suppliedState, entry.state)) {
        return yield* new UnauthorizedError({ reason: "invalid_auth_state" });
      }
    }

    const created = yield* createApiToken(entry.user, label);
    return {
      token: created.token,
      user: entry.user,
      record: created.record,
    };
  });

  const issueDevicePairCode = Effect.fn("AuthService.issueDevicePairCode")(function* (
    label?: string,
  ) {
    const normalizedLabel = label?.trim().slice(0, 64) || "Android phone";
    const now = yield* Clock.currentTimeMillis;
    const expiresAtMs = now + SHORT_PAIR_CODE_TTL_MS;
    const secret = NodeCrypto.randomBytes(32).toString("base64url");
    const code = generateShortPairCode();
    yield* store.createDevicePairCode({
      secretHash: hashApiToken(secret),
      codeHash: hashApiToken(code),
      label: normalizedLabel,
      expiresAtMs,
      createdAtMs: now,
    });
    return { code, secret, expiresAtMs };
  });

  const approveDevicePairCode = Effect.fn("AuthService.approveDevicePairCode")(function* (
    user: UserIdentity,
    code: string,
  ) {
    const normalized = normalizeShortPairCode(code);
    if (normalized === null) {
      return yield* new UnauthorizedError({ reason: "invalid_or_expired_device_code" });
    }
    const now = yield* Clock.currentTimeMillis;
    const approved = yield* store.approveDevicePairCode({
      codeHash: hashApiToken(normalized),
      user,
      nowMs: now,
    });
    if (Option.isNone(approved)) {
      return yield* new UnauthorizedError({ reason: "invalid_or_expired_device_code" });
    }
    return approved.value;
  });

  const pollDevicePairCode = Effect.fn("AuthService.pollDevicePairCode")(function* (
    secret: string,
  ) {
    const trimmed = secret.trim();
    if (trimmed.length === 0) {
      return { status: "expired" } as const;
    }
    const now = yield* Clock.currentTimeMillis;
    const result = yield* store.pollDevicePairCode(hashApiToken(trimmed), now);
    if (result.status !== "approved") {
      return result;
    }
    const created = yield* createApiToken(result.user, result.label);
    return {
      status: "approved",
      token: created.token,
      user: result.user,
      record: created.record,
    } as const;
  });

  const issueWsTicket = Effect.fn("AuthService.issueWsTicket")(function* (user: UserIdentity) {
    const now = yield* Clock.currentTimeMillis;
    const ticket = NodeCrypto.randomBytes(24).toString("base64url");
    const expiresAtMs = now + WS_TICKET_TTL_MS;
    yield* store.createWsTicket({
      ticketHash: hashApiToken(ticket),
      user,
      expiresAtMs,
      nowMs: now,
    });
    return { ticket, expiresAtMs };
  });

  const consumeWsTicket = Effect.fn("AuthService.consumeWsTicket")(function* (rawTicket: string) {
    const trimmed = rawTicket.trim();
    if (trimmed.length === 0) {
      return yield* new UnauthorizedError({ reason: "empty_ws_ticket" });
    }
    const now = yield* Clock.currentTimeMillis;
    const matched = yield* store.consumeWsTicket(hashApiToken(trimmed), now);
    if (Option.isNone(matched)) {
      return yield* new UnauthorizedError({ reason: "invalid_or_expired_ws_ticket" });
    }
    return matched.value;
  });

  const issueStreamTicket = Effect.fn("AuthService.issueStreamTicket")(function* (
    user: UserIdentity,
    trackId: TrackId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const ticket = NodeCrypto.randomBytes(24).toString("base64url");
    const expiresAtMs = now + STREAM_TICKET_TTL_MS;
    yield* store.createStreamTicket({
      ticketHash: hashApiToken(ticket),
      user,
      trackId,
      expiresAtMs,
      nowMs: now,
    });
    return { ticket, expiresAtMs };
  });

  const resolveStreamTicket = Effect.fn("AuthService.resolveStreamTicket")(function* (
    rawTicket: string,
    trackId: TrackId,
  ) {
    const trimmed = rawTicket.trim();
    if (trimmed.length === 0) {
      return yield* new UnauthorizedError({ reason: "empty_stream_ticket" });
    }
    const now = yield* Clock.currentTimeMillis;
    const matched = yield* store.resolveStreamTicket(hashApiToken(trimmed), trackId, now);
    if (Option.isNone(matched)) {
      return yield* new UnauthorizedError({ reason: "invalid_or_expired_stream_ticket" });
    }
    return matched.value;
  });

  const requireAdmin = Effect.fn("AuthService.requireAdmin")(function* (user: UserIdentity) {
    if (user.role !== "admin") {
      return yield* new ForbiddenError({ requiredRole: "admin" });
    }
    return user;
  });

  return AuthService.of({
    authenticateRequest,
    authenticateSubsonicParams,
    createApiToken,
    revokePresentingToken,
    issueMobileLoginCode,
    exchangeMobileLoginCode,
    issueDevicePairCode,
    approveDevicePairCode,
    pollDevicePairCode,
    issueWsTicket,
    consumeWsTicket,
    issueStreamTicket,
    resolveStreamTicket,
    requireAdmin,
  });
});

export const layer = Layer.effect(AuthService, make);
