import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.13";
import {
  apiCall,
  AxoniqApiError,
  encodePathSegment,
  type GlobalArgs,
  parseRetryAfterMs,
  PathSegmentArg,
  sanitizeInstanceName,
} from "./client.ts";

type Call = {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
  signal: AbortSignal | null | undefined;
};

function mockFetch(
  responses: Array<
    { status: number; body: string; headers?: Record<string, string> }
  >,
): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: init?.body === undefined ? undefined : String(init.body),
      signal: init?.signal,
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return Promise.resolve(
      new Response(next.body, {
        status: next.status,
        headers: next.headers,
      }),
    );
  };
  return calls;
}

const args: GlobalArgs = {
  baseUrl: "http://localhost:8024/",
  token: "secret-token",
  timeoutMs: 1000,
};

const realFetch = globalThis.fetch;

Deno.test("apiCall joins base URL, path and query without a double slash", async () => {
  const calls = mockFetch([{ status: 200, body: '{"ok":true}' }]);
  try {
    const result = await apiCall(args, "GET", "/v1/public/context", undefined, {
      context: "default",
      skip: undefined,
      limit: 5,
    });
    assertEquals(result, { status: 200, data: { ok: true } });
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v1/public/context?context=default&limit=5",
  );
  assertEquals(calls[0].headers.get("Authorization"), null);
  assertEquals(calls[0].headers.get("AxonIQ-Access-Token"), "secret-token");
  assertEquals(calls[0].body, undefined);
});

Deno.test("apiCall normalizes paths missing a leading slash", async () => {
  const calls = mockFetch([{ status: 200, body: '{"ok":true}' }]);
  try {
    await apiCall(args, "GET", "api/v1/workspaces");
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].url, "http://localhost:8024/api/v1/workspaces");
});

Deno.test("apiCall sends a JSON body and content type", async () => {
  const calls = mockFetch([{ status: 200, body: "" }]);
  try {
    const result = await apiCall(args, "POST", "/v2/events", [{ id: "1" }]);
    assertEquals(result, { status: 200, data: null });
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].headers.get("Content-Type"), "application/json");
  assertEquals(calls[0].body, '[{"id":"1"}]');
});

Deno.test("apiCall supports a raw body with a custom content type", async () => {
  const calls = mockFetch([{ status: 200, body: "" }]);
  try {
    await apiCall(args, "POST", "/v2/commands", undefined, undefined, {
      rawBody: new Uint8Array([1, 2, 3]),
      rawContentType: "application/octet-stream",
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].headers.get("Content-Type"),
    "application/octet-stream",
  );
});

Deno.test("apiCall throws AxoniqApiError with status, body, and permanent classification on 404", async () => {
  const logged: Array<{ level: string; props?: Record<string, unknown> }> = [];
  mockFetch([{ status: 404, body: '{"message":"[AXONIQ-2800] not found"}' }]);
  try {
    const err = await assertRejects(
      () =>
        apiCall(
          args,
          "PATCH",
          "/v1/components/c/processors/p/pause",
          undefined,
          undefined,
          {
            logger: {
              info: (_m, props) => logged.push({ level: "info", props }),
              warning: (_m, props) => logged.push({ level: "warning", props }),
              error: (_m, props) => logged.push({ level: "error", props }),
            },
          },
        ),
      AxoniqApiError,
      "Axoniq API 404 on PATCH /v1/components/c/processors/p/pause",
    );
    assertInstanceOf(err, AxoniqApiError);
    assertEquals(err.status, 404);
    assertEquals(err.transient, false);
    assertEquals(err.retryAfterMs, undefined);
    assert(err.message.includes("AXONIQ-2800"));
    assertEquals(logged[0]?.level, "error");
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("apiCall marks 429/503 as transient and parses Retry-After header", async () => {
  const logged: Array<{ level: string; props?: Record<string, unknown> }> = [];
  mockFetch([{
    status: 429,
    body: "rate limited",
    headers: { "Retry-After": "12" },
  }]);
  try {
    const err = await assertRejects(
      () =>
        apiCall(
          { ...args, maxRetries: 0 },
          "GET",
          "/v1/cluster",
          undefined,
          undefined,
          {
            logger: {
              info: (_m, props) => logged.push({ level: "info", props }),
              warning: (_m, props) => logged.push({ level: "warning", props }),
              error: (_m, props) => logged.push({ level: "error", props }),
            },
          },
        ),
      AxoniqApiError,
      "retry after 12s",
    );
    assertEquals(err.status, 429);
    assertEquals(err.transient, true);
    assertEquals(err.retryAfterMs, 12000);
    assertEquals(logged[0]?.level, "warning");
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("apiCall retries transient 429/503 on GET honoring Retry-After and succeeds", async () => {
  const observedWaits: Array<{ attempt: number; retryAfterMs?: number }> = [];
  const calls = mockFetch([
    { status: 429, body: "slow down", headers: { "Retry-After": "3" } },
    { status: 503, body: "starting" },
    { status: 200, body: '{"ok":true}' },
  ]);
  try {
    const res = await apiCall(
      { ...args, maxRetries: 2 },
      "GET",
      "/v1/cluster",
      undefined,
      undefined,
      {
        retryDelayMs: (attempt, retryAfterMs) => {
          observedWaits.push({ attempt, retryAfterMs });
          return 0;
        },
      },
    );
    assertEquals(res, { status: 200, data: { ok: true } });
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls.length, 3);
  assertEquals(observedWaits, [
    { attempt: 0, retryAfterMs: 3000 },
    { attempt: 1, retryAfterMs: undefined },
  ]);
});

Deno.test("apiCall does not auto-retry non-idempotent POST requests on 503", async () => {
  const calls = mockFetch([
    { status: 503, body: "unavailable" },
    { status: 200, body: "{}" },
  ]);
  try {
    await assertRejects(
      () => apiCall({ ...args, maxRetries: 2 }, "POST", "/v2/commands", {}),
      AxoniqApiError,
      "Axoniq API 503",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls.length, 1);
});

Deno.test("apiCall aborts retry backoff immediately when caller signal cancels", async () => {
  const controller = new AbortController();
  mockFetch([{ status: 503, body: "unavailable" }]);
  try {
    const promise = apiCall(
      { ...args, maxRetries: 2 },
      "GET",
      "/v1/cluster",
      undefined,
      undefined,
      {
        signal: controller.signal,
        retryDelayMs: () => 5000,
      },
    );
    setTimeout(() => controller.abort(), 10);
    await assertRejects(
      () => promise,
      Error,
      "Request to GET /v1/cluster was cancelled",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("apiCall propagates caller AbortSignal cancellation cleanly", async () => {
  const controller = new AbortController();
  controller.abort();
  globalThis.fetch = (_input, init) => {
    if (init?.signal?.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    return Promise.resolve(new Response("{}"));
  };
  try {
    await assertRejects(
      () =>
        apiCall(args, "GET", "/v1/cluster", undefined, undefined, {
          signal: controller.signal,
        }),
      Error,
      "Request to GET /v1/cluster was cancelled",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("apiCall names the timeout duration when a request times out", async () => {
  globalThis.fetch = () =>
    Promise.reject(new DOMException("Timed out", "TimeoutError"));
  try {
    await assertRejects(
      () => apiCall(args, "GET", "/v1/cluster"),
      Error,
      "Request to GET /v1/cluster timed out after 1000ms",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("apiCall normalizes timeouts and network drops while reading response body", async () => {
  globalThis.fetch = () =>
    Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: () =>
        Promise.reject(new DOMException("Body timeout", "TimeoutError")),
    } as unknown as Response);
  try {
    await assertRejects(
      () => apiCall(args, "GET", "/v1/cluster"),
      Error,
      "Request to GET /v1/cluster timed out after 1000ms",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("apiCall names the route when the network fails", async () => {
  globalThis.fetch = () => Promise.reject(new TypeError("connection refused"));
  try {
    await assertRejects(
      () => apiCall(args, "GET", "/v1/cluster"),
      Error,
      "Request to GET /v1/cluster failed: connection refused",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("apiCall keeps a non-JSON response as text", async () => {
  mockFetch([{ status: 200, body: "not json" }]);
  try {
    const result = await apiCall(args, "GET", "/raw");
    assertEquals(result.data, "not json");
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("parseRetryAfterMs handles seconds, HTTP dates, and invalid headers", () => {
  assertEquals(parseRetryAfterMs("30"), 30000);
  const now = Date.UTC(2026, 9, 18, 12, 0, 0);
  assertEquals(
    parseRetryAfterMs("Sun, 18 Oct 2026 12:00:15 GMT", now),
    15000,
  );
  assertEquals(parseRetryAfterMs("Sun, 18 Oct 2026 11:59:00 GMT", now), 0);
  assertEquals(parseRetryAfterMs("not-a-date", now), undefined);
  assertEquals(parseRetryAfterMs(null, now), undefined);
});

Deno.test("sanitizeInstanceName preserves safe names and neutralizes unsafe characters", () => {
  assertEquals(
    sanitizeInstanceName("orders.projection.paused"),
    "orders.projection.paused",
  );
  assertEquals(
    sanitizeInstanceName("com.example/orders:v1*"),
    "com.example_orders_v1_",
  );
  assertEquals(sanitizeInstanceName("trailing. "), "trailing");
  assertEquals(sanitizeInstanceName("CON"), "_CON");
  assertEquals(sanitizeInstanceName("..."), "resource");
});

Deno.test("PathSegmentArg and encodePathSegment reject dot-segments and path delimiters", () => {
  for (
    const bad of [
      "",
      ".",
      "..",
      "a/b",
      "a\\b",
      "a%2fb",
      "a?x=1",
      "a#frag",
      "a\nb",
      "a\x00b",
    ]
  ) {
    assertEquals(PathSegmentArg.safeParse(bad).success, false);
    assertThrows(() => encodePathSegment(bad, "component"));
  }
  assertEquals(PathSegmentArg.safeParse("com.example.orders").success, true);
  assertEquals(
    encodePathSegment("team orders:v1", "component"),
    "team%20orders%3Av1",
  );
});
