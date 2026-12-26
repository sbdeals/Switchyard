import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./dokploy", () => ({ request: vi.fn() }));
vi.mock("./environment-preview-server", () => ({ recordPreview: vi.fn() }));
vi.mock("./project-webhooks", () => ({ emitProjectWebhook: vi.fn() }));

import { request } from "./dokploy";
import { recordPreview } from "./environment-preview-server";
import { emitProjectWebhook } from "./project-webhooks";
import {
  duplicateError,
  duplicateOptions,
  executeEnvironmentDuplicate,
  prepareEnvironmentDuplicate,
  type DuplicateEvent,
} from "./environment-duplicate-server";
import type { DuplicateOptions } from "./environment-duplicate";
import { storeReferenceEnvironment } from "./reference-environment";

const options: DuplicateOptions = { projectId: "project", sourceEnvironmentId: "source", name: "staging" };
const call = vi.mocked(request);
let sourceEnv: Record<string, unknown>;
let details: Record<string, Record<string, unknown>>;
let mounts: Record<string, Record<string, unknown>[]>;
let failPath: string | undefined;

beforeEach(() => {
  call.mockReset();
  vi.mocked(recordPreview).mockReset();
  vi.mocked(emitProjectWebhook).mockReset();
  failPath = undefined;
  sourceEnv = { environmentId: "source", name: "development", env: "SHARED=source-value", compose: [{ composeId: "api" }, { composeId: "worker" }] };
  details = {
    api: { name: "api", sourceType: "raw", composeFile: "services:\n  api:\n    image: nginx:alpine", env: "GREETING=hello" },
    worker: { name: "worker", sourceType: "raw", composeFile: "services:\n  worker:\n    image: alpine", env: "API_URL=http://api:80" },
  };
  mounts = {};
  call.mockImplementation(async (path, init) => {
    if (path === failPath) throw new Error("Dokploy response with SECRET=must-never-leak");
    if (path === "project.all") return [{ projectId: "project", organizationId: "org", name: "Proof", environments: [{ environmentId: "source", name: "development", compose: [{ composeId: "api" }, { composeId: "worker" }] }] }];
    if (path.startsWith("environment.one?")) return sourceEnv;
    if (path.includes(".one?")) return details[new URLSearchParams(path.split("?")[1]).values().next().value as string];
    if (path.startsWith("mounts.listByServiceId?")) return mounts[new URLSearchParams(path.split("?")[1]).get("serviceId")!] ?? [];
    if (path === "environment.create") return { environmentId: "target" };
    if (path.endsWith(".create") && path !== "port.create" && path !== "mounts.create") {
      const type = path.split(".")[0];
      const body = init?.body as Record<string, unknown>;
      return { [`${type}Id`]: `new-${body.name}` };
    }
    return null;
  });
});

async function execute(input = options) {
  const preflight = await prepareEnvironmentDuplicate(input);
  const events: DuplicateEvent[] = [];
  await executeEnvironmentDuplicate(input, preflight.fingerprint, (event) => events.push(event));
  return { preflight, events };
}

function mutations() {
  return call.mock.calls.filter(([, init]) => init?.method === "POST");
}

function referencedDatabase() {
  sourceEnv.compose = [];
  sourceEnv.applications = [{ applicationId: "web" }];
  sourceEnv.postgres = [{ postgresId: "db" }];
  const source = "# retain ${{POSTGRES-OLD.PGHOST}}\nDATABASE_URL=${{POSTGRES-OLD.DATABASE_URL}}\n";
  details.web = {
    name: "web", appName: "web-old", sourceType: "docker", dockerImage: "nginx:alpine",
    env: storeReferenceEnvironment(source, "DATABASE_URL=postgresql://user:runtime-secret-sentinel@postgres-old:5432/db\n"),
  };
  details.db = {
    name: "Postgres", appName: "postgres-old", dockerImage: "postgres:17",
    databaseName: "app", databaseUser: "app", databasePassword: "test-only",
  };
}

describe("environment duplicate orchestration", () => {
  const preview = { serviceIds: ["api"], label: "#42", ttlHours: 72 as const };

  it("reads only the requested sources, records the new IDs, and announces the fork without labels or variables", async () => {
    sourceEnv.libsql = [{ libsqlId: "skipped" }];
    const { preflight, events } = await execute({ ...options, preview });
    expect(preflight.summary.services.map((s) => s.name)).toEqual(["api"]);
    expect(JSON.stringify(call.mock.calls)).not.toContain("worker");
    expect(recordPreview).toHaveBeenCalledWith(
      { projectId: "project", organizationId: "org", environmentId: "target" }, preview,
      [{ kind: "compose", id: "new-api" }], expect.any(Number),
    );
    expect(emitProjectWebhook).toHaveBeenCalledWith("project", "preview.created", { environmentId: "target" }, "org");
    expect(events.at(-1)).toEqual({ type: "done", failed: 0, environmentId: "target" });
  });

  it("refuses hidden IDs even when environment.one would return them", async () => {
    sourceEnv.compose = [{ composeId: "hidden" }];
    await expect(prepareEnvironmentDuplicate({ ...options, preview: { serviceIds: ["hidden"] } })).rejects.toThrow("unavailable");
    expect(call.mock.calls.map(([path]) => path)).toEqual(["project.all"]);
  });

  it("binds the reviewed label, lifetime, organization and service subset to the preflight", async () => {
    const { fingerprint } = await prepareEnvironmentDuplicate({ ...options, preview });
    for (const patch of [{ label: "changed" }, { ttlHours: 24 as const }, { serviceIds: ["worker"] }]) {
      await expect(executeEnvironmentDuplicate({ ...options, preview: { ...preview, ...patch } }, fingerprint, vi.fn()))
        .rejects.toThrow("changed after preflight");
    }
    await expect(executeEnvironmentDuplicate({ ...options, preview }, fingerprint, vi.fn(), { organizationId: "other" }))
      .rejects.toThrow("changed after preflight");
    expect(mutations()).toEqual([]);
    expect(recordPreview).not.toHaveBeenCalled();
  });

  it("records a partial preview for teardown when service setup fails", async () => {
    failPath = "compose.update";
    const { events } = await execute({ ...options, preview });
    expect(events.at(-1)).toMatchObject({ failed: 1 });
    expect(vi.mocked(recordPreview).mock.calls[0][2]).toEqual([{ kind: "compose", id: "new-api" }]);
  });

  it("does not write variables, services or preview metadata to a pre-existing environment", async () => {
    const original = call.getMockImplementation()!;
    call.mockImplementation((path, init) => path === "environment.create"
      ? Promise.resolve({ environmentId: "source" }) : original(path, init));
    await expect(execute({ ...options, preview })).rejects.toThrow("new environment ID");
    expect(mutations().map(([path]) => path)).toEqual(["environment.create"]);
    expect(recordPreview).not.toHaveBeenCalled();
    expect(emitProjectWebhook).not.toHaveBeenCalled();
  });

  it.each([null, {}, { serviceIds: [] }, { serviceIds: ["api", "api"] }, { serviceIds: ["../api"] },
    { ...preview, ttlHours: -1 }, { ...preview, ttlHours: "24" }, { ...preview, label: "bad\nlabel" },
  ])("rejects malformed preview input %j", (preview) => {
    expect(() => duplicateOptions({ ...options, preview })).toThrow();
  });

  it("reads through the user's project and returns a preflight without values", async () => {
    const { summary, fingerprint } = await prepareEnvironmentDuplicate(options);
    expect(summary.services).toHaveLength(2);
    expect(summary.options).toMatchObject({ copyVariables: true, deploy: false });
    expect(summary.environmentVariableCount).toBe(1);
    expect(JSON.stringify(summary)).not.toContain("source-value");
    expect(JSON.stringify(summary)).not.toContain("GREETING=hello");
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(mutations()).toEqual([]);
  });

  it("copies both services and shared variables without deploying or deleting", async () => {
    const { events } = await execute();
    expect(call).toHaveBeenCalledWith("environment.update", { method: "POST", body: { environmentId: "target", env: "SHARED=source-value" } });
    expect(call).toHaveBeenCalledWith("compose.create", { method: "POST", body: { name: "api", environmentId: "target" } });
    expect(call).toHaveBeenCalledWith("compose.saveEnvironment", { method: "POST", body: { composeId: "new-worker", env: "API_URL=http://api:80" } });
    expect(events).toContainEqual({ type: "environment", environmentId: "target" });
    expect(events).toContainEqual({ type: "service", sourceId: "worker", status: "copied", id: "new-worker" });
    expect(events.at(-1)).toEqual({ type: "done", failed: 0, environmentId: "target" });
    expect(mutations().some(([path]) => /deploy|delete|remove/.test(path))).toBe(false);
  });

  it("omits shared and service variables when copy variables is off", async () => {
    await execute({ ...options, copyVariables: false });
    expect(mutations().some(([path]) => /saveEnvironment|environment.update/.test(path))).toBe(false);
  });

  it("copies reference source and retargets appName aliases to preserved display names", async () => {
    referencedDatabase();
    sourceEnv.env = "SHARED_URL=${{postgres-old.DATABASE_URL}}";
    const { plan, summary } = await prepareEnvironmentDuplicate(options);
    expect(plan.services[0].env).toBe("# retain ${{POSTGRES-OLD.PGHOST}}\nDATABASE_URL=${{Postgres.DATABASE_URL}}\n");
    expect(plan.environment?.env).toBe("SHARED_URL=${{Postgres.DATABASE_URL}}");
    expect(JSON.stringify(plan)).not.toContain("runtime-secret-sentinel");
    expect(JSON.stringify(plan)).not.toContain("switchyard:reference-source");
    expect(JSON.stringify(summary)).not.toContain("DATABASE_URL");
    expect(mutations()).toEqual([]);
  });

  it("writes the current name into references to a service that was renamed", async () => {
    referencedDatabase();
    details.db.name = "Main database";
    details.web.env = storeReferenceEnvironment(
      "MODE=prod\nURL=${{Postgres.DATABASE_URL}}\nHOST=${{Removed.PGHOST}}", "MODE=prod\nURL=filled-in\nHOST=removed-1",
      new Map([["postgres", "postgres-old"], ["removed", "removed-1"]]),
    );
    const { plan } = await prepareEnvironmentDuplicate(options);
    expect(plan.services[0].env).toBe("MODE=prod\nURL=${{Main database.DATABASE_URL}}\nHOST=${{Removed.PGHOST}}");
  });

  it("creates database targets before saving an application's copied references", async () => {
    referencedDatabase();
    const { events } = await execute({ ...options, deploy: true });
    const paths = mutations().map(([path]) => path);
    expect(paths.indexOf("application.saveEnvironment")).toBeGreaterThan(paths.indexOf("postgres.create"));
    expect(paths.indexOf("application.saveEnvironment")).toBeGreaterThan(paths.indexOf("postgres.saveEnvironment"));
    expect(paths.indexOf("application.deploy")).toBeGreaterThan(paths.indexOf("application.saveEnvironment"));
    expect(call).toHaveBeenCalledWith("application.saveEnvironment", {
      method: "POST", body: {
        applicationId: "new-web",
        env: "# retain ${{POSTGRES-OLD.PGHOST}}\nDATABASE_URL=${{Postgres.DATABASE_URL}}\n",
        buildArgs: "", buildSecrets: "", createEnvFile: true,
      },
    });
    expect(events).toContainEqual({ type: "service", sourceId: "web", status: "copied", id: "new-web" });
    expect(events.at(-1)).toEqual({ type: "done", failed: 0, environmentId: "target" });
  });

  it("retains a failed deferred reference save and skips every deployment", async () => {
    referencedDatabase();
    failPath = "application.saveEnvironment";
    const { events } = await execute({ ...options, deploy: true });
    expect(events).toContainEqual(expect.objectContaining({ type: "service", sourceId: "web", status: "failed", id: "new-web" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "service", sourceId: "db", status: "deploy-skipped", id: "new-Postgres" }));
    expect(events.at(-1)).toEqual({ type: "done", failed: 1, environmentId: "target" });
    expect(JSON.stringify(events)).not.toContain("SECRET");
    expect(mutations().some(([path]) => /deploy|delete|remove/.test(path))).toBe(false);
  });

  it("preserves native shared, self, and vault references when retargeting", async () => {
    referencedDatabase();
    const source = "postgres-old.PGHOST=local\nSELF=${{postgres-old.PGHOST}}\nPROJECT=${{project.KEY}}\nENV=${{environment.KEY}}\nVAULT=${{vault.KEY}}";
    details.web.env = source;
    const { plan } = await prepareEnvironmentDuplicate(options);
    expect(plan.services[0].env).toBe(source);
  });

  it("avoids shared-scope and local-key collisions in a rewritten display name", async () => {
    referencedDatabase();
    details.db.name = "project";
    details.web.env = "URL=${{postgres-old.DATABASE_URL}}";
    expect((await prepareEnvironmentDuplicate(options)).plan.services[0].env)
      .toBe("URL=${{ project.DATABASE_URL }}");
    details.db.name = "Postgres";
    details.web.env = "Postgres.DATABASE_URL=local\nURL=${{postgres-old.DATABASE_URL}}";
    expect((await prepareEnvironmentDuplicate(options)).plan.services[0].env)
      .toBe("Postgres.DATABASE_URL=local\nURL=${{ Postgres.DATABASE_URL }}");
  });

  it("does not inspect reference metadata when variables are excluded", async () => {
    referencedDatabase();
    details.web.env = "BROKEN=external-edit\n# switchyard:reference-source:v1:invalid";
    const { preflight } = await execute({ ...options, copyVariables: false });
    expect(preflight.plan.services[0].env).toBeUndefined();
    expect(mutations().some(([path]) => /saveEnvironment|environment.update/.test(path))).toBe(false);
  });

  it("rejects source changes since preflight before creating anything", async () => {
    const preflight = await prepareEnvironmentDuplicate(options);
    details.api.env = "GREETING=changed";
    await expect(executeEnvironmentDuplicate(options, preflight.fingerprint, vi.fn())).rejects.toThrow("changed after preflight");
    expect(mutations()).toEqual([]);
  });

  it("reports retained service IDs, continues after a partial failure and skips deploy", async () => {
    const preflight = await prepareEnvironmentDuplicate({ ...options, deploy: true });
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (path, init) => {
      if (path === "compose.update" && (init?.body as Record<string, unknown>).composeId === "new-api") throw new Error("SECRET=must-never-leak");
      return original(path, init);
    });
    const events: DuplicateEvent[] = [];
    await executeEnvironmentDuplicate({ ...options, deploy: true }, preflight.fingerprint, (event) => events.push(event));
    expect(events).toContainEqual(expect.objectContaining({ type: "service", sourceId: "api", status: "failed", id: "new-api" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "service", sourceId: "worker", status: "deploy-skipped", id: "new-worker" }));
    expect(events.at(-1)).toEqual({ type: "done", failed: 1, environmentId: "target" });
    expect(JSON.stringify(events)).not.toContain("SECRET");
    expect(mutations().some(([path]) => /deploy|delete|remove/.test(path))).toBe(false);
  });

  it("queues deployments only after every service is configured and reports deploy failures", async () => {
    failPath = "compose.deploy";
    const { events } = await execute({ ...options, deploy: true });
    const paths = mutations().map(([path]) => path);
    expect(paths.indexOf("compose.deploy")).toBeGreaterThan(paths.lastIndexOf("compose.saveEnvironment"));
    expect(events.filter((event) => event.type === "service" && event.status === "deploy-failed")).toHaveLength(2);
    expect(events.at(-1)).toEqual({ type: "done", failed: 2, environmentId: "target" });
  });

  it("uses fresh volume names and reuses the database's default mount", async () => {
    sourceEnv.compose = [];
    sourceEnv.postgres = [{ postgresId: "db" }];
    details.db = { name: "db", dockerImage: "postgres:17", databaseName: "app", databaseUser: "app", databasePassword: "test-only" };
    mounts.db = [{ mountId: "source-mount", type: "volume", mountPath: "/var/lib/postgresql/data", volumeName: "source-data" }];
    mounts["new-db"] = [{ mountId: "target-mount", type: "volume", mountPath: "/var/lib/postgresql/data", volumeName: "target-default" }];
    await execute();
    expect(call).toHaveBeenCalledWith("mounts.update", { method: "POST", body: { mountId: "target-mount", type: "volume", mountPath: "/var/lib/postgresql/data", volumeName: "duplicate-target-0" } });
    expect(mutations().some(([path]) => path === "mounts.create")).toBe(false);
    expect(JSON.stringify(mutations())).not.toContain("source-data");
  });

  it("preserves sharing of a named volume within the copy using a fresh identity", async () => {
    mounts.api = [
      { type: "volume", mountPath: "/data", volumeName: "source-shared" },
      { type: "volume", mountPath: "/data-again", volumeName: "source-shared" },
    ];
    mounts.worker = [{ type: "volume", mountPath: "/data", volumeName: "source-shared" }];
    await execute();
    const bodies = mutations().filter(([path]) => path === "mounts.create").map(([, init]) => init!.body as Record<string, unknown>);
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies.map((body) => body.volumeName))).toEqual(new Set(["duplicate-target-0"]));
    expect(JSON.stringify(bodies)).not.toContain("source-shared");
    expect(bodies.every((body) => !("sourceVolumeName" in body))).toBe(true);
  });

  it("does not hide unsupported services or accept projects outside the user's tree", async () => {
    sourceEnv.libsql = [{ libsqlId: "unsupported" }];
    await expect(prepareEnvironmentDuplicate(options)).rejects.toThrow("libSQL");
    await expect(prepareEnvironmentDuplicate({ ...options, projectId: "other" })).rejects.toThrow("not found");
    expect(mutations()).toEqual([]);
  });

  it("leaves the new environment visible if shared variables cannot be copied", async () => {
    const { fingerprint } = await prepareEnvironmentDuplicate(options);
    failPath = "environment.update";
    const emit = vi.fn();
    await expect(executeEnvironmentDuplicate(options, fingerprint, emit)).rejects.toThrow("no services were created");
    expect(emit).toHaveBeenCalledWith({ type: "environment", environmentId: "target" });
    expect(mutations().some(([path]) => path === "compose.create")).toBe(false);
  });

  it("rejects malformed options and hides backend error bodies", () => {
    expect(() => duplicateOptions({ ...options, deploy: "true" })).toThrow("Invalid duplicate options");
    expect(duplicateError(new Error("SECRET=must-never-leak"))).not.toContain("SECRET");
  });
});
