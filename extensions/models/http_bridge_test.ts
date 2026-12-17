import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./http_bridge.ts";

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
        payloadType: "JsonNode",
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

function decode(data: string): unknown {
  const binary = atob(data);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

const realFetch = globalThis.fetch;

Deno.test("send_command schema requires routingKey and send_query omits command-only fields", () => {
  const missingKey = model.methods.send_command.arguments.safeParse({
    name: "cmd",
    payload: {},
  });
  assertEquals(missingKey.success, false);

  const queryKeys = Object.keys(model.methods.send_query.arguments.shape);
  assertEquals(queryKeys.includes("routingKey"), false);
  assertEquals(queryKeys.includes("priority"), false);
});

Deno.test("send_command posts the integration command shape and base64 payload", async () => {
  const calls = mockFetch([{
    status: 200,
    body:
      '{"messageIdentifier":"m1","payload":{"data":"e30=","type":"JsonNode"}}',
  }]);
  const { ctx, written } = context();
  try {
    await model.methods.send_command.execute({
      name: "com.example.CreateOrder",
      payload: { orderId: "o1" },
      routingKey: "o1",
      metaData: { trace: "t1" },
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].method, "POST");
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v2/commands?context=default",
  );
  const body = JSON.parse(String(calls[0].body));
  assertEquals(body.name, "com.example.CreateOrder");
  assertEquals(body.routingKey, "o1");
  assertEquals(body.priority, 0);
  assertEquals(body.metaData, { trace: "t1" });
  assertEquals(body.payload.type, "JsonNode");
  assertEquals(decode(body.payload.data), { orderId: "o1" });
  assertEquals(written[0].spec, "message_result");
  assertEquals(written[0].name, "command.com.example.CreateOrder");
});

Deno.test("send_command honours per-call context and payloadType overrides", async () => {
  const calls = mockFetch([{ status: 200, body: "{}" }]);
  const { ctx } = context();
  try {
    await model.methods.send_command.execute({
      name: "com.example.CreateOrder",
      payload: { note: "café ☕" },
      routingKey: "o1",
      context: "tenant-b",
      payloadType: "com.example.CreateOrder",
      priority: 5,
      messageId: "msg-42",
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v2/commands?context=tenant-b",
  );
  const body = JSON.parse(String(calls[0].body));
  assertEquals(body.payload.type, "com.example.CreateOrder");
  assertEquals(body.priority, 5);
  assertEquals(body.messageIdentifier, "msg-42");
  assertEquals(decode(body.payload.data), { note: "café ☕" });
});

Deno.test("send_command requires a non-empty routing key before touching the network", async () => {
  const calls = mockFetch([]);
  const { ctx, written } = context();
  try {
    await assertRejects(
      () =>
        model.methods.send_command.execute(
          { name: "cmd", payload: {}, routingKey: "   " },
          ctx,
        ),
      Error,
      "routingKey is required",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls.length, 0);
  assertEquals(written.length, 0);
});

Deno.test("send_query posts numberOfResults and records a query result", async () => {
  const calls = mockFetch([{ status: 200, body: '{"payload":null}' }]);
  const { ctx, written } = context();
  try {
    await model.methods.send_query.execute({
      name: "com.example.FindOrder",
      payload: { orderId: "o1" },
      numberOfResults: 3,
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v2/queries?context=default",
  );
  const body = JSON.parse(String(calls[0].body));
  assertEquals(body.numberOfResults, 3);
  assertEquals(written[0].name, "query.com.example.FindOrder");
});

Deno.test("send_query throws without writing a resource on API failure", async () => {
  mockFetch([{ status: 500, body: "NO_HANDLER_FOR_QUERY" }]);
  const { ctx, written } = context();
  try {
    await assertRejects(
      () =>
        model.methods.send_query.execute({
          name: "com.example.UnknownQuery",
          payload: {},
        }, ctx),
      Error,
      "NO_HANDLER_FOR_QUERY",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(written.length, 0);
});

Deno.test("publish_event posts an array with raw payloads for the integration API", async () => {
  const calls = mockFetch([{ status: 200, body: "" }]);
  const { ctx, written } = context();
  try {
    await model.methods.publish_event.execute({
      events: [{
        aggregateId: "o1",
        aggregateType: "Order",
        sequenceNumber: 0,
        payloadType: "com.example.OrderPlaced",
        payload: { orderId: "o1" },
        metaData: { source: "test" },
      }],
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls[0].url, "http://localhost:8024/v2/events?context=default");
  const body = JSON.parse(String(calls[0].body));
  assertEquals(Array.isArray(body), true);
  assertEquals(body[0].aggregateId, "o1");
  assertEquals(body[0].sequenceNumber, 0);
  assertEquals(body[0].payload, { orderId: "o1" });
  assertEquals(body[0].metaData, { source: "test" });
  assertStringIncludes(String(body[0].dateTime), "T");
  assertEquals(written[0].name, "events.o1");
});

Deno.test("read_aggregate scopes by context and minSequence and sanitizes instance names", async () => {
  const calls = mockFetch([{ status: 200, body: "[]" }]);
  const { ctx, written } = context();
  try {
    await model.methods.read_aggregate.execute({
      aggregateId: "order:1|a",
      minSequence: 4,
      context: "tenant-a",
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v2/aggregates/order%3A1%7Ca/events?context=tenant-a&minSequence=4",
  );
  assertEquals(written[0].spec, "aggregate_events");
  assertEquals(written[0].name, "order_1_a");
});

Deno.test("read_aggregate and read_snapshots reject path-traversal aggregateIds", async () => {
  const calls = mockFetch([{ status: 200, body: "[]" }]);
  const { ctx } = context();
  try {
    assertEquals(
      model.methods.read_aggregate.arguments.safeParse({ aggregateId: ".." })
        .success,
      false,
    );
    assertEquals(
      model.methods.read_snapshots.arguments.safeParse({ aggregateId: "a/b" })
        .success,
      false,
    );
    await assertRejects(
      () => model.methods.read_aggregate.execute({ aggregateId: ".." }, ctx),
      Error,
      "Invalid aggregateId path segment",
    );
    await assertRejects(
      () => model.methods.read_snapshots.execute({ aggregateId: "a/b" }, ctx),
      Error,
      "Invalid aggregateId path segment",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(calls.length, 0);
});

Deno.test("read_snapshots hits the snapshots route", async () => {
  const calls = mockFetch([{ status: 200, body: "[]" }]);
  const { ctx, written } = context();
  try {
    await model.methods.read_snapshots.execute({ aggregateId: "o1" }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(
    calls[0].url,
    "http://localhost:8024/v2/aggregates/o1/snapshots?context=default",
  );
  assertEquals(written[0].name, "o1.snapshots");
});

Deno.test("string payloads are base64 encoded as their raw value", async () => {
  const calls = mockFetch([{ status: 200, body: "{}" }]);
  const { ctx } = context();
  try {
    await model.methods.send_command.execute({
      name: "cmd",
      payload: "hello",
      routingKey: "rk",
    }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  const body = JSON.parse(String(calls[0].body));
  assertEquals(atob(body.payload.data), "hello");
});

Deno.test("responses automatically decode base64 UTF-8 JSON and text payloads", async () => {
  const utf8Json = btoa(
    Array.from(
      new TextEncoder().encode(JSON.stringify({ greeting: "héllo 🚀" })),
      (b) => String.fromCharCode(b),
    ).join(""),
  );
  const plainText = btoa("plain-response");
  mockFetch([
    { status: 200, body: JSON.stringify({ payload: utf8Json }) },
    { status: 200, body: JSON.stringify({ payload: plainText }) },
    {
      status: 200,
      body: JSON.stringify([
        { sequenceNumber: 0, payload: utf8Json },
        { sequenceNumber: 1, payload: plainText },
      ]),
    },
    {
      status: 200,
      body: JSON.stringify([{ sequenceNumber: 5, payload: utf8Json }]),
    },
  ]);
  const { ctx, written } = context();
  try {
    await model.methods.send_command.execute({
      name: "cmd",
      payload: { a: 1 },
      routingKey: "rk",
    }, ctx);
    await model.methods.send_query.execute({
      name: "qry",
      payload: { q: 1 },
    }, ctx);
    await model.methods.read_aggregate.execute({ aggregateId: "o1" }, ctx);
    await model.methods.read_snapshots.execute({ aggregateId: "o1" }, ctx);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(written[0].data.decodedPayload, { greeting: "héllo 🚀" });
  assertEquals(written[1].data.decodedPayload, "plain-response");
  assertEquals(written[2].data.decodedPayloads, [
    { greeting: "héllo 🚀" },
    "plain-response",
  ]);
  assertEquals(written[3].data.decodedPayloads, [{ greeting: "héllo 🚀" }]);
});
