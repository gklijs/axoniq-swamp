import type { DataRecord } from "@swamp-club/app-sdk";

export interface ClusterNode {
  name: string;
  host: string;
  connected: boolean | null;
  version: string;
}

export interface ContextInfo {
  name: string;
  leader: string | null;
  lastToken: number | null;
  dcb: boolean;
}

export interface SegmentView {
  segmentId: number;
  clientId: string;
  onePartOf: number | null;
  caughtUp: boolean;
  replaying: boolean;
  tokenPosition: number | null;
  lag: number | null;
  errorState: string;
}

export interface ProcessorView {
  component: string;
  context: string;
  name: string;
  tokenStoreIdentifier: string;
  mode: string;
  activeThreads: number;
  canPause: boolean;
  canPlay: boolean;
  canSplit: boolean;
  canMerge: boolean;
  freeThreadInstances: string[];
  segments: SegmentView[];
  maxLag: number | null;
}

export interface ActionView {
  id: string;
  action: string;
  component: string;
  processor: string;
  status: number | null;
  createdAt: string;
}

export interface DeadLetterView {
  id: string;
  processor: string;
  messageType: string;
  cause: string;
  timestamp: string;
}

export interface AxonDashboardState {
  nodes: ClusterNode[];
  connectedNodes: number;
  localNode: { name: string; initialized: boolean | null } | null;
  contexts: ContextInfo[];
  lastTokens: Record<string, number>;
  processors: ProcessorView[];
  maxLag: number | null;
  warnings: unknown[];
  actions: ActionView[];
  deadLetters: DeadLetterView[];
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function newest(records: DataRecord[]): DataRecord | undefined {
  return [...records].sort((a, b) => {
    const t = b.createdAt.localeCompare(a.createdAt);
    return t !== 0 ? t : b.version - a.version;
  })[0];
}

export function buildModelDataPredicate(
  modelId: string,
  modelType: string,
): string {
  return `modelId == ${JSON.stringify(modelId)} && modelType == ${
    JSON.stringify(modelType)
  } && lifecycle != "deleted"`;
}

export function buildDashboardState(
  axonRecords: DataRecord[],
  consoleRecords: DataRecord[] = [],
): AxonDashboardState {
  const clusterRec = newest(
    axonRecords.filter((r) => r.specName === "cluster" && r.name === "cluster"),
  );
  const meRec = newest(
    axonRecords.filter((r) => r.specName === "cluster" && r.name === "me"),
  );
  const contextsRec = newest(
    axonRecords.filter((r) => r.specName === "cluster" && r.name === "contexts"),
  );
  const tokensRec = newest(
    axonRecords.filter((r) => r.specName === "context_tokens"),
  );
  const warningsRec = newest(
    axonRecords.filter((r) => r.specName === "processor_warnings"),
  );

  // Cluster nodes
  const nodes: ClusterNode[] = [];
  const rawNodes = clusterRec?.attributes?.data;
  if (Array.isArray(rawNodes)) {
    for (const item of rawNodes) {
      const obj = asObject(item);
      if (!obj) continue;
      nodes.push({
        name: typeof obj.name === "string"
          ? obj.name
          : typeof obj.nodeName === "string"
          ? obj.nodeName
          : "unknown",
        host: typeof obj.hostName === "string"
          ? obj.hostName
          : typeof obj.hostname === "string"
          ? obj.hostname
          : "-",
        connected: typeof obj.connected === "boolean" ? obj.connected : null,
        version: typeof obj.version === "string" ? obj.version : "-",
      });
    }
  }
  const connectedNodes = nodes.filter((n) => n.connected === true).length;

  // Local node
  let localNode: { name: string; initialized: boolean | null } | null = null;
  const rawMe = asObject(meRec?.attributes?.data);
  if (rawMe) {
    localNode = {
      name: typeof rawMe.name === "string" ? rawMe.name : "unknown",
      initialized: typeof rawMe.initialized === "boolean"
        ? rawMe.initialized
        : null,
    };
  }

  // Last tokens
  const lastTokens: Record<string, number> = {};
  const rawTokens = asObject(tokensRec?.attributes?.data);
  if (rawTokens) {
    for (const [k, v] of Object.entries(rawTokens)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        lastTokens[k] = v;
      }
    }
  }

  // Contexts
  const contexts: ContextInfo[] = [];
  const rawContexts = contextsRec?.attributes?.data;
  if (Array.isArray(rawContexts)) {
    for (const item of rawContexts) {
      const obj = asObject(item);
      if (!obj || typeof obj.context !== "string") continue;
      contexts.push({
        name: obj.context,
        leader: typeof obj.leader === "string" ? obj.leader : null,
        lastToken: typeof lastTokens[obj.context] === "number"
          ? lastTokens[obj.context]
          : null,
        dcb: obj.dcbContext === true,
      });
    }
  }

  // Processors (latest per component.context artifact)
  const procByArtifact = new Map<string, DataRecord>();
  for (const r of axonRecords.filter((x) => x.specName === "processor_list")) {
    const existing = procByArtifact.get(r.name);
    if (
      !existing ||
      r.createdAt.localeCompare(existing.createdAt) > 0 ||
      (r.createdAt === existing.createdAt && r.version > existing.version)
    ) {
      procByArtifact.set(r.name, r);
    }
  }

  const processors: ProcessorView[] = [];
  let overallMaxLag: number | null = null;

  for (const rec of procByArtifact.values()) {
    const component = typeof rec.attributes.component === "string"
      ? rec.attributes.component
      : rec.name;
    const ctx = typeof rec.attributes.context === "string"
      ? rec.attributes.context
      : "default";
    const headToken = typeof lastTokens[ctx] === "number"
      ? lastTokens[ctx]
      : null;
    const list = rec.attributes.data;
    if (!Array.isArray(list)) continue;

    for (const item of list) {
      const p = asObject(item);
      if (!p) continue;
      const name = typeof p.name === "string" ? p.name : "unknown";
      const tokenStoreIdentifier = typeof p.tokenStoreIdentifier === "string"
        ? p.tokenStoreIdentifier
        : name;
      const rawTrackers = Array.isArray(p.trackers) ? p.trackers : [];
      const segments: SegmentView[] = [];
      let procMaxLag: number | null = headToken !== null && rawTrackers.length > 0
        ? 0
        : null;

      for (const rawT of rawTrackers) {
        const t = asObject(rawT);
        if (!t || typeof t.segmentId !== "number") continue;
        const pos = typeof t.tokenPosition === "number"
          ? t.tokenPosition
          : null;
        const lag = headToken !== null && headToken >= 0 && pos !== null
          ? Math.max(0, headToken - pos)
          : null;
        if (lag !== null) {
          procMaxLag = procMaxLag === null ? lag : Math.max(procMaxLag, lag);
          overallMaxLag = overallMaxLag === null
            ? lag
            : Math.max(overallMaxLag, lag);
        }
        segments.push({
          segmentId: t.segmentId,
          clientId: typeof t.clientId === "string" ? t.clientId : "unassigned",
          onePartOf: typeof t.onePartOf === "number" ? t.onePartOf : null,
          caughtUp: t.caughtUp === true,
          replaying: t.replaying === true,
          tokenPosition: pos,
          lag,
          errorState: typeof t.errorState === "string" ? t.errorState : "",
        });
      }
      segments.sort((a, b) => a.segmentId - b.segmentId);

      processors.push({
        component,
        context: ctx,
        name,
        tokenStoreIdentifier,
        mode: typeof p.mode === "string" ? p.mode : "Unknown",
        activeThreads: typeof p.activeThreads === "number"
          ? p.activeThreads
          : 0,
        canPause: p.canPause === true,
        canPlay: p.canPlay === true,
        canSplit: p.canSplit === true,
        canMerge: p.canMerge === true,
        freeThreadInstances: Array.isArray(p.freeThreadInstances)
          ? p.freeThreadInstances.filter((x): x is string =>
            typeof x === "string"
          )
          : [],
        segments,
        maxLag: procMaxLag,
      });
    }
  }
  processors.sort((a, b) =>
    `${a.component}.${a.name}`.localeCompare(`${b.component}.${b.name}`)
  );

  // Warnings
  const warnings = Array.isArray(warningsRec?.attributes?.data)
    ? warningsRec.attributes.data
    : [];

  // Recent actions
  const actions: ActionView[] = axonRecords
    .filter((r) => r.specName === "processor_state")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 20)
    .map((r) => ({
      id: `${r.id}-${r.version}`,
      action: typeof r.attributes.action === "string"
        ? r.attributes.action
        : "unknown",
      component: typeof r.attributes.component === "string"
        ? r.attributes.component
        : "-",
      processor: typeof r.attributes.processor === "string"
        ? r.attributes.processor
        : "-",
      status: typeof r.attributes.status === "number"
        ? r.attributes.status
        : null,
      createdAt: r.createdAt,
    }));

  // Dead letters from @gklijs/axoniq/console
  const dlqRec = newest(
    consoleRecords.filter((r) =>
      r.specName === "platform_state" && r.name === "dead-letters"
    ),
  );
  const deadLetters: DeadLetterView[] = [];
  const rawDlq = dlqRec?.attributes?.data;
  const dlqItems = Array.isArray(rawDlq)
    ? rawDlq
    : Array.isArray(asObject(rawDlq)?.entries)
    ? (asObject(rawDlq)?.entries as unknown[])
    : Array.isArray(asObject(rawDlq)?.items)
    ? (asObject(rawDlq)?.items as unknown[])
    : [];
  for (let i = 0; i < dlqItems.length; i++) {
    const item = asObject(dlqItems[i]);
    if (!item) continue;
    deadLetters.push({
      id: typeof item.id === "string"
        ? item.id
        : typeof item.messageIdentifier === "string"
        ? item.messageIdentifier
        : String(i + 1),
      processor: typeof item.processor === "string"
        ? item.processor
        : typeof item.processingGroup === "string"
        ? item.processingGroup
        : "-",
      messageType: typeof item.messageType === "string"
        ? item.messageType
        : typeof item.payloadType === "string"
        ? item.payloadType
        : "-",
      cause: typeof item.cause === "string"
        ? item.cause
        : typeof item.diagnostics === "string"
        ? item.diagnostics
        : "-",
      timestamp: typeof item.timestamp === "string"
        ? item.timestamp
        : typeof item.lastTouched === "string"
        ? item.lastTouched
        : "-",
    });
  }

  return {
    nodes,
    connectedNodes,
    localNode,
    contexts,
    lastTokens,
    processors,
    maxLag: overallMaxLag,
    warnings,
    actions,
    deadLetters,
  };
}
