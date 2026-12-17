import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./console.ts";

type Call = { url: string; method: string; headers: Headers };

function mockFetch(responses: Array<{ status: number; body: string }>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return Promise.resolve(new Response(next.body, { status: next.status }));
  };
  return calls;
}

function context(overrides: Record<string, unknown> = {}) {
  const written: Array<
    { spec: string; name: string; data: Record<string, unknown> }
  > = [];
  return {
    ctx: {
      globalArgs: {
        baseUrl: "https://platform.axoniq.io",
        token: "platform-token",
        environment: "env-1",
        contextsPath: "/api/v1/workspaces",
        processorsPath: "/api/v1/processors",
        deadLettersPath: "/api/v1/dead-letters",
        timeoutMs: 1000,
        maxRetries: 0,
        ...overrides,
      },
      logger: { info() {} },
      writeResource(spec: string, name: string, data: Record<string, unknown>) {
        written.push({ spec, name, data });
        return Promise.resolve({ name });
      },
    },
    written,
  };
}

const realFetch = globalThis.fetch;

Deno.test("console marks all query methods as read or list", () => {
  assertEquals(model.methods.list_workspaces.kind, "list");
  assertEquals(model.methods.processor_overview.kind, "read");
  assertEquals(model.methods.dead_letters.kind, "list");
});

Deno.test("list_workspaces reads the configured contexts path and writes the snapshot", async () => {
  const calls = mockFetch([{ status: 200, body: '{"workspaces":[]}' }]);
  const { ctx, written } = context();
  try {
    await model.methods.list_workspaces.execute({}, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].url, "https://platform.axoniq.io/api/v1/workspaces");
  assertEquals(calls[0].headers.get("AxonIQ-Access-Token"), "platform-token");
  assertEquals(written[0].spec, "platform_state");
  assertEquals(written[0].name, "workspaces");
  assertEquals(written[0].data.query, "workspaces");
});

Deno.test("processor_overview sends the environment query parameter", async () => {
  const calls = mockFetch([{ status: 200, body: '{"processors":[]}' }]);
  const { ctx, written } = context();
  try {
    await model.methods.processor_overview.execute({}, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "https://platform.axoniq.io/api/v1/processors?environment=env-1",
  );
  assertEquals(written[0].name, "processors");
});

Deno.test("dead_letters forwards the processor filter and limit", async () => {
  const calls = mockFetch([{ status: 200, body: "[]" }]);
  const { ctx, written } = context();
  try {
    await model.methods.dead_letters.execute({
      processor: "projection",
      limit: 10,
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "https://platform.axoniq.io/api/v1/dead-letters?environment=env-1&processor=projection&limit=10",
  );
  assertEquals(written[0].name, "dead-letters");
});

Deno.test("a custom path prefix without a leading slash is normalized", async () => {
  const calls = mockFetch([{ status: 200, body: "[]" }]);
  const { ctx } = context({ deadLettersPath: "internal/v2/dlq" });
  try {
    await model.methods.dead_letters.execute({ limit: 5 }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "https://platform.axoniq.io/internal/v2/dlq?environment=env-1&limit=5",
  );
});

Deno.test("a platform error is surfaced with status and path", async () => {
  mockFetch([{ status: 401, body: '{"error":"unauthorized"}' }]);
  const { ctx, written } = context();
  try {
    await assertRejects(
      () => model.methods.list_workspaces.execute({}, ctx),
      Error,
      "Axoniq API 401 on GET /api/v1/workspaces",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(written.length, 0);
});
