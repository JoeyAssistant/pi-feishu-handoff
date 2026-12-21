/**
 * Error taxonomy for Feishu / CardKit calls.
 *
 * The Lark SDK throws AxiosError on non-2xx; the Feishu business code then lives
 * at `err.response.data.code`. On HTTP 200 with `code !== 0` the SDK returns the
 * body instead of throwing, so callers normalize both shapes through `FeishuError`.
 */

export type FeishuErrorKind =
  | "rate_limited" // 429 / 230020 / 99991400 series — back off and retry
  | "transient" // 5xx, network errors, gateway codes — retry
  | "target_revoked" // 230011 / 231003 — user recalled the message, stop
  | "schema" // 11311 / 230025 / 4xx — our bug, do not retry
  | "streaming_closed" // 300309 — streaming already closed on the card
  | "element_unavailable" // 300313 — element not ready yet, retry briefly
  | "card_id_invalid" // card entity not yet usable, retry briefly
  | "permission" // 99991672 etc — missing scope, do not retry
  | "not_connected"
  | "unknown";

const RETRIABLE_CODES = new Set([
  99991400, 99991429, 99991663, 99991600, 99991602, 10002, 10003, 230020,
]);

export class FeishuError extends Error {
  readonly kind: FeishuErrorKind;
  readonly code?: number;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  constructor(kind: FeishuErrorKind, message: string, opts: { code?: number; httpStatus?: number; retryAfterMs?: number; cause?: unknown } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "FeishuError";
    this.kind = kind;
    this.code = opts.code;
    this.httpStatus = opts.httpStatus;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

/** Extract Feishu business code and HTTP status from any thrown shape. */
export function classifyError(error: unknown): FeishuError {
  if (error instanceof FeishuError) return error;
  const anyErr = error as {
    code?: unknown;
    message?: string;
    response?: { status?: number; data?: { code?: number; msg?: string }; headers?: Record<string, string> };
  };
  const httpStatus = typeof anyErr?.response?.status === "number" ? anyErr.response.status : undefined;
  const dataCode = toNumber(anyErr?.response?.data?.code);
  const topLevel = toNumber(anyErr?.code);
  const code = dataCode ?? topLevel;
  const msg = anyErr?.response?.data?.msg ?? (anyErr?.message && !/^Request failed/.test(anyErr.message) ? anyErr.message : String(error));
  const retryAfter = httpStatus === 429 ? parseRetryAfter(anyErr?.response?.headers) : undefined;

  if (httpStatus !== undefined && httpStatus >= 500) {
    return new FeishuError(code === 99991400 || code === 99991429 ? "rate_limited" : "transient", `server error: ${msg}`, { code, httpStatus, retryAfterMs: retryAfter, cause: error });
  }
  if (httpStatus === 429 || code === 230020 || (code !== undefined && RETRIABLE_CODES.has(code))) {
    return new FeishuError("rate_limited", `rate limited: ${msg}`, { code, httpStatus, retryAfterMs: retryAfter, cause: error });
  }
  const base = { code, httpStatus, cause: error };
  if (code === 230011 || code === 231003) return new FeishuError("target_revoked", `target revoked: ${msg}`, base);
  if (code === 300309) return new FeishuError("streaming_closed", `streaming closed: ${msg}`, base);
  if (code === 300313) return new FeishuError("element_unavailable", `element unavailable: ${msg}`, base);
  if (code === 11310 && /card_?id is invalid/i.test(msg)) return new FeishuError("card_id_invalid", `card id invalid: ${msg}`, base);
  if (code === 99991672 || code === 99991661 || /permission/i.test(msg)) return new FeishuError("permission", `permission denied: ${msg}`, base);
  if (code === 11311 || code === 230025 || (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500)) {
    return new FeishuError("schema", `schema rejected: ${msg}`, base);
  }
  if (code === 11310) return new FeishuError("schema", `element limit: ${msg}`, base);
  const syscall = (error as { code?: string })?.code;
  if (typeof syscall === "string" && /^(ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|EPIPE|ECONNREFUSED|UND_ERR|ABORT_ERR)/.test(syscall)) {
    return new FeishuError("transient", `network error: ${syscall}`, { cause: error });
  }
  if (/timeout|rate|temporarily|try again/i.test(msg)) return new FeishuError("transient", `transient: ${msg}`, { code, httpStatus, cause: error });
  return new FeishuError("unknown", msg, { code, httpStatus, cause: error });
}

export function isRetriable(kind: FeishuErrorKind): boolean {
  return kind === "rate_limited" || kind === "transient" || kind === "element_unavailable" || kind === "card_id_invalid" || kind === "not_connected";
}

/** Normalize an HTTP-200-with-code≠0 response body into a throw. */
export function ensureOk<T extends { code?: number; msg?: string }>(response: T, operation: string): T {
  const code = toNumber(response?.code);
  if (code === undefined || code === 0) return response;
  throw classifyError(Object.assign(new Error(`${operation}: ${response.msg ?? `Feishu code ${code}`}`), {
    code,
    msg: response.msg,
    response: { data: response },
  }));
}

export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  onRetry?: (error: FeishuError, attempt: number, delayMs: number) => void;
  shouldRetry?: (kind: FeishuErrorKind) => boolean;
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Exponential backoff with jitter; honors Retry-After for 429s. */
export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const retries = options.retries ?? 3;
  const base = options.baseDelayMs ?? 300;
  const max = options.maxDelayMs ?? 8_000;
  const should = options.shouldRetry ?? isRetriable;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const feishuError = classifyError(error);
      if (attempt >= retries || !should(feishuError.kind)) throw feishuError;
      const jitter = Math.floor(Math.random() * base);
      const delay = Math.min(max, feishuError.retryAfterMs ?? base * 2 ** attempt) + jitter;
      options.onRetry?.(feishuError, attempt + 1, delay);
      await sleep(delay, options.signal);
    }
  }
}

function toNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseRetryAfter(headers?: Record<string, string>): number | undefined {
  const raw = headers?.["retry-after"] ?? headers?.["Retry-After"];
  if (!raw) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : undefined;
}
