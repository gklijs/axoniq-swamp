import { z } from "npm:zod@4";
import { apiCall, TimeoutArg } from "./_lib/client.ts";

const GlobalArgsSchema = z.object({
  baseUrl: z.string().url().default("https://platform.axoniq.io").describe(
    "Axoniq Platform base URL",
  ),
  token: z.string().min(3).meta({ sensitive: true }).describe(
    "Axoniq Platform API token - store in a vault",
  ),
  environment: z.string().optional().describe(
    "Environment/workspace id sent as the environment query parameter",
  ),
  contextsPath: z.string().default("/api/v1/workspaces").describe(
    "Path returning the workspaces/environments visible to the token",
  ),
  processorsPath: z.string().default("/api/v1/processors").describe(
    "Path returning the processor overview for the selected environment",
  ),
  deadLettersPath: z.string().default("/api/v1/dead-letters").describe(
    "Path returning dead-letter entries for the selected environment",
  ),
  timeoutMs: TimeoutArg,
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
  version: "2026.10.18.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    platform_state: {
      description: "Snapshot returned by an Axoniq Platform query",
      schema: z.object({
        query: z.string(),
        status: z.number(),
        data: z.unknown(),
      }).passthrough(),
      lifetime: "infinite" as const,
      garbageCollection: 50,
    },
  },
  methods: {
    list_workspaces: {
      description: "List workspaces/environments visible to the token",
      arguments: z.object({}),
      // deno-lint-ignore no-explicit-any
      async execute(_args: Record<string, never>, context: any) {
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          context.globalArgs.contextsPath,
          undefined,
          undefined,
          context.logger,
        );
        const handle = await context.writeResource(
          "platform_state",
          "workspaces",
          { query: "workspaces", status, data },
        );
        return { dataHandles: [handle] };
      },
    },
    processor_overview: {
      description:
        "Fetch the processor management overview for the selected environment",
      arguments: z.object({}),
      // deno-lint-ignore no-explicit-any
      async execute(_args: Record<string, never>, context: any) {
        const { status, data } = await apiCall(
          context.globalArgs,
          "GET",
          context.globalArgs.processorsPath,
          undefined,
          { environment: context.globalArgs.environment },
          context.logger,
        );
        const handle = await context.writeResource(
          "platform_state",
          "processors",
          { query: "processors", status, data },
        );
        return { dataHandles: [handle] };
      },
    },
    dead_letters: {
      description:
        "List dead-letter queue entries for the selected environment",
      arguments: z.object({
        processor: z.string().optional().describe("Filter to one processor"),
        limit: z.number().int().positive().max(200).default(50),
      }),
      // deno-lint-ignore no-explicit-any
      async execute(args: any, context: any) {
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
          context.logger,
        );
        const handle = await context.writeResource(
          "platform_state",
          "dead-letters",
          { query: "dead-letters", status, data },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
