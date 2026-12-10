// @effect-diagnostics nodeBuiltinImport:off -- OpenSubsonic token auth specifies MD5(password + salt) with constant-time compare.
import * as NodeCrypto from "node:crypto";

import { UserIdentity, type UserRole } from "@grace/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as ServerConfig from "../config/ServerConfig.ts";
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

const timingSafeEqualHex = (left: string, right: string): boolean => {
  const a = Buffer.from(left.toLowerCase(), "utf8");
  const b = Buffer.from(right.toLowerCase(), "utf8");
  if (a.length !== b.length) return false;
  return NodeCrypto.timingSafeEqual(a, b);
};

const decodeSubsonicPassword = (raw: string): string => {
  if (!raw.startsWith("enc:")) return raw;
  const hex = raw.slice(4);
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(hex)) return "";
  return Buffer.from(hex, "hex").toString("utf8");
};

const readHeader = (
  headers: HttpServerRequest.HttpServerRequest["headers"],
  name: string,
): string | undefined => {
  const value = headers[name.toLowerCase()];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
};

export class AuthService extends Context.Service<
  AuthService,
  {
    readonly authenticateRequest: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<UserIdentity, UnauthorizedError | LibraryStore.LibraryStoreError>;
    readonly authenticateSubsonicParams: (
      params: URLSearchParams,
    ) => Effect.Effect<UserIdentity, UnauthorizedError | LibraryStore.LibraryStoreError>;
    readonly requireAdmin: (user: UserIdentity) => Effect.Effect<UserIdentity, ForbiddenError>;
  }
>()("@grace/server/auth/AuthService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const store = yield* LibraryStore.LibraryStore;
  const adminGroups = new Set(config.adminGroups.map((group) => group.toLowerCase()));

  const resolveProxyRole = (groupsHeader: string | undefined): UserRole => {
    if (groupsHeader === undefined) return "member";
    const groups = groupsHeader
      .split(",")
      .map((group) => group.trim().toLowerCase())
      .filter((group) => group.length > 0);
    return groups.some((group) => adminGroups.has(group)) ? "admin" : "member";
  };

  const authenticateRequest = Effect.fn("AuthService.authenticateRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    if (config.trustProxyAuth) {
      const remoteUser = readHeader(request.headers, "remote-user");
      if (remoteUser !== undefined) {
        const displayName = readHeader(request.headers, "remote-name") ?? remoteUser;
        const role = resolveProxyRole(readHeader(request.headers, "remote-groups"));
        const user = yield* store.upsertUser({
          username: remoteUser,
          displayName,
          role,
        });
        return UserIdentity.make({
          id: user.id,
          username: user.username,
          displayName: user.displayName,
          role: user.role,
        });
      }
    }

    if (Option.isSome(config.devUser)) {
      const username = config.devUser.value;
      const user = yield* store.upsertUser({
        username,
        displayName: username,
        role: "admin",
      });
      return UserIdentity.make({
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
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
        const dev = yield* store.upsertUser({
          username: config.devUser.value,
          displayName: config.devUser.value,
          role: "admin",
        });
        return UserIdentity.make({
          id: dev.id,
          username: dev.username,
          displayName: dev.displayName,
          role: dev.role,
        });
      }
      return yield* new UnauthorizedError({ reason: "missing_subsonic_user" });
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

    const token = params.get("t")?.trim();
    const salt = params.get("s")?.trim();
    const passwordParam = params.get("p");

    if (token !== undefined && token.length > 0 && salt !== undefined && salt.length > 0) {
      const expected = NodeCrypto.createHash("md5")
        .update(`${storedPassword}${salt}`)
        .digest("hex");
      if (!timingSafeEqualHex(token, expected)) {
        return yield* new UnauthorizedError({ reason: "invalid_subsonic_token" });
      }
    } else if (passwordParam !== null) {
      const supplied = decodeSubsonicPassword(passwordParam);
      if (!timingSafeEqualHex(supplied, storedPassword)) {
        return yield* new UnauthorizedError({ reason: "invalid_subsonic_password" });
      }
    } else {
      return yield* new UnauthorizedError({ reason: "missing_subsonic_credentials" });
    }

    return UserIdentity.make({
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
    });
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
    requireAdmin,
  });
});

export const layer = Layer.effect(AuthService, make);
