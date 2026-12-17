import { assertEquals } from "jsr:@std/assert@1.0.13";
import { webhook } from "./axoniq_alert.ts";

async function signHmac(secret: string, body: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const copy = new Uint8Array(body.byteLength);
  copy.set(body);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, copy));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.test("token mode verifies static shared secret in constant time", async () => {
  const handler = webhook.createHandler({});
  const body = new TextEncoder().encode('{"status":"firing"}');
  assertEquals(
    await handler.verify(
      body,
      new Headers({ "x-axoniq-webhook-token": "s3cr3t" }),
      "s3cr3t",
    ),
    true,
  );
  assertEquals(
    await handler.verify(
      body,
      new Headers({ "x-axoniq-webhook-token": "wrong" }),
      "s3cr3t",
    ),
    false,
  );
  assertEquals(await handler.verify(body, new Headers(), "s3cr3t"), false);
});

Deno.test("hmac-sha256 mode verifies raw hex and sha256= prefixed digests", async () => {
  const handler = webhook.createHandler({
    header: "x-hub-signature-256",
    mode: "hmac-sha256",
  });
  const body = new TextEncoder().encode('{"event":"processor_lag"}');
  const hex = await signHmac("top-secret", body);
  assertEquals(
    await handler.verify(
      body,
      new Headers({ "x-hub-signature-256": `sha256=${hex}` }),
      "top-secret",
    ),
    true,
  );
  assertEquals(
    await handler.verify(
      body,
      new Headers({ "x-hub-signature-256": hex }),
      "top-secret",
    ),
    true,
  );
  assertEquals(
    await handler.verify(
      new TextEncoder().encode('{"event":"tampered"}'),
      new Headers({ "x-hub-signature-256": `sha256=${hex}` }),
      "top-secret",
    ),
    false,
  );
});

Deno.test("normalizes Prometheus Alertmanager and generic Axoniq alert payloads", () => {
  const handler = webhook.createHandler({});
  const am = handler.transform(
    {
      status: "firing",
      commonLabels: {
        alertname: "AxonProcessorLagHigh",
        severity: "critical",
        component: "orders",
        processor: "projection",
        context: "default",
      },
      commonAnnotations: { summary: "Lag exceeded 5000 events" },
      alerts: [{ status: "firing" }, { status: "firing" }],
    },
    {},
  ) as Record<string, unknown>;
  assertEquals(am.source, "alertmanager");
  assertEquals(am.status, "firing");
  assertEquals(am.alertName, "AxonProcessorLagHigh");
  assertEquals(am.severity, "critical");
  assertEquals(am.component, "orders");
  assertEquals(am.processor, "projection");
  assertEquals(am.context, "default");
  assertEquals(am.alertCount, 2);

  const generic = handler.transform(
    {
      event: "DeadLetterSpike",
      level: "error",
      state: "open",
      component: "billing",
      message: "12 dead letters in 5m",
    },
    {},
  ) as Record<string, unknown>;
  assertEquals(generic.source, "axoniq");
  assertEquals(generic.status, "firing");
  assertEquals(generic.alertName, "DeadLetterSpike");
  assertEquals(generic.severity, "error");
  assertEquals(generic.component, "billing");
});

Deno.test("echoes verification challenges and optionally ignores resolved alerts", () => {
  const handler = webhook.createHandler({ ignoreResolved: true });
  assertEquals(
    handler.respond({ body: { challenge: "abc-123" } }),
    { status: 200, body: "abc-123", enqueue: false },
  );
  assertEquals(
    handler.respond({ body: { status: "resolved" } }),
    {
      status: 200,
      body: { status: "ignored", reason: "resolved" },
      enqueue: false,
    },
  );
  assertEquals(handler.respond({ body: { status: "firing" } }), undefined);
});
