package io.axoniq.swamp;

import com.google.protobuf.ByteString;
import com.sun.net.httpserver.HttpServer;
import io.axoniq.axonserver.connector.AxonServerConnection;
import io.axoniq.axonserver.connector.AxonServerConnectionFactory;
import io.axoniq.axonserver.connector.Registration;
import io.axoniq.axonserver.connector.control.ProcessorInstructionHandler;
import io.axoniq.axonserver.connector.impl.ServerAddress;
import io.axoniq.axonserver.connector.query.QueryDefinition;
import io.axoniq.axonserver.grpc.SerializedObject;
import io.axoniq.axonserver.grpc.command.CommandResponse;
import io.axoniq.axonserver.grpc.control.EventProcessorInfo;
import io.axoniq.axonserver.grpc.query.QueryResponse;

import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

/**
 * Minimal Axon Server Connector worker for Docker integration tests.
 *
 * Connects two client instances of component "orders" to Axon Server,
 * registers a streaming event processor ("projection") supporting pause, start,
 * split, merge and move instructions, and registers PingCommand / PingQuery
 * handlers so every REST and integration-API method can be tested end to end.
 */
public final class TestWorker {

    private static final String COMPONENT = "orders";
    private static final String PROCESSOR = "projection";
    private static final String TOKEN_STORE = "projection";

    private static final class Segment {
        final int id;
        int onePartOf;
        String owner; // null when released/paused

        Segment(int id, int onePartOf, String owner) {
            this.id = id;
            this.onePartOf = onePartOf;
            this.owner = owner;
        }
    }

    private static final class SharedProcessorState {
        final Map<Integer, Segment> segments = new ConcurrentHashMap<>();
        final Map<String, Boolean> running = new ConcurrentHashMap<>();
        final List<String> instances = new ArrayList<>();

        synchronized void init(String inst1, String inst2) {
            instances.add(inst1);
            instances.add(inst2);
            running.put(inst1, true);
            running.put(inst2, true);
            segments.put(0, new Segment(0, 2, inst1));
            segments.put(1, new Segment(1, 2, inst2));
        }

        synchronized EventProcessorInfo infoFor(String instanceId) {
            boolean isRunning = running.getOrDefault(instanceId, false);
            EventProcessorInfo.Builder b = EventProcessorInfo.newBuilder()
                    .setProcessorName(PROCESSOR)
                    .setMode("Tracking")
                    .setTokenStoreIdentifier(TOKEN_STORE)
                    .setIsStreamingProcessor(true)
                    .setRunning(isRunning)
                    .setError(false);

            int active = 0;
            if (isRunning) {
                List<Segment> owned = segments.values().stream()
                        .filter(s -> instanceId.equals(s.owner))
                        .sorted(Comparator.comparingInt(s -> s.id))
                        .toList();
                for (Segment s : owned) {
                    active++;
                    b.addSegmentStatus(EventProcessorInfo.SegmentStatus.newBuilder()
                            .setSegmentId(s.id)
                            .setCaughtUp(true)
                            .setReplaying(false)
                            .setOnePartOf(s.onePartOf)
                            .setTokenPosition(10L)
                            .build());
                }
            }
            b.setActiveThreads(active);
            b.setAvailableThreads(isRunning ? Math.max(0, 8 - active) : 0);
            return b.build();
        }

        synchronized CompletableFuture<Void> pause(String instanceId) {
            running.put(instanceId, false);
            for (Segment s : segments.values()) {
                if (instanceId.equals(s.owner)) {
                    s.owner = null;
                }
            }
            return CompletableFuture.completedFuture(null);
        }

        synchronized CompletableFuture<Void> start(String instanceId) {
            running.put(instanceId, true);
            for (Segment s : segments.values()) {
                if (s.owner == null) {
                    s.owner = instanceId;
                }
            }
            return CompletableFuture.completedFuture(null);
        }

        synchronized CompletableFuture<Boolean> split(String instanceId, int segmentId) {
            Segment seg = segments.get(segmentId);
            if (seg == null) {
                return CompletableFuture.completedFuture(false);
            }
            int oldMask = seg.onePartOf;
            int newOnePartOf = oldMask * 2;
            int newId = segmentId + oldMask;
            seg.onePartOf = newOnePartOf;
            segments.put(newId, new Segment(newId, newOnePartOf, instanceId));
            return CompletableFuture.completedFuture(true);
        }

        synchronized CompletableFuture<Boolean> merge(int segmentId) {
            Segment seg = segments.get(segmentId);
            if (seg == null || seg.onePartOf <= 1) {
                return CompletableFuture.completedFuture(false);
            }
            int half = seg.onePartOf / 2;
            int siblingId = segmentId ^ half;
            Segment sibling = segments.get(siblingId);
            if (sibling == null || sibling.onePartOf != seg.onePartOf) {
                return CompletableFuture.completedFuture(false);
            }
            int keepId = Math.min(segmentId, siblingId);
            int dropId = Math.max(segmentId, siblingId);
            Segment kept = segments.get(keepId);
            kept.onePartOf = half;
            segments.remove(dropId);
            return CompletableFuture.completedFuture(true);
        }

        synchronized CompletableFuture<Boolean> release(String instanceId, int segmentId) {
            Segment seg = segments.get(segmentId);
            if (seg == null || !instanceId.equals(seg.owner)) {
                return CompletableFuture.completedFuture(false);
            }
            String other = instances.stream()
                    .filter(id -> !id.equals(instanceId) && running.getOrDefault(id, false))
                    .findFirst()
                    .orElse(null);
            seg.owner = other;
            return CompletableFuture.completedFuture(true);
        }
    }

    public static void main(String[] args) throws Exception {
        String host = System.getenv().getOrDefault("AXON_HOST", "axonserver");
        int grpcPort = Integer.parseInt(System.getenv().getOrDefault("AXON_GRPC_PORT", "8124"));
        String context = System.getenv().getOrDefault("AXON_CONTEXT", "default");

        ServerAddress address = new ServerAddress(host, grpcPort);
        AxonServerConnectionFactory factory1 = AxonServerConnectionFactory
                .forClient(COMPONENT, "orders-1")
                .routingServers(address)
                .processorInfoUpdateFrequency(200, TimeUnit.MILLISECONDS)
                .build();
        AxonServerConnectionFactory factory2 = AxonServerConnectionFactory
                .forClient(COMPONENT, "orders-2")
                .routingServers(address)
                .processorInfoUpdateFrequency(200, TimeUnit.MILLISECONDS)
                .build();

        String inst1 = factory1.getClientInstanceId();
        String inst2 = factory2.getClientInstanceId();

        SharedProcessorState state = new SharedProcessorState();
        state.init(inst1, inst2);

        AxonServerConnection conn1 = factory1.connect(context);
        AxonServerConnection conn2 = factory2.connect(context);

        // Wait until both connections are ready before registering handlers,
        // because Axon Server's HTTP endpoint can report healthy before Raft
        // finishes creating the default context.
        long deadline = System.currentTimeMillis() + 60_000;
        while ((!conn1.isReady() || !conn2.isReady()) && System.currentTimeMillis() < deadline) {
            Thread.sleep(200);
        }
        if (!conn1.isReady() || !conn2.isReady()) {
            throw new IllegalStateException(
                    "Timed out waiting for Axon Server connections to become ready");
        }

        registerProcessor(conn1, inst1, state);
        registerProcessor(conn2, inst2, state);

        Registration cmdReg = conn1.commandChannel().registerCommandHandler(cmd -> {
            String json = "{\"pong\":true,\"command\":\"" + cmd.getName() + "\"}";
            CommandResponse resp = CommandResponse.newBuilder()
                    .setMessageIdentifier(UUID.randomUUID().toString())
                    .setRequestIdentifier(cmd.getMessageIdentifier())
                    .setPayload(SerializedObject.newBuilder()
                            .setType("JsonNode")
                            .setData(ByteString.copyFromUtf8(json))
                            .build())
                    .build();
            return CompletableFuture.completedFuture(resp);
        }, 100, "com.example.PingCommand");

        QueryDefinition[] queryDefs = new QueryDefinition[] {
                new QueryDefinition("com.example.PingQuery", "JsonNode"),
                new QueryDefinition("com.example.PingQuery", "java.lang.String"),
                new QueryDefinition("com.example.PingQuery", "com.fasterxml.jackson.databind.JsonNode"),
                new QueryDefinition("com.example.PingQuery", "")
        };
        Registration qryReg = conn1.queryChannel().registerQueryHandler((query, reply) -> {
            String json = "{\"status\":\"ok\",\"query\":\"" + query.getQuery() + "\"}";
            QueryResponse resp = QueryResponse.newBuilder()
                    .setMessageIdentifier(UUID.randomUUID().toString())
                    .setRequestIdentifier(query.getMessageIdentifier())
                    .setPayload(SerializedObject.newBuilder()
                            .setType("JsonNode")
                            .setData(ByteString.copyFromUtf8(json))
                            .build())
                    .build();
            reply.sendLast(resp);
        }, queryDefs);

        cmdReg.awaitAck(15, TimeUnit.SECONDS);
        qryReg.awaitAck(15, TimeUnit.SECONDS);

        HttpServer server = HttpServer.create(new InetSocketAddress(8080), 0);
        server.createContext("/health", exchange -> {
            boolean ready = conn1.isReady() && conn2.isReady();
            byte[] body = (ready ? "ok\n" : "starting\n").getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(ready ? 200 : 503, body.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(body);
            }
        });
        server.start();

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(0);
            factory1.shutdown();
            factory2.shutdown();
        }));

        System.out.println("Integration worker connected as " + inst1 + " and " + inst2);
        Thread.currentThread().join();
    }

    private static void registerProcessor(
            AxonServerConnection conn,
            String instanceId,
            SharedProcessorState state
    ) {
        conn.controlChannel().registerEventProcessor(
                PROCESSOR,
                () -> state.infoFor(instanceId),
                new ProcessorInstructionHandler() {
                    @Override
                    public CompletableFuture<Boolean> releaseSegment(int segmentId) {
                        return state.release(instanceId, segmentId);
                    }

                    @Override
                    public CompletableFuture<Boolean> splitSegment(int segmentId) {
                        return state.split(instanceId, segmentId);
                    }

                    @Override
                    public CompletableFuture<Boolean> mergeSegment(int segmentId) {
                        return state.merge(segmentId);
                    }

                    @Override
                    public CompletableFuture<Void> pauseProcessor() {
                        return state.pause(instanceId);
                    }

                    @Override
                    public CompletableFuture<Void> startProcessor() {
                        return state.start(instanceId);
                    }
                }
        );
    }
}
