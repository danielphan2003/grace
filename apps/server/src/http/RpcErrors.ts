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
import * as Schema from "effect/Schema";

import {
  OperationBadGatewayError,
  OperationBadRequestError,
  OperationNotFoundError,
  OperationUnavailableError,
  OperationUnprocessableError,
  OperationUpstreamResponseError,
} from "./GraceOperations.ts";

const hasTag = (error: unknown, tag: string): boolean =>
  typeof error === "object" && error !== null && "_tag" in error && error._tag === tag;

const rpcMessage = (error: unknown, fallback: string): string => {
  if (typeof error !== "object" || error === null || !("error" in error)) return fallback;
  return typeof error.error === "string" && error.error.length > 0 ? error.error : fallback;
};

const upstreamErrorMessage = (payload: unknown): string => {
  if (typeof payload !== "object" || payload === null || !("error" in payload)) {
    return "provider request failed";
  }
  return typeof payload.error === "string" && payload.error.length > 0
    ? payload.error
    : "provider request failed";
};

const isOperationBadRequestError = Schema.is(OperationBadRequestError);
const isOperationNotFoundError = Schema.is(OperationNotFoundError);
const isOperationUnprocessableError = Schema.is(OperationUnprocessableError);
const isOperationUnavailableError = Schema.is(OperationUnavailableError);
const isOperationBadGatewayError = Schema.is(OperationBadGatewayError);
const isOperationUpstreamResponseError = Schema.is(OperationUpstreamResponseError);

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
    const message = upstreamErrorMessage(error.payload);
    if (error.status === 404) {
      return new GraceRpcNotFoundError({ error: message });
    }
    if (error.status >= 400 && error.status < 500 && error.status !== 429) {
      return new GraceRpcBadRequestError({ error: message });
    }
    return new GraceRpcServiceUnavailableError({ error: message });
  }
  if (hasTag(error, "SchemaError")) {
    return new GraceRpcBadRequestError({ error: "invalid payload" });
  }
  if (hasTag(error, "UnauthorizedError")) {
    return new GraceRpcUnauthorizedError({ error: "unauthorized" });
  }
  if (hasTag(error, "ForbiddenError")) {
    return new GraceRpcForbiddenError({ error: "forbidden" });
  }
  if (hasTag(error, "LibraryStoreError")) {
    return new GraceRpcServiceUnavailableError({ error: "library unavailable" });
  }
  if (hasTag(error, "LibraryScanError")) {
    return new GraceRpcInternalError({ error: "scan failed" });
  }
  if (hasTag(error, "ProviderSettingsError")) {
    return new GraceRpcServiceUnavailableError({ error: "provider settings unavailable" });
  }
  if (hasTag(error, "SlowConsumerError")) {
    return new GraceRpcServiceUnavailableError({ error: "slow_consumer" });
  }
  if (hasTag(error, "GraceRpcBadRequestError")) {
    return new GraceRpcBadRequestError({ error: rpcMessage(error, "invalid request") });
  }
  if (hasTag(error, "GraceRpcUnauthorizedError")) {
    return new GraceRpcUnauthorizedError({ error: rpcMessage(error, "unauthorized") });
  }
  if (hasTag(error, "GraceRpcForbiddenError")) {
    return new GraceRpcForbiddenError({ error: rpcMessage(error, "forbidden") });
  }
  if (hasTag(error, "GraceRpcNotFoundError")) {
    return new GraceRpcNotFoundError({ error: rpcMessage(error, "not found") });
  }
  if (hasTag(error, "GraceRpcConflictError")) {
    return new GraceRpcConflictError({ error: rpcMessage(error, "conflict") });
  }
  if (hasTag(error, "GraceRpcServiceUnavailableError")) {
    return new GraceRpcServiceUnavailableError({
      error: rpcMessage(error, "service unavailable"),
    });
  }
  if (hasTag(error, "GraceRpcInternalError")) {
    return new GraceRpcInternalError({ error: rpcMessage(error, "internal error") });
  }
  return new GraceRpcInternalError({ error: "internal error" });
};
