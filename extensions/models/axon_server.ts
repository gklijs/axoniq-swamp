import { z } from "npm:zod@4";
import { apiCall, TimeoutArg } from "./_lib/client.ts";

const GlobalArgsSchema = z.object({
  baseUrl: z.string().url().describe(
    "Axon Server base URL, e.g. http://localhost:8024",
  ),
  token: z.string().min(1).optional().meta({ sensitive: true }).describe(
    "Access token when access control is enabled - store in a vault. Sent as the AxonIQ-Access-Token header.",
  ),
  context: z.string().default("default").describe(
    "Default context for processor operations",
  ),
  timeoutMs: TimeoutArg,
});

const ClusterInfoSchema = z.object({
  status: z.number(),
  data: z.unknown(),
}).passthrough();

const ProcessorActionSchema = z.object({
  component: z.string().describe("Component name owning the processor"),
  processor: z.string().describe("Processor name"),
  context: z.string().optional().describe(
    "Context; defaults to global context",
  ),
  // The API calls this a token store identifier; it names a token store and is
  // not itself a secret.
  // swamp-quality-ignore credentials-sensitive-field
  tokenStoreIdentifier: z.string().optional().describe(
    "Token store identifier; defaults to the processor name",
  ),
});

/**
 * Axon Server administration behavior.
 *
 * Reads node, context and cluster state, lists processors for a component, and
 * pauses, starts, splits, merges or moves processor segments through the Axon
 * Server admin REST API.
 */
export const model = {
  type: "@gklijs/axoniq/axon-server",
  version: "2026.10.18.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    cluster: {
      description: "Axon Server cluster overview snapshot",
      schema: ClusterInfoSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    processor_state: {
      description: "Processor pause/start/segment action result",
      schema: z.object({
        action: z.string(),
        component: z.string(),
        processor: z.string(),
        status: z.number(),
        data: z.unknown().optional(),
      }).passthrough(),
      lifetime: "infinite" as const,
      garbageCollection: 50,
    },
    processor_list: {
      description: "Processors registered for one component",
      schema: z.object({
        component: z.string(),
        context: z.string(),
        status: z.number(),
        data: z.unknown(),
      }).passthrough(),
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    cluster_status: {
      description: "Fetch Axon Server node list via GET /v1/cluster",
      arguments: z.object({}),
      // deno-lint-ignore no-explicit-any
      async execute(_args: Record<string, never>, context: any) {
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          "/v1/cluster",
          undefined,
          undefined,
          context.logger,
        );
        const handle = await context.writeResource("cluster", "cluster", {
          status,
          data,
        });
        return { dataHandles: [handle] };
      },
    },
    node_status: {
      description: "Fetch this node's status via GET /v1/public/me",
      arguments: z.object({}),
      // deno-lint-ignore no-explicit-any
      async execute(_args: Record<string, never>, context: any) {
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          "/v1/public/me",
          undefined,
          undefined,
          context.logger,
        );
        const handle = await context.writeResource("cluster", "me", {
          status,
          data,
        });
        return { dataHandles: [handle] };
      },
    },
    list_contexts: {
      description: "List contexts via GET /v1/public/context",
      arguments: z.object({}),
      // deno-lint-ignore no-explicit-any
      async execute(_args: Record<string, never>, context: any) {
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          "/v1/public/context",
          undefined,
          undefined,
          context.logger,
        );
        const handle = await context.writeResource("cluster", "contexts", {
          status,
          data,
        });
        return { dataHandles: [handle] };
      },
    },
    list_processors: {
      description:
        "List processors registered for one component via GET /v1/components/{component}/processors",
      arguments: z.object({
        component: z.string().describe("Component name"),
        context: z.string().optional().describe(
          "Context; defaults to global context",
        ),
      }),
      // deno-lint-ignore no-explicit-any
      async execute(args: any, context: any) {
        const ctx = args.context ?? context.globalArgs.context;
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          `/v1/components/${encodeURIComponent(args.component)}/processors`,
          undefined,
          { context: ctx },
          context.logger,
        );
        const handle = await context.writeResource(
          "processor_list",
          `${args.component}.${ctx}`,
          { component: args.component, context: ctx, status, data },
        );
        return { dataHandles: [handle] };
      },
    },
    pause_processor: {
      description: "Pause a streaming event processor on all matched instances",
      arguments: ProcessorActionSchema,
      // deno-lint-ignore no-explicit-any
      async execute(args: any, context: any) {
        const ctx = args.context ?? context.globalArgs.context;
        const { status, data } = await apiCall(
          context.globalArgs,
          "PATCH",
          `/v1/components/${encodeURIComponent(args.component)}/processors/${
            encodeURIComponent(args.processor)
          }/pause`,
          undefined,
          {
            context: ctx,
            tokenStoreIdentifier: args.tokenStoreIdentifier ?? args.processor,
          },
          context.logger,
        );
        const handle = await context.writeResource(
          "processor_state",
          `${args.component}.${args.processor}.paused`,
          {
            action: "pause",
            component: args.component,
            processor: args.processor,
            status,
            data,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    start_processor: {
      description: "Start a paused streaming event processor",
      arguments: ProcessorActionSchema,
      // deno-lint-ignore no-explicit-any
      async execute(args: any, context: any) {
        const ctx = args.context ?? context.globalArgs.context;
        const { status, data } = await apiCall(
          context.globalArgs,
          "PATCH",
          `/v1/components/${encodeURIComponent(args.component)}/processors/${
            encodeURIComponent(args.processor)
          }/start`,
          undefined,
          {
            context: ctx,
            tokenStoreIdentifier: args.tokenStoreIdentifier ?? args.processor,
          },
          context.logger,
        );
        const handle = await context.writeResource(
          "processor_state",
          `${args.component}.${args.processor}.started`,
          {
            action: "start",
            component: args.component,
            processor: args.processor,
            status,
            data,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    split_segment: {
      description:
        "Split the segments of a processor (server picks the split point)",
      arguments: ProcessorActionSchema,
      // deno-lint-ignore no-explicit-any
      async execute(args: any, context: any) {
        const ctx = args.context ?? context.globalArgs.context;
        const { status, data } = await apiCall(
          context.globalArgs,
          "PATCH",
          `/v1/components/${encodeURIComponent(args.component)}/processors/${
            encodeURIComponent(args.processor)
          }/segments/split`,
          undefined,
          {
            context: ctx,
            tokenStoreIdentifier: args.tokenStoreIdentifier ?? args.processor,
          },
          context.logger,
        );
        const handle = await context.writeResource(
          "processor_state",
          `${args.component}.${args.processor}.split`,
          {
            action: "split",
            component: args.component,
            processor: args.processor,
            status,
            data,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    merge_segment: {
      description:
        "Merge the segments of a processor (server picks the merge pair)",
      arguments: ProcessorActionSchema,
      // deno-lint-ignore no-explicit-any
      async execute(args: any, context: any) {
        const ctx = args.context ?? context.globalArgs.context;
        const { status, data } = await apiCall(
          context.globalArgs,
          "PATCH",
          `/v1/components/${encodeURIComponent(args.component)}/processors/${
            encodeURIComponent(args.processor)
          }/segments/merge`,
          undefined,
          {
            context: ctx,
            tokenStoreIdentifier: args.tokenStoreIdentifier ?? args.processor,
          },
          context.logger,
        );
        const handle = await context.writeResource(
          "processor_state",
          `${args.component}.${args.processor}.merge`,
          {
            action: "merge",
            component: args.component,
            processor: args.processor,
            status,
            data,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    move_segment: {
      description: "Move one segment to another processing instance",
      arguments: ProcessorActionSchema.extend({
        segment: z.number().int().min(0).describe("Segment id to move"),
        target: z.string().min(1).describe("Target instance identifier"),
      }),
      // deno-lint-ignore no-explicit-any
      async execute(args: any, context: any) {
        const ctx = args.context ?? context.globalArgs.context;
        const { status, data } = await apiCall(
          context.globalArgs,
          "PATCH",
          `/v1/components/${encodeURIComponent(args.component)}/processors/${
            encodeURIComponent(args.processor)
          }/segments/${args.segment}/move`,
          undefined,
          {
            target: args.target,
            context: ctx,
            tokenStoreIdentifier: args.tokenStoreIdentifier ?? args.processor,
          },
          context.logger,
        );
        const handle = await context.writeResource(
          "processor_state",
          `${args.component}.${args.processor}.move-${args.segment}`,
          {
            action: "move",
            component: args.component,
            processor: args.processor,
            status,
            data,
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
