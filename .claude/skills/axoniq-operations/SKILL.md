---
name: axoniq-operations
description: >
  Operational runbooks and guardrails for operating Axon Server and Axoniq
  Platform with @gklijs/axoniq behaviors, workflows, and the cluster-health
  report. Use when managing Axon Server clusters, contexts, streaming event
  processors, segments, dead letters, or dispatching commands/queries/events
  through the HTTP integration API.
---

# Operating Axon Server and Axoniq Platform with `@gklijs/axoniq`

Use this skill when running or automating Axon Server administration, HTTP
integration calls, or Axoniq Platform queries through `@gklijs/axoniq`.

## Choosing the Right Behavior

| Behavior                       | Use for                                                                            |
| ------------------------------ | ---------------------------------------------------------------------------------- |
| `@gklijs/axoniq/axon-server`   | Cluster/node/context status, context create/delete, processor pause/start/wait/warnings/load-balance, segment split/merge/move, head tokens |
| `@gklijs/axoniq/http-bridge`   | Dispatching commands and queries, appending events, reading aggregate events/snapshots (with automatic base64 payload decoding) |
| `@gklijs/axoniq/console`       | Querying Axoniq Platform workspaces, processor overviews, and dead-letter queues   |

Keep tokens in a Swamp vault and reference them via `${{ vault.get(...) }}` in
the behavior definition. Never pass raw tokens in CLI flags or workflow inputs.

## Safe Processor Lifecycle Runbooks

### Resetting a Streaming Event Processor

Never reset tokens while a processor still has claimed segments. Prefer the
bundled `@gklijs/reset-processor` workflow, which enforces the safe sequence:

1. `pause_processor` on all instances
2. `wait_processor_state` (`state: paused`) to confirm `activeThreads == 0`
3. Manual approval gate (`await-token-reset`) while the operator resets tokens
4. `start_processor`
5. `wait_processor_state` (`state: running`) to confirm segments are active

```bash
swamp workflow run @gklijs/reset-processor \
  --input '{"behavior":"axon","component":"orders","processor":"projection"}'
swamp workflow approve @gklijs/reset-processor await-token-reset --resume
```

### Rebalancing Segments

- Always inspect `list_processors` first to see current `trackers`, `onePartOf`,
  and `freeThreadInstances`.
- `split_segment` and `merge_segment` let Axon Server pick the segment pair;
  only `move_segment` targets a specific `segment` id and `target` client id.
- Use `@gklijs/rebalance-processor` to record before/after snapshots alongside
  the operation:

```bash
swamp workflow run @gklijs/rebalance-processor \
  --input '{"behavior":"axon","component":"orders","processor":"projection","operation":"split"}'
```

### `tokenStoreIdentifier` and `context`

- Processor operations require both `context` (defaults to the behavior's global
  `context`) and `tokenStoreIdentifier` (defaults to `processor`).
- If an application configures a custom token store identifier, pass
  `tokenStoreIdentifier` explicitly or Axon Server returns HTTP 404
  (`AXONIQ-2800`).

## Pre-Flight Checks and Retries

- Mutating methods on `@gklijs/axoniq/axon-server` (`create_context`,
  `delete_context`, `pause_processor`, `start_processor`, `split_segment`,
  `merge_segment`, `move_segment`, `load_balance_processor`,
  `set_auto_load_balance`) run the `server-reachable` pre-flight check
  (`labels: ["live"]`) against `GET /v1/public/me`. Skip it offline with
  `--skip-check-label live`.
- Idempotent `GET` requests automatically retry transient `429`/`502`/`503`/`504`
  responses with backoff (honoring `Retry-After`), controlled by `maxRetries`
  (default `2`). Non-idempotent `POST`/`PATCH`/`DELETE` calls never auto-retry.

## Context Management Cautions

- Deleting a context removes its event store files by default. Pass
  `preserveEventStore: true` to `delete_context` whenever you might need to
  re-attach or inspect event store files later.
- `delete_context` treats HTTP 404 as an idempotent success.
- Single-context / unlicensed standalone servers reject `create_context` with
  HTTP 403 (`AXONIQ-1700`).

## Dispatching Commands, Queries, and Events

- `send_command` requires a non-empty `routingKey` and wraps payloads in a
  base64 `SerializedObject` (`type` defaults to `payloadType`, overridable per
  call).
- Every `@gklijs/axoniq/http-bridge` method accepts an optional per-call
  `context` override without recreating the behavior definition.

## Health Reporting, Diffs, Webhooks, and Dashboard

- `@gklijs/axoniq/cluster-health` is attached by default to
  `@gklijs/axoniq/axon-server`. Run `@gklijs/cluster-health-check` (which
  collects `cluster_status`, `node_status`, `list_contexts`,
  `context_last_tokens`, and `processor_warnings`), then inspect the report for
  node connectivity, per-processor event lag, warnings, and recent actions:

```bash
swamp report get @gklijs/axoniq/cluster-health --behavior axon
```

- After running `@gklijs/rebalance-processor`, inspect the before/after segment
  diff with `@gklijs/axoniq/operation-diff`:

```bash
swamp report get @gklijs/axoniq/operation-diff --run <workflow-run-id>
```

- Use `@gklijs/axoniq/alert-webhook` to receive Alertmanager or Axoniq alert
  webhooks (configure `secret` via vault and `mode: "hmac-sha256"` or
  `"token"`).
- Approve `@gklijs/axon-dashboard` (`swamp app approve @gklijs/axon-dashboard`)
  to operate Axon Server clusters and segments visually in `swamp serve`.
