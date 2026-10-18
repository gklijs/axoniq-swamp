import { z } from "npm:zod@4";

export const TimeoutArg = z.number().int().positive().default(10000).describe(
  "Per-request timeout in milliseconds",
);

export interface GlobalArgs {
  baseUrl: string;
  token?: string;
  timeoutMs: number;
}

export interface CallOptions {
  // deno-lint-ignore no-explicit-any
  logger?: any;
  headers?: Record<string, string>;
  rawBody?: string | Uint8Array;
  rawContentType?: string;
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

export async function apiCall(
  globalArgs: GlobalArgs,
  method: string,
  path: string,
  body?: unknown,
  query?: Record<string, string | number | boolean | undefined>,
  // deno-lint-ignore no-explicit-any
  loggerOrOptions?: any,
): Promise<{ status: number; data: unknown }> {
  const options: CallOptions =
    loggerOrOptions != null && typeof loggerOrOptions === "object" &&
      ("headers" in loggerOrOptions || "rawBody" in loggerOrOptions ||
        "logger" in loggerOrOptions)
      ? loggerOrOptions
      : { logger: loggerOrOptions };
  const logger = options.logger;
  let url = `${globalArgs.baseUrl.replace(/\/$/, "")}${path}`;
  if (query) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) params.set(k, String(v));
    }
    const qs = params.toString();
    if (qs) url += `?${qs}`;
  }
  let resp: Response;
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
      signal: AbortSignal.timeout(globalArgs.timeoutMs ?? 10000),
    });
  } catch (err) {
    throw new Error(
      `Request to ${method} ${path} failed: ${(err as Error).message}`,
    );
  }
  const text = await resp.text();
  let data: unknown = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch { /* keep raw text */ }
  if (!resp.ok) {
    logger?.info?.(`Axoniq API error {status} for {path}`, {
      status: resp.status,
      path,
    });
    throw new Error(
      `Axoniq API ${resp.status} on ${method} ${path}: ${text.slice(0, 500)}`,
    );
  }
  return { status: resp.status, data };
}
