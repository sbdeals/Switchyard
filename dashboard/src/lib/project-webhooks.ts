import "server-only";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { AgentError } from "./agent-runtime/errors";
import { assertPublicUrl, publicRequest } from "./platform/network";
import { listScopes, readState, updateState } from "./platform/state";
import { projectWebhookEvents, type ProjectWebhookEvent, type ProjectWebhookSummary } from "./project-webhooks-types";

export interface WebhookScope {
  projectId: string;
  organizationId?: string;
}

interface Subscription {
  id: string;
  url: string;
  secret: string;
  headers: Record<string, string>;
  enabled: boolean;
  events: { event: ProjectWebhookEvent; since: number }[];
}

interface WebhookState extends WebhookScope {
  hooks: Subscription[];
}

interface EventMetadata {
  serviceId?: string;
  deploymentId?: string;
  environmentId?: string;
  status?: number | string | null;
  occurredAt?: number;
}

const namespace = "project-webhooks";
const empty = (scope: WebhookScope) => (): WebhookState => ({ ...scope, hooks: [] });

function scopeKey({ projectId, organizationId }: WebhookScope) {
  const identity = JSON.stringify([process.env.DOKPLOY_URL ?? "", organizationId, projectId]);
  return createHash("sha256").update(identity).digest("hex");
}

async function subscriptions(scope: WebhookScope) {
  return (await readState(namespace, scopeKey(scope), empty(scope))).hooks;
}

function summary(hook: Subscription): ProjectWebhookSummary {
  return {
    id: hook.id, origin: new URL(hook.url).origin, events: hook.events.map(row => row.event),
    enabled: hook.enabled, headerNames: Object.keys(hook.headers),
  };
}

export async function listProjectWebhooks(scope: WebhookScope) {
  return (await subscriptions(scope)).map(summary);
}

function destination(value: unknown) {
  if (typeof value === "string") {
    try {
      const url = assertPublicUrl(value);
      if (url.protocol === "https:") return url.href;
    } catch { /* Never include the submitted destination in an error. */ }
  }
  throw new AgentError(400, "Enter a public HTTPS URL without credentials or a fragment.");
}

function customHeaders(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length > 16 || JSON.stringify(value).length > 8192) {
    throw new AgentError(400, "Use up to 16 headers totaling at most 8 KiB.");
  }
  const names = new Set<string>();
  const headers: Record<string, string> = {};
  for (const [name, content] of Object.entries(value)) {
    const normalized = name.toLowerCase().replaceAll("_", "-");
    if (!/^[a-z][a-z0-9_-]{0,63}$/i.test(name) || Object.hasOwn(Object.prototype, name) ||
        /^(?:host|connection|keep-alive|expect|trailer|te|upgrade|transfer-encoding|cookie|forwarded|origin|referer|via|x-real-ip|prototype)$/.test(normalized) ||
        /^(?:content-|proxy-|sec-|x-(?:forwarded|switchyard|original|rewrite)-)/.test(normalized) ||
        names.has(normalized) || typeof content !== "string" || !/^[ -~]{1,4096}$/.test(content)) {
      throw new AgentError(400, "Use distinct, non-reserved header names and single-line ASCII values.");
    }
    names.add(normalized);
    headers[name] = content;
  }
  return headers;
}

function isEvent(value: unknown): value is ProjectWebhookEvent {
  return typeof value === "string" && Object.hasOwn(projectWebhookEvents, value);
}

function subscription(input: Record<string, unknown>, previous?: Subscription): Subscription {
  const url = previous && input.url === undefined ? previous.url : destination(input.url);
  const events = input.events === undefined ? previous?.events.map(row => row.event) : input.events;
  if (!Array.isArray(events) || !events.length || !events.every(isEvent) || new Set(events).size !== events.length) {
    throw new AgentError(400, "Select one or more distinct webhook events.");
  }
  const enabled = input.enabled === undefined ? previous?.enabled ?? true : input.enabled;
  if (typeof enabled !== "boolean") throw new AgentError(400, "Choose whether to enable the webhook.");

  // A URL change must never forward the previous endpoint's credentials.
  const sameTarget = previous?.url === url;
  if (previous && !sameTarget && (input.headers === undefined || input.secret === undefined)) {
    throw new AgentError(400, "Replace the signing key and replace or clear the headers when changing the URL.");
  }
  const secret = input.secret === undefined ? previous?.secret : input.secret;
  if (typeof secret !== "string" || !/^[a-zA-Z0-9_-]{32,128}$/.test(secret)) {
    throw new AgentError(400, "Use a 32 to 128 character base64url signing key.");
  }
  const headers = input.headers === undefined ? previous?.headers ?? {} : customHeaders(input.headers);
  // Adding another event must not drop pending deliveries for existing subscriptions.
  const retained = sameTarget && previous.enabled ? previous.events : [];
  const now = Date.now();
  return {
    id: previous?.id ?? randomUUID(), url, secret, headers, enabled,
    events: events.map(event => retained.find(row => row.event === event) ?? { event, since: now }),
  };
}

function find(hooks: Subscription[], id: string) {
  const hook = hooks.find(entry => entry.id === id);
  if (!hook) throw new AgentError(404, "Webhook not found in this project.");
  return hook;
}

export function saveProjectWebhook(scope: WebhookScope, input: Record<string, unknown>, id?: string) {
  return updateState(namespace, scopeKey(scope), empty(scope), ({ hooks }) => {
    const previous = id === undefined ? undefined : find(hooks, id);
    if (!previous && hooks.length >= 10) throw new AgentError(409, "A project can have up to 10 webhooks.");
    const next = subscription(input, previous);
    if (previous) hooks[hooks.indexOf(previous)] = next;
    else hooks.push(next);
    return hooks.map(summary);
  });
}

export function deleteProjectWebhook(scope: WebhookScope, id: string) {
  return updateState(namespace, scopeKey(scope), empty(scope), ({ hooks }) => {
    hooks.splice(hooks.indexOf(find(hooks, id)), 1);
    return hooks.map(summary);
  });
}

/** Only this exact serialization is signed and written. Never forward a request,
 * service inventory, URL or arbitrary event object. */
function payload(projectId: string, event: ProjectWebhookEvent | "test", metadata: EventMetadata) {
  const { serviceId, deploymentId, environmentId, status, occurredAt = Date.now() } = metadata;
  return JSON.stringify({
    id: randomUUID(), event, projectId, occurredAt,
    data: { serviceId, deploymentId, environmentId, status },
  });
}

async function deliver(hook: Subscription, event: ProjectWebhookEvent | "test", body: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", hook.secret).update(timestamp + "." + body).digest("hex");
  // Recheck all DNS answers at send time, pin TLS to the vetted address and
  // refuse redirects. Do not expose response bodies or redirect locations.
  const { status, latencyMs } = await publicRequest(hook.url, {
    method: "POST", body, headers: {
      ...hook.headers,
      "x-switchyard-event": event,
      "x-switchyard-timestamp": timestamp,
      "x-switchyard-signature": "sha256=" + signature,
    },
  });
  return { ok: status >= 200 && status < 300, status, latencyMs };
}

export async function testProjectWebhook(scope: WebhookScope, id: string) {
  const hook = find(await subscriptions(scope), id);
  try {
    return await deliver(hook, "test", payload(scope.projectId, "test", {}));
  } catch {
    throw new AgentError(400, "Delivery failed. Check the public address, DNS and TLS certificate.");
  }
}

/** Best effort. A broken destination must never reject the originating operation. */
export async function emitProjectWebhook(
  projectId: string, event: ProjectWebhookEvent, data: EventMetadata, organizationId?: string,
): Promise<void> {
  try {
    const hooks = await subscriptions({ projectId, organizationId });
    const body = payload(projectId, event, data);
    const matches = hooks.filter(hook => hook.enabled && hook.events.some(row =>
      row.event === event && (data.occurredAt === undefined || data.occurredAt >= row.since)));
    await Promise.allSettled(matches.map(hook => deliver(hook, event, body)));
  } catch {
    // Suppress storage diagnostics and never log webhook credentials.
    console.warn("[webhooks] Could not read project subscriptions.");
  }
}

/** Scheduler only. Poll just projects with active deploy subscriptions. */
export async function listDeployWebhookProjects() {
  const projects: (WebhookScope & { since: number })[] = [];
  for (const key of await listScopes(namespace)) {
    const state = await readState<WebhookState | null>(namespace, key, () => null);
    if (!state || scopeKey(state) !== key) continue;
    const times = state.hooks.filter(hook => hook.enabled).flatMap(hook => hook.events
      .filter(({ event }) => event === "deploy.failed" || event === "deploy.succeeded")
      .map(row => row.since));
    if (times.length) {
      projects.push({ projectId: state.projectId, organizationId: state.organizationId, since: Math.min(...times) });
    }
  }
  return projects;
}
