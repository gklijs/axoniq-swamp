import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./axon_server.ts";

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

function context(overrides: Record<string, unknown> = {}) {
  const written: Array<
    { spec: string; name: string; data: Record<string, unknown> }
  > = [];
  const logs: Array<{ msg: string; props?: Record<string, unknown> }> = [];
  return {
    ctx: {
      globalArgs: {
        baseUrl: "http://localhost:8024",
        token: "tok",
        context: "default",
        timeoutMs: 1000,
        maxRetries: 0,
        ...overrides,
      },
      logger: {
        info(msg: string, props?: Record<string, unknown>) {
          logs.push({ msg, props });
        },
      },
      writeResource(spec: string, name: string, data: Record<string, unknown>) {
        written.push({ spec, name, data });
        return Promise.resolve({ name });
      },
    },
    written,
    logs,
  };
}

const realFetch = globalThis.fetch;

Deno.test("axon-server attaches cluster-health as a default report and marks read methods", () => {
  assertEquals(model.reports, ["@gklijs/axoniq/cluster-health"]);
  assertEquals(model.methods.cluster_status.kind, "read");
  assertEquals(model.methods.node_status.kind, "read");
  assertEquals(model.methods.list_contexts.kind, "list");
  assertEquals(model.methods.list_processors.kind, "list");
});

Deno.test("server-reachable pre-flight check passes when /v1/public/me returns 200", async () => {
  const calls = mockFetch([{ status: 200, body: '{"initialized":true}' }]);
  const { ctx } = context();
  try {
    const result = await model.checks["server-reachable"].execute(ctx);
    assertEquals(result, { pass: true });
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].url, "http://localhost:8024/v1/public/me");
  assertEquals(model.checks["server-reachable"].labels, ["live"]);
});

Deno.test("server-reachable pre-flight check returns pass:false on HTTP 401", async () => {
  mockFetch([{ status: 401, body: "unauthorized" }]);
  const { ctx } = context();
  try {
    const result = await model.checks["server-reachable"].execute(ctx);
    assertEquals(result.pass, false);
    assert(result.errors?.[0].includes("Axoniq API 401"));
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("cluster_status reads /v1/cluster and writes a cluster resource", async () => {
  const calls = mockFetch([{
    status: 200,
    body: '[{"name":"node-1","connected":true}]',
  }]);
  const { ctx, written, logs } = context();
  try {
    await model.methods.cluster_status.execute({}, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].url, "http://localhost:8024/v1/cluster");
  assertEquals(calls[0].headers.get("AxonIQ-Access-Token"), "tok");
  assertEquals(written[0].spec, "cluster");
  assertEquals(written[0].name, "cluster");
  assertEquals(written[0].data, {
    status: 200,
    data: [{ name: "node-1", connected: true }],
  });
  assert(logs.length >= 2);
});

Deno.test("node_status reads /v1/public/me", async () => {
  const calls = mockFetch([{ status: 200, body: '{"name":"node-1"}' }]);
  const { ctx, written } = context();
  try {
    await model.methods.node_status.execute({}, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].url, "http://localhost:8024/v1/public/me");
  assertEquals(written[0].name, "me");
});

Deno.test("list_contexts reads /v1/public/context", async () => {
  const calls = mockFetch([{ status: 200, body: "[]" }]);
  const { ctx, written } = context();
  try {
    await model.methods.list_contexts.execute({}, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].url, "http://localhost:8024/v1/public/context");
  assertEquals(written[0].name, "contexts");
});

Deno.test("list_processors scopes the request to the context", async () => {
  const calls = mockFetch([{ status: 200, body: "[]" }]);
  const { ctx, written } = context();
  try {
    await model.methods.list_processors.execute({ component: "orders" }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v1/components/orders/processors?context=default",
  );
  assertEquals(written[0].spec, "processor_list");
});

Deno.test("pause_processor sends context and tokenStoreIdentifier as query parameters", async () => {
  const calls = mockFetch([{ status: 200, body: '{"success":true}' }]);
  const { ctx, written } = context();
  try {
    await model.methods.pause_processor.execute(
      { component: "orders", processor: "projection" },
      ctx,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].method, "PATCH");
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v1/components/orders/processors/projection/pause?context=default&tokenStoreIdentifier=projection",
  );
  assertEquals(written[0].name, "orders.projection.paused");
});

Deno.test("pause_processor URL-encodes names and sanitizes the resource instance name", async () => {
  const calls = mockFetch([{ status: 200, body: "{}" }]);
  const { ctx, written } = context();
  try {
    await model.methods.pause_processor.execute(
      { component: "team|orders", processor: "proj:v1" },
      ctx,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v1/components/team%7Corders/processors/proj%3Av1/pause?context=default&tokenStoreIdentifier=proj%3Av1",
  );
  assertEquals(written[0].name, "team_orders.proj_v1.paused");
});

Deno.test("pause_processor throws without writing a resource when the API fails", async () => {
  mockFetch([{ status: 404, body: '{"message":"[AXONIQ-2800] missing"}' }]);
  const { ctx, written } = context();
  try {
    await assertRejects(
      () =>
        model.methods.pause_processor.execute(
          { component: "orders", processor: "missing" },
          ctx,
        ),
      Error,
      "Axoniq API 404",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(written.length, 0);
});

Deno.test("start_processor honours an explicit context and token store", async () => {
  const calls = mockFetch([{ status: 200, body: "{}" }]);
  const { ctx, written } = context();
  try {
    await model.methods.start_processor.execute(
      {
        component: "orders",
        processor: "projection",
        context: "tenant-a",
        tokenStoreIdentifier: "ts-1",
      },
      ctx,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v1/components/orders/processors/projection/start?context=tenant-a&tokenStoreIdentifier=ts-1",
  );
  assertEquals(written[0].name, "orders.projection.started");
});

Deno.test("split_segment uses the segmentless PATCH route", async () => {
  const calls = mockFetch([{ status: 200, body: "{}" }]);
  const { ctx, written } = context();
  try {
    await model.methods.split_segment.execute({
      component: "orders",
      processor: "projection",
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].method, "PATCH");
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v1/components/orders/processors/projection/segments/split?context=default&tokenStoreIdentifier=projection",
  );
  assertEquals(written[0].name, "orders.projection.split");
});

Deno.test("merge_segment uses the segmentless PATCH route", async () => {
  const calls = mockFetch([{ status: 200, body: "{}" }]);
  const { ctx, written } = context();
  try {
    await model.methods.merge_segment.execute({
      component: "orders",
      processor: "projection",
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].method, "PATCH");
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v1/components/orders/processors/projection/segments/merge?context=default&tokenStoreIdentifier=projection",
  );
  assertEquals(written[0].name, "orders.projection.merge");
});

Deno.test("move_segment targets the instance in the query string", async () => {
  const calls = mockFetch([{ status: 200, body: "{}" }]);
  const { ctx, written } = context();
  try {
    await model.methods.move_segment.execute(
      {
        component: "orders",
        processor: "projection",
        segment: 2,
        target: "node-2",
      },
      ctx,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v1/components/orders/processors/projection/segments/2/move?target=node-2&context=default&tokenStoreIdentifier=projection",
  );
  assertEquals(written[0].name, "orders.projection.move-2");
});

Deno.test("create_context posts context definition and records context_state", async () => {
  const calls = mockFetch([{
    status: 202,
    body: '{"message":"Accepted","success":true}',
  }]);
  const { ctx, written } = context();
  try {
    await model.methods.create_context.execute({
      context: "billing",
      replicationGroup: "billing-rg",
      dcbContext: true,
      metaData: { tier: "gold" },
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].method, "POST");
  assertEquals(calls[0].url, "http://localhost:8024/v1/context");
  assertEquals(JSON.parse(String(calls[0].body)), {
    context: "billing",
    replicationGroup: "billing-rg",
    dcbContext: true,
    metaData: { tier: "gold" },
  });
  assertEquals(written[0].spec, "context_state");
  assertEquals(written[0].name, "context.billing.created");
});

Deno.test("delete_context passes preserveEventStore and is idempotent on 404", async () => {
  const calls = mockFetch([
    { status: 202, body: '{"message":"Accepted","success":true}' },
    { status: 404, body: '{"message":"not found"}' },
  ]);
  const { ctx, written } = context();
  try {
    await model.methods.delete_context.execute({
      context: "billing",
      preserveEventStore: true,
    }, ctx);
    await model.methods.delete_context.execute({ context: "billing" }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v1/context/billing?preserveEventStore=true",
  );
  assertEquals(calls[0].method, "DELETE");
  assertEquals(written[0].data.status, 202);
  assertEquals(written[1].data.status, 404);
  assertEquals(written[1].data.data, { alreadyDeleted: true });
});

Deno.test("wait_processor_state polls until paused and writes processor_state", async () => {
  const calls = mockFetch([
    {
      status: 200,
      body: JSON.stringify([{
        name: "projection",
        tokenStoreIdentifier: "projection",
        activeThreads: 2,
        canPause: true,
        canPlay: false,
        trackers: [{ segmentId: 0, caughtUp: true }],
      }]),
    },
    {
      status: 200,
      body: JSON.stringify([{
        name: "projection",
        tokenStoreIdentifier: "projection",
        activeThreads: 0,
        canPause: false,
        canPlay: true,
        trackers: [],
      }]),
    },
  ]);
  const { ctx, written } = context();
  try {
    await model.methods.wait_processor_state.execute({
      component: "orders",
      processor: "projection",
      state: "paused",
      timeoutMs: 2000,
      pollIntervalMs: 5,
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls.length, 2);
  assertEquals(written[0].spec, "processor_state");
  assertEquals(written[0].name, "orders.projection.state-paused");
  assertEquals(written[0].data.action, "wait_paused");
});

Deno.test("wait_processor_state verifies caught_up across all trackers and rejects on timeout", async () => {
  mockFetch([
    {
      status: 200,
      body: JSON.stringify([{
        name: "projection",
        tokenStoreIdentifier: "projection",
        activeThreads: 2,
        canPause: true,
        canPlay: false,
        trackers: [
          { segmentId: 0, caughtUp: true, replaying: false, errorState: "" },
          { segmentId: 1, caughtUp: false, replaying: true, errorState: "" },
        ],
      }]),
    },
    {
      status: 200,
      body: JSON.stringify([{
        name: "projection",
        tokenStoreIdentifier: "projection",
        activeThreads: 2,
        canPause: true,
        canPlay: false,
        trackers: [
          { segmentId: 0, caughtUp: true, replaying: false, errorState: "" },
          { segmentId: 1, caughtUp: true, replaying: false, errorState: "" },
        ],
      }]),
    },
  ]);
  const { ctx, written } = context();
  try {
    await model.methods.wait_processor_state.execute({
      component: "orders",
      processor: "projection",
      state: "caught_up",
      timeoutMs: 2000,
      pollIntervalMs: 5,
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(written[0].name, "orders.projection.state-caught_up");

  // Timeout case writes nothing.
  globalThis.fetch = () => Promise.resolve(new Response("[]", { status: 200 }));
  const { ctx: tCtx, written: tWritten } = context();
  try {
    await assertRejects(
      () =>
        model.methods.wait_processor_state.execute({
          component: "orders",
          processor: "missing",
          state: "running",
          timeoutMs: 15,
          pollIntervalMs: 5,
        }, tCtx),
      Error,
      'Timed out after 15ms waiting for orders.missing to reach "running"',
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(tWritten.length, 0);
});

Deno.test("wait_processor_state ignores partial multi-instance states and polls past transient 503s", async () => {
  // Partial pause: canPause is still true even though activeThreads=0 and trackers=[].
  const pauseCalls = mockFetch([
    {
      status: 200,
      body: JSON.stringify([{
        name: "projection",
        tokenStoreIdentifier: "projection",
        activeThreads: 0,
        canPause: true,
        canPlay: true,
        trackers: [],
      }]),
    },
    { status: 503, body: "temporarily unavailable" },
    {
      status: 200,
      body: JSON.stringify([{
        name: "projection",
        tokenStoreIdentifier: "projection",
        activeThreads: 0,
        canPause: false,
        canPlay: true,
        trackers: [],
      }]),
    },
  ]);
  const { ctx: pauseCtx, written: pauseWritten } = context({ maxRetries: 2 });
  try {
    await model.methods.wait_processor_state.execute({
      component: "orders",
      processor: "projection",
      state: "paused",
      timeoutMs: 2000,
      pollIntervalMs: 5,
    }, pauseCtx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(pauseCalls.length, 3);
  assertEquals(pauseWritten[0].name, "orders.projection.state-paused");

  // Partial start: canPlay is still true (another instance still paused).
  const startCalls = mockFetch([
    {
      status: 200,
      body: JSON.stringify([{
        name: "projection",
        tokenStoreIdentifier: "projection",
        activeThreads: 1,
        canPause: true,
        canPlay: true,
        trackers: [{ segmentId: 0, caughtUp: true, replaying: false }],
      }]),
    },
    {
      status: 200,
      body: JSON.stringify([{
        name: "projection",
        tokenStoreIdentifier: "projection",
        activeThreads: 2,
        canPause: true,
        canPlay: false,
        trackers: [
          { segmentId: 0, caughtUp: true, replaying: false },
          { segmentId: 1, caughtUp: true, replaying: false },
        ],
      }]),
    },
  ]);
  const { ctx: startCtx, written: startWritten } = context();
  try {
    await model.methods.wait_processor_state.execute({
      component: "orders",
      processor: "projection",
      state: "running",
      timeoutMs: 2000,
      pollIntervalMs: 5,
    }, startCtx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(startCalls.length, 2);
  assertEquals(startWritten[0].name, "orders.projection.state-running");
});

Deno.test("upgrades migrates 2026.10.18.1 definitions without overwriting existing maxRetries", () => {
  const upgrade = model.upgrades[0];
  assertEquals(upgrade.toVersion, "2026.12.17.1");
  assertEquals(
    upgrade.upgradeAttributes({ baseUrl: "http://localhost:8024" }),
    { maxRetries: 2, baseUrl: "http://localhost:8024" },
  );
  assertEquals(
    upgrade.upgradeAttributes({
      baseUrl: "http://localhost:8024",
      maxRetries: 5,
    }),
    { maxRetries: 5, baseUrl: "http://localhost:8024" },
  );
});

Deno.test("processor_warnings, context_last_tokens, and load_balance_strategies hit their v1/v2 routes", async () => {
  const calls = mockFetch([
    {
      status: 200,
      body: JSON.stringify([{ component: "orders", warnings: [] }]),
    },
    { status: 200, body: JSON.stringify({ default: 42 }) },
    {
      status: 200,
      body: JSON.stringify([{ name: "threadNumber", label: "Thread Number" }]),
    },
  ]);
  const { ctx, written } = context();
  try {
    await model.methods.processor_warnings.execute({}, ctx);
    await model.methods.context_last_tokens.execute({}, ctx);
    await model.methods.load_balance_strategies.execute({}, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].url, "http://localhost:8024/v2/processors/warnings");
  assertEquals(calls[1].url, "http://localhost:8024/v2/contexts/lastTokens");
  assertEquals(
    calls[2].url,
    "http://localhost:8024/v1/processors/loadbalance/strategies",
  );
  assertEquals(written[0].spec, "processor_warnings");
  assertEquals(written[0].name, "processor-warnings");
  assertEquals(written[1].spec, "context_tokens");
  assertEquals(written[1].name, "last-tokens");
  assertEquals(written[2].spec, "load_balance_strategies");
  assertEquals(written[2].name, "loadbalance-strategies");
});

Deno.test("load_balance_processor and set_auto_load_balance send expected HTTP methods and query params", async () => {
  const calls = mockFetch([
    { status: 202, body: "" },
    { status: 200, body: "" },
  ]);
  const { ctx, written } = context();
  try {
    await model.methods.load_balance_processor.execute({
      processor: "projection",
      strategy: "threadNumber",
    }, ctx);
    await model.methods.set_auto_load_balance.execute({
      processor: "projection",
      tokenStoreIdentifier: "custom-store",
      context: "tenant-a",
      strategy: "disabled",
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].method, "PATCH");
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v1/processors/projection/loadbalance?tokenStoreIdentifier=projection&context=default&strategy=threadNumber",
  );
  assertEquals(calls[1].method, "PUT");
  assertEquals(
    calls[1].url,
    "http://localhost:8024/v1/processors/projection/autoloadbalance?strategy=disabled&tokenStoreIdentifier=custom-store&context=tenant-a",
  );
  assertEquals(written[0].spec, "processor_state");
  assertEquals(written[0].data.action, "load_balance");
  assertEquals(written[1].data.action, "auto_load_balance");
  const appliesTo = model.checks["server-reachable"].appliesTo;
  assert(appliesTo.includes("load_balance_processor"));
  assert(appliesTo.includes("set_auto_load_balance"));
});

Deno.test("path-segment traversal inputs are rejected before making network calls", async () => {
  const calls = mockFetch([{ status: 200, body: "[]" }]);
  const { ctx } = context();
  try {
    assertEquals(
      model.methods.list_processors.arguments.safeParse({ component: ".." })
        .success,
      false,
    );
    assertEquals(
      model.methods.delete_context.arguments.safeParse({ context: "../_admin" })
        .success,
      false,
    );
    assertEquals(
      model.methods.load_balance_processor.arguments.safeParse({
        processor: ".",
      }).success,
      false,
    );
    await assertRejects(
      () => model.methods.list_processors.execute({ component: ".." }, ctx),
      Error,
      "Invalid component path segment",
    );
    await assertRejects(
      () => model.methods.delete_context.execute({ context: ".." }, ctx),
      Error,
      "Invalid context path segment",
    );
    await assertRejects(
      () =>
        model.methods.load_balance_processor.execute({ processor: ".." }, ctx),
      Error,
      "Invalid processor path segment",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls.length, 0);
});

Deno.test("wait_processor_state bounds schema timeouts/intervals and honors Retry-After on 429", async () => {
  const schema = model.methods.wait_processor_state.arguments;
  assertEquals(
    schema.safeParse({
      component: "orders",
      processor: "projection",
      state: "paused",
      timeoutMs: 999,
    }).success,
    false,
  );
  assertEquals(
    schema.safeParse({
      component: "orders",
      processor: "projection",
      state: "paused",
      timeoutMs: 600_001,
    }).success,
    false,
  );
  assertEquals(
    schema.safeParse({
      component: "orders",
      processor: "projection",
      state: "paused",
      pollIntervalMs: 199,
    }).success,
    false,
  );
  assertEquals(
    schema.safeParse({
      component: "orders",
      processor: "projection",
      state: "paused",
      pollIntervalMs: 30_001,
    }).success,
    false,
  );

  // Verify 429 with Retry-After delays the next poll instead of hammering.
  let attempts = 0;
  globalThis.fetch = () => {
    attempts++;
    if (attempts === 1) {
      return Promise.resolve(
        new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "1" },
        }),
      );
    }
    return Promise.resolve(
      new Response(
        JSON.stringify([{
          name: "projection",
          tokenStoreIdentifier: "projection",
          activeThreads: 0,
          canPause: false,
          canPlay: true,
          trackers: [],
        }]),
        { status: 200 },
      ),
    );
  };
  const { ctx } = context();
  const started = Date.now();
  try {
    // With timeoutMs=80ms and Retry-After=1s, the loop waits remaining ~80ms
    // and times out instead of firing multiple rapid polls every 5ms.
    await assertRejects(
      () =>
        model.methods.wait_processor_state.execute({
          component: "orders",
          processor: "projection",
          state: "paused",
          timeoutMs: 80,
          pollIntervalMs: 5,
        }, ctx),
      Error,
      "Timed out after 80ms",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  const elapsed = Date.now() - started;
  assertEquals(attempts, 1);
  assert(elapsed >= 60, `expected Retry-After wait, elapsed=${elapsed}ms`);
});
