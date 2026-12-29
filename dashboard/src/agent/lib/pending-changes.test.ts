import { describe, expect, it } from "vitest";
import {
  adoptMounts, configurationHashes, hasDeploySetting, observePendingChanges, pendingChangesSummary, validPendingChangesState,
  type PendingChangesState,
} from "./pending-changes";
import { storeReferenceEnvironment } from "./reference-environment";

const at = (milliseconds: number) => new Date(milliseconds).toISOString();
const detail = (env = "A=one", extra: Record<string, unknown> = {}) => ({ env, ...extra });
const count = (state: PendingChangesState) => pendingChangesSummary(state).count;
const deployment = (createdAt = 400, startedAt = 500, extra: Record<string, unknown> = {}) => ({
  status: "done", createdAt: at(createdAt), startedAt: at(startedAt), ...extra,
});

describe("pending configuration changes", () => {
  it("seeds a baseline and ignores formatting, comments, ordering and duplicate declarations", () => {
    const first = observePendingChanges(null, detail("A=one\nB=two"), 100);
    const second = observePendingChanges(first, detail("# edited comment\r\nB='two'\r\nA=old\r\nexport A=one\r\n"), 200);
    expect(count(second)).toBe(0);
    expect(second.snapshots).toHaveLength(1);
    expect(second.revision).toBe(first.revision);
  });

  it("counts changed, added and removed variables rather than save operations, including reverts", () => {
    let state = observePendingChanges(null, detail("A=one\nB=two"), 100);
    state = observePendingChanges(state, detail("A=changed\nC=three"), 200);
    expect(count(state)).toBe(3);
    state = observePendingChanges(state, detail("A=another\nC=three"), 250);
    expect(count(state)).toBe(3);
    state = observePendingChanges(state, detail("A=one\nB=two"), 300);
    expect(count(state)).toBe(0);
  });

  it("hashes reference source without counting refreshed materialized credentials", () => {
    const source = "URL=${{database.DATABASE_URL}}";
    const first = observePendingChanges(null, detail(storeReferenceEnvironment(source, "URL=old-secret")), 100);
    const second = observePendingChanges(first, detail(storeReferenceEnvironment(source, "URL=new-secret")), 200);
    expect(count(second)).toBe(0);
    expect(second.revision).toBe(first.revision);
    expect(count(observePendingChanges(second, detail("URL=literal-secret"), 300))).toBe(1);
  });

  it("counts build settings, env build arguments, ports and mounts", () => {
    const initial = detail("A=one", { buildType: "nixpacks", buildArgs: "VERSION=20", ports: [], mounts: [] });
    const state = observePendingChanges(null, initial, 100);
    const updated = observePendingChanges(state, {
      ...initial, buildType: "dockerfile", buildArgs: "VERSION=22", buildSecrets: "TOKEN=build-secret",
      ports: [{ portId: "port-1", targetPort: 3000, publishedPort: 8080 }],
      mounts: [{ mountId: "mount-1", type: "volume", mountPath: "/data", volumeName: "files" }],
    }, 200);
    expect(count(updated)).toBe(5);
  });

  it("doesn't count a mount that is in use already, and goes on counting everything else", () => {
    const mount = (mountId: string, volumeName: string) => ({ mountId, type: "volume", mountPath: `/${mountId}`, volumeName });
    let state = observePendingChanges(null, detail("A=one", { mounts: [mount("m1", "old")] }), 100);
    state = observePendingChanges(state, detail("A=two", { mounts: [mount("m1", "new"), mount("m2", "files")] }), 200);
    expect(count(state)).toBe(3);
    const adopted = adoptMounts(state, ["m1", "gone"]);
    expect(count(adopted)).toBe(2);
    expect(adopted.revision).not.toBe(state.revision);
    expect(validPendingChangesState(adopted)).toBe(true);
    // It is still a change when somebody takes it away again, and a deployment settles the rest as ever.
    expect(count(observePendingChanges(adopted, detail("A=two", { mounts: [mount("m2", "files")] }), 300))).toBe(3);
    expect(count(observePendingChanges(adopted, detail("A=two", { mounts: [mount("m1", "new"), mount("m2", "files")], deployments: [deployment()] }), 600))).toBe(0);
  });

  it("counts domains of a stack, but nothing that Dokploy applies to an application at once", () => {
    const domains = [{ domainId: "private-domain-id", host: "example.test", port: 3000 }];
    const stack = observePendingChanges(null, detail("A=one", { composeId: "stack", domains: [] }), 100);
    expect(count(observePendingChanges(stack, detail("A=one", { composeId: "stack", domains }), 200))).toBe(1);

    const application = observePendingChanges(null, detail("A=one", { applicationId: "app", domains: [] }), 100);
    expect(count(observePendingChanges(application, detail("A=one", {
      applicationId: "app", domains,
      redirects: [{ redirectId: "redirect-1", regex: "/old", replacement: "/new", permanent: true }],
      security: [{ securityId: "security-1", username: "person", password: "password" }],
    }), 200))).toBe(0);
  });

  it("does not depend on whether the reader may see the registry password", () => {
    const image = { sourceType: "docker", dockerImage: "registry.test/app:1", username: "person" };
    const first = observePendingChanges(null, detail("A=one", { ...image, password: "registry-password" }), 100);
    const second = observePendingChanges(first, detail("A=one", { ...image, password: null }), 200);
    expect(count(second)).toBe(0);
    expect(second.snapshots).toHaveLength(1);
  });

  it("ignores service metadata, automatic deploy triggers, cache preferences and array ordering", () => {
    const rows = [{ domainId: "one", host: "one.test" }, { domainId: "two", host: "two.test" }];
    const first = observePendingChanges(null, detail("A=one", { composeId: "stack", domains: rows }), 100);
    const second = observePendingChanges(first, detail("A=one", {
      composeId: "stack", domains: [...rows].reverse(), name: "renamed", description: "notes", applicationStatus: "done",
      autoDeploy: true, triggerType: "tag", watchPaths: ["src"], cleanCache: true,
    }), 200);
    expect(count(second)).toBe(0);
    expect(hasDeploySetting({ applicationId: "app", name: "new", cleanCache: true, autoDeploy: true })).toBe(false);
    expect(hasDeploySetting({ applicationId: "app", command: "node index.js" })).toBe(true);
    expect(hasDeploySetting({ env: "" })).toBe(true);
  });

  it.each(["queued", "running", "error", "cancelled", "idle"])("keeps changes when a deployment is %s", (status) => {
    const first = observePendingChanges(null, detail(), 100);
    const saved = observePendingChanges(first, detail("A=two"), 200);
    expect(count(observePendingChanges(saved, detail("A=two", { deployments: [deployment(300, 400, { status })] }), 700))).toBe(1);
  });

  it("clears only after a successful deployment that started after the saved snapshot", () => {
    const first = observePendingChanges(null, detail(), 100);
    const saved = observePendingChanges(first, detail("A=two"), 200);
    const complete = observePendingChanges(saved, detail("A=two", { deployments: [deployment()] }), 700);
    expect(count(complete)).toBe(0);
    expect(complete.snapshots).toHaveLength(1);
    expect(complete.revision).not.toBe(saved.revision);
  });

  it("keeps edits made after queueing even when the deployment starts later", () => {
    let state = observePendingChanges(null, detail(), 100);
    state = observePendingChanges(state, detail("A=two"), 200);
    state = observePendingChanges(state, detail("A=three\nB=new"), 450);
    state = observePendingChanges(state, detail("A=three\nB=new", { deployments: [deployment()] }), 700);
    expect(count(state)).toBe(2);
  });

  it("keeps edits made during a running deploy after it succeeds, even without an intermediate read", () => {
    let state = observePendingChanges(null, detail(), 100);
    state = observePendingChanges(state, detail("A=two"), 200);
    state = observePendingChanges(state, detail("A=three", { deployments: [deployment()] }), 700);
    expect(count(state)).toBe(1);
    state = observePendingChanges(state, detail("A=three", { deployments: [deployment(800, 900)] }), 1000);
    expect(count(state)).toBe(0);
  });

  it.each(["running", "done", "error"])("does not backdate external edits first observed when a deployment is %s", (status) => {
    const initial = observePendingChanges(null, detail(), 100);
    const saved = observePendingChanges(initial, detail("A=two"), 200);
    const edited = (deployments: unknown[]) => detail("A=two\nB=concurrent", { deployments });
    const seen = observePendingChanges(saved, edited([deployment(400, 500, { status })]), 700);
    expect(seen.snapshots.at(-1)?.capturedAt).toBe(700);
    expect(count(seen)).toBe(status === "done" ? 1 : 2);
    const finished = observePendingChanges(seen, edited([deployment()]), 800);
    expect(count(finished)).toBe(1);
    expect(count(observePendingChanges(finished, edited([deployment(900, 950)]), 1000))).toBe(0);
  });

  it.each([null, "", "invalid"])("requires a valid start time rather than finish/creation time: %j", (startedAt) => {
    const first = observePendingChanges(null, detail(), 100);
    const saved = observePendingChanges(first, detail("A=two"), 200);
    expect(count(observePendingChanges(saved, detail("A=two", {
      deployments: [deployment(300, 400, { startedAt, finishedAt: at(600) })],
    }), 700))).toBe(1);
  });

  it("uses a valid start when creation time is missing and handles offsets by absolute time", () => {
    const first = observePendingChanges(null, detail(), 100);
    const saved = observePendingChanges(first, detail("A=two"), 200);
    const complete = observePendingChanges(saved, detail("A=two", {
      deployments: [deployment(300, 400, { createdAt: null, startedAt: "1969-12-31T19:00:00.500-05:00" })],
    }), 700);
    expect(count(complete)).toBe(0);
  });

  it("retains ambiguous saves at exactly the queue/start timestamp", () => {
    const first = observePendingChanges(null, detail(), 100);
    const saved = observePendingChanges(first, detail("A=two"), 400);
    expect(count(observePendingChanges(saved, detail("A=two", { deployments: [deployment()] }), 700))).toBe(1);
  });

  it("does not reuse historical deployments or rewind the baseline when history is unsorted", () => {
    const history = [deployment(30, 50)];
    let state = observePendingChanges(null, detail("A=one", { deployments: history }), 100);
    state = observePendingChanges(state, detail("A=two", { deployments: history }), 200);
    expect(count(state)).toBe(1);
    state = observePendingChanges(state, detail("A=two", { deployments: [deployment(), ...history] }), 700);
    state = observePendingChanges(state, detail("A=three", { deployments: [...history, deployment()] }), 800);
    expect(count(state)).toBe(1);
  });

  it.each([{ title: "Rollback deployment" }, { description: "Restore previous deployment" }, { isRollback: true }])("does not clear changes for a known rollback: %j", (marker) => {
    const first = observePendingChanges(null, detail(), 100);
    const saved = observePendingChanges(first, detail("A=two"), 200);
    expect(count(observePendingChanges(saved, detail("A=two", { deployments: [deployment(400, 500, marker)] }), 700))).toBe(1);
  });

  it("does not mistake an available rollback image for a rollback operation", () => {
    const first = observePendingChanges(null, detail(), 100);
    const saved = observePendingChanges(first, detail("A=two"), 200);
    expect(count(observePendingChanges(saved, detail("A=two", {
      deployments: [deployment(400, 500, { rollbackId: "available-image" })],
    }), 700))).toBe(0);
  });

  it.each(["Restore button styles", "Fix rollback error handling"])("recognizes an ordinary successful commit titled %s", (title) => {
    const first = observePendingChanges(null, detail(), 100);
    const saved = observePendingChanges(first, detail("A=two"), 200);
    expect(count(observePendingChanges(saved, detail("A=two", {
      deployments: [deployment(400, 500, { title, description: "Restore previously working UI behavior" })],
    }), 700))).toBe(0);
  });

  it("stores only hashes and times with an opaque revision, including malformed reference metadata", () => {
    const source = "SECRET_VARIABLE=private-value\n# switchyard:reference-source:v9:private-metadata";
    const state = observePendingChanges(null, detail(source, { password: "registry-password" }), 100);
    const encoded = JSON.stringify(state);
    for (const secret of ["SECRET_VARIABLE", "private-value", "private-metadata", "registry-password", "password"]) {
      expect(encoded).not.toContain(secret);
    }
    expect(configurationHashes(detail(source))).toEqual(configurationHashes(detail(source)));
    expect(pendingChangesSummary(state)).toEqual({ count: 0, revision: expect.stringMatching(/^[a-f0-9-]{36}$/) });
    expect(validPendingChangesState(JSON.parse(encoded))).toBe(true);
    expect(validPendingChangesState({ ...state, baseline: { secret: "plaintext" } })).toBe(false);
    expect(validPendingChangesState({ ...state, snapshots: [] })).toBe(false);
  });
});
