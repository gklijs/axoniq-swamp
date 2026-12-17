import { z } from "npm:zod@4";
import {
  apiCall,
  encodePathSegment,
  MaxRetriesArg,
  type MethodContext,
  PathSegmentArg,
  sanitizeInstanceName,
  TimeoutArg,
} from "./_lib/client.ts";

const GlobalArgsSchema = z.object({
  baseUrl: z.string().url().describe(
    "Axon Server HTTP integration base URL, e.g. http://localhost:8024",
  ),
  token: z.string().min(1).optional().meta({ sensitive: true }).describe(
    "Access token when access control is enabled - store in a vault. Sent as the AxonIQ-Access-Token header.",
  ),
  context: z.string().min(1).default("default").describe(
    "Axon Server context to target",
  ),
  payloadType: z.string().min(1).default("JsonNode").describe(
    "SerializedObject type for message payloads, e.g. com.example.OrderPlaced",
  ),
  timeoutMs: TimeoutArg,
  maxRetries: MaxRetriesArg,
});

type HttpBridgeGlobalArgs = z.infer<typeof GlobalArgsSchema>;

const BASE64_CHUNK_SIZE = 0x8000;

function toBase64(payload: unknown): string {
  const json = typeof payload === "string"
    ? payload
    : JSON.stringify(payload ?? {});
  const bytes = new TextEncoder().encode(json);
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    chunks.push(
      String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK_SIZE)),
    );
  }
  return btoa(chunks.join(""));
}

function fromBase64(encoded: string): unknown {
  try {
    const binary = atob(encoded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const text = new TextDecoder().decode(bytes);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  } catch {
    return undefined;
  }
}

function decodeMessagePayload(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return undefined;
  }
  const obj = data as Record<string, unknown>;
  if (typeof obj.payload === "string") {
    return fromBase64(obj.payload);
  }
  if (
    obj.payload && typeof obj.payload === "object" &&
    !Array.isArray(obj.payload) &&
    typeof (obj.payload as Record<string, unknown>).data === "string"
  ) {
    return fromBase64(String((obj.payload as Record<string, unknown>).data));
  }
  return undefined;
}

function decodeEventListPayloads(data: unknown): unknown[] | undefined {
  if (!Array.isArray(data)) return undefined;
  return data.map((item) => {
    if (
      item && typeof item === "object" && !Array.isArray(item) &&
      typeof (item as Record<string, unknown>).payload === "string"
    ) {
      return fromBase64(String((item as Record<string, unknown>).payload));
    }
    return undefined;
  });
}

function serialized(name: string, payload: unknown, payloadType?: string) {
  return {
    data: toBase64(payload),
    type: payloadType ?? name,
  };
}

const BaseMessageSchema = z.object({
  payload: z.unknown().describe(
    "Message payload; objects are JSON-encoded, strings are sent as-is",
  ),
  name: z.string().min(1).describe(
    "Message name, e.g. com.example.OrderPlaced",
  ),
  metaData: z.record(z.string(), z.string()).default({}).describe(
    "Message metadata (string values only)",
  ),
  messageId: z.string().min(1).optional().describe(
    "Message identifier; auto-generated when omitted",
  ),
  context: z.string().min(1).optional().describe(
    "Axon Server context override; defaults to global context",
  ),
  payloadType: z.string().min(1).optional().describe(
    "SerializedObject type override; defaults to global payloadType",
  ),
});

const SendCommandSchema = BaseMessageSchema.extend({
  routingKey: z.string().min(1).describe("Routing key for commands"),
  priority: z.number().int().default(0).describe("Command priority"),
});

const SendQuerySchema = BaseMessageSchema.extend({
  numberOfResults: z.number().int().positive().default(1).describe(
    "Number of results to collect before returning",
  ),
});

const PublishEventItemSchema = z.object({
  id: z.string().min(1).optional().describe(
    "Event identifier; auto-generated UUID when omitted",
  ),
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
  dateTime: z.string().min(1).optional().describe(
    "ISO-8601 event timestamp; defaults to current UTC time",
  ),
});

const PublishEventSchema = z.object({
  events: z.array(PublishEventItemSchema).min(1).describe("Events to append"),
  context: z.string().min(1).optional().describe(
    "Axon Server context override; defaults to global context",
  ),
});

const ReadAggregateSchema = z.object({
  aggregateId: PathSegmentArg.describe("Aggregate identifier"),
  minSequence: z.number().int().min(0).default(0).describe(
    "Minimum event sequence number to read from",
  ),
  context: z.string().min(1).optional().describe(
    "Axon Server context override; defaults to global context",
  ),
});

const ReadSnapshotsSchema = z.object({
  aggregateId: PathSegmentArg.describe("Aggregate identifier"),
  context: z.string().min(1).optional().describe(
    "Axon Server context override; defaults to global context",
  ),
});

const MessageResultSchema = z.object({
  kind: z.string(),
  name: z.string(),
  status: z.number(),
  data: z.unknown().optional(),
  decodedPayload: z.unknown().optional(),
});

const AggregateEventsSchema = z.object({
  aggregateId: z.string(),
  status: z.number(),
  data: z.unknown(),
  decodedPayloads: z.array(z.unknown()).optional(),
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
  version: "2026.12.17.1",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.17.1",
      description: "Add optional maxRetries global argument (default 2)",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => ({
        maxRetries: 2,
        ...old,
      }),
    },
  ],
  resources: {
    message_result: {
      description:
        "Result of a command/query/event sent through the integration API",
      schema: MessageResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 100,
    },
    aggregate_events: {
      description: "Events read back for one aggregate instance",
      schema: AggregateEventsSchema,
      lifetime: "infinite" as const,
      garbageCollection: 50,
    },
  },
  methods: {
    send_command: {
      description:
        "Dispatch a command with a JSON payload via POST /v2/commands",
      arguments: SendCommandSchema,
      async execute(
        args: z.input<typeof SendCommandSchema>,
        context: MethodContext<HttpBridgeGlobalArgs>,
      ) {
        if (!args.routingKey?.trim()) {
          throw new Error("routingKey is required to dispatch a command");
        }
        const ctx = args.context ?? context.globalArgs.context;
        const payloadType = args.payloadType ?? context.globalArgs.payloadType;
        context.logger.info(
          "Dispatching command {name} in context {context}",
          { name: args.name, context: ctx },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "POST",
          "/v2/commands",
          {
            name: args.name,
            routingKey: args.routingKey,
            priority: args.priority ?? 0,
            messageIdentifier: args.messageId,
            payload: serialized(args.name, args.payload, payloadType),
            metaData: args.metaData ?? {},
          },
          { context: ctx },
          { logger: context.logger, signal: context.signal },
        );
        const decodedPayload = decodeMessagePayload(data);
        const handle = await context.writeResource(
          "message_result",
          sanitizeInstanceName(`command.${args.name}`),
          {
            kind: "command",
            name: args.name,
            status,
            data,
            ...(decodedPayload !== undefined ? { decodedPayload } : {}),
          },
        );
        context.logger.info("Dispatched command {name} with HTTP {status}", {
          name: args.name,
          status,
        });
        return { dataHandles: [handle] };
      },
    },
    send_query: {
      description: "Dispatch a query with a JSON payload via POST /v2/queries",
      arguments: SendQuerySchema,
      async execute(
        args: z.input<typeof SendQuerySchema>,
        context: MethodContext<HttpBridgeGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        const payloadType = args.payloadType ?? context.globalArgs.payloadType;
        context.logger.info(
          "Dispatching query {name} in context {context}",
          { name: args.name, context: ctx },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "POST",
          "/v2/queries",
          {
            name: args.name,
            numberOfResults: args.numberOfResults ?? 1,
            messageIdentifier: args.messageId,
            payload: serialized(args.name, args.payload, payloadType),
            metaData: args.metaData ?? {},
          },
          { context: ctx },
          { logger: context.logger, signal: context.signal },
        );
        const decodedPayload = decodeMessagePayload(data);
        const handle = await context.writeResource(
          "message_result",
          sanitizeInstanceName(`query.${args.name}`),
          {
            kind: "query",
            name: args.name,
            status,
            data,
            ...(decodedPayload !== undefined ? { decodedPayload } : {}),
          },
        );
        context.logger.info("Dispatched query {name} with HTTP {status}", {
          name: args.name,
          status,
        });
        return { dataHandles: [handle] };
      },
    },
    publish_event: {
      description:
        "Append events via POST /v2/events (Integration API array body)",
      arguments: PublishEventSchema,
      async execute(
        args: z.input<typeof PublishEventSchema>,
        context: MethodContext<HttpBridgeGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        context.logger.info(
          "Publishing {count} event(s) for aggregate {aggregateId} in context {context}",
          {
            count: args.events.length,
            aggregateId: args.events[0].aggregateId,
            context: ctx,
          },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "POST",
          "/v2/events",
          args.events.map((e) => ({
            id: e.id ?? crypto.randomUUID(),
            aggregateId: e.aggregateId,
            aggregateType: e.aggregateType,
            sequenceNumber: e.sequenceNumber,
            payloadType: e.payloadType,
            payload: e.payload,
            metaData: e.metaData ?? {},
            dateTime: e.dateTime ?? new Date().toISOString(),
          })),
          { context: ctx },
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "message_result",
          sanitizeInstanceName(`events.${args.events[0].aggregateId}`),
          { kind: "events", name: args.events[0].aggregateType, status, data },
        );
        context.logger.info(
          "Published {count} event(s) with HTTP {status}",
          { count: args.events.length, status },
        );
        return { dataHandles: [handle] };
      },
    },
    read_aggregate: {
      kind: "read" as const,
      description:
        "Read events for one aggregate via GET /v2/aggregates/{id}/events",
      arguments: ReadAggregateSchema,
      async execute(
        args: z.input<typeof ReadAggregateSchema>,
        context: MethodContext<HttpBridgeGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        context.logger.info(
          "Reading events for aggregate {aggregateId} in context {context}",
          { aggregateId: args.aggregateId, context: ctx },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          `/v2/aggregates/${
            encodePathSegment(args.aggregateId, "aggregateId")
          }/events`,
          undefined,
          {
            context: ctx,
            minSequence: args.minSequence ?? 0,
          },
          { logger: context.logger, signal: context.signal },
        );
        const decodedPayloads = decodeEventListPayloads(data);
        const handle = await context.writeResource(
          "aggregate_events",
          sanitizeInstanceName(args.aggregateId),
          {
            aggregateId: args.aggregateId,
            status,
            data,
            ...(decodedPayloads !== undefined ? { decodedPayloads } : {}),
          },
        );
        context.logger.info(
          "Read events for aggregate {aggregateId} with HTTP {status}",
          { aggregateId: args.aggregateId, status },
        );
        return { dataHandles: [handle] };
      },
    },
    read_snapshots: {
      kind: "read" as const,
      description:
        "Read snapshots for one aggregate via GET /v2/aggregates/{id}/snapshots",
      arguments: ReadSnapshotsSchema,
      async execute(
        args: z.input<typeof ReadSnapshotsSchema>,
        context: MethodContext<HttpBridgeGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        context.logger.info(
          "Reading snapshots for aggregate {aggregateId} in context {context}",
          { aggregateId: args.aggregateId, context: ctx },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          `/v2/aggregates/${
            encodePathSegment(args.aggregateId, "aggregateId")
          }/snapshots`,
          undefined,
          { context: ctx },
          { logger: context.logger, signal: context.signal },
        );
        const decodedPayloads = decodeEventListPayloads(data);
        const handle = await context.writeResource(
          "aggregate_events",
          sanitizeInstanceName(`${args.aggregateId}.snapshots`),
          {
            aggregateId: args.aggregateId,
            status,
            data,
            ...(decodedPayloads !== undefined ? { decodedPayloads } : {}),
          },
        );
        context.logger.info(
          "Read snapshots for aggregate {aggregateId} with HTTP {status}",
          { aggregateId: args.aggregateId, status },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
