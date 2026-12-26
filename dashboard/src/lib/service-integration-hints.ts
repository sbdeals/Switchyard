import { parseDotenvRaw } from "./dotenv-raw";

// A trailing wildcard is a key family. Match the more specific outgoing
// webhook names before the generic inbound webhook rule.
const integrations = [
  { id: "posthog", label: "PostHog", protocol: "Analytics", side: "upstream", keys: ["POSTHOG_*"] },
  { id: "stripe", label: "Stripe", protocol: "Payments", side: "upstream", keys: ["STRIPE_*"] },
  { id: "voice", label: "Voice / SMS", protocol: "Voice", side: "upstream", keys: ["TWILIO_*", "BLAND_*", "ELEVENLABS_*"] },
  {
    id: "local-ai", label: "Local AI Runtime", protocol: "Local AI", side: "upstream",
    keys: ["OLLAMA_*", "OPENAI_BASE_URL", "OPENAI_API_BASE_URL", "LOCAL_AI_*", "AI_ENDPOINT", "SWITCHYARD_AI_BASE_URL"],
  },
  { id: "external-api", label: "External API", protocol: "HTTP", side: "upstream", keys: ["EXTERNAL_API_*"] },
  { id: "database", label: "Database", protocol: "Data", side: "downstream", keys: ["DATABASE_URL"] },
  { id: "redis", label: "Redis", protocol: "Redis", side: "downstream", keys: ["REDIS_URL"] },
  {
    id: "webhooks", label: "Webhooks / Alerts", protocol: "Webhook", side: "downstream",
    keys: ["SLACK_*", "DISCORD_*", "OUTBOUND_WEBHOOK_*", "OUTGOING_WEBHOOK_*", "WEBHOOK_OUTBOUND_*", "WEBHOOK_OUTGOING_*"],
  },
  {
    id: "inbound", label: "Inbound Webhooks", protocol: "Webhook", side: "upstream",
    keys: ["INBOUND_WEBHOOK_*", "INCOMING_WEBHOOK_*", "WEBHOOK_INBOUND_*", "WEBHOOK_INCOMING_*"],
  },
  { id: "inbound", label: "Webhooks / Alerts", protocol: "Webhook", side: "upstream", keys: ["WEBHOOK_*"] },
  {
    id: "storage", label: "Object Storage", protocol: "Storage", side: "downstream",
    keys: ["S3_*", "R2_*", "MINIO_*", "STORAGE_*", "BUCKET_*"],
  },
  { id: "crm", label: "CRM", protocol: "CRM", side: "downstream", keys: ["CRM_*", "HUBSPOT_*", "SALESFORCE_*", "ATTIO_*"] },
  {
    id: "retention", label: "Retention Analytics", protocol: "Analytics", side: "downstream",
    keys: ["RETENTION_*", "MIXPANEL_*", "AMPLITUDE_*", "SEGMENT_*"],
  },
  {
    id: "email", label: "Email Delivery", protocol: "Email", side: "downstream",
    keys: ["RESEND_*", "SENDGRID_*", "SMTP_*", "POSTMARK_*"],
  },
] as const;

export type ServiceIntegrationHint = Pick<typeof integrations[number], "id" | "label" | "protocol" | "side"> & {
  key: string;
};

// Never forward arbitrary suffixes (including tenant identifiers) to the client.
const commonSuffix = /^(?:HOST|PORT|URL|BASE_URL|ENDPOINT|BUCKET|REGION|MODEL|API_KEY|KEY|SECRET|SECRET_KEY|TOKEN|AUTH_TOKEN|WEBHOOK_URL|WEBHOOK_SECRET)$/;

/** Project only recognized names, before the workspace discards dotenv and Compose. */
export function detectServiceIntegrations(env: string | null, composeKeys: readonly string[] = []): ServiceIntegrationHint[] {
  const names = env ? Object.keys(parseDotenvRaw(env.replace(/\r\n?/g, "\n")).variables) : [];
  const hints = new Map<string, ServiceIntegrationHint>();
  for (const name of [...names, ...composeKeys]) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) continue;
    const normalized = name.toUpperCase().replace(/^(?:NEXT_PUBLIC|VITE|PUBLIC|REACT_APP|NUXT_PUBLIC)_/, "");
    for (const { id, label, protocol, side, keys } of integrations) {
      const match = keys.find((pattern) => pattern.endsWith("*")
        ? normalized.startsWith(pattern.slice(0, -1)) : normalized === pattern);
      if (!match) continue;
      const key = !match.endsWith("*") || commonSuffix.test(normalized.slice(match.length - 1)) ? name : match;
      const previous = hints.get(id);
      if (!previous || (previous.key.endsWith("*") && key === name)) {
        hints.set(id, { id, label, protocol, side, key });
      }
      break;
    }
  }
  return [...hints.values()];
}
