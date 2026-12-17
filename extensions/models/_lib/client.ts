import { z } from "npm:zod@4";

export const TimeoutArg = z.number().int().positive().default(10000).describe(
  "Per-request timeout in milliseconds",
);

export const MaxRetriesArg = z.number().int().min(0).max(10).default(2)
  .describe(
    "Maximum retries for transient 429/502/503/504 errors on idempotent requests",
  );

const UNSAFE_PATH_SEGMENT_RE = /[/\\%?#]/;

/**
 * Returns true when `value` is a safe single URL path segment (non-empty, not
 * `.` or `..`, and free of path separators, percent signs, query/fragment
 * delimiters, and ASCII control characters).
 */
export function isSafePathSegment(value: string): boolean {
  if (
    value.length === 0 || value === "." || value === ".." ||
    UNSAFE_PATH_SEGMENT_RE.test(value)
  ) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

/**
 * Strict Zod string for a single URL path segment. Rejects dot-segments
 * (`.` / `..`), slashes, percent signs, query/fragment delimiters, and control
 * characters.
 */
export const PathSegmentArg = z.string().min(1).refine(
  isSafePathSegment,
  "Must not be '.' or '..' or contain '/', '\\', '%', '?', '#', or control characters",
);

/**
 * Validate and percent-encode a single URL path segment. Throws before issuing
 * a request if a dot-segment or unsafe delimiter is supplied.
 */
export function encodePathSegment(value: string, field: string): string {
  if (!isSafePathSegment(value)) {
    throw new Error(
      `Invalid ${field} path segment: must not be "." or ".." or contain '/', '\\', '%', '?', '#', or control characters`,
    );
  }
  return encodeURIComponent(value);
}

export interface GlobalArgs {
  baseUrl: string;
  token?: string;
  timeoutMs: number;
  maxRetries?: number;
}

export interface Logger {
  trace?: (msg: string, props?: Record<string, unknown>) => void;
  debug?: (msg: string, props?: Record<string, unknown>) => void;
  info: (msg: string, props?: Record<string, unknown>) => void;
  warning?: (msg: string, props?: Record<string, unknown>) => void;
  error?: (msg: string, props?: Record<string, unknown>) => void;
}

export interface DataHandle {
  name: string;
}

export interface MethodContext<TGlobalArgs extends GlobalArgs> {
  globalArgs: TGlobalArgs;
  logger: Logger;
  signal?: AbortSignal;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<DataHandle>;
}

export interface CheckContext<TGlobalArgs extends GlobalArgs> {
  globalArgs: TGlobalArgs;
  logger: Logger;
  signal?: AbortSignal;
}

export interface CallOptions {
  logger?: Logger;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  rawBody?: string | Uint8Array;
  rawContentType?: string;
  /** Override automatic retry eligibility (defaults to true for GET only). */
  retry?: boolean;
  /** Optional hook to compute retry wait in ms (useful in deterministic tests). */
  retryDelayMs?: (attempt: number, retryAfterMs?: number) => number;
}

const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const DEFAULT_BASE_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 30_000;

/**
 * Error thrown when an Axon Server or Axoniq Platform HTTP call returns a
 * non-2xx status code.
 */
export class AxoniqApiError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly body: string;
  readonly transient: boolean;
  readonly retryAfterMs?: number;

  constructor(
    status: number,
    method: string,
    path: string,
    body: string,
    retryAfterMs?: number,
  ) {
    const transient = TRANSIENT_STATUSES.has(status);
    const retryNote = transient && retryAfterMs !== undefined
      ? ` (retry after ${Math.ceil(retryAfterMs / 1000)}s)`
      : "";
    super(
      `Axoniq API ${status} on ${method} ${path}${retryNote}: ${
        body.slice(0, 500)
      }`,
    );
    this.name = "AxoniqApiError";
    this.status = status;
    this.method = method;
    this.path = path;
    this.body = body;
    this.transient = transient;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Parse an HTTP `Retry-After` header (seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(
  header: string | null,
  nowMs = Date.now(),
): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}

/**
 * Wait for `ms` milliseconds while aborting immediately if `signal` fires.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Make a resource instance name safe as a directory name across Linux, macOS
 * and Windows while leaving ordinary names unchanged.
 */
export function sanitizeInstanceName(name: string): string {
  let cleaned = "";
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || '<>:"/\\|?*'.includes(ch)) {
      cleaned += "_";
    } else {
      cleaned += ch;
    }
  }
  let safe = cleaned.replace(/[. ]+$/, "");
  if (!safe) safe = "resource";
  if (RESERVED_WINDOWS_NAMES.test(safe)) safe = `_${safe}`;
  return safe;
}

function baseHeaders(
  token?: string,
  extra?: Record<string, string>,
): Record<string, string> {
  const h: Record<string, string> = {
    "Accept": "application/json",
    "User-Agent": "swamp-axoniq/1.0",
    ...extra,
  };
  if (token) h["AxonIQ-Access-Token"] = token;
  return h;
}

function isCallOptions(value: unknown): value is CallOptions {
  if (value == null || typeof value !== "object") return false;
  return "headers" in value || "rawBody" in value || "logger" in value ||
    "signal" in value || "rawContentType" in value || "retry" in value ||
    "retryDelayMs" in value;
}

function combineSignals(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  return AbortSignal.any([callerSignal, timeoutSignal]);
}

function defaultRetryDelayMs(attempt: number, retryAfterMs?: number): number {
  const raw = retryAfterMs ?? DEFAULT_BASE_RETRY_DELAY_MS * 2 ** attempt;
  return Math.min(Math.max(0, raw), MAX_RETRY_DELAY_MS);
}

/**
 * Execute an HTTP request against Axon Server or Axoniq Platform, handling
 * authentication, timeouts, cancellation, transient-error retries with backoff,
 * JSON decoding, and typed API errors.
 */
export async function apiCall(
  globalArgs: GlobalArgs,
  method: string,
  path: string,
  body?: unknown,
  query?: Record<string, string | number | boolean | undefined>,
  loggerOrOptions?: Logger | CallOptions,
): Promise<{ status: number; data: unknown }> {
  const options: CallOptions = isCallOptions(loggerOrOptions)
    ? loggerOrOptions
    : { logger: loggerOrOptions };
  const logger = options.logger;
  const timeoutMs = globalArgs.timeoutMs ?? 10000;
  const shouldRetry = options.retry ?? method.toUpperCase() === "GET";
  const maxRetries = shouldRetry ? Math.max(0, globalArgs.maxRetries ?? 2) : 0;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  let url = `${globalArgs.baseUrl.replace(/\/+$/, "")}${normalizedPath}`;
  if (query) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) params.set(k, String(v));
    }
    const qs = params.toString();
    if (qs) url += `?${qs}`;
  }

  for (let attempt = 0;; attempt++) {
    let resp: Response;
    let text: string;
    try {
      const headers = baseHeaders(globalArgs.token, options.headers);
      let wireBody: BodyInit | undefined;
      if (options.rawBody !== undefined) {
        headers["Content-Type"] = options.rawContentType ??
          "application/octet-stream";
        wireBody = options.rawBody as BodyInit;
      } else if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        wireBody = JSON.stringify(body);
      }
      resp = await fetch(url, {
        method,
        headers,
        body: wireBody,
        signal: combineSignals(options.signal, timeoutMs),
      });
      text = await resp.text();
    } catch (err) {
      const error = err as Error;
      if (options.signal?.aborted) {
        throw new Error(
          `Request to ${method} ${normalizedPath} was cancelled`,
        );
      }
      if (error.name === "TimeoutError") {
        throw new Error(
          `Request to ${method} ${normalizedPath} timed out after ${timeoutMs}ms`,
        );
      }
      throw new Error(
        `Request to ${method} ${normalizedPath} failed: ${error.message}`,
      );
    }

    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch { /* keep raw text */ }

    if (resp.ok) {
      return { status: resp.status, data };
    }

    const retryAfterMs = parseRetryAfterMs(resp.headers.get("Retry-After"));
    const apiErr = new AxoniqApiError(
      resp.status,
      method,
      normalizedPath,
      text,
      retryAfterMs,
    );

    if (apiErr.transient && attempt < maxRetries) {
      const delayMs = options.retryDelayMs
        ? options.retryDelayMs(attempt, retryAfterMs)
        : defaultRetryDelayMs(attempt, retryAfterMs);
      const warnFn = logger?.warning ?? logger?.info;
      warnFn?.call(
        logger,
        "Transient HTTP {status} on {method} {path}; retrying ({attempt}/{maxRetries}) in {delayMs}ms",
        {
          status: resp.status,
          method,
          path: normalizedPath,
          attempt: attempt + 1,
          maxRetries,
          delayMs,
        },
      );
      try {
        await sleep(delayMs, options.signal);
      } catch {
        throw new Error(
          `Request to ${method} ${normalizedPath} was cancelled`,
        );
      }
      continue;
    }

    const logFn = apiErr.transient
      ? (logger?.warning ?? logger?.info)
      : (logger?.error ?? logger?.info);
    logFn?.call(logger, "Axoniq API error {status} for {method} {path}", {
      status: resp.status,
      method,
      path: normalizedPath,
      transient: apiErr.transient,
    });
    throw apiErr;
  }
}
