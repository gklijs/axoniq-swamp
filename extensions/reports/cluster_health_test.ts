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
});

Deno.test("processor actions are listed newest first and capped at 20", async () => {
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
