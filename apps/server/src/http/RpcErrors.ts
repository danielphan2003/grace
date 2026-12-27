import {
  GraceRpcBadRequestError,
  GraceRpcConflictError,
  GraceRpcForbiddenError,
  GraceRpcInternalError,
  GraceRpcNotFoundError,
  GraceRpcServiceUnavailableError,
  GraceRpcUnauthorizedError,
  type GraceRpcError,
} from "@grace/contracts";
import * as Predicate from "effect/Predicate";

import {
  isOperationBadGatewayError,
  isOperationBadRequestError,
  isOperationNotFoundError,
  isOperationUnavailableError,
  isOperationUnprocessableError,
  isOperationUpstreamResponseError,
} from "./GraceOperations.ts";

const rpcMessage = (error: unknown, fallback: string): string => {
  if (!Predicate.isObject(error) || !("error" in error)) return fallback;
  return typeof error.error === "string" && error.error.length > 0 ? error.error : fallback;
};

export const toGraceRpcError = (error: unknown): GraceRpcError => {
  if (isOperationBadRequestError(error)) {
    return new GraceRpcBadRequestError({ error: error.error });
  }
  if (isOperationNotFoundError(error)) {
    return new GraceRpcNotFoundError({ error: error.error });
  }
  if (isOperationUnprocessableError(error)) {
    return new GraceRpcBadRequestError({ error: error.error });
  }
  if (isOperationUnavailableError(error)) {
    return new GraceRpcServiceUnavailableError({ error: error.error });
  }
  if (isOperationBadGatewayError(error)) {
    return new GraceRpcServiceUnavailableError({ error: error.error });
  }
  if (isOperationUpstreamResponseError(error)) {
    const message = rpcMessage(error.payload, "provider request failed");
    if (error.status === 404) {
      return new GraceRpcNotFoundError({ error: message });
    }
    if (error.status >= 400 && error.status < 500 && error.status !== 429) {
      return new GraceRpcBadRequestError({ error: message });
    }
    return new GraceRpcServiceUnavailableError({ error: message });
  }
  if (Predicate.isTagged(error, "SchemaError")) {
    return new GraceRpcBadRequestError({ error: "invalid payload" });
  }
  if (Predicate.isTagged(error, "UnauthorizedError")) {
    return new GraceRpcUnauthorizedError({ error: "unauthorized" });
  }
  if (Predicate.isTagged(error, "ForbiddenError")) {
    return new GraceRpcForbiddenError({ error: "forbidden" });
  }
  if (Predicate.isTagged(error, "LibraryStoreError")) {
    return new GraceRpcServiceUnavailableError({ error: "library unavailable" });
  }
  if (Predicate.isTagged(error, "LibraryScanError")) {
    return new GraceRpcInternalError({ error: "scan failed" });
  }
  if (Predicate.isTagged(error, "ProviderSettingsError")) {
    return new GraceRpcServiceUnavailableError({ error: "provider settings unavailable" });
  }
  if (Predicate.isTagged(error, "SlowConsumerError")) {
    return new GraceRpcServiceUnavailableError({ error: "slow_consumer" });
  }
  if (Predicate.isTagged(error, "GraceRpcBadRequestError")) {
    return new GraceRpcBadRequestError({ error: rpcMessage(error, "invalid request") });
  }
  if (Predicate.isTagged(error, "GraceRpcUnauthorizedError")) {
    return new GraceRpcUnauthorizedError({ error: rpcMessage(error, "unauthorized") });
  }
  if (Predicate.isTagged(error, "GraceRpcForbiddenError")) {
    return new GraceRpcForbiddenError({ error: rpcMessage(error, "forbidden") });
  }
  if (Predicate.isTagged(error, "GraceRpcNotFoundError")) {
    return new GraceRpcNotFoundError({ error: rpcMessage(error, "not found") });
  }
  if (Predicate.isTagged(error, "GraceRpcConflictError")) {
    return new GraceRpcConflictError({ error: rpcMessage(error, "conflict") });
  }
  if (Predicate.isTagged(error, "GraceRpcServiceUnavailableError")) {
    return new GraceRpcServiceUnavailableError({
      error: rpcMessage(error, "service unavailable"),
    });
  }
  if (Predicate.isTagged(error, "GraceRpcInternalError")) {
    return new GraceRpcInternalError({ error: rpcMessage(error, "internal error") });
  }
  return new GraceRpcInternalError({ error: "internal error" });
};
