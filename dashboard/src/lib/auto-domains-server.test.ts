import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  request: vi.fn(), revalidatePath: vi.fn(), redirect: new Error("NEXT_REDIRECT"),
}));
vi.mock("server-only", () => ({}));
vi.mock("./dokploy", () => ({ request: mocks.request }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: (error: unknown) => { if (error === mocks.redirect) throw error; },
}));

import { getAutoDomainStatusAction, repairAutoDomainsAction } from "../app/auto-domain-actions";

const oldIp = "35.243.232.60";
const currentIp = "34.24.115.174";
const oldHost = "app-xyz-1a2b3c-35-243-232-60.sslip.io";
const newHost = "app-xyz-1a2b3c-34-24-115-174.sslip.io";
const tree = [{ environments: [{ applications: [{ applicationId: "app-1" }], compose: [] }] }];
const domain = { domainId: "domain-1", applicationId: "app-1", host: oldHost,
  https: true, port: 8080, path: "/api", certificateType: "custom", customCertResolver: "resolver",
  internalPath: "/v2", stripPath: true, middlewares: ["auth"], enabled: false, forwardAuthEnabled: true };
const app = { applicationId: "app-1", serverId: null, appName: "app-xyz", domains: [domain] };
const trpc = (value: unknown) => ({ result: { data: { json: value } } });

function respond(...values: unknown[]) {
  values.forEach((value) => mocks.request.mockResolvedValueOnce(value));
}
function writes() {
  return mocks.request.mock.calls.filter(([, init]) => init?.method === "POST");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.request.mockReset();
  mocks.request.mockImplementation(() => { throw new Error("Unexpected request"); });
  vi.stubEnv("SWITCHYARD_HOST_IP", currentIp);
});
afterEach(() => vi.unstubAllEnvs());

describe("auto URL status", () => {
  it("uses authorized service details and exposes only safe IP/host data", async () => {
    respond(tree, trpc(oldIp), { ...app, env: "PASSWORD=SENTINEL_SECRET" });
    const result = await getAutoDomainStatusAction();
    expect(result).toEqual({ ok: true, status: {
      currentIp, dokployIp: oldIp, dokployIpStale: true, embeddedIps: [oldIp], staleCount: 1,
      domains: [{ serviceType: "application", serviceId: "app-1", serviceName: "app-xyz", domainId: "domain-1",
        host: oldHost, newHost, oldIp }],
    } });
    expect(JSON.stringify(result)).not.toContain("SENTINEL_SECRET");
    expect(mocks.request.mock.calls.map(([path]) => path)).toEqual([
      "project.all", "trpc/settings.getIp", "application.one?applicationId=app-1",
    ]);
    expect(writes()).toEqual([]);
  });

  it("skips custom domains, foreign owners, previews and remote services", async () => {
    respond([{ environments: [{ applications: [
      { applicationId: "app-1" }, { applicationId: "remote" },
      { applicationId: "remote-summary", serverId: "server-2" },
    ] }] }], trpc(currentIp), { ...app, domains: [
      domain,
      { ...domain, domainId: "custom", host: "custom.example.com" },
      { ...domain, domainId: "custom-wildcard", host: "shop.35.243.232.60.sslip.io" },
      { ...domain, domainId: "foreign", applicationId: "someone-else" },
      { ...domain, domainId: "preview", previewDeploymentId: "preview-1" },
      { ...domain, domainId: "wrong-kind", composeId: "compose-1" },
    ] }, { ...app, applicationId: "remote", serverId: "server-2" });
    const result = await getAutoDomainStatusAction();
    expect(result).toMatchObject({ ok: true, status: { staleCount: 1, dokployIpStale: false } });
    expect(mocks.request).toHaveBeenCalledTimes(4);
    expect(writes()).toEqual([]);
  });

  it.each([oldIp, "2001:db8::7"])("leaves a public link and Dokploy's public address %s alone when the server only knows its private one", async (dokployIp) => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "192.168.1.20");
    respond(tree, trpc(dokployIp), app);
    expect(await getAutoDomainStatusAction()).toMatchObject({ ok: true, status: {
      currentIp: "192.168.1.20", dokployIpStale: false, embeddedIps: [oldIp], staleCount: 0, domains: [],
    } });
    respond(tree, trpc(dokployIp), app);
    expect(await repairAutoDomainsAction()).toMatchObject({ ok: true, updated: 0, serverIpUpdated: false });
    expect(writes()).toEqual([]);
    // After a failed update, the same link is applied again.
    respond(tree, trpc(dokployIp), app, app, {});
    expect(await repairAutoDomainsAction(["domain-1"])).toMatchObject({ ok: true, updated: 1, serverIpUpdated: false });
    expect(writes()).toEqual([["domain.update", { method: "POST", body: { domainId: "domain-1", host: oldHost } }]]);
  });

  it.each(["", "10.0.0.9"])("still offers the new private address on a server without a public one, when Dokploy knows %j", async (dokployIp) => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "192.168.1.20");
    respond(tree, trpc(dokployIp), { ...app, domains: [{ ...domain, host: "app-xyz-1a2b3c-10-0-0-9.sslip.io" }] });
    expect(await getAutoDomainStatusAction()).toMatchObject({ ok: true, status: {
      dokployIpStale: true, staleCount: 1, domains: [{ newHost: "app-xyz-1a2b3c-192-168-1-20.sslip.io" }],
    } });
  });

  it("authenticates even when host IP detection is unavailable", async () => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "");
    respond(tree);
    expect(await getAutoDomainStatusAction()).toEqual({ ok: true, status: {
      currentIp: null, dokployIp: null, dokployIpStale: false, embeddedIps: [], staleCount: 0, domains: [],
    } });
    expect(mocks.request).toHaveBeenCalledExactlyOnceWith("project.all");
  });

  it("does not read services outside the current user's project tree", async () => {
    respond([], trpc(currentIp));
    expect(await getAutoDomainStatusAction()).toMatchObject({ ok: true, status: { staleCount: 0 } });
    expect(mocks.request).toHaveBeenCalledTimes(2);
  });

  it("fails closed on contradictory detail IDs", async () => {
    respond(tree, trpc(oldIp), { ...app, applicationId: "other-app" });
    expect(await getAutoDomainStatusAction()).toEqual({ ok: false, error: "Could not check auto URLs." });
    expect(writes()).toEqual([]);
  });
});

describe("explicit auto URL repair", () => {
  it("updates server generation settings and patches only the stale host", async () => {
    respond(tree, trpc(oldIp), app, trpc({ serverIp: currentIp }), app, {});
    expect(await repairAutoDomainsAction()).toEqual({ ok: true, updated: 1, serverIpUpdated: true, composeNeedsDeploy: [], failedDomainIds: [] });
    expect(writes()).toEqual([
      ["trpc/settings.updateServerIp", { method: "POST", body: { json: { serverIp: currentIp } } }],
      ["domain.update", { method: "POST", body: { domainId: "domain-1", host: newHost } }],
    ]);
    // No https/port/path/certificate/middleware/disabled/compose fields are reset.
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/");
  });

  it("re-reads membership and domains after a prior status view", async () => {
    respond(tree, trpc(oldIp), app);
    expect(await getAutoDomainStatusAction()).toMatchObject({ ok: true, status: { staleCount: 1 } });
    respond([], trpc(currentIp));
    expect(await repairAutoDomainsAction()).toEqual({ ok: true, updated: 0, serverIpUpdated: false, composeNeedsDeploy: [], failedDomainIds: [] });
    expect(mocks.request.mock.calls.filter(([path]) => path === "project.all")).toHaveLength(2);
    expect(writes()).toEqual([]);
  });

  it("uses the current stored hostname instead of a previously displayed auto host", async () => {
    respond(tree, trpc(oldIp), app);
    await getAutoDomainStatusAction();
    respond(tree, trpc(currentIp), { ...app, domains: [{ ...domain, host: "custom.example.com" }] });
    expect(await repairAutoDomainsAction()).toEqual({ ok: true, updated: 0, serverIpUpdated: false, composeNeedsDeploy: [], failedDomainIds: [] });
    expect(writes()).toEqual([]);
  });

  it("repairs stale Dokploy settings even without existing auto domains", async () => {
    respond([], trpc(oldIp), trpc({ serverIp: currentIp }));
    expect(await repairAutoDomainsAction()).toEqual({ ok: true, updated: 0, serverIpUpdated: true, composeNeedsDeploy: [], failedDomainIds: [] });
    expect(writes()).toHaveLength(1);
  });

  it("leaves domains unchanged when Dokploy denies the server setting update", async () => {
    respond(tree, trpc(oldIp), app);
    mocks.request.mockRejectedValueOnce(new Error("FORBIDDEN SENTINEL_CREDENTIAL"));
    const result = await repairAutoDomainsAction();
    expect(result).toMatchObject({ ok: false, updated: 0, serverIpUpdated: false });
    expect(JSON.stringify(result)).not.toContain("SENTINEL_CREDENTIAL");
    expect(writes().map(([path]) => path)).toEqual(["trpc/settings.updateServerIp"]);
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("reports and revalidates partial progress without exposing backend errors", async () => {
    const currentApp = { ...app, domains: [domain, { ...domain, domainId: "domain-2" }] };
    respond(tree, trpc(currentIp), currentApp, currentApp, {}, currentApp);
    mocks.request.mockRejectedValueOnce(new Error("SENTINEL_BACKEND_SECRET"));
    const result = await repairAutoDomainsAction();
    expect(result).toMatchObject({ ok: false, updated: 1, serverIpUpdated: false });
    expect(JSON.stringify(result)).not.toContain("SENTINEL_BACKEND_SECRET");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/");
  });

  it("keeps compose routing intact and returns one explicit redeploy reminder per changed stack", async () => {
    const composeDomain = { ...domain, applicationId: null, composeId: "stack-1", serviceName: "web" };
    const stack = {
      composeId: "stack-1", serverId: null, domains: [composeDomain, { ...composeDomain, domainId: "domain-2" }],
    };
    respond([{ environments: [{ compose: [{ composeId: "stack-1" }] }] }], trpc(currentIp), stack, stack, {}, stack, {});
    expect(await repairAutoDomainsAction()).toEqual({
      ok: true, updated: 2, serverIpUpdated: false, composeNeedsDeploy: ["stack-1"], failedDomainIds: [],
    });
    expect(writes()).toEqual([
      ["domain.update", { method: "POST", body: { domainId: "domain-1", host: newHost } }],
      ["domain.update", { method: "POST", body: { domainId: "domain-2", host: newHost } }],
    ]);
    expect(mocks.request.mock.calls.some(([path]) => /compose\.(deploy|redeploy|update)/.test(path))).toBe(false);
  });

  it("retains the compose redeploy reminder when another URL fails to update", async () => {
    const stack = {
      composeId: "stack-1", serverId: null, domains: [
        { ...domain, applicationId: null }, { ...domain, applicationId: null, domainId: "domain-2" },
      ],
    };
    respond([{ environments: [{ compose: [{ composeId: "stack-1" }] }] }], trpc(currentIp), stack, stack, {}, stack);
    mocks.request.mockRejectedValueOnce(new Error("backend failed"));
    expect(await repairAutoDomainsAction()).toMatchObject({
      ok: false, updated: 1, serverIpUpdated: false, composeNeedsDeploy: ["stack-1"],
    });
  });

  it("does not overwrite a domain converted to custom between scan and patch", async () => {
    respond(tree, trpc(currentIp), app, { ...app, domains: [{ ...domain, host: "custom.example.com" }] });
    expect(await repairAutoDomainsAction()).toMatchObject({ ok: true, updated: 0, failedDomainIds: [] });
    expect(writes()).toEqual([]);
  });

  it("does not change a service moved to a remote server between scan and patch", async () => {
    respond(tree, trpc(currentIp), app, { ...app, serverId: "remote-server" });
    expect(await repairAutoDomainsAction()).toMatchObject({ ok: true, updated: 0 });
    expect(writes()).toEqual([]);
  });

  it("reapplies routing on explicit retry after Dokploy saves the host then fails", async () => {
    respond(tree, trpc(currentIp), app, app);
    mocks.request.mockRejectedValueOnce(new Error("Traefik configuration failed after save"));
    const failed = await repairAutoDomainsAction();
    expect(failed).toMatchObject({ ok: false, updated: 0, failedDomainIds: ["domain-1"] });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/");
    const persisted = { ...app, domains: [{ ...domain, host: newHost }] };
    respond(tree, trpc(currentIp), persisted);
    expect(await getAutoDomainStatusAction()).toMatchObject({ ok: true, status: { staleCount: 0 } });
    respond(tree, trpc(currentIp), persisted, persisted, {});
    expect(await repairAutoDomainsAction(["domain-1"])).toMatchObject({ ok: true, updated: 1, failedDomainIds: [] });
    expect(writes()).toEqual([
      ["domain.update", { method: "POST", body: { domainId: "domain-1", host: newHost } }],
      ["domain.update", { method: "POST", body: { domainId: "domain-1", host: newHost } }],
    ]);
  });

  it("reauthorizes retry IDs and never retries foreign or custom hosts", async () => {
    respond(tree, trpc(currentIp), { ...app, domains: [{ ...domain, host: "custom.example.com" }] });
    expect(await repairAutoDomainsAction(["domain-1", "foreign-domain"])).toMatchObject({ ok: true, updated: 0 });
    expect(writes()).toEqual([]);
    expect(mocks.request).toHaveBeenCalledTimes(3);
  });

  it.each([null, ["id&host=evil"], { host: "evil" }, [123]])("rejects forged retry arguments before any request", async (input) => {
    expect(await repairAutoDomainsAction(input as string[])).toMatchObject({ ok: false, updated: 0 });
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it.each([getAutoDomainStatusAction, repairAutoDomainsAction])("preserves authentication redirects", async (action) => {
    mocks.request.mockRejectedValueOnce(mocks.redirect);
    await expect(action()).rejects.toBe(mocks.redirect);
    expect(writes()).toEqual([]);
  });

  it.each(["/login", "/api/session/expired", "/login?expired=1"])("keeps mounted editors during session expiry at %s", async (path) => {
    const expired = Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${path};307;` });
    mocks.request.mockRejectedValueOnce(expired);
    expect(await getAutoDomainStatusAction()).toMatchObject({ ok: false, code: "unauthenticated" });
    mocks.request.mockRejectedValueOnce(expired);
    expect(await repairAutoDomainsAction()).toMatchObject({
      ok: false, code: "unauthenticated", updated: 0, serverIpUpdated: false, composeNeedsDeploy: [],
    });
    expect(writes()).toEqual([]);
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("returns recoverable session expiry with completed and uncertain writes intact", async () => {
    const currentApp = { ...app, domains: [domain, { ...domain, domainId: "domain-2" }] };
    respond(tree, trpc(currentIp), currentApp, currentApp, {}, currentApp);
    mocks.request.mockRejectedValueOnce(Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;replace;/api/session/expired;307;",
    }));
    expect(await repairAutoDomainsAction()).toMatchObject({
      ok: false, code: "unauthenticated", updated: 1, failedDomainIds: ["domain-2"],
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/");
  });

  it("fails closed when host IP is not usable", async () => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "bad.example");
    respond(tree);
    expect(await repairAutoDomainsAction()).toMatchObject({ ok: false, updated: 0, serverIpUpdated: false });
    expect(writes()).toEqual([]);
  });
});
