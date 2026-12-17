import { expect, test } from "bun:test";
import {
  connectApp,
  createMockHost,
  type DataRecord,
} from "@swamp-club/app-sdk";
import {
  buildDashboardState,
  buildModelDataPredicate,
} from "./axon/state.ts";

function record(
  partial: Partial<DataRecord> & {
    name: string;
    specName: string;
    attributes: Record<string, unknown>;
  },
): DataRecord {
  return {
    id: `${partial.specName}-${partial.name}`,
    version: 1,
    isLatest: true,
    createdAt: "2026-12-17T00:00:00Z",
    namespace: "",
    tags: {},
    modelName: "axon",
    modelId: "axon-id",
    modelType: "@gklijs/axoniq/axon-server",
    dataType: "resource",
    contentType: "application/json",
    size: 0,
    content: null,
    path: "",
    ownerRef: "",
    workflowRunId: "",
    workflowName: "",
    jobName: "",
    stepName: "",
    source: "",
    lifetime: "infinite",
    garbageCollection: 20,
    lifecycle: "active",
    ownerType: "model-method",
    streaming: false,
    ...partial,
  };
}

test("mock host enforces app capabilities and returns model search & data query replies", async () => {
  const host = createMockHost({
    app: { capabilities: ["data:read", "catalog:read", "runs:read"] },
    responses: {
      "model.search": {
        data: {
          query: "",
          results: [{
            id: "1",
            name: "axon",
            type: "@gklijs/axoniq/axon-server",
          }],
        },
      },
      "data.query": {
        data: { predicate: "", results: [], total: 0, limited: false },
      },
    },
  });
  const { client } = await connectApp({}, host.port);
  const models = await client.request("model.search", {});
  expect(models).toEqual({
    data: {
      query: "",
      results: [{ id: "1", name: "axon", type: "@gklijs/axoniq/axon-server" }],
    },
  });
});

test("buildDashboardState computes connected nodes, event lag, warnings, and dead letters", () => {
  const state = buildDashboardState(
    [
      record({
        name: "cluster",
        specName: "cluster",
        attributes: {
          status: 200,
          data: [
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
          ],
        },
      }),
      record({
        name: "last-tokens",
        specName: "context_tokens",
        attributes: { status: 200, data: { default: 500 } },
      }),
      record({
        name: "orders.default",
        specName: "processor_list",
        attributes: {
          component: "orders",
          context: "default",
          status: 200,
          data: [{
            name: "projection",
            tokenStoreIdentifier: "projection",
            mode: "Tracking",
            activeThreads: 2,
            canPause: true,
            canPlay: false,
            canSplit: true,
            canMerge: true,
            trackers: [
              {
                segmentId: 0,
                clientId: "orders-1",
                onePartOf: 2,
                caughtUp: true,
                replaying: false,
                tokenPosition: 500,
                errorState: "",
              },
              {
                segmentId: 1,
                clientId: "orders-2",
                onePartOf: 2,
                caughtUp: false,
                replaying: false,
                tokenPosition: 420,
                errorState: "",
              },
            ],
          }],
        },
      }),
      record({
        name: "processor-warnings",
        specName: "processor_warnings",
        attributes: {
          status: 200,
          data: [{ component: "orders", warning: "lagging" }],
        },
      }),
    ],
    [
      record({
        name: "dead-letters",
        specName: "platform_state",
        modelName: "console",
        modelType: "@gklijs/axoniq/console",
        attributes: {
          query: "dead-letters",
          status: 200,
          data: [{
            id: "dl-1",
            processor: "projection",
            messageType: "OrderPlaced",
            cause: "NullPointerException",
            timestamp: "2026-12-17T00:00:00Z",
          }],
        },
      }),
    ],
  );

  expect(state.nodes.length).toBe(2);
  expect(state.connectedNodes).toBe(1);
  expect(state.maxLag).toBe(80);
  expect(state.processors[0].segments[1].lag).toBe(80);
  expect(state.warnings.length).toBe(1);
  expect(state.deadLetters.length).toBe(1);
  expect(state.deadLetters[0].processor).toBe("projection");
});

test("buildModelDataPredicate escapes CEL string literals and scopes by id, type, and active lifecycle", () => {
  const pred = buildModelDataPredicate(
    'id-"with"\\quotes',
    "@gklijs/axoniq/axon-server",
  );
  expect(pred).toBe(
    'modelId == "id-\\"with\\"\\\\quotes" && modelType == "@gklijs/axoniq/axon-server" && lifecycle != "deleted"',
  );
});
