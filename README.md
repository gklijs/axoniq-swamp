# @gklijs/axoniq

Operate Axon Server and Axoniq Platform from [swamp](https://github.com/swamp-club/swamp).
The behaviors cover Axon Server administration, the Integration HTTP API for
commands, queries and events, and Axoniq Platform queries.

## Behaviors

### `@gklijs/axoniq/axon-server`

| Method                 | Route                                                                 | Purpose                                            |
| ---------------------- | --------------------------------------------------------------------- | -------------------------------------------------- |
| `cluster_status`       | `GET /v1/cluster`                                                     | nodes in the cluster                               |
| `node_status`          | `GET /v1/public/me`                                                   | this node's configuration and contexts             |
| `list_contexts`        | `GET /v1/public/context`                                              | contexts and their roles                           |
| `create_context`          | `POST /v1/context`                                                    | create a context (EE / multi-context clusters)     |
| `delete_context`          | `DELETE /v1/context/{name}`                                           | delete a context (idempotent on 404)               |
| `context_last_tokens`     | `GET /v2/contexts/lastTokens`                                         | latest global event store token per context        |
| `processor_warnings`      | `GET /v2/processors/warnings`                                         | cluster-wide processor warnings                    |
| `load_balance_strategies` | `GET /v1/processors/loadbalance/strategies`                           | available segment load-balancing strategies        |
| `list_processors`         | `GET /v1/components/{component}/processors`                           | processors for one component                       |
| `wait_processor_state`    | `GET /v1/components/{component}/processors` (polling)                 | wait for `running`, `paused`, or `caught_up`       |
| `pause_processor`         | `PATCH /v1/components/{component}/processors/{processor}/pause`       | pause on all instances                             |
| `start_processor`         | `PATCH /v1/components/{component}/processors/{processor}/start`       | start on all instances                             |
| `split_segment`           | `PATCH .../processors/{processor}/segments/split`                     | split, server picks the pair                       |
| `merge_segment`           | `PATCH .../processors/{processor}/segments/merge`                     | merge, server picks the pair                       |
| `move_segment`            | `PATCH .../processors/{processor}/segments/{segment}/move`            | move a segment to another instance                 |
| `load_balance_processor`  | `PATCH /v1/processors/{processor}/loadbalance`                        | trigger one-off segment load balancing             |
| `set_auto_load_balance`   | `PUT /v1/processors/{processor}/autoloadbalance`                      | configure continuous auto load balancing           |

Processor calls send `context` and `tokenStoreIdentifier` as required query
parameters. `tokenStoreIdentifier` defaults to the processor name.

Mutating methods run a `live` pre-flight check (`server-reachable`) against
`GET /v1/public/me` before mutating state; skip it with
`--skip-check-label live`. Idempotent `GET` requests automatically retry
transient `429`/`502`/`503`/`504` responses with backoff (honoring
`Retry-After`), controlled by the `maxRetries` global argument (default `2`).
The behavior attaches `@gklijs/axoniq/cluster-health` as a default report.

### `@gklijs/axoniq/http-bridge`

| Method            | Route                                      | Purpose                          |
| ----------------- | ------------------------------------------ | -------------------------------- |
| `send_command`    | `POST /v2/commands`                        | dispatch a command               |
| `send_query`      | `POST /v2/queries`                         | dispatch a query                 |
| `publish_event`   | `POST /v2/events`                          | append one or more events        |
| `read_aggregate`  | `GET /v2/aggregates/{id}/events`            | read events for an aggregate     |
| `read_snapshots`  | `GET /v2/aggregates/{id}/snapshots`         | read snapshots for an aggregate  |

Command and query payloads are serialized as `SerializedObject` (`data` is
base64-encoded JSON, `type` defaults to `payloadType`). Responses automatically
decode base64 payloads into UTF-8 JSON (or strings) under `decodedPayload`
(`send_command`, `send_query`) and `decodedPayloads` (`read_aggregate`,
`read_snapshots`) alongside the raw `data`. Commands require a `routingKey`.
Every method accepts an optional per-call `context` override, and
`send_command` / `send_query` accept a per-call `payloadType` override.

### `@gklijs/axoniq/console`

Queries workspaces, the processor overview and dead letters. Axoniq Platform
does not publish a stable REST contract, so the three paths are global
arguments (`contextsPath`, `processorsPath`, `deadLettersPath`) that you can
adjust per environment.

## Setup

Store tokens in a vault and bind them to the behavior. Axon Server accepts the
token in the `AxonIQ-Access-Token` header, so the `token` argument maps to that
header.

```bash
swamp vault put axon axon-admin-token
swamp behavior create @gklijs/axoniq/axon-server axon \
  --global-arg baseUrl=http://localhost:8024 \
  --global-arg 'token=${{ vault.get("axon", "axon-admin-token") }}'

swamp behavior create @gklijs/axoniq/http-bridge axon-bridge \
  --global-arg baseUrl=http://localhost:8024 \
  --global-arg context=default
```

## Usage

Read cluster state and pause a processor:

```bash
swamp behavior run axon cluster_status
swamp behavior run axon pause_processor \
  --input '{"component":"orders","processor":"projection"}'
swamp behavior run axon wait_processor_state \
  --input '{"component":"orders","processor":"projection","state":"paused"}'
```

Append an event and read it back:

```bash
swamp behavior run axon-bridge publish_event --input '{
  "events": [{
    "aggregateId": "order-1",
    "aggregateType": "Order",
    "sequenceNumber": 0,
    "payloadType": "com.example.OrderPlaced",
    "payload": {"orderId": "order-1", "amount": 42}
  }]
}'
swamp behavior run axon-bridge read_aggregate \
  --input '{"aggregateId":"order-1"}'
```

## Workflows

- **`@gklijs/reset-processor`** pauses a processor, waits until all segments
  stop (`wait_processor_state`), waits for a **manual approval** while you
  reset the tokens, then starts it again and confirms it is running.
- **`@gklijs/rebalance-processor`** snapshots processor state before and after
  running `split`, `merge`, or `move`, then refreshes `cluster_status`.
- **`@gklijs/cluster-health-check`** refreshes `node_status`, `list_contexts`,
  `cluster_status`, `context_last_tokens`, and `processor_warnings` (updating
  the `cluster-health` report) and optionally fetches dead letters from an
  `@gklijs/axoniq/console` behavior.

```bash
swamp workflow run @gklijs/reset-processor \
  --input '{"behavior":"axon","component":"orders","processor":"projection"}'
swamp workflow approve @gklijs/reset-processor await-token-reset --resume
```

## Reports, Webhook, Swamp App & Agent Skill

- **`@gklijs/axoniq/cluster-health`** (`scope: "model"`, attached by default to
  `@gklijs/axoniq/axon-server`) summarizes node connectivity, local node and
  context metadata, per-processor event lag (cross-referencing
  `context_last_tokens` with `processor_list` snapshots), cluster-wide processor
  warnings, and the 20 most recent processor actions.
- **`@gklijs/axoniq/operation-diff`** (`scope: "workflow"`) compares the first
  and last `list_processors` snapshots captured during a workflow run (such as
  `@gklijs/rebalance-processor`) and renders a before/after segment diff table
  (`added`, `removed`, `moved`, `resized`).
- **`@gklijs/axoniq/alert-webhook`** (`extensions/webhooks/axoniq_alert.ts`)
  verifies incoming Alertmanager or generic Axoniq JSON webhooks with
  constant-time static token or `hmac-sha256` authentication, echoes
  `{ challenge }` handshakes without enqueuing, and normalizes alert fields
  (`alertName`, `severity`, `component`, `processor`, `context`) so workflows
  can react automatically.
- **`@gklijs/axon-dashboard`** (`extensions/apps/axon-dashboard/`) is an
  interactive Swamp App (`swamp serve`) displaying cluster health, contexts and
  head tokens, streaming processor segment heatmaps with one-click pause, start,
  split, merge, and load-balance controls, dead letters, and recent activity.
  Read views and **Run Health Check** work with any behavior name; direct
  method actions target behaviors named `axon` / `axon-server` and
  `axon-console`.

```bash
swamp report get @gklijs/axoniq/cluster-health --behavior axon
swamp report get @gklijs/axoniq/operation-diff --run <workflow-run-id>
swamp app approve @gklijs/axon-dashboard
```

The extension also bundles the `axoniq-operations` agent skill with operational
guardrails for processor resets, segment rebalancing, load balancing, alert
webhooks, context management, and integration API calls.

## Testing

Unit tests use mocked `fetch` and need no server:

```bash
deno task test
deno task lint
deno task check
```

Integration tests run against a throwaway Axon Server and a connected
`axonserver-connector-java` worker (`integration/worker/`) in Docker (ports
18024 and 18124 by default), exercising live processor pause/start/wait,
segment split/merge/move, and command/query handlers:

```bash
./integration/run.sh
```

Point the tests at an existing server with `AXON_BASE_URL` and
`./integration/run.sh --no-compose`.

## Known limitations

- Axon Server 2026.1.x accepts `metaData` on `POST /v2/events` but does not
  return it on aggregate reads; the integration test therefore checks the
  payload and shape, not metadata round-tripping.
- `split_segment` and `merge_segment` do not take a segment id: the server
  chooses the pair. Use `move_segment` to target a specific segment.
- The Axoniq Platform paths in the `console` behavior are configuration, not a
  published contract. Verify them against your console version.
- Single-context / unlicensed standalone Axon Server rejects `create_context`
  with HTTP 403 (`AXONIQ-1700`).

## License

MIT
