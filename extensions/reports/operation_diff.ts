/**
 * Workflow-scope report for `@gklijs/axoniq` operational workflows: compares
 * processor segment snapshots taken before and after an operation (such as
 * `@gklijs/rebalance-processor` or `@gklijs/reset-processor`) and summarizes
 * every processor action executed during the workflow run.
 *
 * @module
 */

interface DataHandle {
  name: string;
  specName?: string;
  version?: number;
}

interface StepExecution {
  jobName: string;
  stepName: string;
  modelName: string;
  modelType: string;
  methodName: string;
  status: "succeeded" | "failed" | "skipped";
  dataHandles: DataHandle[];
  methodArgs: Record<string, unknown>;
  modelId: string;
}

interface WorkflowReportContext {
  scope: "workflow";
  workflowId: string;
  workflowRunId: string;
  workflowName: string;
  workflowStatus: "succeeded" | "failed";
  logger: { info: (msg: string, props?: Record<string, unknown>) => void };
  dataRepository: {
    getContent(
      modelType: string,
      modelId: string,
      name: string,
      version?: number,
    ): Promise<Uint8Array | null>;
  };
  stepExecutions: StepExecution[];
}

interface ReportResult {
  markdown: string;
  json: Record<string, unknown>;
}

interface TrackerInfo {
  segmentId: number;
  clientId: string;
  onePartOf: number | null;
}

interface ProcessorInfo {
  name: string;
  activeThreads: number;
  trackers: Map<number, TrackerInfo>;
}

interface SegmentChange {
  segmentId: number;
  change: "added" | "removed" | "moved" | "resized";
  beforeOwner: string | null;
  afterOwner: string | null;
  beforeOnePartOf: number | null;
  afterOnePartOf: number | null;
}

interface ProcessorDiff {
  processor: string;
  segmentsBefore: number;
  segmentsAfter: number;
  threadsBefore: number;
  threadsAfter: number;
  changes: SegmentChange[];
}

async function readHandleJson(
  context: WorkflowReportContext,
  step: StepExecution,
  handle: DataHandle,
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await context.dataRepository.getContent(
      step.modelType,
      step.modelId,
      handle.name,
      handle.version,
    );
    if (!raw) return null;
    const parsed = JSON.parse(new TextDecoder().decode(raw));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function parseProcessorMap(data: unknown): Map<string, ProcessorInfo> {
  const result = new Map<string, ProcessorInfo>();
  if (!Array.isArray(data)) return result;
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const p = item as Record<string, unknown>;
    const name = typeof p.name === "string" ? p.name : "unknown";
    const activeThreads = typeof p.activeThreads === "number"
      ? p.activeThreads
      : 0;
    const trackers = new Map<number, TrackerInfo>();
    if (Array.isArray(p.trackers)) {
      for (const rawTracker of p.trackers) {
        if (!rawTracker || typeof rawTracker !== "object") continue;
        const t = rawTracker as Record<string, unknown>;
        if (typeof t.segmentId !== "number") continue;
        trackers.set(t.segmentId, {
          segmentId: t.segmentId,
          clientId: typeof t.clientId === "string" ? t.clientId : "unknown",
          onePartOf: typeof t.onePartOf === "number" ? t.onePartOf : null,
        });
      }
    }
    result.set(name, { name, activeThreads, trackers });
  }
  return result;
}

function diffProcessors(
  beforeMap: Map<string, ProcessorInfo>,
  afterMap: Map<string, ProcessorInfo>,
): ProcessorDiff[] {
  const names = Array.from(new Set([...beforeMap.keys(), ...afterMap.keys()]))
    .sort();
  const diffs: ProcessorDiff[] = [];

  for (const name of names) {
    const before = beforeMap.get(name);
    const after = afterMap.get(name);
    const beforeTrackers = before?.trackers ?? new Map<number, TrackerInfo>();
    const afterTrackers = after?.trackers ?? new Map<number, TrackerInfo>();
    const segIds = Array.from(
      new Set([...beforeTrackers.keys(), ...afterTrackers.keys()]),
    ).sort((a, b) => a - b);

    const changes: SegmentChange[] = [];
    for (const segId of segIds) {
      const b = beforeTrackers.get(segId);
      const a = afterTrackers.get(segId);
      if (!b && a) {
        changes.push({
          segmentId: segId,
          change: "added",
          beforeOwner: null,
          afterOwner: a.clientId,
          beforeOnePartOf: null,
          afterOnePartOf: a.onePartOf,
        });
      } else if (b && !a) {
        changes.push({
          segmentId: segId,
          change: "removed",
          beforeOwner: b.clientId,
          afterOwner: null,
          beforeOnePartOf: b.onePartOf,
          afterOnePartOf: null,
        });
      } else if (b && a) {
        if (b.clientId !== a.clientId) {
          changes.push({
            segmentId: segId,
            change: "moved",
            beforeOwner: b.clientId,
            afterOwner: a.clientId,
            beforeOnePartOf: b.onePartOf,
            afterOnePartOf: a.onePartOf,
          });
        } else if (b.onePartOf !== a.onePartOf) {
          changes.push({
            segmentId: segId,
            change: "resized",
            beforeOwner: b.clientId,
            afterOwner: a.clientId,
            beforeOnePartOf: b.onePartOf,
            afterOnePartOf: a.onePartOf,
          });
        }
      }
    }

    diffs.push({
      processor: name,
      segmentsBefore: beforeTrackers.size,
      segmentsAfter: afterTrackers.size,
      threadsBefore: before?.activeThreads ?? 0,
      threadsAfter: after?.activeThreads ?? 0,
      changes,
    });
  }

  return diffs;
}

function formatCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

/**
 * Workflow-scope report comparing before/after processor segment snapshots and
 * summarizing actions performed during an Axon Server workflow run.
 */
export const report = {
  name: "@gklijs/axoniq/operation-diff",
  description:
    "Compare before and after processor segment snapshots across an Axon Server workflow run",
  scope: "workflow" as const,
  labels: ["diff", "axoniq"],
  async execute(context: WorkflowReportContext): Promise<ReportResult> {
    context.logger.info("Building Axon Server workflow operation diff report", {
      workflow: context.workflowName,
      runId: context.workflowRunId,
    });

    const listSteps = context.stepExecutions.filter(
      (s) =>
        s.status === "succeeded" &&
        s.methodName === "list_processors" &&
        s.dataHandles.length > 0,
    );

    const actions = context.stepExecutions
      .filter((s) =>
        s.modelType === "@gklijs/axoniq/axon-server" &&
        s.methodName !== "list_processors" &&
        s.methodName !== "cluster_status"
      )
      .map((s) => ({
        step: s.stepName,
        method: s.methodName,
        status: s.status,
      }));

    let diffs: ProcessorDiff[] = [];
    let compared = false;

    if (listSteps.length >= 2) {
      const firstStep = listSteps[0];
      const lastStep = listSteps[listSteps.length - 1];
      const beforeContent = await readHandleJson(
        context,
        firstStep,
        firstStep.dataHandles[0],
      );
      const afterContent = await readHandleJson(
        context,
        lastStep,
        lastStep.dataHandles[0],
      );
      if (beforeContent && afterContent) {
        diffs = diffProcessors(
          parseProcessorMap(beforeContent.data),
          parseProcessorMap(afterContent.data),
        );
        compared = true;
      }
    }

    const lines = [
      `# Axon Server operation diff — ${context.workflowName}`,
      "",
      `Workflow status: **${context.workflowStatus}**`,
    ];

    if (actions.length > 0) {
      lines.push("", "## Steps executed", "");
      for (const a of actions) {
        lines.push(`- \`${a.step}\` (${a.method}): ${a.status}`);
      }
    }

    if (!compared) {
      lines.push(
        "",
        "Need at least two succeeded `list_processors` snapshots in the workflow run to compute a before/after segment diff.",
      );
    } else if (diffs.length === 0) {
      lines.push(
        "",
        "No processors were reported in the before/after snapshots.",
      );
    } else {
      lines.push(
        "",
        "## Processor segment diff",
        "",
        "| Processor | Segments (before -> after) | Active Threads | Changes |",
        "| --------- | -------------------------- | -------------- | ------- |",
      );
      for (const d of diffs) {
        const changeSummary = d.changes.length === 0
          ? "no segment changes"
          : d.changes.map((c) => {
            if (c.change === "added") {
              return `+seg ${c.segmentId} (${c.afterOwner})`;
            }
            if (c.change === "removed") {
              return `-seg ${c.segmentId} (${c.beforeOwner})`;
            }
            if (c.change === "moved") {
              return `seg ${c.segmentId}: ${c.beforeOwner} -> ${c.afterOwner}`;
            }
            return `seg ${c.segmentId}: 1/${c.beforeOnePartOf} -> 1/${c.afterOnePartOf}`;
          }).join("; ");
        lines.push(
          `| ${
            formatCell(d.processor)
          } | ${d.segmentsBefore} -> ${d.segmentsAfter} | ${d.threadsBefore} -> ${d.threadsAfter} | ${
            formatCell(changeSummary)
          } |`,
        );
      }
    }

    return {
      markdown: lines.join("\n"),
      json: {
        workflowName: context.workflowName,
        workflowRunId: context.workflowRunId,
        workflowStatus: context.workflowStatus,
        compared,
        actions,
        diffs,
      },
    };
  },
};
