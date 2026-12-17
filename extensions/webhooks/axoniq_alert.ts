/**
 * Webhook handler for routing Axoniq Platform or Prometheus Alertmanager alerts
 * into `swamp serve` workflows (such as `@gklijs/cluster-health-check`).
 *
 * Supports constant-time static token verification or HMAC-SHA256 body
 * signatures, normalizes Alertmanager and generic Axoniq alert payloads, echoes
 * endpoint verification challenges, and can optionally ignore resolved alerts.
 *
 * @module
 */

import { z } from "npm:zod@4";

const ConfigSchema = z.object({
  header: z.string().min(1).default("x-axoniq-webhook-token").describe(
    "Lowercase HTTP header carrying the webhook token or HMAC signature",
  ),
  mode: z.enum(["token", "hmac-sha256"]).default("token").describe(
    "Verification mode: constant-time static token or HMAC-SHA256 hex digest",
  ),
  ignoreResolved: z.boolean().default(false).describe(
    "Reply 200 without enqueueing a workflow run when an alert status is resolved",
  ),
});

type WebhookConfig = z.infer<typeof ConfigSchema>;

interface NormalizedAlert {
  source: "alertmanager" | "axoniq";
  status: "firing" | "resolved" | "unknown";
  alertName: string;
  severity: string;
  component?: string;
  processor?: string;
  context?: string;
  summary: string;
  alertCount: number;
  raw: unknown;
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
}

async function hmacSha256Hex(
  secret: string,
  body: Uint8Array,
): Promise<string> {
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

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length && i < b.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function normalizeStatus(value: unknown): "firing" | "resolved" | "unknown" {
  if (typeof value !== "string") return "unknown";
  const lower = value.toLowerCase();
  if (lower === "firing" || lower === "alert" || lower === "open") {
    return "firing";
  }
  if (lower === "resolved" || lower === "ok" || lower === "closed") {
    return "resolved";
  }
  return "unknown";
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function normalizeAlertPayload(body: unknown): NormalizedAlert | unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return body;
  }
  const obj = body as Record<string, unknown>;
  if (typeof obj.challenge === "string") {
    return { challenge: obj.challenge };
  }

  // Prometheus Alertmanager webhook shape.
  if (Array.isArray(obj.alerts)) {
    const commonLabels =
      (obj.commonLabels && typeof obj.commonLabels === "object"
        ? obj.commonLabels
        : {}) as Record<string, unknown>;
    const commonAnnotations =
      (obj.commonAnnotations && typeof obj.commonAnnotations === "object"
        ? obj.commonAnnotations
        : {}) as Record<string, unknown>;
    const first = (obj.alerts[0] && typeof obj.alerts[0] === "object"
      ? obj.alerts[0]
      : {}) as Record<string, unknown>;
    const firstLabels = (first.labels && typeof first.labels === "object"
      ? first.labels
      : {}) as Record<string, unknown>;
    const firstAnnotations =
      (first.annotations && typeof first.annotations === "object"
        ? first.annotations
        : {}) as Record<string, unknown>;

    const alertName = asString(commonLabels.alertname) ??
      asString(firstLabels.alertname) ?? "axon-alert";
    const severity = asString(commonLabels.severity) ??
      asString(firstLabels.severity) ?? "warning";
    const component = asString(commonLabels.component) ??
      asString(firstLabels.component);
    const processor = asString(commonLabels.processor) ??
      asString(firstLabels.processor);
    const ctx = asString(commonLabels.context) ??
      asString(firstLabels.context);
    const summary = asString(commonAnnotations.summary) ??
      asString(firstAnnotations.summary) ??
      asString(commonAnnotations.description) ??
      alertName;

    return {
      source: "alertmanager",
      status: normalizeStatus(obj.status ?? first.status),
      alertName,
      severity,
      ...(component ? { component } : {}),
      ...(processor ? { processor } : {}),
      ...(ctx ? { context: ctx } : {}),
      summary,
      alertCount: obj.alerts.length,
      raw: body,
    };
  }

  // Generic Axoniq Platform / custom JSON alert shape.
  const alertName = asString(obj.alertName) ?? asString(obj.event) ??
    asString(obj.type) ?? "axoniq-alert";
  const severity = asString(obj.severity) ?? asString(obj.level) ?? "warning";
  const component = asString(obj.component);
  const processor = asString(obj.processor);
  const ctx = asString(obj.context) ?? asString(obj.environment);
  const summary = asString(obj.summary) ?? asString(obj.message) ?? alertName;

  return {
    source: "axoniq",
    status: normalizeStatus(obj.status ?? obj.state),
    alertName,
    severity,
    ...(component ? { component } : {}),
    ...(processor ? { processor } : {}),
    ...(ctx ? { context: ctx } : {}),
    summary,
    alertCount: 1,
    raw: body,
  };
}

/**
 * Custom webhook handler for Axoniq Platform and Prometheus Alertmanager
 * operational alerts.
 */
export const webhook = {
  type: "@gklijs/axoniq/alert-webhook",
  name: "Axoniq Alert Webhook",
  description:
    "Verify and normalize Axoniq Platform or Alertmanager webhooks to trigger diagnostic Swamp workflows",
  configSchema: ConfigSchema,
  createHandler: (rawConfig: Record<string, unknown>) => {
    const config: WebhookConfig = ConfigSchema.parse(rawConfig ?? {});
    const header = config.header.toLowerCase();

    return {
      signatureHeader: header,
      requiredHeaders: [header] as readonly string[],
      async verify(
        body: Uint8Array,
        headers: Headers,
        secret: string,
      ): Promise<boolean> {
        const provided = headers.get(header);
        if (!provided || !secret) return false;
        if (config.mode === "hmac-sha256") {
          const normalized = provided.trim().toLowerCase().replace(
            /^sha256=/,
            "",
          );
          const expected = await hmacSha256Hex(secret, body);
          return constantTimeEqual(
            await sha256(normalized),
            await sha256(expected),
          );
        }
        return constantTimeEqual(
          await sha256(provided.trim()),
          await sha256(secret),
        );
      },
      transform(body: unknown, _headers: Record<string, string>): unknown {
        return normalizeAlertPayload(body);
      },
      respond(payload: { body: unknown }) {
        if (!payload.body || typeof payload.body !== "object") {
          return undefined;
        }
        const body = payload.body as Record<string, unknown>;
        if (typeof body.challenge === "string") {
          return {
            status: 200,
            body: body.challenge,
            enqueue: false,
          };
        }
        if (config.ignoreResolved && body.status === "resolved") {
          return {
            status: 200,
            body: { status: "ignored", reason: "resolved" },
            enqueue: false,
          };
        }
        return undefined;
      },
    };
  },
};
