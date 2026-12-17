import { useEffect, useMemo, useState } from "react";
import {
  useDataChanges,
  useMethodRun,
  useRequest,
  useSwamp,
  useWorkflowRun,
} from "@swamp-club/app-sdk/react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
} from "@swamp-club/ui";
import {
  buildDashboardState,
  buildModelDataPredicate,
  type ProcessorView,
} from "./axon/state.ts";

function MetricCard({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string | number;
  hint?: string;
  tone?: "ok" | "warn" | "danger";
}) {
  const toneClass = tone === "danger"
    ? "text-[var(--swamp-danger)]"
    : tone === "warn"
    ? "text-[var(--swamp-warning)]"
    : tone === "ok"
    ? "text-[var(--swamp-success)]"
    : "text-foreground";

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardDescription className="text-xs uppercase tracking-wide">
          {label}
        </CardDescription>
        <div className={`text-2xl font-bold tabular-nums ${toneClass}`}>
          {value}
        </div>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </CardHeader>
    </Card>
  );
}

const METHOD_ENABLED_AXON_NAMES = new Set(["axon", "axon-server"]);
const METHOD_ENABLED_CONSOLE_NAMES = new Set(["axon-console"]);

export function App() {
  const { app, connected } = useSwamp();
  const [selectedAxon, setSelectedAxon] = useState<string>("");
  const [selectedConsole, setSelectedConsole] = useState<string>("");
  const [componentQuery, setComponentQuery] = useState<string>("");
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const modelsReq = useRequest("model.search", {});
  const axonModels = useMemo(
    () =>
      (modelsReq.data?.data.results ?? []).filter(
        (m) => m.type === "@gklijs/axoniq/axon-server",
      ),
    [modelsReq.data],
  );
  const consoleModels = useMemo(
    () =>
      (modelsReq.data?.data.results ?? []).filter(
        (m) => m.type === "@gklijs/axoniq/console",
      ),
    [modelsReq.data],
  );

  useEffect(() => {
    if (!selectedAxon && axonModels.length > 0) {
      setSelectedAxon(axonModels[0].name);
    }
  }, [axonModels, selectedAxon]);

  useEffect(() => {
    if (!selectedConsole && consoleModels.length > 0) {
      setSelectedConsole(consoleModels[0].name);
    }
  }, [consoleModels, selectedConsole]);

  const selectedAxonModel = useMemo(
    () => axonModels.find((m) => m.name === selectedAxon) ?? null,
    [axonModels, selectedAxon],
  );
  const selectedConsoleModel = useMemo(
    () => consoleModels.find((m) => m.name === selectedConsole) ?? null,
    [consoleModels, selectedConsole],
  );

  const axonDataReq = useRequest(
    "data.query",
    {
      predicate: selectedAxonModel
        ? buildModelDataPredicate(
          selectedAxonModel.id,
          "@gklijs/axoniq/axon-server",
        )
        : "false",
      limit: 200,
    },
    { enabled: selectedAxonModel !== null },
  );

  const consoleDataReq = useRequest(
    "data.query",
    {
      predicate: selectedConsoleModel
        ? buildModelDataPredicate(
          selectedConsoleModel.id,
          "@gklijs/axoniq/console",
        )
        : "false",
      limit: 50,
    },
    { enabled: selectedConsoleModel !== null },
  );

  const runsReq = useRequest("workflow.run.search", {
    workflows: [
      "@gklijs/cluster-health-check",
      "@gklijs/rebalance-processor",
      "@gklijs/reset-processor",
    ],
    limit: 15,
  });

  const watchedBehaviors = useMemo(
    () => [selectedAxon, selectedConsole].filter((s) => s.length > 0),
    [selectedAxon, selectedConsole],
  );
  const { version } = useDataChanges({
    behaviors: watchedBehaviors,
    enabled: watchedBehaviors.length > 0,
  });

  useEffect(() => {
    if (version > 0) {
      axonDataReq.refetch();
      if (selectedConsole) consoleDataReq.refetch();
      runsReq.refetch();
    }
  }, [version]);

  const method = useMethodRun();
  const healthRun = useWorkflowRun();

  const state = useMemo(
    () =>
      buildDashboardState(
        axonDataReq.data?.data.results ?? [],
        consoleDataReq.data?.data.results ?? [],
      ),
    [axonDataReq.data, consoleDataReq.data],
  );

  const healthDisabled = app.local || !selectedAxon || busyAction !== null;
  const axonMethodsAllowed = METHOD_ENABLED_AXON_NAMES.has(selectedAxon);
  const consoleMethodsAllowed = METHOD_ENABLED_CONSOLE_NAMES.has(
    selectedConsole,
  );
  const writesDisabled = healthDisabled || !axonMethodsAllowed;

  async function runHealthCheck() {
    if (!selectedAxon) return;
    setBusyAction("health");
    try {
      await healthRun.start({
        workflowIdOrName: "@gklijs/cluster-health-check",
        inputs: {
          behavior: selectedAxon,
          ...(selectedConsole ? { consoleBehavior: selectedConsole } : {}),
        },
      });
      toast.success("Cluster health check finished");
      axonDataReq.refetch();
      if (selectedConsole) consoleDataReq.refetch();
      runsReq.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function inspectComponent() {
    const comp = componentQuery.trim();
    if (!selectedAxon || !comp) return;
    setBusyAction(`list:${comp}`);
    try {
      await method.run({
        modelIdOrName: selectedAxon,
        methodName: "list_processors",
        inputs: { component: comp },
      });
      toast.success(`Loaded processors for ${comp}`);
      axonDataReq.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function runProcessorMethod(
    proc: ProcessorView,
    methodName:
      | "pause_processor"
      | "start_processor"
      | "split_segment"
      | "merge_segment"
      | "load_balance_processor",
  ) {
    if (!selectedAxon) return;
    setBusyAction(`${methodName}:${proc.name}`);
    try {
      const inputs = methodName === "load_balance_processor"
        ? {
          processor: proc.name,
          context: proc.context,
          tokenStoreIdentifier: proc.tokenStoreIdentifier,
          strategy: "threadNumber",
        }
        : {
          component: proc.component,
          processor: proc.name,
          context: proc.context,
          tokenStoreIdentifier: proc.tokenStoreIdentifier,
        };
      await method.run({
        modelIdOrName: selectedAxon,
        methodName,
        inputs,
      });
      await method.run({
        modelIdOrName: selectedAxon,
        methodName: "list_processors",
        inputs: { component: proc.component, context: proc.context },
      });
      toast.success(`${methodName} completed for ${proc.name}`);
      axonDataReq.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function refreshDeadLetters() {
    if (!selectedConsole) return;
    setBusyAction("dlq");
    try {
      await method.run({
        modelIdOrName: selectedConsole,
        methodName: "dead_letters",
        inputs: { limit: 50 },
      });
      toast.success("Refreshed dead letters");
      consoleDataReq.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  const disconnectedCount = state.nodes.length - state.connectedNodes;

  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-5 p-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">{app.title}</h1>
          <p className="text-xs text-muted-foreground">
            Axon Server cluster health, streaming processor segments, and dead
            letters
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {axonModels.length > 0 && (
            <Select value={selectedAxon} onValueChange={setSelectedAxon}>
              <SelectTrigger className="w-48">
                <SelectValue placeholder="Axon Server behavior" />
              </SelectTrigger>
              <SelectContent>
                {axonModels.map((m) => (
                  <SelectItem key={m.id} value={m.name}>
                    {m.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Button
            size="sm"
            disabled={healthDisabled || healthRun.following}
            onClick={runHealthCheck}
          >
            {healthRun.following ? "Refreshing…" : "Run Health Check"}
          </Button>
          <Badge variant={connected ? "default" : "secondary"}>
            {connected ? "Connected" : "Reconnecting"}
          </Badge>
        </div>
      </header>

      {app.local && (
        <Alert>
          <AlertTitle>Read-only local dashboard</AlertTitle>
          <AlertDescription>
            Method and workflow actions require <code>swamp serve</code>. Stored
            snapshots are still visible below.
          </AlertDescription>
        </Alert>
      )}

      {!app.local && selectedAxon && !axonMethodsAllowed && (
        <Alert>
          <AlertTitle>Direct processor actions limited to default names</AlertTitle>
          <AlertDescription>
            Read views and <strong>Run Health Check</strong> work for{" "}
            <code>{selectedAxon}</code>. Direct processor controls require a
            behavior named <code>axon</code> or <code>axon-server</code>.
          </AlertDescription>
        </Alert>
      )}

      {axonModels.length === 0 && !modelsReq.loading && (
        <Alert>
          <AlertTitle>No Axon Server behavior configured</AlertTitle>
          <AlertDescription>
            Create a behavior of type{" "}
            <code>@gklijs/axoniq/axon-server</code> to populate this dashboard.
          </AlertDescription>
        </Alert>
      )}

      <section className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <MetricCard
          label="Cluster Nodes"
          value={state.nodes.length > 0
            ? `${state.connectedNodes}/${state.nodes.length}`
            : "–"}
          hint={state.localNode ? `Local: ${state.localNode.name}` : undefined}
          tone={state.nodes.length === 0
            ? undefined
            : disconnectedCount > 0
            ? "danger"
            : "ok"}
        />
        <MetricCard
          label="Tracked Processors"
          value={state.processors.length}
          hint={`${state.contexts.length} context(s)`}
        />
        <MetricCard
          label="Max Event Lag"
          value={state.maxLag === null ? "–" : state.maxLag}
          hint="Head token minus segment token"
          tone={state.maxLag === null
            ? undefined
            : state.maxLag > 0
            ? "warn"
            : "ok"}
        />
        <MetricCard
          label="Warnings / DLQ"
          value={`${state.warnings.length} / ${state.deadLetters.length}`}
          tone={state.warnings.length > 0 || state.deadLetters.length > 0
            ? "warn"
            : "ok"}
        />
      </section>

      {state.warnings.length > 0 && (
        <Alert variant="destructive">
          <AlertTitle>
            {state.warnings.length} cluster processor warning group(s)
          </AlertTitle>
          <AlertDescription>
            <pre className="mt-1 max-h-40 overflow-auto text-xs">
              {JSON.stringify(state.warnings, null, 2)}
            </pre>
          </AlertDescription>
        </Alert>
      )}

      <Tabs defaultValue="processors">
        <TabsList>
          <TabsTrigger value="processors">
            Processors ({state.processors.length})
          </TabsTrigger>
          <TabsTrigger value="cluster">
            Cluster &amp; Contexts ({state.nodes.length})
          </TabsTrigger>
          <TabsTrigger value="dlq">
            Dead Letters ({state.deadLetters.length})
          </TabsTrigger>
          <TabsTrigger value="activity">
            Activity ({state.actions.length})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="processors" className="mt-4 flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="w-64"
              placeholder="Component name (e.g. orders)"
              value={componentQuery}
              onChange={(e) => setComponentQuery(e.target.value)}
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={writesDisabled || componentQuery.trim().length === 0}
              onClick={inspectComponent}
            >
              Fetch Component Processors
            </Button>
          </div>

          {state.processors.length === 0 ? (
            <Card>
              <CardContent className="p-6 text-sm text-muted-foreground">
                No processor snapshots stored yet. Fetch a component above or
                run <code>list_processors</code> on{" "}
                <code>{selectedAxon || "your axon-server behavior"}</code>.
              </CardContent>
            </Card>
          ) : (
            state.processors.map((proc) => (
              <Card key={`${proc.component}.${proc.context}.${proc.name}`}>
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-3">
                  <div>
                    <CardTitle className="text-base">
                      {proc.component}.{proc.name}
                    </CardTitle>
                    <CardDescription>
                      context: {proc.context} · mode: {proc.mode} · threads:{" "}
                      {proc.activeThreads} · max lag:{" "}
                      {proc.maxLag === null ? "–" : proc.maxLag}
                    </CardDescription>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={writesDisabled || !proc.canPause}
                      onClick={() => runProcessorMethod(proc, "pause_processor")}
                    >
                      Pause
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={writesDisabled || !proc.canPlay}
                      onClick={() => runProcessorMethod(proc, "start_processor")}
                    >
                      Start
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={writesDisabled || !proc.canSplit}
                      onClick={() => runProcessorMethod(proc, "split_segment")}
                    >
                      Split
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={writesDisabled || !proc.canMerge}
                      onClick={() => runProcessorMethod(proc, "merge_segment")}
                    >
                      Merge
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={writesDisabled}
                      onClick={() =>
                        runProcessorMethod(proc, "load_balance_processor")}
                    >
                      Load Balance
                    </Button>
                  </div>
                </CardHeader>
                <Separator />
                <CardContent className="pt-4">
                  {proc.segments.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      No active segments claimed (processor paused or idle).
                    </p>
                  ) : (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                      {proc.segments.map((seg) => {
                        const statusLabel = seg.errorState
                          ? "Error"
                          : seg.replaying
                          ? "Replaying"
                          : seg.caughtUp
                          ? "Caught Up"
                          : "Catching Up";
                        const badgeStyle = seg.errorState
                          ? "bg-[var(--swamp-danger)] text-primary-foreground"
                          : seg.replaying || !seg.caughtUp
                          ? "bg-[var(--swamp-warning)] text-primary-foreground"
                          : "bg-[var(--swamp-success)] text-primary-foreground";
                        return (
                          <div
                            key={seg.segmentId}
                            className="flex flex-col gap-1 rounded-md border p-3 text-xs"
                          >
                            <div className="flex items-center justify-between">
                              <span className="font-semibold">
                                Segment {seg.segmentId}
                                {seg.onePartOf ? ` (1/${seg.onePartOf})` : ""}
                              </span>
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${badgeStyle}`}
                              >
                                {statusLabel}
                              </span>
                            </div>
                            <span className="truncate text-muted-foreground">
                              Owner: {seg.clientId}
                            </span>
                            <span className="tabular-nums text-muted-foreground">
                              Token: {seg.tokenPosition ?? "–"} · Lag:{" "}
                              {seg.lag ?? "–"}
                            </span>
                            {seg.errorState && (
                              <span className="text-[var(--swamp-danger)]">
                                {seg.errorState}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </CardContent>
              </Card>
            ))
          )}
        </TabsContent>

        <TabsContent value="cluster" className="mt-4 grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Cluster Nodes</CardTitle>
            </CardHeader>
            <CardContent>
              {state.nodes.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No cluster snapshot recorded yet.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Node</TableHead>
                      <TableHead>Host</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Version</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {state.nodes.map((node) => (
                      <TableRow key={node.name}>
                        <TableCell className="font-medium">
                          {node.name}
                        </TableCell>
                        <TableCell>{node.host}</TableCell>
                        <TableCell>
                          <Badge
                            variant={node.connected === false
                              ? "destructive"
                              : "secondary"}
                          >
                            {node.connected === null
                              ? "unknown"
                              : node.connected
                              ? "connected"
                              : "disconnected"}
                          </Badge>
                        </TableCell>
                        <TableCell>{node.version}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Contexts &amp; Head Tokens</CardTitle>
            </CardHeader>
            <CardContent>
              {state.contexts.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No context snapshot recorded yet.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Context</TableHead>
                      <TableHead>DCB</TableHead>
                      <TableHead className="text-right">Last Token</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {state.contexts.map((c) => (
                      <TableRow key={c.name}>
                        <TableCell className="font-medium">{c.name}</TableCell>
                        <TableCell>{c.dcb ? "yes" : "no"}</TableCell>
                        <TableCell className="text-right tabular-nums">
                          {c.lastToken ?? "–"}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="dlq" className="mt-4 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            {consoleModels.length > 0 ? (
              <Select
                value={selectedConsole}
                onValueChange={setSelectedConsole}
              >
                <SelectTrigger className="w-56">
                  <SelectValue placeholder="Console behavior" />
                </SelectTrigger>
                <SelectContent>
                  {consoleModels.map((m) => (
                    <SelectItem key={m.id} value={m.name}>
                      {m.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <p className="text-sm text-muted-foreground">
                Add an <code>@gklijs/axoniq/console</code> behavior to inspect
                dead letters.
              </p>
            )}
            <Button
              size="sm"
              variant="secondary"
              disabled={app.local || !selectedConsole ||
                !consoleMethodsAllowed || busyAction !== null}
              onClick={refreshDeadLetters}
            >
              Refresh Dead Letters
            </Button>
          </div>
          <Card>
            <CardContent className="pt-4">
              {state.deadLetters.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No dead-letter entries recorded.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Processor</TableHead>
                      <TableHead>Message Type</TableHead>
                      <TableHead>Cause</TableHead>
                      <TableHead>Timestamp</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {state.deadLetters.map((dl) => (
                      <TableRow key={dl.id}>
                        <TableCell className="font-medium">
                          {dl.processor}
                        </TableCell>
                        <TableCell>{dl.messageType}</TableCell>
                        <TableCell className="max-w-xs truncate">
                          {dl.cause}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {dl.timestamp}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="activity" className="mt-4 grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Recent Processor Actions</CardTitle>
            </CardHeader>
            <CardContent>
              {state.actions.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No processor actions recorded yet.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Action</TableHead>
                      <TableHead>Target</TableHead>
                      <TableHead>HTTP</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {state.actions.map((a) => (
                      <TableRow key={a.id}>
                        <TableCell className="font-medium">
                          {a.action}
                        </TableCell>
                        <TableCell>
                          {a.component}.{a.processor}
                        </TableCell>
                        <TableCell className="tabular-nums">
                          {a.status ?? "–"}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Recent Workflow Runs</CardTitle>
            </CardHeader>
            <CardContent>
              {(runsReq.data?.data.results ?? []).length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No workflow runs recorded yet.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Workflow</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(runsReq.data?.data.results ?? []).map((r) => (
                      <TableRow key={r.runId}>
                        <TableCell className="font-medium">
                          {r.workflowName}
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant={r.status === "failed"
                              ? "destructive"
                              : "secondary"}
                          >
                            {r.status}
                          </Badge>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </main>
  );
}
