import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { report } from "./cluster_health.ts";

interface Artifact {
  name: string;
  version: number;
  createdAt: Date;
  tags: Record<string, string>;
  body: unknown;
}

function context(artifacts: Artifact[]) {
  return {
    scope: "model" as const,
    modelType: "@gklijs/axoniq/axon-server",
    modelId: "model-id",
    definition: { name: "axon" },
    logger: { info() {} },
    dataRepository: {
      findAllForModel: () =>
        Promise.resolve(artifacts.map(({ body: _b, ...rest }) => rest)),
      getContent: (
        _type: string,
        _id: string,
        name: string,
        version?: number,
      ) => {
        const match = artifacts.find((a) =>
          a.name === name && a.version === version
        );
        return Promise.resolve(
          match ? new TextEncoder().encode(JSON.stringify(match.body)) : null,
        );
      },
    },
  };
}

const cluster = (
  version: number,
  at: string,
  status: number,
  data: unknown,
): Artifact => ({
  name: "cluster",
  version,
  createdAt: new Date(at),
  tags: { specName: "cluster" },
  body: { status, data },
});

const namedClusterSpec = (
  name: string,
  version: number,
  at: string,
  status: number,
  data: unknown,
): Artifact => ({
  name,
  version,
  createdAt: new Date(at),
  tags: { specName: "cluster" },
  body: { status, data },
});

const action = (
  version: number,
  at: string,
  body: Record<string, unknown>,
): Artifact => ({
  name: `orders.projection.${version}`,
  version,
  createdAt: new Date(at),
  tags: { specName: "processor_state" },
  body,
});

Deno.test("the newest cluster snapshot wins over an older version", async () => {
  const result = await report.execute(context([
    cluster(1, "2026-10-18T10:00:00Z", 500, { nodes: [] }),
    cluster(2, "2026-10-18T12:00:00Z", 200, { nodes: [{ name: "node-1" }] }),
  ]));
  assertEquals(result.json.clusterStatus, 200);
  assertStringIncludes(result.markdown, "Cluster endpoint status: 200");
  assertStringIncludes(result.markdown, "node-1");
  assert(!result.markdown.includes("did not return HTTP 200"));
});

Deno.test("newer node_status and list_contexts snapshots do not overwrite the cluster snapshot", async () => {
  const result = await report.execute(context([
    cluster(1, "2026-10-18T10:00:00Z", 200, [
      {
        name: "axon-1",
        hostName: "axon-1.example.net",
        connected: true,
        version: "2026.1.6",
      },
      {
        name: "axon-2",
        hostName: "axon-2.example.net",
        connected: false,
        version: "2026.1.6",
      },
    ]),
    namedClusterSpec("me", 1, "2026-10-18T12:00:00Z", 200, {
      name: "axon-1",
      initialized: true,
    }),
    namedClusterSpec("contexts", 1, "2026-10-18T12:05:00Z", 200, [
      { context: "_admin" },
      { context: "default" },
    ]),
  ]));
  assertEquals(result.json.clusterStatus, 200);
  assertEquals(result.json.nodes, { total: 2, connected: 1, disconnected: 1 });
  assertEquals(result.json.contexts, ["_admin", "default"]);
  assertStringIncludes(result.markdown, "Nodes: 1/2 connected");
  assertStringIncludes(
    result.markdown,
    "1 of 2 node(s) disconnected (axon-2)",
  );
  assertStringIncludes(
    result.markdown,
    "| axon-1 | axon-1.example.net | yes |",
  );
  assertStringIncludes(
    result.markdown,
    "Local node: name=axon-1, initialized=true",
  );
  assertStringIncludes(result.markdown, "Contexts (2): _admin, default");
});

Deno.test("a non-200 snapshot adds a warning", async () => {
  const result = await report.execute(context([
    cluster(1, "2026-10-18T12:00:00Z", 503, { error: "unavailable" }),
  ]));
  assertStringIncludes(result.markdown, "did not return HTTP 200");
});

Deno.test("an empty model explains how to populate the report", async () => {
  const result = await report.execute(context([]));
  assertStringIncludes(result.markdown, "No cluster snapshot recorded yet");
  assertStringIncludes(result.markdown, "cluster_status");
  assertEquals(result.json.hasClusterSnapshot, false);
  assertEquals(result.json.processorActions, 0);
  assertEquals(result.json.recentActions, []);
});

Deno.test("processor actions are listed newest first, capped at 20, and included in JSON", async () => {
  const actions = Array.from(
    { length: 25 },
    (_, i) =>
      action(i + 1, `2026-10-18T10:${String(i).padStart(2, "0")}:00Z`, {
        action: `act-${i + 1}`,
        component: "orders",
        processor: "projection",
        status: 200,
      }),
  );
  const result = await report.execute(context(actions));
  assertEquals(result.json.processorActions, 25);
  const recent = result.json.recentActions as Array<{ action: string }>;
  assertEquals(recent.length, 20);
  assertEquals(recent[0].action, "act-25");
  assertStringIncludes(result.markdown, "Recent processor actions: 25");
  assertStringIncludes(result.markdown, "act-25 orders.projection -> 200");
  assert(!result.markdown.includes("act-5 orders.projection"));
});

Deno.test("unreadable content falls back instead of throwing", async () => {
  const result = await report.execute(context([
    cluster(1, "2026-10-18T12:00:00Z", 200, { nodes: [] }),
  ].map((a) => ({ ...a, body: "not an object" }))));
  assertStringIncludes(result.markdown, "Cluster endpoint status: unknown");
  assertEquals(result.json.clusterStatus, null);
});

Deno.test("computes processor event lag from context_tokens and reports processor warnings", async () => {
  const result = await report.execute(context([
    cluster(1, "2026-12-17T10:00:00Z", 200, [
      {
        name: "axon-1",
        hostName: "axon-1",
        connected: true,
        version: "2026.1.6",
      },
    ]),
    {
      name: "last-tokens",
      version: 1,
      createdAt: new Date("2026-12-17T10:01:00Z"),
      tags: { specName: "context_tokens" },
      body: { status: 200, data: { default: 1000 } },
    },
    {
      name: "orders.default",
      version: 1,
      createdAt: new Date("2026-12-17T10:00:30Z"),
      tags: { specName: "processor_list" },
      body: {
        component: "orders",
        context: "default",
        status: 200,
        data: [{
          name: "projection",
          activeThreads: 1,
          trackers: [{ segmentId: 0, tokenPosition: 100, caughtUp: false }],
        }],
      },
    },
    {
      name: "orders.default",
      version: 2,
      createdAt: new Date("2026-12-17T10:02:00Z"),
      tags: { specName: "processor_list" },
      body: {
        component: "orders",
        context: "default",
        status: 200,
        data: [{
          name: "projection",
          activeThreads: 2,
          trackers: [
            {
              segmentId: 0,
              tokenPosition: 995,
              caughtUp: true,
              replaying: false,
            },
            {
              segmentId: 1,
              tokenPosition: 850,
              caughtUp: false,
              replaying: true,
              errorState: "boom",
            },
          ],
        }],
      },
    },
    {
      name: "processor-warnings",
      version: 1,
      createdAt: new Date("2026-12-17T10:02:00Z"),
      tags: { specName: "processor_warnings" },
      body: {
        status: 200,
        data: [{ component: "orders", warning: "high-lag" }],
      },
    },
  ]));

  const processors = result.json.processorLag as Array<{
    component: string;
    processor: string;
    maxLag: number;
    errorSegments: number;
    replayingSegments: number;
    stalledSegments: number;
  }>;
  assertEquals(processors.length, 1);
  assertEquals(processors[0].maxLag, 150);
  assertEquals(processors[0].errorSegments, 1);
  assertEquals(processors[0].replayingSegments, 1);
  assertEquals(processors[0].stalledSegments, 1);
  assertEquals((result.json.processorWarnings as unknown[]).length, 1);
  assertStringIncludes(result.markdown, "## Processor lag");
  assertStringIncludes(
    result.markdown,
    "| orders | projection | default | 2 | 2 | 150 | 1 error, 1 behind, 1 replaying |",
  );
  assertStringIncludes(result.markdown, "1 cluster processor warning group(s)");
});
