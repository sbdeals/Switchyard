export const projectWebhookEvents = {
  "deploy.succeeded": "Deployment succeeded",
  "deploy.failed": "Deployment failed",
  rollback: "Rollback",
  "health.alert": "Health alert",
  "preview.created": "Preview created",
} as const;

export type ProjectWebhookEvent = keyof typeof projectWebhookEvents;

// URL paths, query parameters, signing keys and header values are write-only.
export interface ProjectWebhookSummary {
  id: string;
  origin: string;
  events: ProjectWebhookEvent[];
  enabled: boolean;
  headerNames: string[];
}
