/**
 * Docker-backed integration tests for `@gklijs/axoniq`.
 *
 * These run against a real Axon Server and a connected Axon Server Connector
 * worker (`integration/worker/`) started from `integration/docker-compose.yml`,
 * exercising the admin REST API (including live processor pause/start/wait and
 * segment split/merge/move) and the HTTP integration API (commands, queries,
 * events, aggregate reads, snapshots) end to end.
 *
 * Run with `integration/run.sh`, or point `AXON_BASE_URL` at an already
 * running Axon Server and run:
 *
 *   deno test --allow-all --allow-env integration/
 */

import {
  assert,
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
        maxRetries: 2,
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

Deno.test("integration: pre-flight server-reachable check passes against live server", async () => {
  const { ctx } = context();
  const result = await admin.checks["server-reachable"].execute(ctx);
  assertEquals(result, { pass: true });
});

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

Deno.test("integration: create_context reaches the server context endpoint", async () => {
  const { ctx } = context();
  // Unlicensed standalone Axon Server caps contexts at default + _admin and
  // responds with 403 AXONIQ-1700, proving the route and payload contract.
  await assertRejects(
    () =>
      admin.methods.create_context.execute({
        context: "extra-context",
        replicationGroup: "default",
      }, ctx),
    Error,
    "AXONIQ-1700",
  );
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
  assertEquals(written[0].data.decodedPayloads, [payload]);
  // Axon Server 2026.1.x accepts metaData on POST /v2/events but does not echo
  // it back on the aggregate read, so only assert the shape.
  assertEquals(typeof events[0].metaData, "object");
});

Deno.test("integration: processor warnings, context lastTokens, and load-balance strategies return valid data", async () => {
  const { ctx, written } = context();
  await admin.methods.processor_warnings.execute({}, ctx);
  await admin.methods.context_last_tokens.execute({}, ctx);
  await admin.methods.load_balance_strategies.execute({}, ctx);

  assertEquals(Array.isArray(written[0].data.data), true);
  const tokens = written[1].data.data as Record<string, number>;
  assertEquals(typeof tokens.default, "number");
  const strategies = written[2].data.data as Array<{ name: string }>;
  assert(strategies.some((s) => s.name === "threadNumber"));
});

Deno.test("integration: snapshots for an aggregate without snapshots is empty", async () => {
  const aggregateId = `order-${crypto.randomUUID()}`;
  const { ctx, written } = context();
  await bridge.methods.read_snapshots.execute({ aggregateId }, ctx);
  assertEquals(written[0].data.data, []);
});

Deno.test("integration: send_command and send_query reach live worker handlers", async () => {
  const { ctx: cmdCtx, written: cmdWritten } = context();
  await bridge.methods.send_command.execute({
    name: "com.example.PingCommand",
    payload: { hello: "world" },
    routingKey: "1",
  }, cmdCtx);
  const cmdData = cmdWritten[0].data.data as { payload: string };
  assertEquals(decodeBase64(cmdData.payload), {
    pong: true,
    command: "com.example.PingCommand",
  });
  assertEquals(cmdWritten[0].data.decodedPayload, {
    pong: true,
    command: "com.example.PingCommand",
  });

  const { ctx: qryCtx, written: qryWritten } = context();
  await bridge.methods.send_query.execute({
    name: "com.example.PingQuery",
    payload: { check: true },
  }, qryCtx);
  const qryData = qryWritten[0].data.data as { payload: string };
  assertEquals(decodeBase64(qryData.payload), {
    status: "ok",
    query: "com.example.PingQuery",
  });
  assertEquals(qryWritten[0].data.decodedPayload, {
    status: "ok",
    query: "com.example.PingQuery",
  });
});

Deno.test("integration: live processor supports list, pause, wait, start, split, merge, and move", async () => {
  const { ctx } = context();
  // Ensure the connected worker has reported its initial caught-up state.
  await admin.methods.wait_processor_state.execute({
    component: "orders",
    processor: "projection",
    state: "caught_up",
    timeoutMs: 15000,
    pollIntervalMs: 250,
  }, ctx);

  // Pause and wait until paused.
  await admin.methods.pause_processor.execute({
    component: "orders",
    processor: "projection",
  }, ctx);
  const { ctx: waitPausedCtx, written: pausedWritten } = context();
  await admin.methods.wait_processor_state.execute({
    component: "orders",
    processor: "projection",
    state: "paused",
    timeoutMs: 10000,
    pollIntervalMs: 200,
  }, waitPausedCtx);
  const pausedSnap = pausedWritten[0].data.data as {
    activeThreads: number;
    canPlay: boolean;
  };
  assertEquals(pausedSnap.activeThreads, 0);
  assertEquals(pausedSnap.canPlay, true);

  // Start and wait until caught up.
  await admin.methods.start_processor.execute({
    component: "orders",
    processor: "projection",
  }, ctx);
  await admin.methods.wait_processor_state.execute({
    component: "orders",
    processor: "projection",
    state: "caught_up",
    timeoutMs: 10000,
    pollIntervalMs: 200,
  }, ctx);

  // Split segment: count increases from 2 to 3.
  await admin.methods.split_segment.execute({
    component: "orders",
    processor: "projection",
  }, ctx);
  let afterSplitCount = 0;
  for (let i = 0; i < 20; i++) {
    const { ctx: listCtx, written } = context();
    await admin.methods.list_processors.execute(
      { component: "orders" },
      listCtx,
    );
    const procs = written[0].data.data as Array<{
      name: string;
      trackers: Array<{ segmentId: number; clientId: string }>;
    }>;
    afterSplitCount = procs[0]?.trackers?.length ?? 0;
    if (afterSplitCount === 3) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assertEquals(afterSplitCount, 3);

  // Merge segment: count returns from 3 to 2.
  await admin.methods.merge_segment.execute({
    component: "orders",
    processor: "projection",
  }, ctx);
  let currentProc: {
    trackers: Array<{ segmentId: number; clientId: string }>;
    freeThreadInstances: string[];
  } | undefined;
  for (let i = 0; i < 20; i++) {
    const { ctx: listCtx, written } = context();
    await admin.methods.list_processors.execute(
      { component: "orders" },
      listCtx,
    );
    const procs = written[0].data.data as Array<{
      trackers: Array<{ segmentId: number; clientId: string }>;
      freeThreadInstances: string[];
    }>;
    currentProc = procs[0];
    if (currentProc?.trackers?.length === 2) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assertEquals(currentProc?.trackers?.length, 2);

  // Move segment 0 to the other connected worker instance.
  const seg0 = currentProc!.trackers.find((t) => t.segmentId === 0)!;
  const target = currentProc!.freeThreadInstances.find((id) =>
    id !== seg0.clientId
  );
  assert(target, "expected a second worker instance to move segment 0 to");
  await admin.methods.move_segment.execute({
    component: "orders",
    processor: "projection",
    segment: 0,
    target,
  }, ctx);

  let newOwner = seg0.clientId;
  for (let i = 0; i < 20; i++) {
    const { ctx: listCtx, written } = context();
    await admin.methods.list_processors.execute(
      { component: "orders" },
      listCtx,
    );
    const procs = written[0].data.data as Array<{
      trackers: Array<{ segmentId: number; clientId: string }>;
    }>;
    newOwner = procs[0]?.trackers.find((t) => t.segmentId === 0)?.clientId ??
      newOwner;
    if (newOwner === target) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assertEquals(newOwner, target);

  // Trigger one-off load balance with threadNumber strategy.
  await admin.methods.load_balance_processor.execute({
    processor: "projection",
    strategy: "threadNumber",
  }, ctx);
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
