# @gklijs/axoniq

Operate Axon Server and Axoniq Platform from [swamp](https://github.com/swamp-club/swamp).
The models cover Axon Server administration, the Integration HTTP API for
commands, queries and events, and Axoniq Platform queries.

## Behaviors

### `@gklijs/axoniq/axon-server`

| Method             | Route                                                                 | Purpose                                   |
| ------------------ | --------------------------------------------------------------------- | ----------------------------------------- |
| `cluster_status`   | `GET /v1/cluster`                                                     | nodes in the cluster                      |
| `node_status`      | `GET /v1/public/me`                                                   | this node's configuration and contexts    |
| `list_contexts`    | `GET /v1/public/context`                                              | contexts and their roles                  |
| `list_processors`  | `GET /v1/components/{component}/processors`                           | processors for one component              |
| `pause_processor`  | `PATCH /v1/components/{component}/processors/{processor}/pause`       | pause on all instances                    |
| `start_processor`  | `PATCH /v1/components/{component}/processors/{processor}/start`       | start on all instances                    |
| `split_segment`    | `PATCH .../processors/{processor}/segments/split`                     | split, server picks the pair              |
| `merge_segment`    | `PATCH .../processors/{processor}/segments/merge`                     | merge, server picks the pair              |
| `move_segment`     | `PATCH .../processors/{processor}/segments/{segment}/move`            | move a segment to another instance        |

Processor calls send `context` and `tokenStoreIdentifier` as required query
parameters. `tokenStoreIdentifier` defaults to the processor name.

### `@gklijs/axoniq/http-bridge`

| Method            | Route                                      | Purpose                          |
| ----------------- | ------------------------------------------ | -------------------------------- |
| `send_command`    | `POST /v2/commands`                        | dispatch a command               |
| `send_query`      | `POST /v2/queries`                         | dispatch a query                 |
| `publish_event`   | `POST /v2/events`                          | append one or more events        |
| `read_aggregate`  | `GET /v2/aggregates/{id}/events`            | read events for an aggregate     |
| `read_snapshots`  | `GET /v2/aggregates/{id}/snapshots`         | read snapshots for an aggregate  |

Command and query payloads are serialized as `SerializedObject` (`data` is
base64-encoded JSON, `type` defaults to `payloadType`). Commands require a
`routingKey`.

### `@gklijs/axoniq/console`

Queries workspaces, the processor overview and dead letters. Axoniq Platform
does not publish a stable REST contract, so the three paths are global
arguments (`contextsPath`, `processorsPath`, `deadLettersPath`) that you can
adjust per environment.

## Setup

Store tokens in a vault and bind them to the model. Axon Server accepts the
token in the `AxonIQ-Access-Token` header, so the `token` argument maps to that
header.

```bash
swamp vault put axon axon-admin-token
swamp model create @gklijs/axoniq/axon-server axon \
  --global-arg baseUrl=http://localhost:8024 \
  --global-arg 'token=${{ vault.get("axon", "axon-admin-token") }}'

swamp model create @gklijs/axoniq/http-bridge axon-bridge \
  --global-arg baseUrl=http://localhost:8024 \
  --global-arg context=default
```

## Usage

Read cluster state and pause a processor:

```bash
swamp model method run axon cluster_status
swamp model method run axon pause_processor \
  --input '{"component":"orders","processor":"projection"}'
```

Append an event and read it back:

```bash
swamp model method run axon-bridge publish_event --input '{
  "events": [{
    "aggregateId": "order-1",
    "aggregateType": "Order",
    "sequenceNumber": 0,
    "payloadType": "com.example.OrderPlaced",
    "payload": {"orderId": "order-1", "amount": 42}
  }]
}'
swamp model method run axon-bridge read_aggregate \
  --input '{"aggregateId":"order-1"}'
```

## Workflow

`@gklijs/reset-processor` pauses a processor, waits for a **manual approval**
after you reset the tokens, then starts it again. Approve only after the reset;
rejecting leaves the processor paused.

```bash
swamp workflow run reset_processor \
  --input '{"component":"orders","processor":"projection"}'
swamp workflow approve reset_processor await-token-reset
```

## Report

`@gklijs/axoniq/cluster-health` is a model-scope report. It summarizes the
newest `cluster` snapshot and the 20 most recent processor actions stored for
the model definition.

```bash
swamp report list @gklijs/axoniq/cluster-health
```

## Testing

Unit tests use mocked `fetch` and need no server:

```bash
deno test --allow-all extensions/
```

Integration tests run against a throwaway Axon Server in Docker (ports 18024
and 18124 by default):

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
- The Axoniq Platform paths in the `console` model are configuration, not a
  published contract. Verify them against your console version.
- Processor operations require a connected application that owns the processor;
  against an idle server they return `AXONIQ-2800` (HTTP 404).

## License

MIT
