import { afterEach, describe, expect, it, vi } from "vitest";
import { storeReferenceEnvironment } from "../reference-environment";
import { buildContextGraph } from "./builder";
import { projectContext, type ContextService } from "./project";
import { MAX_LOG_SERVICES } from "./redact";

const readLogs = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "sealed" }) }) }));
vi.mock("../session", () => ({ SESSION_COOKIE: "session", openSession: () => ({ dokployCookie: "user-cookie" }) }));
vi.mock("../docker", () => ({
  readDeploymentRuntimeLogs: readLogs,
  listRuntimeStates: async () => ({ swarm: new Map([["web-app", ["running"]]]), compose: new Map() }),
  deriveSwarmRuntime: () => ({ health: "running" }), deriveComposeRuntime: () => ({ health: "checking" }),
}));
vi.mock("../pending-changes-server", () => ({
  readPendingChanges: async () => ({ count: 2, revision: "a5530432-ba48-4f9b-b9e1-025e125ec123" }),
}));

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

const options = { projectId: "sample", environmentId: "prod" };

function dokploy() {
  const ref = storeReferenceEnvironment("DSN=${{Data.URL}}", "DSN=canary-filled");
  const remote = vi.fn(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("Cookie")).toBe("user-cookie");
    const { pathname, search } = new URL(url);
    switch (pathname + search) {
      case "/api/project.all": return Response.json([{
        projectId: "sample", name: "Example", env: "GLOBAL=canary-project",
        environments: [
          { environmentId: "prod", name: "prod", applications: [{ applicationId: "web" }],
            compose: [{ composeId: "worker" }], postgres: [{ postgresId: "db" }] },
          { environmentId: "other", name: "other", applications: [{ applicationId: "excluded" }] },
        ],
      }]);
      case "/api/environment.one?environmentId=prod": return Response.json({ env: "SHARED=canary-environment" });
      case "/api/application.one?applicationId=web": return Response.json({
        name: "Web", appName: "web-app", serverId: null, applicationStatus: "done", environmentId: "prod",
        sourceType: "docker", dockerImage: "registry.test/job:1", buildSecrets: "ARG=canary-build",
        env: ref, password: "canary-registry", dependsOn: ["worker", "excluded", "canary-edge"],
        domains: [{ host: "web.test", path: "canary-url" }, { host: "https://user:canary@test" }],
        customGitUrl: "https://u:canary-git@example.test", command: "canary-cmd",
        deployments: [{ deploymentId: "canary-id", title: "canary-title", status: "done",
          description: "canary-description", commitAuthor: "canary-author",
          startedAt: "2026-10-26T10:00:05.000Z", createdAt: "canary-date" }],
      });
      case "/api/postgres.one?postgresId=db": return Response.json({
        name: "Data", appName: "backend", serverId: null, databasePassword: "canary-db", env: "INNER=canary-inner",
      });
      case "/api/compose.one?composeId=worker": return Response.json({
        name: "Worker", appName: "worker-app", serverId: "remote", composeFile: "services: canary-yaml",
        env: "ADDRESS=http://web-app:3000", composeStatus: "error",
      });
      default: throw new Error("Unexpected RPC");
    }
  });
  vi.stubGlobal("fetch", remote);
  return remote;
}

describe("live context graph", () => {
  it("uses the user session, reads only the chosen environment, and emits an allowlisted projection", async () => {
    const remote = dokploy();
    const graph = await buildContextGraph(options);
    expect(remote.mock.calls.flat().join(" ")).not.toContain("excluded");
    expect(readLogs).not.toHaveBeenCalled();
    expect(graph.scope).toEqual(options);
    expect(graph.services.map((s) => s.serviceId)).toEqual(["db", "web", "worker"]);
    expect(graph.services[0]).toMatchObject({ kind: "database", engine: "postgres", pending: { status: "unavailable" } });
    expect(graph.services[1]).toMatchObject({
      status: "done", health: "running", dockerImage: "registry.test/job:1", domains: ["web.test"],
      pending: { status: "available", count: 2 },
      deployments: [{ status: "done", startedAt: "2026-10-26T10:00:05.000Z", createdAt: null }],
      envShape: [{ key: "GLOBAL", scope: "project" }, { key: "SHARED", scope: "environment" }, { key: "DSN", scope: "service" }],
    });
    expect(graph.services[2]).toMatchObject({ kind: "compose", status: "error", health: "unavailable" });
    expect(graph.edges).toEqual([
      { source: "web", target: "db", kind: "reference" },
      { source: "web", target: "worker", kind: "dependency" },
      { source: "worker", target: "web", kind: "inferred" },
    ]);
    expect(JSON.stringify(graph)).not.toMatch(/canary|reference-source|http:\/\/web-app|\$\{\{/);
    expect(graph.cursor).toMatchObject({ snapshotId: graph.snapshotId, graphRevision: graph.graphRevision });
    expect(graph.graphRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(graph.pendingChanges).toEqual({ status: "unavailable", count: null });
  });

  it("combines resolved, shared, build and database masks, tolerates Docker failure and omits remote hosts", async () => {
    dokploy();
    const before = await buildContextGraph(options);
    const known = "canary-filled canary-project canary-environment canary-inner canary-db canary-registry canary-build";
    readLogs.mockImplementation(async (app: string) => {
      if (app === "backend") throw new Error("canary-docker");
      return { secrets: ["canary-runtime", "Web"], lines: [{ text: known }, { text: "canary-runtime" }, { text: "timeout" }] };
    });
    const graph = await buildContextGraph({ ...options, includeLogs: true }, (redact) => {
      expect(redact(known)).not.toContain("canary");
    });
    expect(readLogs).toHaveBeenCalledTimes(2);
    expect(graph.logs).toMatchObject([{ serviceId: "web", trust: "data-only" }]);
    expect(graph.logs[0].lines).toContain("timeout");
    expect(graph.graphRevision).toBe(before.graphRevision);
    expect(JSON.stringify(graph)).not.toContain("canary");
  });

  it("offers a separate review mask with the same runtime, workspace, request and nested kit credentials", async () => {
    dokploy();
    vi.stubEnv("SWITCHYARD_AGENT_KITS", JSON.stringify([{
      projectId: "sample", home: { token: "canary-home", entities: ["light.office"] },
      films: { token: "canary-film", familyToken: "canary-family", ownerPassword: 'canary "owner"' },
    }]));
    readLogs.mockResolvedValue({ lines: [], secrets: ["canary-runtime"] });
    const safe = 'MODE=check curl https://example.test/path?q=1\nprintf \'{"ok":true}\'';
    const known = 'canary-project canary-environment canary-build canary-registry canary-db canary-filled '
      + 'canary-runtime canary-request canary-home canary-film canary-family canary "owner"';
    try {
      const receive = vi.fn((normal: (s: string) => string, review: (s: string) => string) => {
        expect(normal(safe)).not.toContain("example.test");
        expect(normal(known)).not.toContain("canary");
        expect(review(safe + "\n" + known)).toEqual(safe + "\n" + Array(12).fill("[REDACTED]").join(" "));
        expect(review("sample light.office")).toBe("sample light.office");
      });
      await buildContextGraph({ ...options, includeLogs: true }, receive, ["canary-request"]);
      expect(receive).toHaveBeenCalledOnce();
    } finally { vi.unstubAllEnvs(); }
  });

  it("fails closed on an unauthorized environment before touching service detail or logs", async () => {
    const remote = dokploy();
    await expect(buildContextGraph({ ...options, environmentId: "hidden", includeLogs: true })).rejects.toMatchObject({ status: 403 });
    expect(remote).toHaveBeenCalledTimes(1);
    expect(readLogs).not.toHaveBeenCalled();
  });
});

describe("canonical context revision", () => {
  const shared = new Map([["prod", { environment: "", project: "" }]]);
  const application = (id: string): ContextService => ({
    ...options, id, name: id, appName: id, serverId: null, status: "done", kind: "application", env: "TOKEN=canary\nOTHER=",
    domains: [{ host: "b.test" }, { host: "a.test" }],
    pendingChanges: { count: 1, revision: "a5530432-ba48-4f9b-b9e1-025e125ec123" },
  });

  it("normalizes ordering and never hashes unprojected secrets", async () => {
    const first = await projectContext(options, { shared, services: [application("one"), application("two")] });
    const second = await projectContext(options, { shared, services: [application("two"), application("one")]
      .map((s) => ({ ...s, domains: s.domains?.reverse(), env: "OTHER=\nTOKEN=canary-replaced" })) });
    expect(first.graphRevision).toBe(second.graphRevision);
    expect(first.pendingChanges).toMatchObject({ status: "available", count: 2 });
    const changed = await projectContext(options, { shared, services: [application("one"), { ...application("two"), status: "error" }] });
    expect(first.graphRevision).not.toBe(changed.graphRevision);
  });

  it("fails closed on malformed metadata, mixed scopes and changed ownership", async () => {
    const service = { ...application("one"), pendingChanges: { count: -1, revision: "canary" } };
    const graph = await projectContext(options, { shared, services: [service, { ...application("other"), environmentId: "staging" }] });
    expect(graph.pendingChanges.status).toBe("unavailable");
    expect(graph.services).toHaveLength(1);
    expect(JSON.stringify(graph)).not.toContain("canary");
    await expect(projectContext(options, {
      shared, services: [{ ...service, detail: { environmentId: "staging" } }],
    })).rejects.toThrow("scope");
    await expect(projectContext(options, {
      shared, services: [{ ...service, detail: { environment: { project: { projectId: "foreign" } } } }],
    })).rejects.toThrow("scope");
  });

  it("uses local health and log data only for an explicitly local target", async () => {
    const readLogs = vi.fn(async () => ({ lines: ["ok"] }));
    const services = [undefined, "", "remote", null].map((serverId, i) => ({
      ...application("service-" + i), serverId, runtime: { health: "running" },
    }));
    const result = await projectContext({ ...options, includeLogs: true }, { shared, services, readLogs });
    expect(readLogs.mock.calls).toEqual([["service-3"]]);
    expect(result.logs.map(log => log.serviceId)).toEqual(["service-3"]);
    expect(result.services.map(service => service.health)).toEqual(["unavailable", "unavailable", "unavailable", "running"]);
  });

  it("bounds log fanout", async () => {
    const readLogs = vi.fn(async () => ({ lines: ["ok"] }));
    const services = Array.from({ length: 20 }, (_, i) => application("service-" + i));
    await projectContext({ ...options, includeLogs: true }, { shared, services, readLogs });
    expect(readLogs).toHaveBeenCalledTimes(MAX_LOG_SERVICES);
  });

  it("skips ambiguous app names and refuses to return IDs matching runtime secrets", async () => {
    const readLogs = vi.fn(async () => ({ lines: ["ok"], secrets: ["sensitive-id"] }));
    const services = [application("sensitive-id"), { ...application("two"), appName: "sensitive-id" }];
    await projectContext({ ...options, includeLogs: true }, { shared, services, readLogs });
    expect(readLogs).not.toHaveBeenCalled();
    await expect(projectContext({ ...options, includeLogs: true }, {
      shared, services: services.slice(0, 1), readLogs,
    })).rejects.toMatchObject({ status: 403 });
  });

  it("tags untrusted service metadata and masks echoes across every service and the driver callback", async () => {
    vi.stubEnv("DOKPLOY_API_KEY", "canary-apikey");
    const data = "canary-apikey canary-cookie canary-secret canary-runtime canary-field canary-malformed";
    const service = {
      ...application("one"), name: "\u001b[31mName\u202e\u0000\t" + data, appName: "canary-secret",
      domains: [{ host: "canary-apikey.test" }], dockerImage: "canary-cookie/image",
      env: "canary-secret=ignored",
    };
    const other = {
      ...application("two"), detail: {
        env: "A=canary-secret\ncanary-malformed", buildSecrets: 'B=\'{"token":"canary-field"}\'',
      },
    };
    const snapshot = await projectContext({ ...options, includeLogs: true }, {
      shared, services: [service, other], secrets: ["canary-cookie"],
      receiveRedactor: (mask) => expect(mask(data)).not.toContain("canary"),
      readLogs: async () => ({ lines: [data], secrets: ["canary-runtime"] }),
    });
    expect(snapshot.services[0]).toMatchObject({ trust: "data-only", appName: "", domains: [], dockerImage: null, envShape: [] });
    expect(snapshot.services[0].name).not.toMatch(/[\p{Cf}\p{Cc}]/u);
    expect(JSON.stringify(snapshot)).not.toContain("canary");
  });

  it("rejects credential-like IDs and oversized scopes before inspecting container logs", async () => {
    const readLogs = vi.fn();
    for (const service of [
      application("ghp_canary"), application("canary"),
      { ...application("one"), env: "A=" + "x".repeat(256 * 1024) },
      { ...application("two"), env: Array.from({ length: 513 }, (_, i) => `K${i}=abc`).join("\n") },
    ]) {
      await expect(projectContext({ ...options, includeLogs: true }, {
        shared, services: [service], readLogs,
      })).rejects.toThrow();
    }
    expect(readLogs).not.toHaveBeenCalled();
  });
});
