import { z } from "npm:zod@4";
import { apiCall, TimeoutArg } from "./_lib/client.ts";

const GlobalArgsSchema = z.object({
  baseUrl: z.string().url().describe(
    "Axon Server HTTP integration base URL, e.g. http://localhost:8024",
  ),
  token: z.string().min(1).optional().meta({ sensitive: true }).describe(
    "Access token when access control is enabled - store in a vault. Sent as the AxonIQ-Access-Token header.",
  ),
  context: z.string().default("default").describe(
    "Axon Server context to target",
  ),
  payloadType: z.string().default("JsonNode").describe(
    "SerializedObject type for message payloads, e.g. com.example.OrderPlaced",
  ),
  timeoutMs: TimeoutArg,
});

function toBase64(payload: unknown): string {
  const json = typeof payload === "string"
    ? payload
    : JSON.stringify(payload ?? {});
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function serialized(name: string, payload: unknown, payloadType?: string) {
  return {
    data: toBase64(payload),
    type: payloadType ?? name,
  };
}

const MessageSchema = z.object({
  payload: z.unknown().describe(
    "Message payload; objects are JSON-encoded, strings are sent as-is",
  ),
  name: z.string().min(1).describe(
    "Message name, e.g. com.example.OrderPlaced",
  ),
  metaData: z.record(z.string(), z.string()).default({}).describe(
    "Message metadata (string values only)",
  ),
  routingKey: z.string().optional().describe("Routing key for commands"),
  priority: z.number().int().default(0).describe("Command priority"),
  messageId: z.string().optional().describe(
    "Message identifier; auto-generated when omitted",
  ),
});

/**
 * Axon Server Integration HTTP API behavior.
 *
 * Dispatches commands and queries, appends events, and reads aggregate events
 * and snapshots. Payloads are JSON-encoded and base64-wrapped as required by
 * the integration endpoints.
 */
export const model = {
  type: "@gklijs/axoniq/http-bridge",
  version: "2026.10.18.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    message_result: {
      description:
        "Result of a command/query/event sent through the integration API",
      schema: z.object({
        kind: z.string(),
        name: z.string(),
        status: z.number(),
        data: z.unknown().optional(),
      }).passthrough(),
      lifetime: "infinite" as const,
      garbageCollection: 100,
    },
    aggregate_events: {
      description: "Events read back for one aggregate instance",
      schema: z.object({
        aggregateId: z.string(),
        status: z.number(),
        data: z.unknown(),
      }).passthrough(),
      lifetime: "infinite" as const,
      garbageCollection: 50,
    },
  },
  methods: {
    send_command: {
      description:
        "Dispatch a command with a JSON payload via POST /v2/commands",
      arguments: MessageSchema,
      // deno-lint-ignore no-explicit-any
      async execute(args: any, context: any) {
        if (!args.routingKey) {
          throw new Error("routingKey is required to dispatch a command");
        }
        const { status, data } = await apiCall(
          context.globalArgs,
          "POST",
          "/v2/commands",
          {
            name: args.name,
            routingKey: args.routingKey,
            priority: args.priority ?? 0,
            messageIdentifier: args.messageId,
            payload: serialized(
              args.name,
              args.payload,
              context.globalArgs.payloadType,
            ),
            metaData: args.metaData ?? {},
          },
          { context: context.globalArgs.context },
          context.logger,
        );
        const handle = await context.writeResource(
          "message_result",
          `command.${args.name}`,
          { kind: "command", name: args.name, status, data },
        );
        return { dataHandles: [handle] };
      },
    },
    send_query: {
      description: "Dispatch a query with a JSON payload via POST /v2/queries",
      arguments: MessageSchema.extend({
        numberOfResults: z.number().int().positive().default(1),
      }),
      // deno-lint-ignore no-explicit-any
      async execute(args: any, context: any) {
        const { status, data } = await apiCall(
          context.globalArgs,
          "POST",
          "/v2/queries",
          {
            name: args.name,
            numberOfResults: args.numberOfResults ?? 1,
            messageIdentifier: args.messageId,
            payload: serialized(
              args.name,
              args.payload,
              context.globalArgs.payloadType,
            ),
            metaData: args.metaData ?? {},
          },
          { context: context.globalArgs.context },
          context.logger,
        );
        const handle = await context.writeResource(
          "message_result",
          `query.${args.name}`,
          { kind: "query", name: args.name, status, data },
        );
        return { dataHandles: [handle] };
      },
    },
    publish_event: {
      description:
        "Append events via POST /v2/events (Integration API array body)",
      arguments: z.object({
        events: z.array(z.object({
          aggregateId: z.string().min(1),
          aggregateType: z.string().min(1),
          sequenceNumber: z.number().int().min(0),
          payloadType: z.string().min(1).describe(
            "Event type, e.g. com.example.OrderPlaced",
          ),
          payload: z.unknown().describe(
            "Event payload; objects are JSON-encoded",
          ),
          metaData: z.record(z.string(), z.string()).default({}),
        })).min(1).describe("Events to append"),
      }),
      // deno-lint-ignore no-explicit-any
      async execute(args: any, context: any) {
        const { status, data } = await apiCall(
          context.globalArgs,
          "POST",
          "/v2/events",
          args.events.map((e: {
            aggregateId: string;
            aggregateType: string;
            sequenceNumber: number;
            payloadType: string;
            payload: unknown;
            metaData?: Record<string, string>;
          }) => ({
            id: crypto.randomUUID(),
            aggregateId: e.aggregateId,
            aggregateType: e.aggregateType,
            sequenceNumber: e.sequenceNumber,
            payloadType: e.payloadType,
            payload: e.payload,
            metaData: e.metaData ?? {},
            dateTime: new Date().toISOString(),
          })),
          { context: context.globalArgs.context },
          context.logger,
        );
        const handle = await context.writeResource(
          "message_result",
          `events.${args.events[0].aggregateId}`,
          { kind: "events", name: args.events[0].aggregateType, status, data },
        );
        return { dataHandles: [handle] };
      },
    },
    read_aggregate: {
      description:
        "Read events for one aggregate via GET /v2/aggregates/{id}/events",
      arguments: z.object({
        aggregateId: z.string().describe("Aggregate identifier"),
        minSequence: z.number().int().min(0).default(0),
      }),
      // deno-lint-ignore no-explicit-any
      async execute(args: any, context: any) {
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          `/v2/aggregates/${encodeURIComponent(args.aggregateId)}/events`,
          undefined,
          {
            context: context.globalArgs.context,
            minSequence: args.minSequence ?? 0,
          },
          context.logger,
        );
        const handle = await context.writeResource(
          "aggregate_events",
          args.aggregateId,
          { aggregateId: args.aggregateId, status, data },
        );
        return { dataHandles: [handle] };
      },
    },
    read_snapshots: {
      description:
        "Read snapshots for one aggregate via GET /v2/aggregates/{id}/snapshots",
      arguments: z.object({
        aggregateId: z.string().describe("Aggregate identifier"),
      }),
      // deno-lint-ignore no-explicit-any
      async execute(args: any, context: any) {
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          `/v2/aggregates/${encodeURIComponent(args.aggregateId)}/snapshots`,
          undefined,
          { context: context.globalArgs.context },
          context.logger,
        );
        const handle = await context.writeResource(
          "aggregate_events",
          `${args.aggregateId}.snapshots`,
          { aggregateId: args.aggregateId, status, data },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
