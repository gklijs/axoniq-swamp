import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.13";
import { report } from "./operation_diff.ts";

interface SnapshotEntry {
  name: string;
  version: number;
  body: unknown;
}

function makeContext(
  stepExecutions: Array<{
    jobName: string;
    stepName: string;
    modelName: string;
    modelType: string;
    methodName: string;
    status: "succeeded" | "failed" | "skipped";
    dataHandles: Array<{ name: string; version?: number }>;
    methodArgs: Record<string, unknown>;
    modelId: string;
  }>,
  snapshots: SnapshotEntry[],
) {
  return {
    scope: "workflow" as const,
    workflowId: "wf-1",
    workflowRunId: "run-1",
    workflowName: "@gklijs/rebalance-processor",
    workflowStatus: "succeeded" as const,
    logger: { info() {} },
    dataRepository: {
      getContent(
        _modelType: string,
        _modelId: string,
        name: string,
        version?: number,
      ) {
        const hit = snapshots.find((s) =>
          s.name === name && s.version === version
        );
        return Promise.resolve(
          hit ? new TextEncoder().encode(JSON.stringify(hit.body)) : null,
        );
      },
    },
    stepExecutions,
  };
}

Deno.test("computes added, removed, moved, and resized segments between first and last list_processors steps", async () => {
  const ctx = makeContext(
    [
      {
        jobName: "rebalance",
        stepName: "snapshot-before",
        modelName: "axon",
        modelType: "@gklijs/axoniq/axon-server",
        methodName: "list_processors",
        status: "succeeded",
        dataHandles: [{ name: "orders.default", version: 1 }],
        methodArgs: {},
        modelId: "m1",
      },
      {
        jobName: "rebalance",
        stepName: "split",
        modelName: "axon",
        modelType: "@gklijs/axoniq/axon-server",
        methodName: "split_segment",
        status: "succeeded",
        dataHandles: [],
        methodArgs: {},
        modelId: "m1",
      },
      {
        jobName: "rebalance",
        stepName: "snapshot-mid",
        modelName: "axon",
        modelType: "@gklijs/axoniq/axon-server",
        methodName: "list_processors",
        status: "succeeded",
        dataHandles: [{ name: "orders.default", version: 2 }],
        methodArgs: {},
        modelId: "m1",
      },
      {
        jobName: "rebalance",
        stepName: "snapshot-after",
        modelName: "axon",
        modelType: "@gklijs/axoniq/axon-server",
        methodName: "list_processors",
        status: "succeeded",
        dataHandles: [{ name: "orders.default", version: 3 }],
        methodArgs: {},
        modelId: "m1",
      },
    ],
    [
      {
        name: "orders.default",
        version: 1,
        body: {
          data: [{
            name: "projection",
            activeThreads: 2,
            trackers: [
              { segmentId: 0, clientId: "worker-1", onePartOf: 2 },
              { segmentId: 1, clientId: "worker-1", onePartOf: 2 },
              { segmentId: 2, clientId: "worker-2", onePartOf: 4 },
            ],
          }],
        },
      },
      {
        name: "orders.default",
        version: 2,
        body: { data: [] },
      },
      {
        name: "orders.default",
        version: 3,
        body: {
          data: [{
            name: "projection",
            activeThreads: 3,
            trackers: [
              { segmentId: 0, clientId: "worker-1", onePartOf: 4 }, // resized
              { segmentId: 1, clientId: "worker-2", onePartOf: 2 }, // moved
              { segmentId: 3, clientId: "worker-2", onePartOf: 4 }, // added (seg 2 removed)
            ],
          }],
        },
      },
    ],
  );

  const res = await report.execute(ctx);
  assertEquals(res.json.compared, true);
  assertEquals(res.json.actions, [
    { step: "split", method: "split_segment", status: "succeeded" },
  ]);
  const diffs = res.json.diffs as Array<{
    processor: string;
    segmentsBefore: number;
    segmentsAfter: number;
    changes: Array<{ segmentId: number; change: string }>;
  }>;
  assertEquals(diffs.length, 1);
  assertEquals(diffs[0].changes.map((c) => `${c.segmentId}:${c.change}`), [
    "0:resized",
    "1:moved",
    "2:removed",
    "3:added",
  ]);
  assertStringIncludes(res.markdown, "seg 0: 1/2 -> 1/4");
  assertStringIncludes(res.markdown, "seg 1: worker-1 -> worker-2");
  assertStringIncludes(res.markdown, "-seg 2 (worker-2)");
  assertStringIncludes(res.markdown, "+seg 3 (worker-2)");
});

Deno.test("explains when fewer than two list_processors snapshots are present", async () => {
  const ctx = makeContext(
    [{
      jobName: "check",
      stepName: "only-one",
      modelName: "axon",
      modelType: "@gklijs/axoniq/axon-server",
      methodName: "list_processors",
      status: "succeeded",
      dataHandles: [{ name: "orders.default", version: 1 }],
      methodArgs: {},
      modelId: "m1",
    }],
    [],
  );
  const res = await report.execute(ctx);
  assertEquals(res.json.compared, false);
  assertStringIncludes(res.markdown, "Need at least two succeeded");
});
