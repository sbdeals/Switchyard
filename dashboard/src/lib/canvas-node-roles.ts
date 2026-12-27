import { BrainCircuit, Clock, Database, Inbox, PanelsTopLeft, Workflow, type LucideIcon } from "lucide-react";
import type { Service } from "./dokploy";
import { dockerImageBasename } from "./service-icon";
import { parseServiceDescription, type CanvasNodeRole } from "./service-notes";

export type { CanvasNodeRole } from "./service-notes";

interface RoleMetadata {
  label: string;
  description: string;
  icon: LucideIcon;
  accent: string;
  soft: string;
}

export const NODE_ROLES: Record<CanvasNodeRole, RoleMetadata> = {
  input: {
    label: "Input", description: "Receives email, webhooks or uploads", icon: Inbox,
    accent: "var(--color-teal)", soft: "var(--color-teal-soft)",
  },
  ai: {
    label: "AI", description: "Runs models or processes prompts", icon: BrainCircuit,
    accent: "var(--color-violet)", soft: "var(--color-violet-soft)",
  },
  worker: {
    label: "Worker", description: "Runs background jobs and automations", icon: Workflow,
    accent: "color-mix(in srgb, var(--color-brand) 85%, var(--color-fg))", soft: "var(--color-brand-soft)",
  },
  database: {
    label: "Database", description: "Stores data, files or cached results", icon: Database,
    accent: "var(--color-info)", soft: "var(--color-info-soft)",
  },
  dashboard: {
    label: "Dashboard", description: "Serves a web interface or API", icon: PanelsTopLeft,
    accent: "var(--color-ok)", soft: "var(--color-ok-soft)",
  },
  trigger: {
    label: "Trigger", description: "Starts jobs on a schedule", icon: Clock,
    accent: "var(--color-warn)", soft: "var(--color-warn-soft)",
  },
};

// Match words in Docker names, template slugs and human-readable labels.
// This also keeps short hints like "ai" out of "mail" and "main".
function namedRole(name: string | null): CanvasNodeRole | undefined {
  if (!name) return;
  const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
  if (/\b(cron|crond|cronjob|scheduler?|scheduled|supercronic|ofelia|trigger)\b/.test(words)) return "trigger";
  if (/\b(input|intake|inbound|ingest|mail|email|smtp|mailpit|mailhog|inbox|webhooks?|uploads?)\b/.test(words)) return "input";
  if (/\b(ai|llm|ollama|vllm|openai|litellm|llama|model|inference|embeddings?)\b/.test(words)) return "ai";
  if (/\b(worker|jobs?|automation|queue|n8n|celery|sidekiq|bullmq|consumer)\b/.test(words)) return "worker";
  if (/\b(dashboard|api|web|ui|frontend|nginx|httpd|caddy|grafana|nextjs)\b/.test(words)) return "dashboard";
  if (/\b(db|database|postgres(ql)?|pgvector|redis|mongo(db)?|mysql|mariadb|minio|storage|cache|valkey)\b/.test(words)) return "database";
}

/** Use only public workspace metadata. Never inspect env, commands or raw compose files. */
export function inferNodeRole(service: Service): CanvasNodeRole {
  if (service.kind === "database") return "database";
  // A git-sourced app may retain the image from a previous source.
  const image = service.kind === "application" && service.sourceType && service.sourceType !== "docker"
    ? null : dockerImageBasename(service.dockerImage);
  const named = namedRole(image) ?? namedRole(service.name) ?? namedRole(service.appName);
  if (named) return named;

  if (service.kind === "compose") {
    // A stack can include a database alongside its primary application.
    const stack = namedRole((service.serviceNames ?? []).join(" "));
    if (stack && stack !== "database") return stack;
    if (!service.domains?.length && (stack || service.hasPostgres)) return "database";
  }
  const ports = [
    ...(service.domains ?? []).map((domain) => domain.port),
    ...(service.kind === "application"
      ? (service.ports ?? []).filter((port) => port.protocol === "tcp").map((port) => port.targetPort)
      : (service.publishedPorts ?? []).filter((port) => port.protocol === "tcp").map((port) => port.port)),
  ];
  if (ports.includes(11434)) return "ai";
  if (ports.some((port) => port === 25 || port === 587 || port === 1025)) return "input";
  if (ports.some((port) => port && [5432, 6379, 27017, 3306].includes(port))) return "database";
  return service.domains?.length || ports.length || (service.kind === "application" && service.buildType === "static")
    ? "dashboard" : "worker";
}

export function resolveNodeRole(service: Service): CanvasNodeRole {
  return parseServiceDescription(service.description).role ?? inferNodeRole(service);
}
