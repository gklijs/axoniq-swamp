/**
 * Docker-backed integration tests for `@gklijs/axoniq`.
 *
 * These run against a real Axon Server started from
 * `integration/docker-compose.yml` and exercise the HTTP integration API and
 * the admin REST API end to end. They are excluded from normal unit runs
 * because they require Docker.
 *
 * Run with `integration/run.sh`, or point `AXON_BASE_URL` at an already
 * running Axon Server and run:
 *
 *   deno test --allow-all --allow-env integration/
 */

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model as admin } from "../extensions/models/axon_server.ts";
import { model as bridge } from "../extensions/models/http_bridge.ts";

const baseUrl = Deno.env.get("AXON_BASE_URL") ?? "http://localhost:18024";
const token = Deno.env.get("AXON_TOKEN");

interface Written {
  spec: string;
  name: string;
  data: Record<string, unknown>;
}

function context() {
  const written: Written[] = [];
  return {
    written,
    ctx: {
      globalArgs: {
        baseUrl,
        token,
        context: "default",
        payloadType: "JsonNode",
        timeoutMs: 15000,
      },
      logger: { info() {} },
      writeResource(spec: string, name: string, data: Record<string, unknown>) {
        written.push({ spec, name, data });
        return Promise.resolve({ name });
      },
    },
  };
}

function decodeBase64(value: string): unknown {
  return JSON.parse(atob(value));
}

Deno.test("integration: node status reports an initialized standalone node", async () => {
  const { ctx, written } = context();
  await admin.methods.node_status.execute({}, ctx);
  const data = written[0].data.data as Record<string, unknown>;
  assertEquals(written[0].name, "me");
  assertEquals(data.initialized, true);
  assertStringIncludes(
    String((data.contextNames as string[]).join(",")),
    "default",
  );
});

Deno.test("integration: contexts include _admin and default", async () => {
  const { ctx, written } = context();
  await admin.methods.list_contexts.execute({}, ctx);
  const contexts = written[0].data.data as Array<{ context: string }>;
  const names = contexts.map((c) => c.context);
  assertStringIncludes(names.join(","), "_admin");
  assertStringIncludes(names.join(","), "default");
});

Deno.test("integration: cluster status returns the connected node", async () => {
  const { ctx, written } = context();
  await admin.methods.cluster_status.execute({}, ctx);
  const nodes = written[0].data.data as Array<{ connected: boolean }>;
  assertEquals(Array.isArray(nodes), true);
  assertEquals(nodes.length >= 1, true);
  assertEquals(nodes.every((n) => n.connected === true), true);
});

Deno.test("integration: an event appended through the bridge reads back for its aggregate", async () => {
  const aggregateId = `order-${crypto.randomUUID()}`;
  const payload = { orderId: aggregateId, amount: 42 };
  const { ctx: writeCtx } = context();
  await bridge.methods.publish_event.execute({
    events: [{
      aggregateId,
      aggregateType: "Order",
      sequenceNumber: 0,
      payloadType: "com.example.OrderPlaced",
      payload,
      metaData: { source: "integration-test" },
    }],
  }, writeCtx);

  const { ctx: readCtx, written } = context();
  await bridge.methods.read_aggregate.execute({ aggregateId }, readCtx);
  const events = written[0].data.data as Array<Record<string, unknown>>;
  assertEquals(events.length, 1);
  assertEquals(events[0].aggregateId, aggregateId);
  assertEquals(events[0].aggregateType, "Order");
  assertEquals(events[0].sequenceNumber, 0);
  assertEquals(events[0].payloadType, "com.example.OrderPlaced");
  assertEquals(decodeBase64(String(events[0].payload)), payload);
  // Axon Server 2026.1.x accepts metaData on POST /v2/events but does not echo
  // it back on the aggregate read, so only assert the shape.
  assertEquals(typeof events[0].metaData, "object");
});

Deno.test("integration: snapshots for an aggregate without snapshots is empty", async () => {
  const aggregateId = `order-${crypto.randomUUID()}`;
  const { ctx, written } = context();
  await bridge.methods.read_snapshots.execute({ aggregateId }, ctx);
  assertEquals(written[0].data.data, []);
});

Deno.test("integration: listing processors for an unknown component is empty, not an error", async () => {
  const { ctx, written } = context();
  await admin.methods.list_processors.execute({
    component: "no-such-component",
  }, ctx);
  assertEquals(written[0].data.data, []);
});

Deno.test("integration: pausing an unknown processor reaches the handler and returns 404", async () => {
  const { ctx } = context();
  await assertRejects(
    () =>
      admin.methods.pause_processor.execute(
        { component: "no-such-component", processor: "no-such-processor" },
        ctx,
      ),
    Error,
    "Axoniq API 404",
  );
});

Deno.test("integration: splitting an unknown processor returns 404, not a missing-parameter error", async () => {
  const { ctx } = context();
  await assertRejects(
    () =>
      admin.methods.split_segment.execute(
        { component: "no-such-component", processor: "no-such-processor" },
        ctx,
      ),
    Error,
    "Axoniq API 404",
  );
});

Deno.test("integration: a command without a handler is routed and rejected by Axon Server", async () => {
  const { ctx } = context();
  await assertRejects(
    () =>
      bridge.methods.send_command.execute({
        name: "com.example.NoSuchCommand",
        payload: { id: "1" },
        routingKey: "1",
      }, ctx),
    Error,
    "NO_HANDLER_FOR_COMMAND",
  );
});

Deno.test("integration: a query without a handler is routed and rejected by Axon Server", async () => {
  const { ctx } = context();
  await assertRejects(
    () =>
      bridge.methods.send_query.execute({
        name: "com.example.NoSuchQuery",
        payload: { id: "1" },
      }, ctx),
    Error,
    "NO_HANDLER_FOR_QUERY",
  );
});
