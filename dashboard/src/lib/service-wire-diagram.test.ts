import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ServiceWireDiagram } from "@/components/service/ServiceWireDiagram";
import type { AiNode } from "./ai-node";
import type { Application, ComposeService, Database, Service } from "./dokploy";
import { redactServiceForClient } from "./service-redaction";
import { buildServiceReferenceGraph } from "./service-references";
import { buildServiceWireDiagram, type ServiceWireInputs, type WireNode } from "./service-wire-diagram";

const scope = { projectId: "project", environmentId: "production" };
const app = (name: string, extra: Partial<Application> = {}) => ({
  ...scope, kind: "application", id: name, name, appName: name, status: "done",
  dockerImage: null, env: null, domains: [], ports: [], redirects: [], deployments: [],
  gitUrl: null, repository: null, registryUrl: null, ...extra,
} as Application);
const db = (name: string, engine: Database["engine"] = "postgres") => ({
  ...scope, kind: "database", id: name, name, appName: name, engine,
  status: "done", dockerImage: null, env: null,
} as Database);
const api = app("Orders API");
const orders = db("orders-db");
const ai: AiNode = {
  ...scope, id: "model", name: "Studio", providerType: "ollama",
  endpointUrl: "https://sentinel.example", defaultModel: "sentinel-model", hasApiKey: true,
  connectedServiceIds: [api.id], plan: { tier: "local", presetId: "loyal-6gb", turboQuant: false },
};
const topic = { ...scope, source: "source", target: "target", topic: "order.created" };
const names = (nodes: WireNode[]) => nodes.map(n => n.label);
function render(props: ServiceWireInputs) {
  return renderToStaticMarkup(createElement(ServiceWireDiagram, {
    ...props, onSelectService: vi.fn(), onConnect: vi.fn(),
  }));
}

describe("owner-facing connection direction", () => {
  it("uses real reference and private URL edges after the workspace removes all values", () => {
    const shop = app("Shop", { env: [
      "BASE_URL=${{Orders API.PUBLIC_URL}}",
      "DATABASE_URL=postgresql://sentinel:sentinel@db:5432/sentinel",
      "REDIS_URL=redis://:sentinel@cache.internal:6379",
      "S3_ENDPOINT=http://minio-private:9000",
    ].join("\n") });
    const raw = [shop, api, db("db"), db("cache", "redis"), app("MinIO", { appName: "minio-private" })];
    const graph = buildServiceReferenceGraph(raw);
    const services = raw.map(redactServiceForClient);
    const inputs = { service: services[0], services, graph };
    const diagram = buildServiceWireDiagram(inputs);
    expect(diagram.upstream).toMatchObject([{ label: api.name, protocol: "HTTP", serviceId: api.id }]);
    expect(diagram.downstream).toMatchObject([
      { label: "db", protocol: "SQL" }, { label: "cache", protocol: "Redis" }, { label: "MinIO", protocol: "Storage" },
    ]);
    expect(JSON.stringify(diagram) + render(inputs)).not.toMatch(/sentinel|postgresql:|redis:|minio-private/);
    expect(names(buildServiceWireDiagram({ ...inputs, service: services[1] }).downstream)).toEqual(["Shop"]);
    expect(names(buildServiceWireDiagram({ ...inputs, service: services[2] }).upstream)).toEqual(["Shop"]);
  });

  it("shows database clients before the store, reports and replicas after it", () => {
    const clients = [api, app("Inventory worker"), app("Reports"), app("daily-backup"), db("replica"), app("Dashboard")];
    const graph = { edges: clients.map(client => ({ source: client.id, target: orders.id })) };
    const diagram = buildServiceWireDiagram({ service: orders, services: clients, graph });
    expect(names(diagram.upstream)).toEqual([api.name, "Inventory worker"]);
    expect(names(diagram.downstream)).toEqual(["Reports", "daily-backup", "replica", "Dashboard"]);
    expect(diagram.upstream.every(node => node.protocol === "SQL")).toBe(true);
  });

  it("shows the dashboard's own database, cache and bucket as destinations", () => {
    const service = app("Workshop Dashboard");
    const services = [orders, db("cache", "redis"), app("Object Storage")];
    const graph = { edges: services.map(target => ({ source: service.id, target: target.id })) };
    expect(buildServiceWireDiagram({ service, services, graph }).downstream.map(n => n.protocol))
      .toEqual(["SQL", "Redis", "Storage"]);
  });

  it("keeps inbound triggers and model providers upstream of the app and its consumers downstream", () => {
    const services = [app("Input"), app("Cron"), app("Model"), app("Report worker")];
    const graph = { edges: [
      { source: "Input", target: api.id }, { source: "Cron", target: api.id },
      { source: api.id, target: "Model" }, { source: "Report worker", target: api.id },
    ] };
    const diagram = buildServiceWireDiagram({ service: api, services, graph });
    expect(names(diagram.upstream)).toEqual(["Input", "Cron", "Model"]);
    expect(names(diagram.downstream)).toEqual(["Report worker"]);
  });

  it("uses key-only database and cache hints when there is no named peer", () => {
    const service = app("Worker", { env: "DATABASE_URL=sentinel\nREDIS_URL=sentinel" });
    expect(names(buildServiceWireDiagram({ service, services: [] }).downstream)).toEqual(["Database", "Redis"]);
  });

  it("ignores loops, disconnected peers, missing services and stale project or environment links", () => {
    const services = [api, app("other", { projectId: "other" }), app("staging", { environmentId: "test" }), orders];
    const graph = { edges: [
      ...["missing", "other", "staging", api.id].map(target => ({ source: api.id, target })),
      { source: "missing", target: orders.id },
    ] };
    expect(buildServiceWireDiagram({ service: api, services, graph })).toEqual({ upstream: [], downstream: [] });
  });

  it("projects a single volume destination without showing paths, file mounts or tmpfs", () => {
    const service = { ...api, kind: "compose", composeFile: `services:
  worker:
    volumes:
      - ./sentinel:/data
      - volume:/sentinel` } as unknown as ComposeService;
    const diagram = buildServiceWireDiagram({ service: redactServiceForClient(service), services: [] });
    expect(diagram.downstream).toMatchObject([{ id: "volumes", protocol: "Storage" }]);
    expect(JSON.stringify(diagram)).not.toContain("sentinel");
    const withMount = (type: "volume" | "bind" | "file") =>
      buildServiceWireDiagram({ service: { ...orders, mounts: [{ type }] }, services: [] }).downstream;
    expect(withMount("file")).toEqual([]);
    expect(withMount("volume")).toMatchObject([{ label: "Volumes" }]);
    expect(withMount("bind")).toMatchObject([{ label: "Volumes" }]);
  });
});

describe("scoped Wire Bus events", () => {
  const service = app("source");
  const target = app("target");
  const services = [service, target];

  it("consolidates retries and reference hints, retains distinct topics and real bidirectional edges", () => {
    const wires = [topic, topic, { ...topic, topic: "order.shipped" },
      { ...topic, source: "target", target: "source", topic: "order.paid" }];
    const graph = { edges: [{ source: service.id, target: target.id }] };
    const { upstream, downstream } = buildServiceWireDiagram({ service, services, wires, graph });
    expect(downstream).toMatchObject([{ serviceId: target.id, protocol: "Events", topics: ["order.created", "order.shipped"] }]);
    expect(upstream).toMatchObject([{ serviceId: target.id, detail: "Typed wire order.paid · Events" }]);
  });

  it("drops unsafe topics, out-of-scope and orphan AI routes, and projects no payload", () => {
    const wires = [
      { ...topic, environmentId: "dev" }, { ...topic, projectId: "elsewhere" }, { ...topic, target: "ai:missing" },
      { ...topic, topic: "secret:sentinel" }, { ...topic, topic: "https://sentinel" },
      { ...topic, target: service.id }, { ...topic, source: "other" },
      { ...topic, topic: "order.paid", payload: { secret: "sentinel" } },
    ];
    const result = buildServiceWireDiagram({ service, services, wires });
    expect(result.downstream).toMatchObject([{ topics: ["order.paid"] }]);
    expect(result.upstream).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/sentinel|payload|missing/);
  });

  it("keeps external event topics visible without turning worker IDs into names or links", () => {
    const wires = [{ ...topic, target: "external-runner" }, { ...topic, target: "other-service" }];
    const inputs = { service, services: [...services, app("other-service", { projectId: "other" })], wires };
    const diagram = buildServiceWireDiagram(inputs);
    expect(diagram.downstream).toMatchObject([{ label: "Event destination", topics: ["order.created"] }]);
    expect(diagram.downstream[0].serviceId).toBeUndefined();
    expect(render(inputs)).not.toMatch(/other-service|external-runner/);
  });
});

describe("AI and external integrations", () => {
  it("uses only the primary safe domain's protocol and hostname for public traffic", () => {
    const service = app("Site", { domains: [
      { host: "legacy.example", https: false }, { host: "javascript:sentinel", https: true },
      { host: "shop.example", path: "/login", https: true },
    ] as Application["domains"] });
    const inputs = { service, services: [] };
    expect(buildServiceWireDiagram(inputs).upstream).toMatchObject([
      { label: "Public traffic", protocol: "HTTPS", detail: "Public HTTPS domain shop.example" },
    ]);
    const html = render(inputs);
    expect(html).toContain('href="https://shop.example/login" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain('aria-label="Open Site"');
    expect(html).not.toMatch(/legacy|sentinel/);
  });

  it("keeps bound models and planning badges local to their scope, hiding endpoints and model settings", () => {
    const service = app(api.name, { env: "OPENAI_BASE_URL=sentinel\nOLLAMA_HOST=sentinel" });
    const aiNodes = [ai, { ...ai, id: "other", projectId: "other" }, { ...ai, id: "dev", environmentId: "dev" },
      { ...ai, id: "unbound", connectedServiceIds: [] }];
    const inputs = { service, services: [], aiNodes };
    const diagram = buildServiceWireDiagram(inputs);
    expect(diagram.upstream).toMatchObject([{ label: "Studio", badge: "8GB Laptop", protocol: "Local AI" }]);
    expect(diagram.upstream[0].detail).toContain("goal");
    expect(JSON.stringify(diagram) + render(inputs)).not.toMatch(/sentinel|endpointUrl|hasApiKey/);
    expect(buildServiceWireDiagram({ ...inputs, service: orders, aiNodes: [{ ...ai, connectedServiceIds: [orders.id] }] }).upstream).toEqual([]);
  });

  it("matches only an unambiguous named AI reference and labels a cloud plan as a goal", () => {
    const raw = app("Client", { env: "AI_ENDPOINT=${{Studio.URL}}" });
    const service = redactServiceForClient(raw);
    const graph = buildServiceReferenceGraph([raw]);
    const model = { ...ai, plan: { ...ai.plan!, tier: "tee" as const } };
    const inputs = { service, services: [service], graph, aiNodes: [model] };
    expect(buildServiceWireDiagram(inputs).upstream).toMatchObject([{ badge: "Hardware TEE goal", protocol: "AI" }]);
    expect(buildServiceWireDiagram({ ...inputs, aiNodes: [model, { ...model, id: "two" }] }).upstream)
      .toMatchObject([{ label: "Local AI Runtime" }]);
  });

  it("shows a typed AI connection once and handles nodes without a hardware plan", () => {
    const service = app("source");
    const wires = [{ ...topic, source: "ai:model", target: service.id }];
    const aiNodes = [{ ...ai, plan: undefined, connectedServiceIds: [service.id] }];
    const diagram = buildServiceWireDiagram({ service, services: [], wires, aiNodes });
    expect(diagram.upstream).toMatchObject([{ label: "Studio", detail: "Typed wire order.created · Events · Ollama · Location unverified" }]);
  });

  it("keeps integration explanations useful after redaction without values in the model or markup", () => {
    const raw = app("Shop", { env: [
      "POSTHOG_HOST=https://sentinel@analytics.internal", "POSTHOG_API_KEY=sentinel", "STRIPE_SECRET_KEY=sentinel",
      "WEBHOOK_SECRET=sentinel", "S3_BUCKET=sentinel", "R2_ENDPOINT=sentinel", "SMTP_HOST=sentinel",
      "ATTIO_API_KEY=sentinel", "DISCORD_TOKEN=sentinel", "AMPLITUDE_KEY=sentinel", "NOTE=TWILIO_AUTH_TOKEN",
    ].join("\n") });
    const inputs = { service: redactServiceForClient(raw), services: [] };
    const diagram = buildServiceWireDiagram(inputs);
    expect(names(diagram.upstream)).toEqual(["PostHog", "Stripe", "Webhooks / Alerts"]);
    expect(names(diagram.downstream)).toEqual(["Object Storage", "Email Delivery", "CRM", "Webhooks / Alerts", "Retention Analytics"]);
    expect(diagram.upstream[0].detail).toBe("Detected from POSTHOG_HOST · Analytics");
    expect(JSON.stringify(diagram) + render(inputs)).not.toMatch(/sentinel|analytics.internal|TWILIO/);
  });
});

describe("overview diagram rendering", () => {
  it("renders runtime truth and a bounded number of nodes per side", () => {
    const service = app("Worker", { runtime: { health: "degraded", total: 2, running: 1 } });
    const services: Service[] = Array.from({ length: 15 }, (_, i) => app(`side-${i}`));
    const wires = services.map((peer, i) => ({ ...topic,
      source: i < 7 ? peer.id : service.id, target: i < 7 ? service.id : peer.id,
    }));
    const html = render({ service, services, wires });
    expect(html).toContain("Degraded");
    expect(html).toContain("+1 more");
    expect(html).toContain("+2 more");
    expect(html.match(/aria-label="View service /g)).toHaveLength(12);
    expect(html).toMatch(/<path[^>]+d="M0 [^"]+ C/);
    expect(html).toContain("Typed wire order.created");
  });

  it.each([app("New"), db("New")])("offers a working empty-state action for $kind", service => {
    const html = render({ service, services: [] });
    expect(html).toContain("No connections yet.");
    expect(html).toContain(service.kind === "database" ? "Connect an app" : "Add a domain");
    expect(html).not.toContain("href=");
  });
});
