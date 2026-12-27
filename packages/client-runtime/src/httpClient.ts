// @effect-diagnostics preferSchemaOverJson:off -- decodes raw error bodies and HTTP response bytes before schema decoding.
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpApi from "effect/http-api/HttpApi";
import { GraceHttpApi, GraceHttpCommonError } from "@grace/contracts/httpApi";
import * as Context from "effect/Context";
import * as Cookies from "effect/http/Cookies";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Inspectable from "effect/Inspectable";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as Option from "effect/Option";
import * as Pipeable from "effect/Pipeable";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type {
  GraceAbortSignal,
  GraceHttpHost,
  GraceHttpRequestInit,
  GraceHttpResponse,
} from "./host.ts";
import { utf8Decode, utf8Encode } from "./relayCrypto.ts";

class GraceFormDataShim {
  private readonly entries: Array<[string, unknown]> = [];

  append(name: string, value: unknown): void {
    this.entries.push([name, value]);
  }

  get(name: string): unknown {
    for (const [entryName, value] of this.entries) {
      if (entryName === name) return value;
    }
    return undefined;
  }

  has(name: string): boolean {
    return this.entries.some(([entryName]) => entryName === name);
  }
}

const globalScope = globalThis as unknown as {
  FormData?: unknown;
  AbortController?: new () => {
    readonly signal: GraceAbortSignal;
    readonly abort: () => void;
  };
};

if (typeof globalScope.FormData === "undefined") {
  globalScope.FormData = GraceFormDataShim;
}

export class GraceHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GraceHttpError";
    this.status = status;
  }
}

export class GraceRequestSignal extends Context.Reference<GraceAbortSignal | undefined>(
  "@grace/client-runtime/http/RequestSignal",
  { defaultValue: () => undefined },
) {}

class GraceRequestBaseUrl extends Context.Reference<string | undefined>(
  "@grace/client-runtime/http/RequestBaseUrl",
  { defaultValue: () => undefined },
) {}

class GraceRequestSkipAuth extends Context.Reference<boolean>(
  "@grace/client-runtime/http/RequestSkipAuth",
  { defaultValue: () => false },
) {}

export class GraceRequestTimeout extends Context.Reference<number | undefined>(
  "@grace/client-runtime/http/RequestTimeoutMs",
  { defaultValue: () => undefined },
) {}

export const INTERNAL_BASE_URL = "https://grace.invalid";

const trimTrailingSlashes = (url: string): string => {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
};

const HEADER_NAMES: Readonly<Record<string, string>> = {
  accept: "Accept",
  authorization: "Authorization",
  "content-type": "Content-Type",
  "if-modified-since": "If-Modified-Since",
  "if-none-match": "If-None-Match",
  "if-range": "If-Range",
  range: "Range",
};

const DROPPED_REQUEST_HEADERS = new Set([
  "content-length",
  "b3",
  "traceparent",
  "tracestate",
  "baggage",
]);

const normalizeHeaderName = (name: string): string => HEADER_NAMES[name.toLowerCase()] ?? name;

const encodeRequestBody = (
  request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
  host: GraceHttpHost,
): Effect.Effect<string | Uint8Array<ArrayBuffer> | null, HttpClientError.HttpClientError> => {
  const body = request.body;
  if (body._tag === "Empty") return Effect.succeed(null);
  if (body._tag === "Uint8Array") {
    const contentType = (body.contentType ?? "").toLowerCase();
    if (
      contentType.includes("json") ||
      contentType.startsWith("text/") ||
      contentType.includes("xml")
    ) {
      const text = body.text ?? utf8Decode(body.body);
      return Effect.succeed(text);
    }
    const copy = new Uint8Array(body.body.length);
    copy.set(body.body);
    return Effect.succeed(copy);
  }
  if (body._tag === "FormData" || body._tag === "Stream") {
    return Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.EncodeError({
          request,
          description: `Grace HTTP transport does not support ${body._tag} request bodies`,
        }),
      }),
    );
  }
  const raw = body.body;
  if (typeof raw === "string") return Effect.succeed(raw);
  if (raw instanceof Uint8Array) {
    const copy = new Uint8Array(raw.length);
    copy.set(raw);
    return Effect.succeed(copy);
  }
  return Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.EncodeError({
        request,
        description: `Unsupported Grace request body from ${host.getConnection()?.serverUrl ?? "server"}`,
      }),
    }),
  );
};

const buildRequestHeaders = (
  headers: Headers.Headers,
  host: GraceHttpHost,
  skipAuth: boolean,
): Record<string, string> => {
  const out: Record<string, string> = {};
  let hasAuthorization = false;
  for (const [rawName, value] of Object.entries(headers)) {
    if (typeof value !== "string") continue;
    const lower = rawName.toLowerCase();
    if (DROPPED_REQUEST_HEADERS.has(lower)) continue;
    const name = normalizeHeaderName(rawName);
    if (name.toLowerCase() === "authorization") hasAuthorization = true;
    out[name] = value;
  }
  if (!skipAuth && !hasAuthorization) {
    const token = host.getConnection()?.token;
    if (token && token.length > 0) {
      out.Authorization = `Bearer ${token}`;
    }
  }
  return out;
};

const isTrimStartWhitespace = (code: number): boolean =>
  code === 0x09 ||
  code === 0x0a ||
  code === 0x0b ||
  code === 0x0c ||
  code === 0x0d ||
  code === 0x20 ||
  code === 0xa0 ||
  code === 0x1680 ||
  (code >= 0x2000 && code <= 0x200a) ||
  code === 0x2028 ||
  code === 0x2029 ||
  code === 0x202f ||
  code === 0x205f ||
  code === 0x3000 ||
  code === 0xfeff;

const looksLikeHtml = (body: string): boolean => {
  let index = 0;
  while (index < body.length && isTrimStartWhitespace(body.charCodeAt(index))) {
    index += 1;
  }
  return index < body.length && body.charCodeAt(index) === 0x3c;
};

const HTML_SIGN_IN_MESSAGE =
  "Server returned an HTML sign-in page instead of Grace API data. Check that the server URL is https://grace.c-137.me and sign in again.";

class GraceHttpClientResponse
  extends Inspectable.Class
  implements HttpClientResponse.HttpClientResponse
{
  readonly [HttpClientResponse.TypeId] = HttpClientResponse.TypeId;
  readonly [HttpIncomingMessage.TypeId] = HttpIncomingMessage.TypeId;
  readonly request: Parameters<Parameters<typeof HttpClient.make>[0]>[0];
  readonly url: string;
  readonly raw: GraceHttpResponse;
  readonly headers: Headers.Headers;
  readonly cookies = Cookies.empty;
  readonly remoteAddress = Option.none<string>();
  readonly pipe: Pipeable.Pipeable["pipe"] = Pipeable.Prototype.pipe;
  private bytesPromise: Promise<Uint8Array<ArrayBuffer>> | null = null;
  private textPromise: Promise<string> | null = null;
  private arrayBufferEffect: Effect.Effect<ArrayBuffer, HttpClientError.HttpClientError> | null =
    null;
  private textEffect: Effect.Effect<string, HttpClientError.HttpClientError> | null = null;

  constructor(
    request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
    url: string,
    raw: GraceHttpResponse,
  ) {
    super();
    this.request = request;
    this.url = url;
    this.raw = raw;
    this.headers = Headers.fromInput(raw.headers ?? {});
  }

  get status(): number {
    return this.raw.status;
  }

  toJSON(): unknown {
    return HttpIncomingMessage.inspect(this, {
      _id: "HttpClientResponse",
      request: this.request,
      status: this.status,
    });
  }

  private decodeError(cause: unknown): HttpClientError.HttpClientError {
    return new HttpClientError.HttpClientError({
      reason: new HttpClientError.DecodeError({
        request: this.request,
        response: this,
        cause,
      }),
    });
  }

  private loadBytes(): Promise<Uint8Array<ArrayBuffer>> {
    if (this.bytesPromise !== null) return this.bytesPromise;
    if (this.textPromise !== null) {
      this.bytesPromise = this.textPromise.then((text) => utf8Encode(text));
      return this.bytesPromise;
    }
    this.bytesPromise = (async () => {
      if (typeof this.raw.arrayBuffer === "function") {
        const buffer = await this.raw.arrayBuffer();
        return new Uint8Array(buffer);
      }
      if (typeof this.raw.text === "function") {
        const text = await this.raw.text();
        return utf8Encode(text);
      }
      const json = await this.raw.json();
      return utf8Encode(json === undefined ? "" : JSON.stringify(json));
    })();
    return this.bytesPromise;
  }

  private loadText(): Promise<string> {
    if (this.textPromise !== null) return this.textPromise;
    if (this.bytesPromise !== null) {
      this.textPromise = this.bytesPromise.then((bytes) => utf8Decode(bytes));
      return this.textPromise;
    }
    if (typeof this.raw.text === "function") {
      this.textPromise = (async () => await this.raw.text())();
      return this.textPromise;
    }
    this.textPromise = this.loadBytes().then((bytes) => utf8Decode(bytes));
    return this.textPromise;
  }

  get arrayBuffer(): Effect.Effect<ArrayBuffer, HttpClientError.HttpClientError> {
    if (this.arrayBufferEffect === null) {
      this.arrayBufferEffect = Effect.tryPromise({
        try: async () => {
          const bytes = await this.loadBytes();
          const copy = new Uint8Array(bytes.length);
          copy.set(bytes);
          return copy.buffer;
        },
        catch: (cause) => this.decodeError(cause),
      });
    }
    return this.arrayBufferEffect;
  }

  get text(): Effect.Effect<string, HttpClientError.HttpClientError> {
    if (this.textEffect === null) {
      this.textEffect = Effect.tryPromise({
        try: () => this.loadText(),
        catch: (cause) => this.decodeError(cause),
      });
    }
    return this.textEffect;
  }

  get json(): Effect.Effect<Schema.Json, HttpClientError.HttpClientError> {
    return Effect.flatMap(this.text, (text) =>
      Effect.try({
        try: () => (text.length === 0 ? null : (JSON.parse(text) as Schema.Json)),
        catch: (cause) => this.decodeError(cause),
      }),
    );
  }

  get urlParamsBody() {
    return Effect.fail(
      this.decodeError(new Error("URL encoded bodies are not available on Grace transport")),
    );
  }

  get formData() {
    return Effect.fail(this.decodeError(new Error("FormData is not available on Grace transport")));
  }

  get upgrade(): Effect.Effect<never, HttpClientError.HttpClientError> {
    return Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.StatusCodeError({
          request: this.request,
          response: this,
          description: "Grace transport does not support HTTP upgrades",
        }),
      }),
    );
  }

  get stream(): Stream.Stream<Uint8Array, HttpClientError.HttpClientError> {
    return Stream.unwrap(
      Effect.map(this.arrayBuffer, (buffer) => {
        const bytes = new Uint8Array(buffer);
        return bytes.byteLength === 0 ? Stream.empty : Stream.make(bytes);
      }),
    );
  }
}

interface GraceAbortControllerLike {
  readonly signal: GraceAbortSignal;
  readonly abort: () => void;
}

const createGraceAbortController = (): GraceAbortControllerLike => {
  if (typeof globalScope.AbortController === "function") {
    const controller = new globalScope.AbortController();
    return { signal: controller.signal, abort: () => controller.abort() };
  }
  let aborted = false;
  const listeners = new Set<(event?: unknown) => void>();
  return {
    signal: {
      get aborted() {
        return aborted;
      },
      addEventListener: (_type, listener) => {
        if (aborted) {
          listener();
          return;
        }
        listeners.add(listener);
      },
      removeEventListener: (_type, listener) => {
        listeners.delete(listener);
      },
    },
    abort: () => {
      if (aborted) return;
      aborted = true;
      const pending = [...listeners];
      listeners.clear();
      for (const listener of pending) listener();
    },
  };
};

const createGraceHttpClientUncached = (host: GraceHttpHost): HttpClient.HttpClient =>
  HttpClient.make((request, url, effectSignal) =>
    Effect.gen(function* () {
      const externalSignal = yield* GraceRequestSignal;
      const baseUrlOverride = yield* GraceRequestBaseUrl;
      const skipAuth = yield* GraceRequestSkipAuth;
      const timeoutMs = yield* GraceRequestTimeout;
      const connection = host.getConnection();
      const serverBase = trimTrailingSlashes(baseUrlOverride ?? connection?.serverUrl ?? "");
      const targetUrl =
        serverBase.length > 0
          ? `${serverBase}${url.pathname}${url.search}`
          : `${url.pathname}${url.search}`;
      const headers = buildRequestHeaders(request.headers, host, skipAuth);
      const body = yield* encodeRequestBody(request, host);
      const timeoutEnabled = timeoutMs !== undefined && timeoutMs > 0;
      let signal: GraceAbortSignal | undefined = externalSignal ?? effectSignal;
      let combinedController: GraceAbortControllerLike | null = null;
      const linkedCleanups: Array<() => void> = [];
      if (timeoutEnabled || (externalSignal !== undefined && effectSignal !== undefined)) {
        combinedController = createGraceAbortController();
        signal = combinedController.signal;
        const activeController = combinedController;
        const abortCombined = (): void => {
          activeController.abort();
        };
        for (const candidate of [externalSignal, effectSignal]) {
          if (candidate === undefined) continue;
          if (candidate.aborted) {
            activeController.abort();
            continue;
          }
          if (typeof candidate.addEventListener === "function") {
            candidate.addEventListener("abort", abortCombined);
            linkedCleanups.push(() => candidate.removeEventListener?.("abort", abortCombined));
          }
        }
      }
      const init: GraceHttpRequestInit = {
        method: request.method,
        headers,
        ...(body !== null ? { body } : {}),
        ...(signal !== undefined ? { signal } : {}),
      };
      const cleanupLinked = (): void => {
        while (linkedCleanups.length > 0) {
          linkedCleanups.pop()?.();
        }
      };
      const activeController = combinedController;
      const fetched = Effect.tryPromise({
        try: () => host.fetch(targetUrl, init),
        catch: (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause,
              ...(cause instanceof Error ? { description: cause.message } : {}),
            }),
          }),
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            activeController?.abort();
          }),
        ),
        Effect.ensuring(Effect.sync(cleanupLinked)),
      );
      const raw =
        timeoutMs !== undefined && timeoutEnabled
          ? yield* fetched.pipe(
              Effect.timeoutOrElse({
                duration: timeoutMs,
                orElse: () => {
                  activeController?.abort();
                  return Effect.fail(
                    new HttpClientError.HttpClientError({
                      reason: new HttpClientError.TransportError({
                        request,
                        description: `Request timed out after ${timeoutMs}ms`,
                      }),
                    }),
                  );
                },
              }),
            )
          : yield* fetched;
      return new GraceHttpClientResponse(request, targetUrl, raw);
    }),
  );

const httpClientsByHost = new WeakMap<GraceHttpHost, HttpClient.HttpClient>();

export const getGraceHttpClient = (host: GraceHttpHost): HttpClient.HttpClient => {
  let cached = httpClientsByHost.get(host);
  if (cached === undefined) {
    cached = createGraceHttpClientUncached(host);
    httpClientsByHost.set(host, cached);
  }
  return cached;
};

const GraceClientHttpApi = GraceHttpApi.annotate(HttpApi.SuccessParseOptions, {
  reportInput: true,
});

const buildGraceHttpApiClients = Effect.fn("buildGraceHttpApiClients")(function* (
  httpClient: HttpClient.HttpClient,
) {
  const clientFor = <Group extends keyof typeof GraceHttpApi.groups>(group: Group) =>
    HttpApiClient.group(GraceClientHttpApi, {
      group,
      httpClient,
      baseUrl: INTERNAL_BASE_URL,
    });
  const system = yield* clientFor("system");
  const auth = yield* clientFor("auth");
  const library = yield* clientFor("library");
  const sync = yield* clientFor("sync");
  const playback = yield* clientFor("playback");
  const memories = yield* clientFor("memories");
  const discovery = yield* clientFor("discovery");
  const providers = yield* clientFor("providers");
  const media = yield* clientFor("media");
  return { system, auth, library, sync, playback, memories, discovery, providers, media };
});

export type GraceHttpApiClients = Effect.Success<ReturnType<typeof buildGraceHttpApiClients>>;

const apiClientsByHttpClient = new WeakMap<HttpClient.HttpClient, GraceHttpApiClients>();

export const getGraceHttpApiClients = (httpClient: HttpClient.HttpClient): GraceHttpApiClients => {
  let cached = apiClientsByHttpClient.get(httpClient);
  if (cached === undefined) {
    cached = Effect.runSync(buildGraceHttpApiClients(httpClient));
    apiClientsByHttpClient.set(httpClient, cached);
  }
  return cached;
};

const MAX_URL_BUILDERS = 64;
const urlBuildersByBase = new Map<string, HttpApiClient.UrlBuilder<typeof GraceHttpApi>>();

export const getGraceHttpApiUrlBuilder = (
  baseUrl: string,
): HttpApiClient.UrlBuilder<typeof GraceHttpApi> => {
  const trimmed = trimTrailingSlashes(baseUrl.trim());
  let cached = urlBuildersByBase.get(trimmed);
  if (cached === undefined) {
    if (urlBuildersByBase.size >= MAX_URL_BUILDERS) {
      const oldest = urlBuildersByBase.keys().next().value;
      if (oldest !== undefined) urlBuildersByBase.delete(oldest);
    }
    cached = HttpApiClient.urlBuilder(
      GraceHttpApi,
      trimmed.length > 0 ? { baseUrl: `${trimmed}/` } : undefined,
    );
    urlBuildersByBase.set(trimmed, cached);
  }
  return cached;
};

const capitalizeFirst = (value: string): string =>
  value.length === 0 ? value : value.charAt(0).toUpperCase() + value.slice(1);

const extractErrorMessage = (body: string, fallback: string): string => {
  const trimmed = body.trim();
  if (!trimmed) return fallback;
  if (looksLikeHtml(trimmed)) {
    return HTML_SIGN_IN_MESSAGE;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const msg =
        typeof record.error === "string" && record.error.length > 0
          ? record.error
          : typeof record.message === "string" && record.message.length > 0
            ? record.message
            : null;
      if (msg !== null) return capitalizeFirst(msg);
    }
  } catch {
    // Non-JSON response body.
  }
  return trimmed;
};

const isGraceHttpCommonError = Schema.is(GraceHttpCommonError);

const httpStatusFromTag = (tag: string): number => {
  switch (tag) {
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
    default:
      return 500;
  }
};

export interface GraceApiErrorContext {
  readonly label?: string;
  readonly invalidMessage?: string;
}

const readResponseText = async (
  response: HttpClientResponse.HttpClientResponse,
): Promise<string> => {
  try {
    return await Effect.runPromise(response.text);
  } catch {
    return "";
  }
};

const valueLooksLikeHtml = (value: unknown): boolean => {
  if (typeof value === "string") return looksLikeHtml(value);
  if (value instanceof ArrayBuffer) return looksLikeHtml(utf8Decode(new Uint8Array(value)));
  if (value instanceof Uint8Array) return looksLikeHtml(utf8Decode(value));
  return false;
};

const schemaErrorHasHtmlInput = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  let found = false;
  const visit = (value: unknown): void => {
    if (found || value === null || value === undefined) return;
    if (typeof value === "string") {
      if (looksLikeHtml(value)) found = true;
      return;
    }
    if (typeof value !== "object") return;
    if (value instanceof ArrayBuffer || value instanceof Uint8Array) {
      if (valueLooksLikeHtml(value)) found = true;
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === "ast" || key === "annotations" || key === "filter") continue;
      visit(child);
    }
  };
  if (Schema.isSchemaError(error)) {
    visit((error as { readonly issue?: unknown }).issue);
  } else {
    visit(error);
  }
  return found;
};

const mapGraceThrownError = async (
  error: unknown,
  context: GraceApiErrorContext | undefined,
): Promise<Error> => {
  if (error instanceof GraceHttpError) return error;
  if (isGraceHttpCommonError(error)) {
    return new GraceHttpError(capitalizeFirst(error.error), httpStatusFromTag(error._tag));
  }
  if (HttpClientError.isHttpClientError(error)) {
    const response = error.response;
    const status = response?.status;
    if (response !== undefined && status !== undefined && (status < 200 || status >= 300)) {
      const text = await readResponseText(response);
      const fallback = `${context?.label ?? "HTTP request failed"} (${status})`;
      return new GraceHttpError(extractErrorMessage(text, fallback), status);
    }
    const reason = error.reason;
    if (reason._tag === "TransportError") {
      if (reason.cause instanceof Error) return reason.cause;
      return new Error(reason.description ?? "Network request failed");
    }
    if (reason._tag === "DecodeError") {
      if (response !== undefined) {
        const text = await readResponseText(response);
        if (looksLikeHtml(text)) return new Error(HTML_SIGN_IN_MESSAGE);
      }
      const cause = "cause" in reason ? reason.cause : undefined;
      if (valueLooksLikeHtml(cause) || schemaErrorHasHtmlInput(cause)) {
        return new Error(HTML_SIGN_IN_MESSAGE);
      }
      return new Error(context?.invalidMessage ?? context?.label ?? "Invalid server response");
    }
    return new Error(context?.label ?? error.message);
  }
  if (Schema.isSchemaError(error)) {
    if (schemaErrorHasHtmlInput(error)) return new Error(HTML_SIGN_IN_MESSAGE);
    return new Error(context?.invalidMessage ?? context?.label ?? "Invalid server response");
  }
  if (error instanceof Error) return error;
  return new Error(context?.label ?? String(error));
};

export const runGraceEffect = async <A, E>(
  effect: Effect.Effect<A, E, never>,
  context?: GraceApiErrorContext,
): Promise<A> => {
  try {
    return await Effect.runPromise(effect);
  } catch (error) {
    throw await mapGraceThrownError(error, context);
  }
};

export interface GraceConditionalJsonResult<A> {
  readonly status: number;
  readonly etag: string | null;
  readonly value: A | null;
}

export const requestGraceConditionalJson = async <A>(options: {
  readonly host: GraceHttpHost;
  readonly url: string;
  readonly ifNoneMatch?: string | undefined;
  readonly signal?: GraceAbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly parse: (raw: unknown) => A;
  readonly context?: GraceApiErrorContext | undefined;
}): Promise<GraceConditionalJsonResult<A>> => {
  const request =
    options.ifNoneMatch !== undefined
      ? HttpClientRequest.get(options.url).pipe(
          HttpClientRequest.setHeader("If-None-Match", options.ifNoneMatch),
        )
      : HttpClientRequest.get(options.url);
  const effect = Effect.gen(function* () {
    const response = yield* getGraceHttpClient(options.host).execute(request);
    if (response.status === 304) {
      return {
        status: response.status,
        etag: response.headers.etag ?? null,
        raw: null,
      };
    }
    if (response.status < 200 || response.status >= 300) {
      const text = yield* Effect.promise(() => readResponseText(response));
      const fallback = `${options.context?.label ?? "HTTP request failed"} (${response.status})`;
      return yield* Effect.fail(
        new GraceHttpError(extractErrorMessage(text, fallback), response.status),
      );
    }
    const raw = yield* response.json;
    return {
      status: response.status,
      etag: response.headers.etag ?? null,
      raw,
    };
  });
  const result = await runGraceEffect(
    withGraceRequestOptions(effect, {
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    }),
    options.context,
  );
  if (result.raw === null) {
    return { status: result.status, etag: result.etag, value: null };
  }
  let value: A;
  try {
    value = options.parse(result.raw);
  } catch (cause) {
    if (valueLooksLikeHtml(result.raw) || schemaErrorHasHtmlInput(cause)) {
      throw new Error(HTML_SIGN_IN_MESSAGE, { cause });
    }
    throw new Error(
      options.context?.invalidMessage ?? options.context?.label ?? "Invalid server response",
      { cause },
    );
  }
  return { status: result.status, etag: result.etag, value };
};

export const withGraceRequestOptions = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: {
    readonly signal?: GraceAbortSignal | undefined;
    readonly baseUrl?: string | undefined;
    readonly skipAuth?: boolean | undefined;
    readonly timeoutMs?: number | undefined;
  },
): Effect.Effect<A, E, R> => {
  let next = effect;
  if (options.signal !== undefined) {
    next = Effect.provideService(next, GraceRequestSignal, options.signal);
  }
  if (options.baseUrl !== undefined) {
    next = Effect.provideService(next, GraceRequestBaseUrl, options.baseUrl);
  }
  if (options.skipAuth === true) {
    next = Effect.provideService(next, GraceRequestSkipAuth, true);
  }
  if (options.timeoutMs !== undefined) {
    next = Effect.provideService(next, GraceRequestTimeout, options.timeoutMs);
  }
  return next;
};
