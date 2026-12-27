import { describe, expect, it } from "vitest";
import type { ComposeService } from "./dokploy";
import { detectServiceIntegrations } from "./service-integration-hints";
import { redactServiceForClient } from "./service-redaction";

describe("service integration hints", () => {
  it.each([
    ["PostHog", "Analytics", "upstream", ["POSTHOG_HOST", "NEXT_PUBLIC_POSTHOG_KEY"]],
    ["Stripe", "Payments", "upstream", ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]],
    ["Voice / SMS", "Voice", "upstream", ["TWILIO_AUTH_TOKEN", "BLAND_API_KEY", "ELEVENLABS_KEY"]],
    ["Local AI Runtime", "Local AI", "upstream", ["OLLAMA_HOST", "OPENAI_BASE_URL", "LOCAL_AI_MODEL", "AI_ENDPOINT", "SWITCHYARD_AI_BASE_URL"]],
    ["External API", "HTTP", "upstream", ["EXTERNAL_API_URL"]],
    ["Inbound Webhooks", "Webhook", "upstream", ["INBOUND_WEBHOOK_URL", "INCOMING_WEBHOOK_SECRET"]],
    ["Webhooks / Alerts", "Webhook", "upstream", ["WEBHOOK_URL", "WEBHOOK_SECRET"]],
    ["Webhooks / Alerts", "Webhook", "downstream", ["SLACK_TOKEN", "DISCORD_WEBHOOK_URL", "OUTBOUND_WEBHOOK_URL", "WEBHOOK_OUTGOING_URL"]],
    ["Object Storage", "Storage", "downstream", ["S3_BUCKET", "R2_BUCKET", "MINIO_ENDPOINT", "STORAGE_REGION", "BUCKET_NAME"]],
    ["CRM", "CRM", "downstream", ["CRM_KEY", "HUBSPOT_API_KEY", "SALESFORCE_TOKEN", "ATTIO_TOKEN"]],
    ["Retention Analytics", "Analytics", "downstream", ["RETENTION_URL", "MIXPANEL_TOKEN", "AMPLITUDE_KEY", "SEGMENT_KEY"]],
    ["Email Delivery", "Email", "downstream", ["RESEND_API_KEY", "SENDGRID_API_KEY", "SMTP_HOST", "POSTMARK_TOKEN"]],
  ] as const)("recognizes and groups %s by name only", (label, protocol, side, keys) => {
    for (const key of keys) {
      expect(detectServiceIntegrations(`${key}=`)).toMatchObject([{ label, side, protocol }]);
    }
    const combined = detectServiceIntegrations(keys.map((key) => `${key}=private`).join("\n"));
    expect(combined).toMatchObject([{ label, side, protocol }]);
    expect(JSON.stringify(combined)).not.toContain("private");
  });

  it("ignores comments, values, quoted multiline contents and unrelated keys", () => {
    const env = [
      "# SMTP_HOST=private",
      "NOT_POSTHOG_HOST=POSTHOG_HOST",
      "AI_ENDPOINT_LOG=AI_ENDPOINT",
      "OPENAI_BASE_URL_BACKUP=private",
      "SOME_URL=https://stripe.example",
      "TOKEN='one\nR2_BUCKET=private\ntwo'",
      'OTHER="first\nSTRIPE_KEY=private\nlast"',
      "TEST=`one\nHUBSPOT_API_KEY=private\ntwo`",
      "UNFINISHED='one\nDISCORD_TOKEN=private",
    ].join("\r\n");
    expect(detectServiceIntegrations(env)).toEqual([]);
    expect(detectServiceIntegrations(null)).toEqual([]);
  });

  it("only returns a known name or family, preferring a specific name", () => {
    const hints = detectServiceIntegrations([
      "POSTHOG_TENANT_SENTINEL=private",
      "export POSTHOG_HOST = https://user:private@private.test",
      "POSTHOG_HOST=private",
      "STRIPE_CUSTOMER_SENTINEL=private",
      "CLIENT_SENTINEL=private",
    ].join("\n"));
    expect(hints.map((hint) => hint.key)).toEqual(["POSTHOG_HOST", "STRIPE_*"]);
    expect(JSON.stringify(hints)).not.toMatch(/private|SENTINEL/);
  });

  it("merges both Compose environment forms without exposing YAML or dotenv, including on a second redaction", () => {
    const service = {
      kind: "compose", dockerImage: null, env: "POSTHOG_HOST=private\nS3_BUCKET=private",
      composeFile: `services:
  api:
    image: api
    environment:
      STRIPE_SECRET_KEY: private
      MINIO_ENDPOINT: https://user:private@private.test
      VENDOR_NOTE: |
        OLLAMA_HOST=private
  worker:
    image: worker
    environment:
      - RESEND_API_KEY=private
      - ATTIO_TOKEN
      - URL=https://private/?SLACK_TOKEN=private
      - POSTHOG_HOST=private`,
    } as ComposeService;
    const redacted = redactServiceForClient(service);
    expect(redacted.integrationHints?.map((hint) => hint.key)).toEqual([
      "POSTHOG_HOST", "S3_BUCKET", "STRIPE_SECRET_KEY", "RESEND_API_KEY", "ATTIO_TOKEN",
    ]);
    expect(redactServiceForClient(redacted).integrationHints).toEqual(redacted.integrationHints);
    expect(JSON.stringify(redacted)).not.toMatch(/private|VENDOR_NOTE|OLLAMA|SLACK/);
    expect(service.composeFile).toContain("private");
  });

  it("suppresses malformed Compose diagnostics and keeps independent dotenv hints", () => {
    const service = {
      kind: "compose", dockerImage: null, env: "SMTP_HOST=private",
      composeFile: "services: [\n  STRIPE_SECRET_KEY: private",
    } as ComposeService;
    const redacted = redactServiceForClient(service);
    expect(redacted.integrationHints).toMatchObject([{ id: "email", key: "SMTP_HOST" }]);
    expect(JSON.stringify(redacted)).not.toContain("private");
  });
});
