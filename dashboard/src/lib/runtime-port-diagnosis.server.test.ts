import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  requireServiceOwnership: vi.fn(),
  updateDomain: vi.fn(),
  readContainerLogTail: vi.fn(),
  readServicePortEvidence: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("./dokploy", () => mocks);
vi.mock("./docker", () => ({ readServicePortEvidence: mocks.readServicePortEvidence }));
vi.mock("./project-logs", () => ({ readContainerLogTail: mocks.readContainerLogTail }));

import { readApplicationPortDiagnosis, applyDetectedApplicationPort } from "./runtime-port-diagnosis.server";

const domain = {
  domainId: "domain-1", host: "app.example.invalid", port: 3000, path: "/app",
  https: true, certificateType: "custom", serviceName: null,
};
const app = {
  applicationId: "app-1", appName: "owned-runtime", applicationStatus: "done",
  domains: [domain], env: "TOKEN=private-value",
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireServiceOwnership.mockResolvedValue(undefined);
  mocks.request.mockResolvedValue(app);
  mocks.readServicePortEvidence.mockResolvedValue({ logs: ["Listening on 5006 TOKEN=private-value"] });
  mocks.updateDomain.mockResolvedValue(undefined);
});

describe("authorized runtime port diagnosis", () => {
  it("checks ownership before reading stored metadata and bounded current logs", async () => {
    await expect(readApplicationPortDiagnosis("app-1")).resolves.toEqual([
      { domainId: "domain-1", listeningPort: 5006, routedPort: 3000 },
    ]);
    expect(mocks.requireServiceOwnership).toHaveBeenCalledWith("application", "app-1");
    expect(mocks.request).toHaveBeenCalledWith("application.one?applicationId=app-1");
    expect(mocks.readServicePortEvidence).toHaveBeenCalledWith("owned-runtime", new Set(["owned-runtime"]), mocks.readContainerLogTail);
    expect(mocks.requireServiceOwnership.mock.invocationCallOrder[0]).toBeLessThan(mocks.request.mock.invocationCallOrder[0]);
    expect(mocks.request.mock.invocationCallOrder[0]).toBeLessThan(mocks.readServicePortEvidence.mock.invocationCallOrder[0]);
  });

  it("fails closed before all metadata/log access if ownership cannot be established", async () => {
    mocks.requireServiceOwnership.mockRejectedValue(new Error("Service unavailable"));
    await expect(readApplicationPortDiagnosis("foreign-app")).rejects.toThrow();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.readServicePortEvidence).not.toHaveBeenCalled();
  });

  it.each(["", "app-1&app=foreign", "x".repeat(129), null])("rejects malformed app IDs: %s", async (id) => {
    await expect(readApplicationPortDiagnosis(id as string)).rejects.toMatchObject({ status: 400 });
    expect(mocks.requireServiceOwnership).not.toHaveBeenCalled();
  });

  it("rechecks ownership on every diagnosis", async () => {
    await readApplicationPortDiagnosis("app-1");
    mocks.requireServiceOwnership.mockRejectedValue(new Error("Service unavailable"));
    await expect(readApplicationPortDiagnosis("app-1")).rejects.toThrow();
    expect(mocks.readServicePortEvidence).toHaveBeenCalledTimes(1);
  });

  it("does not read another application's metadata result", async () => {
    mocks.request.mockResolvedValue({ ...app, applicationId: "foreign-app" });
    await expect(readApplicationPortDiagnosis("app-1")).rejects.toMatchObject({ status: 404 });
    expect(mocks.readServicePortEvidence).not.toHaveBeenCalled();
  });

  it.each([
    { applicationStatus: "running" },
    { applicationStatus: "error" },
    { serverId: "remote-host" },
    { domains: [] },
    { domains: [{ ...domain, enabled: false }] },
  ])("does not use local logs for unavailable diagnostic targets: %j", async (patch) => {
    mocks.request.mockResolvedValue({ ...app, ...patch });
    await expect(readApplicationPortDiagnosis("app-1")).resolves.toEqual([]);
    expect(mocks.readServicePortEvidence).not.toHaveBeenCalled();
  });

  it("does not use stored historical logs for missing containers", async () => {
    mocks.readServicePortEvidence.mockResolvedValue(null);
    await expect(readApplicationPortDiagnosis("app-1")).resolves.toEqual([]);
  });

  it("detects a silent static Nixpacks nginx listener from live sockets", async () => {
    mocks.readServicePortEvidence.mockResolvedValue({ sockets: { listeningPorts: [80], reachablePorts: [80] } });
    await expect(readApplicationPortDiagnosis("app-1")).resolves.toEqual([
      { domainId: "domain-1", listeningPort: 80, routedPort: 3000, evidence: "sockets" },
    ]);
    expect(mocks.readContainerLogTail).not.toHaveBeenCalled();
  });

  it("suppresses stale log hints when the routed port currently listens", async () => {
    mocks.readServicePortEvidence.mockResolvedValue({ sockets: { listeningPorts: [3000], reachablePorts: [3000] } });
    await expect(readApplicationPortDiagnosis("app-1")).resolves.toEqual([]);
    expect(mocks.readContainerLogTail).not.toHaveBeenCalled();
  });

  it("does not invent a hint while no current socket is listening", async () => {
    mocks.readServicePortEvidence.mockResolvedValue({ sockets: { listeningPorts: [], reachablePorts: [] } });
    await expect(readApplicationPortDiagnosis("app-1")).resolves.toEqual([]);
    expect(mocks.readContainerLogTail).not.toHaveBeenCalled();
  });

  it("uses current socket evidence instead of a different stale startup port", async () => {
    mocks.readServicePortEvidence.mockResolvedValue({ sockets: { listeningPorts: [80], reachablePorts: [80] } });
    expect((await readApplicationPortDiagnosis("app-1"))[0].listeningPort).toBe(80);
    expect(mocks.readContainerLogTail).not.toHaveBeenCalled();
  });

  it("only diagnoses domains whose routed port differs from the observed listener", async () => {
    mocks.request.mockResolvedValue({ ...app, domains: [domain, { ...domain, domainId: "correct", port: 5006 }] });
    expect(await readApplicationPortDiagnosis("app-1")).toEqual([
      { domainId: "domain-1", listeningPort: 5006, routedPort: 3000 },
    ]);
  });
});

describe("use detected port", () => {
  it("updates only the owned domain's port while preserving its host/path/TLS", async () => {
    await applyDetectedApplicationPort("app-1", "domain-1", 5006, 3000);
    expect(mocks.updateDomain).toHaveBeenCalledWith("domain-1", {
      applicationId: "app-1", expectedPort: 3000, port: 5006,
    });
  });

  it("does not invent missing legacy domain settings when applying a port", async () => {
    mocks.request.mockResolvedValue({ ...app, domains: [{ domainId: "domain-1", host: "app.example.invalid", port: 3000 }] });
    await applyDetectedApplicationPort("app-1", "domain-1", 5006, 3000);
    expect(mocks.updateDomain).toHaveBeenCalledWith("domain-1", {
      applicationId: "app-1", expectedPort: 3000, port: 5006,
    });
  });

  it("refuses a different domain or forged suggestion without writes", async () => {
    await expect(applyDetectedApplicationPort("app-1", "foreign-domain", 5006, 3000)).rejects.toMatchObject({ status: 409 });
    await expect(applyDetectedApplicationPort("app-1", "domain-1", 80, 3000)).rejects.toMatchObject({ status: 409 });
    expect(mocks.updateDomain).not.toHaveBeenCalled();
  });

  it("refuses a previously diagnosed URL that has since been disabled", async () => {
    mocks.request.mockResolvedValue({ ...app, domains: [domain, { ...domain, domainId: "disabled", enabled: false }] });
    await expect(applyDetectedApplicationPort("app-1", "disabled", 5006, 3000)).rejects.toMatchObject({ status: 409 });
    expect(mocks.updateDomain).not.toHaveBeenCalled();
  });

  it("re-reads current logs and rejects stale hints", async () => {
    await readApplicationPortDiagnosis("app-1");
    mocks.readServicePortEvidence.mockResolvedValue({ logs: ["Listening on 3000"] });
    await expect(applyDetectedApplicationPort("app-1", "domain-1", 5006, 3000)).rejects.toMatchObject({ status: 409 });
    expect(mocks.updateDomain).not.toHaveBeenCalled();
  });

  it("rejects a route edited to another port since the hint was displayed", async () => {
    mocks.request.mockResolvedValue({ ...app, domains: [{ ...domain, port: 8080 }] });
    await expect(applyDetectedApplicationPort("app-1", "domain-1", 5006, 3000)).rejects.toMatchObject({ status: 409 });
    expect(mocks.updateDomain).not.toHaveBeenCalled();
  });

  it("rechecks current sockets and refuses a hint if the routed port now listens", async () => {
    mocks.readServicePortEvidence.mockResolvedValueOnce({ sockets: { listeningPorts: [80], reachablePorts: [80] } });
    await readApplicationPortDiagnosis("app-1");
    mocks.readServicePortEvidence.mockResolvedValueOnce({ sockets: { listeningPorts: [3000], reachablePorts: [3000] } });
    await expect(applyDetectedApplicationPort("app-1", "domain-1", 80, 3000)).rejects.toMatchObject({ status: 409 });
    expect(mocks.updateDomain).not.toHaveBeenCalled();
  });

  it("applies the observed static nginx port without changing host, path, or TLS", async () => {
    mocks.readServicePortEvidence.mockResolvedValue({ sockets: { listeningPorts: [80], reachablePorts: [80] } });
    await applyDetectedApplicationPort("app-1", "domain-1", 80, 3000);
    expect(mocks.updateDomain).toHaveBeenCalledWith("domain-1", {
      applicationId: "app-1", expectedPort: 3000, port: 80,
    });
  });

  it.each([0, 65536, 1.5, NaN, "5006"])("rejects malformed ports before reading anything: %s", async (port) => {
    await expect(applyDetectedApplicationPort("app-1", "domain-1", port as number, 3000)).rejects.toMatchObject({ status: 400 });
    expect(mocks.requireServiceOwnership).not.toHaveBeenCalled();
    expect(mocks.updateDomain).not.toHaveBeenCalled();
  });
});
