import { z } from "npm:zod@4";
import {
  apiCall,
  AxoniqApiError,
  type CheckContext,
  encodePathSegment,
  MaxRetriesArg,
  type MethodContext,
  PathSegmentArg,
  sanitizeInstanceName,
  sleep,
  TimeoutArg,
} from "./_lib/client.ts";

const GlobalArgsSchema = z.object({
  baseUrl: z.string().url().describe(
    "Axon Server base URL, e.g. http://localhost:8024",
  ),
  token: z.string().min(1).optional().meta({ sensitive: true }).describe(
    "Access token when access control is enabled - store in a vault. Sent as the AxonIQ-Access-Token header.",
  ),
  context: z.string().min(1).default("default").describe(
    "Default context for processor operations",
  ),
  timeoutMs: TimeoutArg,
  maxRetries: MaxRetriesArg,
});

type AxonServerGlobalArgs = z.infer<typeof GlobalArgsSchema>;

const ClusterInfoSchema = z.object({
  status: z.number(),
  data: z.unknown(),
});

const ContextStateSchema = z.object({
  action: z.string(),
  context: z.string(),
  status: z.number(),
  data: z.unknown().optional(),
});

const ProcessorStateSchema = z.object({
  action: z.string(),
  component: z.string(),
  processor: z.string(),
  status: z.number(),
  data: z.unknown().optional(),
});

const ProcessorListSchema = z.object({
  component: z.string(),
  context: z.string(),
  status: z.number(),
  data: z.unknown(),
});

const ProcessorWarningsSchema = z.object({
  status: z.number(),
  data: z.unknown(),
});

const ContextTokensSchema = z.object({
  status: z.number(),
  data: z.unknown(),
});

const LoadBalanceStrategiesSchema = z.object({
  status: z.number(),
  data: z.unknown(),
});

const CreateContextArgsSchema = z.object({
  context: z.string().min(1).describe("Name of the context to create"),
  replicationGroup: z.string().min(1).optional().describe(
    "Replication group name (defaults to the context name on the server)",
  ),
  dcbContext: z.boolean().optional().describe(
    "Whether to create a Dynamic Consistency Boundary (DCB) context",
  ),
  metaData: z.record(z.string(), z.string()).optional().describe(
    "Optional context metadata properties",
  ),
  roles: z.array(z.object({
    node: z.string().min(1).describe("Cluster node name"),
    role: z.string().min(1).describe(
      "Node role, e.g. PRIMARY or ACTIVE_BACKUP",
    ),
  })).optional().describe("Optional initial node roles for the context"),
});

const DeleteContextArgsSchema = z.object({
  context: PathSegmentArg.describe("Name of the context to delete"),
  preserveEventStore: z.boolean().default(false).describe(
    "Keep event store files on disk when deleting the context",
  ),
});

const ListProcessorsArgsSchema = z.object({
  component: PathSegmentArg.describe("Component name"),
  context: z.string().min(1).optional().describe(
    "Context; defaults to global context",
  ),
});

const ProcessorActionSchema = z.object({
  component: PathSegmentArg.describe("Component name owning the processor"),
  processor: PathSegmentArg.describe("Processor name"),
  context: z.string().min(1).optional().describe(
    "Context; defaults to global context",
  ),
  // The API calls this a token store identifier; it names a token store and is
  // not itself a secret.
  // swamp-quality-ignore credentials-sensitive-field
  tokenStoreIdentifier: z.string().min(1).optional().describe(
    "Token store identifier; defaults to the processor name",
  ),
});

const MAX_WAIT_TIMEOUT_MS = 600_000;
const MAX_POLL_DELAY_MS = 30_000;

const WaitProcessorStateArgsSchema = ProcessorActionSchema.extend({
  state: z.enum(["running", "paused", "caught_up"]).describe(
    "Desired processor state to wait for",
  ),
  timeoutMs: z.number().int().min(1000).max(MAX_WAIT_TIMEOUT_MS).default(30000)
    .describe(
      "Maximum time to wait in milliseconds (1000-600000)",
    ),
  pollIntervalMs: z.number().int().min(200).max(MAX_POLL_DELAY_MS).default(500)
    .describe(
      "Interval between status polls in milliseconds (200-30000)",
    ),
});

const MoveSegmentArgsSchema = ProcessorActionSchema.extend({
  segment: z.number().int().min(0).describe("Segment id to move"),
  target: z.string().min(1).describe("Target instance identifier"),
});

const LoadBalanceArgsSchema = z.object({
  processor: PathSegmentArg.describe("Processor name"),
  strategy: z.string().min(1).default("threadNumber").describe(
    "Load balancing strategy name, e.g. threadNumber or disabled",
  ),
  context: z.string().min(1).optional().describe(
    "Context; defaults to global context",
  ),
  // The API calls this a token store identifier; it names a token store and is
  // not itself a secret.
  // swamp-quality-ignore credentials-sensitive-field
  tokenStoreIdentifier: z.string().min(1).optional().describe(
    "Token store identifier; defaults to the processor name",
  ),
});

interface ProcessorTracker {
  segmentId?: number;
  caughtUp?: boolean;
  replaying?: boolean;
  errorState?: string;
}

interface ProcessorSnapshot {
  name?: string;
  tokenStoreIdentifier?: string;
  activeThreads?: number;
  canPause?: boolean;
  canPlay?: boolean;
  trackers?: ProcessorTracker[];
}

function findProcessor(
  data: unknown,
  processor: string,
  tokenStoreIdentifier?: string,
): ProcessorSnapshot | null {
  if (!Array.isArray(data)) return null;
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as ProcessorSnapshot;
    if (item.name !== processor) continue;
    if (
      tokenStoreIdentifier !== undefined &&
      item.tokenStoreIdentifier !== undefined &&
      item.tokenStoreIdentifier !== tokenStoreIdentifier
    ) {
      continue;
    }
    return item;
  }
  return null;
}

function matchesProcessorState(
  snapshot: ProcessorSnapshot,
  desired: "running" | "paused" | "caught_up",
): boolean {
  const activeThreads = typeof snapshot.activeThreads === "number"
    ? snapshot.activeThreads
    : 0;
  const trackers = Array.isArray(snapshot.trackers) ? snapshot.trackers : [];

  if (desired === "paused") {
    if (snapshot.canPause === true) return false;
    if (snapshot.canPlay === true && snapshot.canPause === false) {
      return activeThreads === 0;
    }
    return activeThreads === 0 && trackers.length === 0;
  }

  const isRunning = activeThreads > 0 && snapshot.canPause !== false &&
    snapshot.canPlay !== true && trackers.length > 0;
  if (desired === "running") {
    return isRunning;
  }

  return isRunning &&
    trackers.every((t) =>
      t.caughtUp === true && t.replaying !== true && !t.errorState
    );
}

function describeProcessorState(snapshot: ProcessorSnapshot | null): string {
  if (!snapshot) return "not registered";
  const threads = snapshot.activeThreads ?? 0;
  const trackers = Array.isArray(snapshot.trackers) ? snapshot.trackers : [];
  const caughtUp = trackers.filter((t) => t.caughtUp === true).length;
  return `activeThreads=${threads}, trackers=${trackers.length}, caughtUp=${caughtUp}, canPause=${
    String(snapshot.canPause)
  }, canPlay=${String(snapshot.canPlay)}`;
}

/**
 * Axon Server administration behavior.
 *
 * Reads node, context and cluster state, manages contexts, lists and polls
 * processors for a component, and pauses, starts, splits, merges or moves
 * processor segments through the Axon Server admin REST API.
 */
export const model = {
  type: "@gklijs/axoniq/axon-server",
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
  reports: ["@gklijs/axoniq/cluster-health"],
  checks: {
    "server-reachable": {
      description:
        "Verify Axon Server responds and accepts credentials via GET /v1/public/me",
      labels: ["live"],
      appliesTo: [
        "create_context",
        "delete_context",
        "pause_processor",
        "start_processor",
        "split_segment",
        "merge_segment",
        "move_segment",
        "load_balance_processor",
        "set_auto_load_balance",
      ],
      async execute(context: CheckContext<AxonServerGlobalArgs>) {
        try {
          await apiCall(
            context.globalArgs,
            "GET",
            "/v1/public/me",
            undefined,
            undefined,
            { logger: context.logger, signal: context.signal },
          );
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [
              `Axon Server reachability check failed: ${
                (err as Error).message
              }`,
            ],
          };
        }
      },
    },
  },
  resources: {
    cluster: {
      description: "Axon Server cluster overview snapshot",
      schema: ClusterInfoSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    context_state: {
      description: "Axon Server context create/delete action result",
      schema: ContextStateSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    processor_state: {
      description: "Processor pause/start/segment/wait action result",
      schema: ProcessorStateSchema,
      lifetime: "infinite" as const,
      garbageCollection: 50,
    },
    processor_list: {
      description: "Processors registered for one component",
      schema: ProcessorListSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    processor_warnings: {
      description: "Cluster-wide event processor warnings",
      schema: ProcessorWarningsSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    context_tokens: {
      description: "Latest event store head token per context",
      schema: ContextTokensSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    load_balance_strategies: {
      description: "Available Axon Server processor load-balancing strategies",
      schema: LoadBalanceStrategiesSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    cluster_status: {
      kind: "read" as const,
      description: "Fetch Axon Server node list via GET /v1/cluster",
      arguments: z.object({}),
      async execute(
        _args: Record<string, never>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        context.logger.info("Fetching Axon Server cluster status");
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          "/v1/cluster",
          undefined,
          undefined,
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource("cluster", "cluster", {
          status,
          data,
        });
        context.logger.info("Recorded cluster status with HTTP {status}", {
          status,
        });
        return { dataHandles: [handle] };
      },
    },
    node_status: {
      kind: "read" as const,
      description: "Fetch this node's status via GET /v1/public/me",
      arguments: z.object({}),
      async execute(
        _args: Record<string, never>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        context.logger.info("Fetching Axon Server node status");
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          "/v1/public/me",
          undefined,
          undefined,
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource("cluster", "me", {
          status,
          data,
        });
        context.logger.info("Recorded node status with HTTP {status}", {
          status,
        });
        return { dataHandles: [handle] };
      },
    },
    list_contexts: {
      kind: "list" as const,
      description: "List contexts via GET /v1/public/context",
      arguments: z.object({}),
      async execute(
        _args: Record<string, never>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        context.logger.info("Listing Axon Server contexts");
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          "/v1/public/context",
          undefined,
          undefined,
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource("cluster", "contexts", {
          status,
          data,
        });
        context.logger.info("Recorded context list with HTTP {status}", {
          status,
        });
        return { dataHandles: [handle] };
      },
    },
    create_context: {
      description: "Create a context via POST /v1/context",
      arguments: CreateContextArgsSchema,
      async execute(
        args: z.input<typeof CreateContextArgsSchema>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        context.logger.info("Creating Axon Server context {context}", {
          context: args.context,
          replicationGroup: args.replicationGroup,
        });
        const body: Record<string, unknown> = { context: args.context };
        if (args.replicationGroup !== undefined) {
          body.replicationGroup = args.replicationGroup;
        }
        if (args.dcbContext !== undefined) {
          body.dcbContext = args.dcbContext;
        }
        if (args.metaData !== undefined) {
          body.metaData = args.metaData;
        }
        if (args.roles !== undefined) {
          body.roles = args.roles;
        }
        const { status, data } = await apiCall(
          context.globalArgs,
          "POST",
          "/v1/context",
          body,
          undefined,
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "context_state",
          sanitizeInstanceName(`context.${args.context}.created`),
          { action: "create", context: args.context, status, data },
        );
        context.logger.info(
          "Created Axon Server context {context} with HTTP {status}",
          { context: args.context, status },
        );
        return { dataHandles: [handle] };
      },
    },
    delete_context: {
      description:
        "Delete a context via DELETE /v1/context/{name} (idempotent on 404)",
      arguments: DeleteContextArgsSchema,
      async execute(
        args: z.input<typeof DeleteContextArgsSchema>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        const preserveEventStore = args.preserveEventStore ?? false;
        context.logger.info(
          "Deleting Axon Server context {context} (preserveEventStore={preserveEventStore})",
          { context: args.context, preserveEventStore },
        );
        let status: number;
        let data: unknown;
        try {
          const res = await apiCall(
            context.globalArgs,
            "DELETE",
            `/v1/context/${encodePathSegment(args.context, "context")}`,
            undefined,
            { preserveEventStore },
            { logger: context.logger, signal: context.signal },
          );
          status = res.status;
          data = res.data;
        } catch (err) {
          if (err instanceof AxoniqApiError && err.status === 404) {
            context.logger.info(
              "Context {context} is already absent (HTTP 404); treating delete as complete",
              { context: args.context },
            );
            status = 404;
            data = { alreadyDeleted: true };
          } else {
            throw err;
          }
        }
        const handle = await context.writeResource(
          "context_state",
          sanitizeInstanceName(`context.${args.context}.deleted`),
          { action: "delete", context: args.context, status, data },
        );
        context.logger.info(
          "Deleted Axon Server context {context} with HTTP {status}",
          { context: args.context, status },
        );
        return { dataHandles: [handle] };
      },
    },
    list_processors: {
      kind: "list" as const,
      description:
        "List processors registered for one component via GET /v1/components/{component}/processors",
      arguments: ListProcessorsArgsSchema,
      async execute(
        args: z.input<typeof ListProcessorsArgsSchema>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        context.logger.info(
          "Listing processors for {component} in context {context}",
          { component: args.component, context: ctx },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          `/v1/components/${
            encodePathSegment(args.component, "component")
          }/processors`,
          undefined,
          { context: ctx },
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "processor_list",
          sanitizeInstanceName(`${args.component}.${ctx}`),
          { component: args.component, context: ctx, status, data },
        );
        context.logger.info(
          "Recorded processor list for {component} with HTTP {status}",
          { component: args.component, context: ctx, status },
        );
        return { dataHandles: [handle] };
      },
    },
    wait_processor_state: {
      kind: "read" as const,
      description:
        "Poll GET /v1/components/{component}/processors until the processor reaches running, paused, or caught_up",
      arguments: WaitProcessorStateArgsSchema,
      async execute(
        args: z.input<typeof WaitProcessorStateArgsSchema>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        const timeoutMs = Math.min(
          MAX_WAIT_TIMEOUT_MS,
          Math.max(1, args.timeoutMs ?? 30000),
        );
        const pollIntervalMs = Math.min(
          MAX_POLL_DELAY_MS,
          Math.max(1, args.pollIntervalMs ?? 500),
        );
        const componentSegment = encodePathSegment(args.component, "component");
        // Validate processor segment as well for consistency with ProcessorActionSchema.
        encodePathSegment(args.processor, "processor");
        const deadline = Date.now() + timeoutMs;

        context.logger.info(
          "Waiting for processor {component}.{processor} in context {context} to reach state {state}",
          {
            component: args.component,
            processor: args.processor,
            context: ctx,
            state: args.state,
            timeoutMs,
          },
        );

        let lastSnapshot: ProcessorSnapshot | null = null;
        let lastTransientError: string | null = null;
        let firstAttempt = true;
        while (true) {
          const remainingBeforePoll = deadline - Date.now();
          if (!firstAttempt && remainingBeforePoll <= 0) {
            const detail = lastTransientError
              ? `last error: ${lastTransientError}`
              : `last observed: ${describeProcessorState(lastSnapshot)}`;
            throw new Error(
              `Timed out after ${timeoutMs}ms waiting for ${args.component}.${args.processor} to reach "${args.state}" (${detail})`,
            );
          }
          firstAttempt = false;

          let nextDelayMs = pollIntervalMs;
          const callTimeoutMs = Math.max(
            1,
            Math.min(
              context.globalArgs.timeoutMs,
              Math.max(1, remainingBeforePoll),
            ),
          );
          try {
            const { status, data } = await apiCall(
              { ...context.globalArgs, timeoutMs: callTimeoutMs },
              "GET",
              `/v1/components/${componentSegment}/processors`,
              undefined,
              { context: ctx },
              {
                logger: context.logger,
                signal: context.signal,
                retry: false,
              },
            );
            lastTransientError = null;
            const match = findProcessor(
              data,
              args.processor,
              args.tokenStoreIdentifier,
            );
            lastSnapshot = match;
            if (match && matchesProcessorState(match, args.state)) {
              const handle = await context.writeResource(
                "processor_state",
                sanitizeInstanceName(
                  `${args.component}.${args.processor}.state-${args.state}`,
                ),
                {
                  action: `wait_${args.state}`,
                  component: args.component,
                  processor: args.processor,
                  status,
                  data: match,
                },
              );
              context.logger.info(
                "Processor {component}.{processor} reached state {state}",
                {
                  component: args.component,
                  processor: args.processor,
                  state: args.state,
                },
              );
              return { dataHandles: [handle] };
            }
          } catch (err) {
            if (err instanceof AxoniqApiError && err.transient) {
              lastTransientError = err.message;
              const backoffMs = err.retryAfterMs ??
                Math.min(pollIntervalMs * 2, MAX_POLL_DELAY_MS);
              nextDelayMs = Math.max(
                pollIntervalMs,
                Math.min(backoffMs, MAX_POLL_DELAY_MS),
              );
              const warnFn = context.logger.warning ?? context.logger.info;
              warnFn.call(
                context.logger,
                "Transient error while polling {component}.{processor} (waiting {delayMs}ms): {error}",
                {
                  component: args.component,
                  processor: args.processor,
                  delayMs: nextDelayMs,
                  error: err.message,
                },
              );
            } else {
              throw err;
            }
          }

          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            const detail = lastTransientError
              ? `last error: ${lastTransientError}`
              : `last observed: ${describeProcessorState(lastSnapshot)}`;
            throw new Error(
              `Timed out after ${timeoutMs}ms waiting for ${args.component}.${args.processor} to reach "${args.state}" (${detail})`,
            );
          }

          try {
            await sleep(Math.min(nextDelayMs, remaining), context.signal);
          } catch {
            throw new Error(
              `Cancelled while waiting for ${args.component}.${args.processor} to reach "${args.state}"`,
            );
          }
        }
      },
    },
    pause_processor: {
      description: "Pause a streaming event processor on all matched instances",
      arguments: ProcessorActionSchema,
      async execute(
        args: z.input<typeof ProcessorActionSchema>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        context.logger.info(
          "Pausing processor {component}.{processor} in context {context}",
          {
            component: args.component,
            processor: args.processor,
            context: ctx,
          },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "PATCH",
          `/v1/components/${
            encodePathSegment(args.component, "component")
          }/processors/${encodePathSegment(args.processor, "processor")}/pause`,
          undefined,
          {
            context: ctx,
            tokenStoreIdentifier: args.tokenStoreIdentifier ?? args.processor,
          },
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "processor_state",
          sanitizeInstanceName(`${args.component}.${args.processor}.paused`),
          {
            action: "pause",
            component: args.component,
            processor: args.processor,
            status,
            data,
          },
        );
        context.logger.info(
          "Paused processor {component}.{processor} with HTTP {status}",
          {
            component: args.component,
            processor: args.processor,
            status,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    start_processor: {
      description: "Start a paused streaming event processor",
      arguments: ProcessorActionSchema,
      async execute(
        args: z.input<typeof ProcessorActionSchema>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        context.logger.info(
          "Starting processor {component}.{processor} in context {context}",
          {
            component: args.component,
            processor: args.processor,
            context: ctx,
          },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "PATCH",
          `/v1/components/${
            encodePathSegment(args.component, "component")
          }/processors/${encodePathSegment(args.processor, "processor")}/start`,
          undefined,
          {
            context: ctx,
            tokenStoreIdentifier: args.tokenStoreIdentifier ?? args.processor,
          },
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "processor_state",
          sanitizeInstanceName(`${args.component}.${args.processor}.started`),
          {
            action: "start",
            component: args.component,
            processor: args.processor,
            status,
            data,
          },
        );
        context.logger.info(
          "Started processor {component}.{processor} with HTTP {status}",
          {
            component: args.component,
            processor: args.processor,
            status,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    split_segment: {
      description:
        "Split the segments of a processor (server picks the split point)",
      arguments: ProcessorActionSchema,
      async execute(
        args: z.input<typeof ProcessorActionSchema>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        context.logger.info(
          "Splitting segment for {component}.{processor} in context {context}",
          {
            component: args.component,
            processor: args.processor,
            context: ctx,
          },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "PATCH",
          `/v1/components/${
            encodePathSegment(args.component, "component")
          }/processors/${
            encodePathSegment(args.processor, "processor")
          }/segments/split`,
          undefined,
          {
            context: ctx,
            tokenStoreIdentifier: args.tokenStoreIdentifier ?? args.processor,
          },
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "processor_state",
          sanitizeInstanceName(`${args.component}.${args.processor}.split`),
          {
            action: "split",
            component: args.component,
            processor: args.processor,
            status,
            data,
          },
        );
        context.logger.info(
          "Split segment for {component}.{processor} with HTTP {status}",
          {
            component: args.component,
            processor: args.processor,
            status,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    merge_segment: {
      description:
        "Merge the segments of a processor (server picks the merge pair)",
      arguments: ProcessorActionSchema,
      async execute(
        args: z.input<typeof ProcessorActionSchema>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        context.logger.info(
          "Merging segment for {component}.{processor} in context {context}",
          {
            component: args.component,
            processor: args.processor,
            context: ctx,
          },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "PATCH",
          `/v1/components/${
            encodePathSegment(args.component, "component")
          }/processors/${
            encodePathSegment(args.processor, "processor")
          }/segments/merge`,
          undefined,
          {
            context: ctx,
            tokenStoreIdentifier: args.tokenStoreIdentifier ?? args.processor,
          },
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "processor_state",
          sanitizeInstanceName(`${args.component}.${args.processor}.merge`),
          {
            action: "merge",
            component: args.component,
            processor: args.processor,
            status,
            data,
          },
        );
        context.logger.info(
          "Merged segment for {component}.{processor} with HTTP {status}",
          {
            component: args.component,
            processor: args.processor,
            status,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    move_segment: {
      description: "Move one segment to another processing instance",
      arguments: MoveSegmentArgsSchema,
      async execute(
        args: z.input<typeof MoveSegmentArgsSchema>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        context.logger.info(
          "Moving segment {segment} of {component}.{processor} to {target}",
          {
            segment: args.segment,
            component: args.component,
            processor: args.processor,
            target: args.target,
            context: ctx,
          },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "PATCH",
          `/v1/components/${
            encodePathSegment(args.component, "component")
          }/processors/${
            encodePathSegment(args.processor, "processor")
          }/segments/${args.segment}/move`,
          undefined,
          {
            target: args.target,
            context: ctx,
            tokenStoreIdentifier: args.tokenStoreIdentifier ?? args.processor,
          },
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "processor_state",
          sanitizeInstanceName(
            `${args.component}.${args.processor}.move-${args.segment}`,
          ),
          {
            action: "move",
            component: args.component,
            processor: args.processor,
            status,
            data,
          },
        );
        context.logger.info(
          "Moved segment {segment} of {component}.{processor} with HTTP {status}",
          {
            segment: args.segment,
            component: args.component,
            processor: args.processor,
            status,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    processor_warnings: {
      kind: "list" as const,
      description:
        "Fetch cluster-wide event processor warnings via GET /v2/processors/warnings",
      arguments: z.object({}),
      async execute(
        _args: Record<string, never>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        context.logger.info("Fetching cluster-wide processor warnings");
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          "/v2/processors/warnings",
          undefined,
          undefined,
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "processor_warnings",
          "processor-warnings",
          { status, data },
        );
        context.logger.info(
          "Recorded processor warnings with HTTP {status}",
          { status },
        );
        return { dataHandles: [handle] };
      },
    },
    context_last_tokens: {
      kind: "read" as const,
      description:
        "Fetch the latest event store token per context via GET /v2/contexts/lastTokens",
      arguments: z.object({}),
      async execute(
        _args: Record<string, never>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        context.logger.info("Fetching last event store tokens per context");
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          "/v2/contexts/lastTokens",
          undefined,
          undefined,
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "context_tokens",
          "last-tokens",
          { status, data },
        );
        context.logger.info(
          "Recorded context last tokens with HTTP {status}",
          { status },
        );
        return { dataHandles: [handle] };
      },
    },
    load_balance_strategies: {
      kind: "list" as const,
      description:
        "List available load-balancing strategies via GET /v1/processors/loadbalance/strategies",
      arguments: z.object({}),
      async execute(
        _args: Record<string, never>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        context.logger.info("Listing Axon Server load-balancing strategies");
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          "/v1/processors/loadbalance/strategies",
          undefined,
          undefined,
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "load_balance_strategies",
          "loadbalance-strategies",
          { status, data },
        );
        context.logger.info(
          "Recorded load-balancing strategies with HTTP {status}",
          { status },
        );
        return { dataHandles: [handle] };
      },
    },
    load_balance_processor: {
      description:
        "Rebalance a streaming processor's segments via PATCH /v1/processors/{processor}/loadbalance",
      arguments: LoadBalanceArgsSchema,
      async execute(
        args: z.input<typeof LoadBalanceArgsSchema>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        const strategy = args.strategy ?? "threadNumber";
        const tokenStoreIdentifier = args.tokenStoreIdentifier ??
          args.processor;
        context.logger.info(
          "Load-balancing processor {processor} in context {context} with strategy {strategy}",
          { processor: args.processor, context: ctx, strategy },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "PATCH",
          `/v1/processors/${
            encodePathSegment(args.processor, "processor")
          }/loadbalance`,
          undefined,
          {
            tokenStoreIdentifier,
            context: ctx,
            strategy,
          },
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "processor_state",
          sanitizeInstanceName(`${ctx}.${args.processor}.loadbalance`),
          {
            action: "load_balance",
            component: ctx,
            processor: args.processor,
            status,
            data,
          },
        );
        context.logger.info(
          "Triggered load balance for {processor} with HTTP {status}",
          { processor: args.processor, status },
        );
        return { dataHandles: [handle] };
      },
    },
    set_auto_load_balance: {
      description:
        "Configure automatic load-balancing strategy via PUT /v1/processors/{processor}/autoloadbalance",
      arguments: LoadBalanceArgsSchema,
      async execute(
        args: z.input<typeof LoadBalanceArgsSchema>,
        context: MethodContext<AxonServerGlobalArgs>,
      ) {
        const ctx = args.context ?? context.globalArgs.context;
        const strategy = args.strategy ?? "threadNumber";
        const tokenStoreIdentifier = args.tokenStoreIdentifier ??
          args.processor;
        context.logger.info(
          "Setting auto load-balance strategy {strategy} for processor {processor} in context {context}",
          { processor: args.processor, context: ctx, strategy },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "PUT",
          `/v1/processors/${
            encodePathSegment(args.processor, "processor")
          }/autoloadbalance`,
          undefined,
          {
            strategy,
            tokenStoreIdentifier,
            context: ctx,
          },
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "processor_state",
          sanitizeInstanceName(`${ctx}.${args.processor}.autoloadbalance`),
          {
            action: "auto_load_balance",
            component: ctx,
            processor: args.processor,
            status,
            data,
          },
        );
        context.logger.info(
          "Updated auto load-balance for {processor} with HTTP {status}",
          { processor: args.processor, status },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
