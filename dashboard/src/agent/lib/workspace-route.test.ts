vi.mock("server-only", () => ({}));
import type { Service } from "./dokploy";
import { rememberFilledInVariables } from "./deployment-log-secrets";
import { readReferenceEnvironment, storeReferenceEnvironment } from "./reference-environment";
import { redactServiceForClient } from "./service-redaction";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadWorkspace, inferEdges, withVolumeSizes } = vi.hoisted(() => ({
  loadWorkspace: vi.fn(),
  inferEdges: vi.fn(),
  withVolumeSizes: vi.fn(),
}));

vi.mock("@/agent/lib/dokploy", () => ({ loadWorkspace, inferEdges }));
vi.mock("@/agent/lib/volume-usage.server", () => ({ withVolumeSizes }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && error.message === "NEXT_REDIRECT") throw error;
  },
}));

import { GET } from "@/app/api/agent/workspace/route";

const getWorkspace = (query = "") => GET(new Request(`http://localhost/api/agent/workspace${query}`));

const base = {
  projectId: "project", deployments: [], dockerImage: null, env: "TOKEN=ENV_POLL_SENTINEL",
};
const services = [
  {
    ...base, id: "app", kind: "application", description: "Ask Anna before a restart.",
    webhookUrl: "https://example.test/api/deploy/WEBHOOK_POLL_SENTINEL",
    command: "TOKEN=COMMAND_POLL_SENTINEL node server.js",
    healthCheckSwarm: { Test: ["CMD-SHELL", "TOKEN=HEALTH_POLL_SENTINEL check"] },
    repository: "https://user:URL_POLL_SENTINEL@example.test/repo", gitUrl: null,
    registryUrl: null, redirects: [],
  },
  {
    ...base, id: "compose", kind: "compose",
    composeFile: "services:\n  db:\n    image: postgres\n    environment:\n      TOKEN: COMPOSE_POLL_SENTINEL",
  },
  {
    ...base, id: "db", kind: "database", databasePassword: null,
    command: "--password DB_COMMAND_POLL_SENTINEL",
  },
] as Service[];
const redactedServices = services.map(redactServiceForClient);
const projects = [{ id: "project", name: "Project", environments: [] }];
const edges = [{ source: "app", target: "database" }];

beforeEach(() => {
  vi.clearAllMocks();
  loadWorkspace.mockResolvedValue({ services, projects });
  inferEdges.mockReturnValue(edges);
});

describe("workspace polling endpoint", () => {
  it("returns the current user's services, projects and inferred edges without caching", async () => {
    const response = await getWorkspace();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ services: redactedServices, projects, edges, graph: expect.objectContaining({ edges: expect.any(Array), warnings: expect.any(Object) }) });
    expect(inferEdges).toHaveBeenCalledWith(services);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it.each(["", "?serviceId=app"])("reports unavailable tracking without a misleading count on /workspace%s", async (query) => {
    loadWorkspace.mockResolvedValue({ services: [{ ...services[0], pendingChanges: { unavailable: true } }], projects });
    const response = await getWorkspace(query);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.services[0].pendingChanges).toEqual({ unavailable: true });
    expect(JSON.stringify(data)).not.toContain("POLL_SENTINEL");
  });

  it("redacts polling data exactly like page props without changing server-side edge inputs", async () => {
    const original = structuredClone(services);
    const response = await getWorkspace();
    const data = await response.json();
    expect(data.services).toEqual(redactedServices);
    expect(JSON.stringify(data)).not.toContain("POLL_SENTINEL");
    expect(data.services[1]).toMatchObject({ composeFile: null, serviceNames: ["db"], hasPostgres: true });
    expect(services).toEqual(original);
    expect(inferEdges).toHaveBeenCalledWith(services);
  });

  it("draws references to a renamed service without sending what the server remembers about them", async () => {
    const stored = storeReferenceEnvironment("URL=${{Old name.PGPASSWORD}}", "URL=FILLED_IN_SENTINEL", new Map([["old name", "postgres-1"]]));
    const scope = { projectId: "project", environmentId: "environment" };
    loadWorkspace.mockResolvedValue({ projects, services: [
      rememberFilledInVariables({ ...services[0], ...scope, name: "web", appName: "web-1", env: readReferenceEnvironment(stored) } as Service, { env: stored }),
      { ...services[2], ...scope, name: "New name", appName: "postgres-1", env: null },
    ] });
    const data = await (await getWorkspace()).json();
    expect(data.graph).toEqual({ edges: [{ source: "app", target: "db", kind: "reference", variables: ["PGPASSWORD"] }], warnings: {} });
    expect(JSON.stringify(data)).not.toMatch(/old name|FILLED_IN_SENTINEL|switchyard:reference-source/i);
  });

  it("reloads the authenticated workspace on each request without sharing users' data", async () => {
    expect(await (await getWorkspace()).json()).toEqual({ services: redactedServices, projects, edges, graph: expect.objectContaining({ edges: expect.any(Array), warnings: expect.any(Object) }) });
    loadWorkspace.mockResolvedValue({ services: [], projects: [] });
    inferEdges.mockReturnValue([]);
    const response = await getWorkspace();
    expect(await response.json()).toEqual({ services: [], projects: [], edges: [], graph: { edges: [], warnings: {} } });
    expect(loadWorkspace).toHaveBeenCalledTimes(2);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("signals failed refreshes without exposing internal errors or caching failures", async () => {
    loadWorkspace.mockRejectedValue(new Error("private backend response details"));
    const response = await getWorkspace();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Workspace unavailable.", code: "unavailable" });
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(inferEdges).not.toHaveBeenCalled();
  });

  it("measures the volumes only if the page asks for it", async () => {
    const measured = [{ ...projects[0], volumeSizeBytes: 4096 }];
    withVolumeSizes.mockResolvedValue(measured);
    expect((await (await getWorkspace()).json()).projects).toEqual(projects);
    expect(withVolumeSizes).not.toHaveBeenCalled();
    expect((await (await getWorkspace("?volumes=1")).json()).projects).toEqual(measured);
    expect(withVolumeSizes).toHaveBeenCalledExactlyOnceWith(projects, services);
  });

  it("preserves login redirects from the user's authentication", async () => {
    const redirect = new Error("NEXT_REDIRECT");
    loadWorkspace.mockRejectedValue(redirect);
    await expect(getWorkspace()).rejects.toBe(redirect);
    expect(inferEdges).not.toHaveBeenCalled();
  });
});

describe("scoped status snapshots", () => {
  it("deduplicates and scopes detail reads while preserving redaction", async () => {
    const response = await GET(new Request("http://localhost/api/agent/workspace?serviceId=app&serviceId=app&serviceId=db"));
    expect(loadWorkspace).toHaveBeenCalledWith({ serviceIds: ["app", "db"] });
    const data = await response.json();
    expect(data.serviceIds).toEqual(["app", "db"]);
    expect(data.services).toEqual(redactedServices);
    expect(JSON.stringify(data)).not.toContain("POLL_SENTINEL");
    expect(data).not.toHaveProperty("graph");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it.each(["", " ", "a".repeat(257), "bad\u0000id"])("rejects an invalid scoped id before loading details", async (id) => {
    const response = await GET(new Request(`http://localhost/api/agent/workspace?serviceId=${encodeURIComponent(id)}`));
    expect(response.status).toBe(400);
    expect(loadWorkspace).not.toHaveBeenCalled();
  });

  it("bounds batch size", async () => {
    const query = new URLSearchParams();
    for (let i = 0; i < 101; i++) query.append("serviceId", `app-${i}`);
    expect((await GET(new Request(`http://localhost/api/agent/workspace?${query}`))).status).toBe(400);
    expect(loadWorkspace).not.toHaveBeenCalled();
  });
});
