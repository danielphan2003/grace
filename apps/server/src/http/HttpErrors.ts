import {
  type GraceHttpCommonError,
  GraceHttpBadGatewayError,
  GraceHttpBadRequestError,
  GraceHttpConflictError,
  GraceHttpForbiddenError,
  GraceHttpInternalError,
  GraceHttpNotFoundError,
  GraceHttpPayloadTooLargeError,
  GraceHttpServiceUnavailableError,
  GraceHttpTooManyRequestsError,
  GraceHttpUnauthorizedError,
  GraceHttpUnprocessableEntityError,
  GraceHttpUnsupportedMediaTypeError,
  GraceHttpUpgradeRequiredError,
  type PlaybackQueueState,
} from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  isOperationBadGatewayError,
  isOperationBadRequestError,
  isOperationNotFoundError,
  isOperationUnavailableError,
  isOperationUnprocessableError,
  isOperationUpstreamResponseError,
} from "./GraceOperations.ts";

const statusForError = (error: GraceHttpCommonError): number => {
  switch (error._tag) {
    case "GraceHttpBadRequestError":
      return 400;
    case "GraceHttpUnauthorizedError":
      return 401;
    case "GraceHttpForbiddenError":
      return 403;
    case "GraceHttpNotFoundError":
      return 404;
    case "GraceHttpConflictError":
      return 409;
    case "GraceHttpPayloadTooLargeError":
      return 413;
    case "GraceHttpUnsupportedMediaTypeError":
      return 415;
    case "GraceHttpUnprocessableEntityError":
      return 422;
    case "GraceHttpUpgradeRequiredError":
      return 426;
    case "GraceHttpTooManyRequestsError":
      return 429;
    case "GraceHttpInternalError":
      return 500;
    case "GraceHttpBadGatewayError":
      return 502;
    case "GraceHttpServiceUnavailableError":
      return 503;
  }
};

const graceHttpErrorBody = (error: GraceHttpCommonError): Record<string, unknown> => {
  if (error._tag === "GraceHttpConflictError") {
    return {
      error: error.error,
      ...(error.queue !== undefined ? { queue: error.queue } : {}),
    };
  }
  if (error._tag === "GraceHttpTooManyRequestsError") {
    return {
      error: error.error,
      ...(error.retryAfterSec !== undefined ? { retryAfterSec: error.retryAfterSec } : {}),
    };
  }
  return { error: error.error };
};

const graceHttpResponse = (error: GraceHttpCommonError) => {
  const response = HttpServerResponse.jsonUnsafe(graceHttpErrorBody(error), {
    status: statusForError(error),
  });
  if (error._tag === "GraceHttpTooManyRequestsError" && error.retryAfterSec !== undefined) {
    return HttpServerResponse.setHeaders(response, {
      "retry-after": String(error.retryAfterSec),
    });
  }
  return response;
};

export const httpBadRequest = (error: string) =>
  graceHttpResponse(new GraceHttpBadRequestError({ error }));
export const httpUnauthorized = (error = "unauthorized") =>
  graceHttpResponse(new GraceHttpUnauthorizedError({ error }));
export const httpForbidden = (error = "forbidden") =>
  graceHttpResponse(new GraceHttpForbiddenError({ error }));
export const httpNotFound = (error: string) =>
  graceHttpResponse(new GraceHttpNotFoundError({ error }));
export const httpConflict = (error: string, queue?: PlaybackQueueState) =>
  graceHttpResponse(
    new GraceHttpConflictError({
      error,
      ...(queue !== undefined ? { queue } : {}),
    }),
  );
export const httpPayloadTooLarge = (error = "payload too large") =>
  graceHttpResponse(new GraceHttpPayloadTooLargeError({ error }));
export const httpUnsupportedMediaType = (error: string) =>
  graceHttpResponse(new GraceHttpUnsupportedMediaTypeError({ error }));
export const httpUpgradeRequired = (error = "websocket upgrade required") =>
  graceHttpResponse(new GraceHttpUpgradeRequiredError({ error }));
export const httpTooManyRequests = (error: string, retryAfterSec?: number) =>
  graceHttpResponse(
    new GraceHttpTooManyRequestsError({
      error,
      ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    }),
  );
export const httpInternal = (error: string) =>
  graceHttpResponse(new GraceHttpInternalError({ error }));
export const httpBadGateway = (error: string) =>
  graceHttpResponse(new GraceHttpBadGatewayError({ error }));
export const httpUnavailable = (error: string) =>
  graceHttpResponse(new GraceHttpServiceUnavailableError({ error }));

export interface HttpErrorMessageOverrides {
  readonly unauthorized?: string;
  readonly forbidden?: string;
  readonly libraryUnavailable?: string;
  readonly libraryUnavailableStatus?: number;
  readonly scanFailed?: string;
  readonly scanFailedStatus?: number;
  readonly providerUnavailable?: string;
  readonly schemaError?: string;
  readonly invalidJson?: string;
  readonly internal?: string;
}

const isBodyTooLarge = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("reason" in error)) return false;
  const reason = error.reason;
  if (typeof reason !== "object" || reason === null) return false;
  return (
    "_tag" in reason &&
    reason._tag === "RequestParseError" &&
    "reason" in reason &&
    reason.reason === "BodyTooLarge"
  );
};

const toGraceHttpError = (
  error: unknown,
  messages: HttpErrorMessageOverrides = {},
): GraceHttpCommonError => {
  if (isOperationBadRequestError(error)) {
    return new GraceHttpBadRequestError({ error: error.error });
  }
  if (isOperationNotFoundError(error)) {
    return new GraceHttpNotFoundError({ error: error.error });
  }
  if (isOperationUnprocessableError(error)) {
    return new GraceHttpUnprocessableEntityError({ error: error.error });
  }
  if (isOperationUnavailableError(error)) {
    return new GraceHttpServiceUnavailableError({ error: error.error });
  }
  if (isOperationBadGatewayError(error)) {
    return new GraceHttpBadGatewayError({ error: error.error });
  }
  if (Predicate.isTagged(error, "SchemaError")) {
    return new GraceHttpBadRequestError({ error: messages.schemaError ?? "invalid request" });
  }
  if (isBodyTooLarge(error)) {
    return new GraceHttpPayloadTooLargeError({ error: "payload too large" });
  }
  if (Predicate.isTagged(error, "HttpServerError")) {
    return new GraceHttpBadRequestError({ error: messages.invalidJson ?? "invalid json body" });
  }
  if (Predicate.isTagged(error, "UnauthorizedError")) {
    return new GraceHttpUnauthorizedError({ error: messages.unauthorized ?? "unauthorized" });
  }
  if (Predicate.isTagged(error, "ForbiddenError")) {
    return new GraceHttpForbiddenError({ error: messages.forbidden ?? "forbidden" });
  }
  if (Predicate.isTagged(error, "LibraryStoreError")) {
    const message = messages.libraryUnavailable ?? "library unavailable";
    return (messages.libraryUnavailableStatus ?? 503) === 500
      ? new GraceHttpInternalError({ error: message })
      : new GraceHttpServiceUnavailableError({ error: message });
  }
  if (Predicate.isTagged(error, "LibraryScanError")) {
    const message = messages.scanFailed ?? "scan failed";
    return (messages.scanFailedStatus ?? 500) === 503
      ? new GraceHttpServiceUnavailableError({ error: message })
      : new GraceHttpInternalError({ error: message });
  }
  if (Predicate.isTagged(error, "ProviderSettingsError")) {
    return new GraceHttpServiceUnavailableError({
      error: messages.providerUnavailable ?? "provider settings unavailable",
    });
  }
  if (Predicate.isTagged(error, "InvalidShazamExport")) {
    return new GraceHttpBadRequestError({ error: "invalid SyncedSongs.csv" });
  }
  if (Predicate.isTagged(error, "InvalidYoutubeMusicExport")) {
    return new GraceHttpBadRequestError({ error: "invalid YouTube Music file" });
  }
  return new GraceHttpInternalError({ error: messages.internal ?? "internal error" });
};

const respondHttpFailure = (
  error: unknown,
  messages: HttpErrorMessageOverrides = {},
): HttpServerResponse.HttpServerResponse => {
  if (isOperationUpstreamResponseError(error)) {
    return HttpServerResponse.jsonUnsafe(error.payload, { status: error.status });
  }
  return graceHttpResponse(toGraceHttpError(error, messages));
};

export const withHttpFailureResponse = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  messages: HttpErrorMessageOverrides = {},
): Effect.Effect<A | HttpServerResponse.HttpServerResponse, never, R> =>
  effect.pipe(Effect.catch((error) => Effect.succeed(respondHttpFailure(error, messages))));

export const catchHttpFailures =
  (messages: HttpErrorMessageOverrides = {}) =>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A | HttpServerResponse.HttpServerResponse, never, R> =>
    withHttpFailureResponse(effect, messages);
