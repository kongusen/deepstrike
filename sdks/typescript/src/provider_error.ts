/**
 * Provider failures in one shape, and the retry the HTTP providers do before any output streamed.
 */
import type { ProviderCallOptions } from "./types.js";

export type ProviderErrorKind =
  | "transport"
  | "auth"
  | "rate_limit"
  | "context_overflow"
  | "invalid_request"
  | "modality"
  | "model_unavailable"
  | "protocol"
  | "unknown";

export interface ProviderErrorOptions {
  provider: string;
  kind: ProviderErrorKind;
  retryable: boolean;
  message: string;
  httpStatus?: number;
  /** The vendor's error code or type, such as `rate_limit_exceeded` or `overloaded_error`. */
  providerCode?: string;
  /** How long the vendor asked to wait before trying again (`Retry-After`). */
  retryAfterMs?: number;
  cause?: unknown;
}

/**
 * A failed model call. `kind` says what went wrong; `retryable` says whether the same request
 * may succeed later. The built-in HTTP providers throw only this for failures of the call itself.
 */
export class ProviderError extends Error {
  readonly provider: string;
  readonly kind: ProviderErrorKind;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly providerCode?: string;
  readonly retryAfterMs?: number;

  constructor(options: ProviderErrorOptions) {
    super(options.message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProviderError";
    this.provider = options.provider;
    this.kind = options.kind;
    this.retryable = options.retryable;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
    if (options.providerCode !== undefined) this.providerCode = options.providerCode;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

/** Retry of a failed model call. Only retryable errors are retried, and only before any output streamed. */
export interface ProviderRetryOptions {
  /** Retries after the first attempt. Default 2. */
  maxRetries?: number;
  /** First backoff delay; it doubles on each retry, with jitter. Default 500 ms. */
  baseDelayMs?: number;
  /**
   * Longest wait between attempts. Default 30 000 ms. When the vendor's `Retry-After` asks for
   * longer, the error is thrown at once, so the caller can reschedule.
   */
  maxDelayMs?: number;
}

const CODE_KINDS: Record<string, ProviderErrorKind> = {
  // Anthropic error types
  overloaded_error: "model_unavailable",
  api_error: "model_unavailable",
  rate_limit_error: "rate_limit",
  authentication_error: "auth",
  permission_error: "auth",
  not_found_error: "model_unavailable",
  invalid_request_error: "invalid_request",
  request_too_large: "context_overflow",
  // OpenAI codes
  server_error: "model_unavailable",
  rate_limit_exceeded: "rate_limit",
  insufficient_quota: "rate_limit",
  invalid_api_key: "auth",
  model_not_found: "model_unavailable",
  context_length_exceeded: "context_overflow",
  string_above_max_length: "context_overflow",
  prompt_too_long: "context_overflow",
  // Google RPC statuses
  unavailable: "model_unavailable",
  internal: "model_unavailable",
  resource_exhausted: "rate_limit",
  unauthenticated: "auth",
  permission_denied: "auth",
  not_found: "model_unavailable",
  invalid_argument: "invalid_request",
  failed_precondition: "invalid_request",
  deadline_exceeded: "transport",
};

/** Codes whose request will not succeed if sent again unchanged. */
const NOT_RETRYABLE_CODES = new Set(["insufficient_quota", "model_not_found", "not_found_error", "not_found"]);

const NETWORK_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const CONTEXT_OVERFLOW_TEXT = /prompt is too long|maximum context length|context length exceeded|context window|too many input tokens/i;

function classify(
  status: number | undefined,
  code: string | undefined,
  message: string,
): { kind: ProviderErrorKind; retryable: boolean } {
  const c = code?.toLowerCase();
  let kind: ProviderErrorKind | undefined = c ? CODE_KINDS[c] : undefined;
  if (status === 413 || CONTEXT_OVERFLOW_TEXT.test(message)) kind = "context_overflow";
  else if (status === 401 || status === 403) kind = "auth";
  else if (status === 429) kind = "rate_limit";
  else if (status === 408) kind = "transport";
  else if (status !== undefined && status >= 500) kind ??= "model_unavailable";
  else if (status === 404) kind ??= "model_unavailable";
  else if (status === 400 || status === 422) kind ??= "invalid_request";
  else if (status === 409) kind ??= "transport";
  kind ??= "unknown";

  let retryable = kind === "transport" || kind === "rate_limit" || kind === "model_unavailable";
  if (status === 404 || status === 501 || (c && NOT_RETRYABLE_CODES.has(c))) retryable = false;
  return { kind, retryable };
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * The code and message in a vendor's error body: `{error: {code|type|status, message}}` (OpenAI,
 * Anthropic, Gemini), `{type: "error", error: {...}}` (Anthropic stream) or `{code, message}`.
 */
export function providerErrorBody(body: unknown): { code?: string; message?: string } {
  const outer = asObject(body);
  const inner = asObject(outer?.error) ?? outer;
  if (!inner) return {};
  const code = str(inner.code) ?? str(inner.status) ?? str(inner.type);
  return {
    ...(code && code !== "error" ? { code } : {}),
    ...(str(inner.message) ? { message: str(inner.message) } : {}),
  };
}

function retryAfterMs(headers: Headers, nowMs: number): number | undefined {
  const ms = Number(headers.get("retry-after-ms"));
  if (Number.isFinite(ms) && ms > 0) return ms;
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

/** The error for a response whose status is not 2xx. */
export async function providerHttpError(provider: string, label: string, res: Response): Promise<ProviderError> {
  const text = await res.text().catch(() => "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const { code, message } = providerErrorBody(parsed);
  const { kind, retryable } = classify(res.status, code, message ?? text);
  const after = retryAfterMs(res.headers, Date.now());
  return new ProviderError({
    provider,
    kind,
    retryable,
    message: `${label} HTTP ${res.status}: ${text}`,
    httpStatus: res.status,
    ...(code ? { providerCode: code } : {}),
    ...(after !== undefined ? { retryAfterMs: after } : {}),
  });
}

/** The error for an error event inside a stream that had started with status 200. */
export function providerStreamError(provider: string, message: string, body: unknown): ProviderError {
  const parsed = providerErrorBody(body);
  const status = asObject(asObject(body)?.error)?.code;
  const httpStatus = typeof status === "number" && status >= 100 && status <= 599 ? status : undefined;
  const code = parsed.code;
  const { kind, retryable } = classify(httpStatus, code, parsed.message ?? message);
  return new ProviderError({
    provider,
    kind,
    retryable,
    message,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(code ? { providerCode: code } : {}),
  });
}

function networkCode(error: unknown): string | undefined {
  for (let e: unknown = error, depth = 0; e && depth < 4; e = asObject(e)?.cause, depth++) {
    const code = str(asObject(e)?.code);
    if (code) return code;
  }
  return undefined;
}

export function isAbortError(error: unknown): boolean {
  const name = asObject(error)?.name;
  return name === "AbortError" || name === "TimeoutError";
}

/** The error for a request that got no response, or whose response stopped mid-way. */
export function providerTransportError(provider: string, label: string, error: unknown): ProviderError {
  const code = networkCode(error);
  const reason = error instanceof Error ? error.message : String(error);
  return new ProviderError({
    provider,
    kind: "transport",
    retryable: true,
    message: `${label} request failed: ${reason}${code && !reason.includes(code) ? ` (${code})` : ""}`,
    ...(code ? { providerCode: code } : {}),
    cause: error,
  });
}

/**
 * Any error as a `ProviderError`: one already is; an HTTP-like error (`status`, `code`) or a
 * network error is classified; anything else is `unknown` and not retryable.
 */
export function classifyProviderError(provider: string, error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const outer = asObject(error);
  const rawStatus = outer?.httpStatus ?? outer?.status ?? asObject(outer?.response)?.status;
  const status = typeof rawStatus === "number" && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : undefined;
  const fromBody = providerErrorBody(outer?.body ?? outer?.error);
  const code = str(outer?.providerCode) ?? fromBody.code ?? str(outer?.code);
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "provider call failed";
  const netCode = code ?? networkCode(error);
  if (status === undefined && netCode && NETWORK_CODES.has(netCode.toUpperCase())) {
    return providerTransportError(provider, provider, error);
  }
  const { kind, retryable } = classify(status, code, message);
  return new ProviderError({
    provider,
    kind,
    retryable,
    message,
    ...(status !== undefined ? { httpStatus: status } : {}),
    ...(code ? { providerCode: code } : {}),
    cause: error,
  });
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs `attempt` and retries it while it throws a retryable `ProviderError`, nothing has
 * streamed yet (no `onDelta` call), and the signal has not fired. Each retry waits
 * `baseDelayMs * 2^n` with jitter, or the vendor's `Retry-After`.
 */
export async function withProviderRetry<T>(
  retry: ProviderRetryOptions | false | undefined,
  options: ProviderCallOptions | undefined,
  attempt: (options: ProviderCallOptions | undefined) => Promise<T>,
): Promise<T> {
  const maxRetries = options?.disableRetries || retry === false ? 0 : Math.max(0, retry?.maxRetries ?? 2);
  const baseDelayMs = retry ? (retry.baseDelayMs ?? 500) : 500;
  const maxDelayMs = retry ? (retry.maxDelayMs ?? 30_000) : 30_000;
  for (let n = 0; ; n++) {
    let streamed = false;
    const forward = options?.onDelta;
    const attemptOptions: ProviderCallOptions | undefined = forward
      ? {
          ...options,
          onDelta: (d) => {
            streamed = true;
            forward(d);
          },
        }
      : options;
    try {
      return await attempt(attemptOptions);
    } catch (err) {
      const retryNow =
        n < maxRetries && !streamed && err instanceof ProviderError && err.retryable && !options?.signal?.aborted;
      if (!retryNow) throw err;
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** n) * (0.5 + Math.random() / 2);
      const wait = err.retryAfterMs ?? backoff;
      if (wait > maxDelayMs) throw err;
      await sleep(wait, options?.signal);
    }
  }
}
