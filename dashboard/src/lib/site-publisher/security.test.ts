import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPublisher, runPublisher } from "./index";
import { signPreview, verifyPreview } from "./preview";
import { getProbeHistory, observe } from "./history";
import { rememberFilledInVariables } from "@/lib/deployment-log-secrets";
import type { Application } from "@/lib/dokploy";

const mocks = vi.hoisted(() => ({
  workspace: vi.fn(), rollback: vi.fn(), builder: vi.fn(), resolve: vi.fn(), request: vi.fn(), owner: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/dokploy", () => ({
  loadWorkspace: mocks.workspace, rollbackToDeployment: mocks.rollback, requireServiceOwnership: mocks.owner,
}));
vi.mock("@/lib/builder-auto", () => ({ saveChosenAppBuilder: mocks.builder }));
vi.mock("@/lib/domain-status-network", () => ({ domainStatusNetwork: { resolve: mocks.resolve } }));
vi.mock("@/lib/platform/network", async original => ({
  ...await original<typeof import("@/lib/platform/network")>(),
  publicRequest: mocks.request,
}));

const domain = { domainId: "main", host: "shop.example.org", https: true, path: "/" };
const release = { deploymentId: "current", status: "done", createdAt: "2026-01-05T00:00:00Z" };
const app = {
  kind: "application", id: "shop", sourceType: "github", name: "Shop",
  status: "done", domains: [domain], deployments: [release],
};
const url = "https://shop.example.org/";

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "preview-test-secret");
  mocks.resolve.mockResolvedValue(["8.8.8.8"]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("publisher boundary checks", () => {
  it("masks server-only registry, webhook, build and shared credentials before showing or probing a binding", async () => {
    const secrets = ["registry-value", "webhook-value", "4312", "QZ", "5692"];
    const service = rememberFilledInVariables({
      ...app, name: "Shop " + secrets.join(" "),
      domains: secrets.map((secret, i) => ({ ...domain, domainId: "domain-" + i, path: "/" + secret })),
    } as Application, {
      password: secrets[0], refreshToken: secrets[1], buildArgs: "ACCESS_TOKEN=" + secrets[2],
      environment: { env: "DB_PASS=" + secrets[3], project: { env: "API_KEY=" + secrets[4] } },
    });
    mocks.workspace.mockResolvedValue({ services: [service] });
    const view = await getPublisher("owner");
    expect(view.apps[0].name).toMatch(/^Shop/);
    for (const secret of secrets) expect(JSON.stringify(view)).not.toContain(secret);
    expect(view.apps[0].domains).toEqual([]);
    await expect(runPublisher("owner", { action: "probe", appId: "shop", domainId: "domain-0", threshold: 3 }))
      .rejects.toMatchObject({ status: 404 });
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it.each(["/api/deploy/other-key", "/webhooks/other-key", "/hooks/other-key", "/private/copied-value"])(
    "keeps private names and routes out of the view and prevents requests to %s", async path => {
      mocks.workspace.mockResolvedValue({ services: [{
        ...app, name: "Sales copied-value", env: "API_TOKEN=copied-value",
        domains: [{ ...domain, path }, { ...domain, domainId: "safe" }],
      }] });
      const view = await getPublisher("owner");
      expect(JSON.stringify(view)).not.toMatch(/copied-value|other-key/);
      expect(view.apps[0].domains.map(entry => entry.id)).toEqual(["safe"]);
      await expect(runPublisher("owner", { action: "probe", appId: "shop", domainId: "main", threshold: 3 }))
        .rejects.toMatchObject({ status: 404 });
      expect(mocks.request).not.toHaveBeenCalled();
      expect(mocks.resolve).not.toHaveBeenCalled();
    },
  );

  it.each(["41592", "qZ"])("omits short and numeric credentials copied to a domain or label (%s)", async secret => {
    mocks.workspace.mockResolvedValue({ services: [{
      ...app, name: "Shop " + secret, env: "API_TOKEN=" + secret, domains: [{ ...domain, path: "/" + secret }],
    }] });
    const view = await getPublisher("owner");
    expect(JSON.stringify(view)).not.toContain(secret);
    expect(view.apps[0].domains).toEqual([]);
  });

  it("refuses unrecognized source types before saving executable build configuration", async () => {
    mocks.workspace.mockResolvedValue({ services: [{ ...app, sourceType: "unknown" }] });
    await expect(runPublisher("owner", { action: "publish", appId: "shop", framework: "vite", output: "dist" }))
      .rejects.toMatchObject({ status: 409 });
    expect(mocks.builder).not.toHaveBeenCalled();
  });

  it("cannot select a failed rollback image with the same ID as an earlier successful release", async () => {
    const previous = { ...release, deploymentId: "previous", createdAt: "2026-01-01T00:00:00Z", rollbackId: "safe" };
    const failed = { ...previous, status: "error", rollbackId: "wrong" };
    mocks.workspace.mockResolvedValue({ services: [{ ...app, deployments: [release, failed, previous] }] });
    await expect(runPublisher("owner", { action: "rollback", appId: "shop", releaseId: "previous" }))
      .rejects.toMatchObject({ status: 409 });
    expect(mocks.rollback).not.toHaveBeenCalled();
  });

  it("refuses duplicate application and domain IDs before making probes", async () => {
    for (const services of [[app, { ...app }], [{ ...app, domains: [domain, { ...domain, host: "other.example.org" }] }]]) {
      mocks.workspace.mockResolvedValue({ services });
      await expect(runPublisher("owner", { action: "probe", appId: "shop", domainId: "main", threshold: 3 }))
        .rejects.toMatchObject({ status: 409 });
    }
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("prevents rollback on ambiguous handles or a change in application ownership", async () => {
    const previous = { ...release, deploymentId: "previous", createdAt: "2026-01-01T00:00:00Z", rollbackId: "snapshot" };
    const action = { action: "rollback", appId: "shop", releaseId: "previous" };
    mocks.workspace.mockResolvedValueOnce({ services: [{ ...app, deployments: [{ ...release, rollbackId: "snapshot" }, previous] }] });
    await expect(runPublisher("owner", action)).rejects.toMatchObject({ status: 409 });
    expect(mocks.owner).not.toHaveBeenCalled();
    const binding = { projectId: "p", environmentId: "e" };
    mocks.workspace.mockResolvedValueOnce({ services: [{ ...app, ...binding, deployments: [release, previous] }] });
    mocks.owner.mockRejectedValueOnce({ status: 403 });
    await expect(runPublisher("owner", action)).rejects.toMatchObject({ status: 403 });
    expect(mocks.owner).toHaveBeenCalledWith("application", "shop", binding);
    expect(mocks.rollback).not.toHaveBeenCalled();
  });

  it("rejects a signed link that expires while checking its destination", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const binding = { appId: "shop", domainId: "main", url, deploymentId: "current" };
    const signed = await signPreview("owner", binding, 1);
    const token = signed.url.split("=")[1];
    mocks.resolve.mockImplementationOnce(async () => {
      vi.setSystemTime(signed.expiresAt);
      return ["8.8.8.8"];
    });
    await expect(verifyPreview("owner", token, () => binding)).rejects.toMatchObject({ status: 404 });
  });

  it("drops obsolete bindings before combining uptime samples for a service", async () => {
    const target = { serviceId: "shop", domainId: "main", url };
    const sample = { at: 1, latencyMs: 50, status: 200, ok: true };
    await observe("changes", target, { sample, threshold: 2 });
    await observe("changes", { ...target, domainId: "removed" }, {
      sample: { ...sample, ok: false, status: 500 }, threshold: 2,
    });
    expect(await getProbeHistory("changes", entry => entry.domainId === "main" && entry.url === target.url))
      .toEqual([{ serviceId: "shop", at: 1, latencyMs: 50, ok: true }]);
  });
});
