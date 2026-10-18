import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { apiCall, type GlobalArgs } from "./client.ts";

type Call = {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
};

function mockFetch(responses: Array<{ status: number; body: string }>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: init?.body === undefined ? undefined : String(init.body),
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return Promise.resolve(new Response(next.body, { status: next.status }));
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

Deno.test("apiCall throws with the status and a truncated body on an error", async () => {
  mockFetch([{ status: 404, body: '{"message":"[AXONIQ-2800] not found"}' }]);
  try {
    const err = await assertRejects(
      () => apiCall(args, "PATCH", "/v1/components/c/processors/p/pause"),
      Error,
      "Axoniq API 404 on PATCH /v1/components/c/processors/p/pause",
    );
    assert(err.message.includes("AXONIQ-2800"));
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
