import { z } from "npm:zod@4";
import {
  apiCall,
  MaxRetriesArg,
  type MethodContext,
  TimeoutArg,
} from "./_lib/client.ts";

const GlobalArgsSchema = z.object({
  baseUrl: z.string().url().default("https://platform.axoniq.io").describe(
    "Axoniq Platform base URL",
  ),
  token: z.string().min(3).meta({ sensitive: true }).describe(
    "Axoniq Platform API token - store in a vault",
  ),
  environment: z.string().min(1).optional().describe(
    "Environment/workspace id sent as the environment query parameter",
  ),
  contextsPath: z.string().min(1).default("/api/v1/workspaces").describe(
    "Path returning the workspaces/environments visible to the token",
  ),
  processorsPath: z.string().min(1).default("/api/v1/processors").describe(
    "Path returning the processor overview for the selected environment",
  ),
  deadLettersPath: z.string().min(1).default("/api/v1/dead-letters").describe(
    "Path returning dead-letter entries for the selected environment",
  ),
  timeoutMs: TimeoutArg,
  maxRetries: MaxRetriesArg,
});

type ConsoleGlobalArgs = z.infer<typeof GlobalArgsSchema>;

const PlatformStateSchema = z.object({
  query: z.string(),
  status: z.number(),
  data: z.unknown(),
});

const DeadLettersArgsSchema = z.object({
  processor: z.string().min(1).optional().describe("Filter to one processor"),
  limit: z.number().int().positive().max(200).default(50).describe(
    "Maximum number of dead-letter entries to return",
  ),
});

/**
 * Axoniq Platform (Console) behavior.
 *
 * Queries workspaces, processor overviews and dead letters. The platform does
 * not publish a stable REST contract, so the three paths are configurable per
 * environment through global arguments.
 */
export const model = {
  type: "@gklijs/axoniq/console",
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
    platform_state: {
      description: "Snapshot returned by an Axoniq Platform query",
      schema: PlatformStateSchema,
      lifetime: "infinite" as const,
      garbageCollection: 50,
    },
  },
  methods: {
    list_workspaces: {
      kind: "list" as const,
      description: "List workspaces/environments visible to the token",
      arguments: z.object({}),
      async execute(
        _args: Record<string, never>,
        context: MethodContext<ConsoleGlobalArgs>,
      ) {
        context.logger.info("Listing Axoniq Platform workspaces");
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          context.globalArgs.contextsPath,
          undefined,
          undefined,
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "platform_state",
          "workspaces",
          { query: "workspaces", status, data },
        );
        context.logger.info("Recorded workspaces snapshot with HTTP {status}", {
          status,
        });
        return { dataHandles: [handle] };
      },
    },
    processor_overview: {
      kind: "read" as const,
      description:
        "Fetch the processor management overview for the selected environment",
      arguments: z.object({}),
      async execute(
        _args: Record<string, never>,
        context: MethodContext<ConsoleGlobalArgs>,
      ) {
        context.logger.info(
          "Fetching Axoniq Platform processor overview for environment {environment}",
          { environment: context.globalArgs.environment ?? "default" },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          context.globalArgs.processorsPath,
          undefined,
          { environment: context.globalArgs.environment },
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "platform_state",
          "processors",
          { query: "processors", status, data },
        );
        context.logger.info(
          "Recorded processor overview with HTTP {status}",
          { status },
        );
        return { dataHandles: [handle] };
      },
    },
    dead_letters: {
      kind: "list" as const,
      description:
        "List dead-letter queue entries for the selected environment",
      arguments: DeadLettersArgsSchema,
      async execute(
        args: z.input<typeof DeadLettersArgsSchema>,
        context: MethodContext<ConsoleGlobalArgs>,
      ) {
        context.logger.info(
          "Listing dead-letter entries for environment {environment}",
          {
            environment: context.globalArgs.environment ?? "default",
            processor: args.processor,
            limit: args.limit ?? 50,
          },
        );
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          context.globalArgs.deadLettersPath,
          undefined,
          {
            environment: context.globalArgs.environment,
            processor: args.processor,
            limit: args.limit ?? 50,
          },
          { logger: context.logger, signal: context.signal },
        );
        const handle = await context.writeResource(
          "platform_state",
          "dead-letters",
          { query: "dead-letters", status, data },
        );
        context.logger.info(
          "Recorded dead-letter snapshot with HTTP {status}",
          { status },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
