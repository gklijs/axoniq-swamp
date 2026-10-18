import { assertEquals } from "jsr:@std/assert@1.0.13";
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
  return {
    ctx: {
      globalArgs: {
        baseUrl: "http://localhost:8024",
        token: "tok",
        context: "default",
        timeoutMs: 1000,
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

Deno.test("cluster_status reads /v1/cluster and writes a cluster resource", async () => {
  const calls = mockFetch([{
    status: 200,
    body: '[{"name":"node-1","connected":true}]',
  }]);
  const { ctx, written } = context();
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
