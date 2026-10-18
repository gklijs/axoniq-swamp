/**
 * Model-scope report for `@gklijs/axoniq/axon-server`: summarizes the newest
 * cluster snapshot stored for the model definition and the most recent
 * processor actions, so an operator can see cluster health without opening
 * each resource artifact.
 *
 * @module
 */

interface DataArtifact {
  name: string;
  version: number;
  createdAt?: Date;
  tags: Record<string, string>;
}

interface ModelReportContext {
  scope: "model";
  modelType: string;
  modelId: string;
  definition: { name: string };
  logger: { info: (msg: string, props?: Record<string, unknown>) => void };
  dataRepository: {
    findAllForModel(
      modelType: string,
      modelId: string,
    ): Promise<DataArtifact[]>;
    getContent(
      modelType: string,
      modelId: string,
      name: string,
      version?: number,
    ): Promise<Uint8Array | null>;
  };
}

interface ReportResult {
  markdown: string;
  json: Record<string, unknown>;
}

function newestFirst(a: DataArtifact, b: DataArtifact): number {
  const at = a.createdAt?.getTime() ?? 0;
  const bt = b.createdAt?.getTime() ?? 0;
  if (at !== bt) return bt - at;
  return b.version - a.version;
}

async function readJson(
  context: ModelReportContext,
  artifact: DataArtifact,
): Promise<Record<string, unknown> | null> {
  let raw: Uint8Array | null = null;
  try {
    raw = await context.dataRepository.getContent(
      context.modelType,
      context.modelId,
      artifact.name,
      artifact.version,
    );
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Model-scope report summarizing the newest cluster snapshot and the most
 * recent processor actions stored for the model definition.
 */
export const report = {
  name: "@gklijs/axoniq/cluster-health",
  description:
    "Summarize the latest Axon Server cluster snapshot and recent processor actions",
  scope: "model" as const,
  async execute(context: ModelReportContext): Promise<ReportResult> {
    const artifacts = await context.dataRepository.findAllForModel(
      context.modelType,
      context.modelId,
    );
    const clusters = artifacts
      .filter((a) => a.tags["specName"] === "cluster")
      .sort(newestFirst);
    const states = artifacts
      .filter((a) => a.tags["specName"] === "processor_state")
      .sort(newestFirst);

    const latestCluster = clusters[0];
    const clusterContent = latestCluster
      ? await readJson(context, latestCluster)
      : null;
    const clusterData = clusterContent?.data;
    const clusterStatus = typeof clusterContent?.status === "number"
      ? clusterContent.status
      : undefined;

    const lines = [`# Axon Server cluster health`, ""];
    if (clusterContent) {
      lines.push(`Cluster endpoint status: ${clusterStatus ?? "unknown"}`);
      if (clusterStatus !== 200) {
        lines.push(
          "",
          "> Warning: the last cluster snapshot did not return HTTP 200.",
        );
      }
      if (clusterData !== undefined) {
        lines.push(
          "",
          "```json",
          JSON.stringify(clusterData, null, 2).slice(0, 4000),
          "```",
        );
      }
    } else {
      lines.push(
        "No cluster snapshot recorded yet. Run `cluster_status` on the model to populate this report.",
      );
    }

    lines.push("", `Recent processor actions: ${states.length}`);
    if (states.length === 0) {
      lines.push("No processor actions recorded yet.");
    } else {
      for (const state of states.slice(0, 20)) {
        const content = await readJson(context, state);
        const action = String(content?.action ?? "unknown");
        const component = String(content?.component ?? "?");
        const processor = String(content?.processor ?? "?");
        const status = content?.status ?? "?";
        lines.push(`- ${action} ${component}.${processor} -> ${status}`);
      }
    }

    if (context.definition?.name) {
      lines.push("", `Model: \`${context.definition.name}\``);
    }

    return {
      markdown: lines.join("\n"),
      json: {
        model: context.definition?.name ?? context.modelId,
        clusterStatus: clusterStatus ?? null,
        hasClusterSnapshot: clusterContent !== null,
        clusterData: clusterData ?? null,
        processorActions: states.length,
      },
    };
  },
};
