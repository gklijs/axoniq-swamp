/**
 * Model-scope report for `@gklijs/axoniq/axon-server`: summarizes the newest
 * cluster snapshot, local node and context state, event-store head tokens,
 * per-processor event lag, cluster-wide processor warnings, and the most
 * recent processor actions.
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

interface ClusterNodeEntry {
  name: string;
  host: string;
  connected: boolean | null;
  version: string;
}

interface NodeSummary {
  total: number;
  connected: number;
  disconnected: number;
  disconnectedNames: string[];
  entries: ClusterNodeEntry[];
}

interface ProcessorLagEntry {
  component: string;
  processor: string;
  context: string;
  activeThreads: number;
  segments: number;
  headToken: number | null;
  maxLag: number | null;
  stalledSegments: number;
  errorSegments: number;
  replayingSegments: number;
}

interface RecentActionEntry {
  action: string;
  component: string;
  processor: string;
  status: unknown;
  timestamp: string | null;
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
    const parsed = JSON.parse(new TextDecoder().decode(raw));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function summarizeNodes(clusterData: unknown): NodeSummary | null {
  if (!Array.isArray(clusterData)) return null;
  const entries: ClusterNodeEntry[] = [];
  let connected = 0;
  let disconnected = 0;
  const disconnectedNames: string[] = [];

  for (const item of clusterData) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const node = item as Record<string, unknown>;
    const name = typeof node.name === "string"
      ? node.name
      : typeof node.nodeName === "string"
      ? node.nodeName
      : "unknown";
    const host = typeof node.hostName === "string"
      ? node.hostName
      : typeof node.hostname === "string"
      ? node.hostname
      : typeof node.host === "string"
      ? node.host
      : "-";
    const version = typeof node.version === "string" ? node.version : "-";
    const isConnected = typeof node.connected === "boolean"
      ? node.connected
      : null;
    if (isConnected === true) connected++;
    if (isConnected === false) {
      disconnected++;
      disconnectedNames.push(name);
    }
    entries.push({ name, host, connected: isConnected, version });
  }

  return {
    total: entries.length,
    connected,
    disconnected,
    disconnectedNames,
    entries,
  };
}

function extractLastTokens(data: unknown): Record<string, number> {
  const tokens: Record<string, number> = {};
  if (!data || typeof data !== "object" || Array.isArray(data)) return tokens;
  for (const [ctx, val] of Object.entries(data as Record<string, unknown>)) {
    if (typeof val === "number" && Number.isFinite(val)) {
      tokens[ctx] = val;
    }
  }
  return tokens;
}

function extractProcessorLag(
  component: string,
  ctx: string,
  listData: unknown,
  lastTokens: Record<string, number>,
): ProcessorLagEntry[] {
  if (!Array.isArray(listData)) return [];
  const headToken = typeof lastTokens[ctx] === "number"
    ? lastTokens[ctx]
    : null;
  const out: ProcessorLagEntry[] = [];
  for (const item of listData) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const proc = item as Record<string, unknown>;
    const processor = typeof proc.name === "string" ? proc.name : "unknown";
    const activeThreads = typeof proc.activeThreads === "number"
      ? proc.activeThreads
      : 0;
    const trackers = Array.isArray(proc.trackers) ? proc.trackers : [];
    let maxLag: number | null = headToken !== null && trackers.length > 0
      ? 0
      : null;
    let stalledSegments = 0;
    let errorSegments = 0;
    let replayingSegments = 0;

    for (const t of trackers) {
      if (!t || typeof t !== "object") continue;
      const tr = t as Record<string, unknown>;
      if (typeof tr.errorState === "string" && tr.errorState.length > 0) {
        errorSegments++;
      }
      if (tr.replaying === true) replayingSegments++;
      if (tr.caughtUp === false) stalledSegments++;
      if (
        headToken !== null && headToken >= 0 &&
        typeof tr.tokenPosition === "number"
      ) {
        const lag = Math.max(0, headToken - tr.tokenPosition);
        maxLag = maxLag === null ? lag : Math.max(maxLag, lag);
      }
    }

    out.push({
      component,
      processor,
      context: ctx,
      activeThreads,
      segments: trackers.length,
      headToken,
      maxLag,
      stalledSegments,
      errorSegments,
      replayingSegments,
    });
  }
  return out;
}

function formatCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

/**
 * Model-scope report summarizing the newest cluster snapshot, processor lag
 * against head tokens, cluster-wide warnings, and recent processor actions.
 */
export const report = {
  name: "@gklijs/axoniq/cluster-health",
  description:
    "Summarize the latest Axon Server cluster snapshot, processor lag, warnings, and recent actions",
  scope: "model" as const,
  labels: ["health", "axoniq"],
  async execute(context: ModelReportContext): Promise<ReportResult> {
    context.logger.info("Building Axon Server cluster health report", {
      model: context.definition?.name ?? context.modelId,
    });

    const artifacts = await context.dataRepository.findAllForModel(
      context.modelType,
      context.modelId,
    );
    const clusterSnapshots = artifacts
      .filter((a) => a.tags["specName"] === "cluster" && a.name === "cluster")
      .sort(newestFirst);
    const nodeSnapshots = artifacts
      .filter((a) => a.tags["specName"] === "cluster" && a.name === "me")
      .sort(newestFirst);
    const contextSnapshots = artifacts
      .filter((a) => a.tags["specName"] === "cluster" && a.name === "contexts")
      .sort(newestFirst);
    const tokenSnapshots = artifacts
      .filter((a) => a.tags["specName"] === "context_tokens")
      .sort(newestFirst);
    const warningSnapshots = artifacts
      .filter((a) => a.tags["specName"] === "processor_warnings")
      .sort(newestFirst);
    const processorListArtifacts = artifacts
      .filter((a) => a.tags["specName"] === "processor_list")
      .sort(newestFirst);
    const states = artifacts
      .filter((a) => a.tags["specName"] === "processor_state")
      .sort(newestFirst);

    const latestCluster = clusterSnapshots[0];
    const clusterContent = latestCluster
      ? await readJson(context, latestCluster)
      : null;
    const clusterData = clusterContent?.data;
    const clusterStatus = typeof clusterContent?.status === "number"
      ? clusterContent.status
      : undefined;
    const nodeSummary = summarizeNodes(clusterData);

    const latestNode = nodeSnapshots[0]
      ? await readJson(context, nodeSnapshots[0])
      : null;
    const latestContexts = contextSnapshots[0]
      ? await readJson(context, contextSnapshots[0])
      : null;
    const latestTokens = tokenSnapshots[0]
      ? await readJson(context, tokenSnapshots[0])
      : null;
    const lastTokens = extractLastTokens(latestTokens?.data);
    const latestWarnings = warningSnapshots[0]
      ? await readJson(context, warningSnapshots[0])
      : null;
    const warningsList = Array.isArray(latestWarnings?.data)
      ? latestWarnings.data
      : [];

    // Deduplicate processor_list snapshots by artifact name (newest per component.context).
    const seenProcessorLists = new Set<string>();
    const processorLag: ProcessorLagEntry[] = [];
    for (const art of processorListArtifacts) {
      if (seenProcessorLists.has(art.name)) continue;
      seenProcessorLists.add(art.name);
      const content = await readJson(context, art);
      if (!content) continue;
      const comp = typeof content.component === "string"
        ? content.component
        : art.name;
      const ctxName = typeof content.context === "string"
        ? content.context
        : "default";
      processorLag.push(
        ...extractProcessorLag(comp, ctxName, content.data, lastTokens),
      );
    }

    const lines = ["# Axon Server cluster health", ""];
    if (latestCluster) {
      lines.push(`Cluster endpoint status: ${clusterStatus ?? "unknown"}`);
      if (clusterStatus !== 200) {
        lines.push(
          "",
          "> Warning: the last cluster snapshot did not return HTTP 200.",
        );
      }
      if (nodeSummary && nodeSummary.total > 0) {
        lines.push(
          `Nodes: ${nodeSummary.connected}/${nodeSummary.total} connected`,
        );
        if (nodeSummary.disconnected > 0) {
          lines.push(
            "",
            `> Warning: ${nodeSummary.disconnected} of ${nodeSummary.total} node(s) disconnected (${
              nodeSummary.disconnectedNames.join(", ")
            }).`,
          );
        }
        lines.push(
          "",
          "| Node | Host | Connected | Version |",
          "| ---- | ---- | --------- | ------- |",
        );
        for (const entry of nodeSummary.entries) {
          const connText = entry.connected === null
            ? "unknown"
            : entry.connected
            ? "yes"
            : "no";
          lines.push(
            `| ${formatCell(entry.name)} | ${
              formatCell(entry.host)
            } | ${connText} | ${formatCell(entry.version)} |`,
          );
        }
      } else if (clusterData !== undefined) {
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

    if (latestNode?.data && typeof latestNode.data === "object") {
      const me = latestNode.data as Record<string, unknown>;
      const meName = typeof me.name === "string" ? me.name : undefined;
      const initialized = typeof me.initialized === "boolean"
        ? me.initialized
        : undefined;
      if (meName !== undefined || initialized !== undefined) {
        const parts = [
          meName ? `name=${meName}` : null,
          initialized !== undefined ? `initialized=${initialized}` : null,
        ].filter(Boolean);
        lines.push("", `Local node: ${parts.join(", ")}`);
      }
    }

    const contextNames: string[] = [];
    if (Array.isArray(latestContexts?.data)) {
      for (const item of latestContexts.data) {
        if (
          item && typeof item === "object" &&
          typeof (item as Record<string, unknown>).context === "string"
        ) {
          contextNames.push(
            String((item as Record<string, unknown>).context),
          );
        }
      }
      if (contextNames.length > 0) {
        lines.push(
          "",
          `Contexts (${contextNames.length}): ${contextNames.join(", ")}`,
        );
      }
    }

    const tokenEntries = Object.entries(lastTokens);
    if (tokenEntries.length > 0) {
      lines.push(
        "",
        `Context head tokens: ${
          tokenEntries.map(([c, t]) => `${c}=${t}`).join(", ")
        }`,
      );
    }

    if (processorLag.length > 0) {
      lines.push(
        "",
        "## Processor lag",
        "",
        "| Component | Processor | Context | Active | Segments | Max Lag | Issues |",
        "| --------- | --------- | ------- | ------ | -------- | ------- | ------ |",
      );
      for (const p of processorLag) {
        const issues: string[] = [];
        if (p.errorSegments > 0) issues.push(`${p.errorSegments} error`);
        if (p.stalledSegments > 0) issues.push(`${p.stalledSegments} behind`);
        if (p.replayingSegments > 0) {
          issues.push(`${p.replayingSegments} replaying`);
        }
        lines.push(
          `| ${formatCell(p.component)} | ${formatCell(p.processor)} | ${
            formatCell(p.context)
          } | ${p.activeThreads} | ${p.segments} | ${
            p.maxLag === null ? "-" : p.maxLag
          } | ${issues.length > 0 ? issues.join(", ") : "ok"} |`,
        );
      }
    }

    if (warningsList.length > 0) {
      lines.push(
        "",
        `> Warning: ${warningsList.length} cluster processor warning group(s) reported.`,
        "",
        "```json",
        JSON.stringify(warningsList, null, 2).slice(0, 2000),
        "```",
      );
    }

    const recentActions: RecentActionEntry[] = [];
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
        const timestamp = state.createdAt?.toISOString() ?? null;
        recentActions.push({ action, component, processor, status, timestamp });
        const suffix = timestamp ? ` (${timestamp})` : "";
        lines.push(
          `- ${action} ${component}.${processor} -> ${status}${suffix}`,
        );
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
        nodes: nodeSummary
          ? {
            total: nodeSummary.total,
            connected: nodeSummary.connected,
            disconnected: nodeSummary.disconnected,
          }
          : null,
        contexts: contextNames,
        lastTokens,
        processorLag,
        processorWarnings: warningsList,
        processorActions: states.length,
        recentActions,
      },
    };
  },
};
