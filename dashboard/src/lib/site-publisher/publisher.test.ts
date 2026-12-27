import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { AppDeployment, AppDomain } from "@/lib/dokploy";
import { detectFramework, presets } from "./model";
import { checkDomain, probe, targetUrl } from "./domains";
import { getProbeHistory, loadHistory, observe } from "./history";
import { releaseSnapshots } from "./releases";
import { signPreview, verifyPreview } from "./preview";
import { publisherCommand } from "./validation";
import { getPublisher, runPublisher, previewTarget, PublisherError } from "./index";

const mocks = vi.hoisted(() => ({
  workspace: vi.fn(), deploy: vi.fn(), builder: vi.fn(), rollback: vi.fn(),
  request: vi.fn(), cname: vi.fn(), resolve: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/dokploy", () => ({
  loadWorkspace: mocks.workspace, applyDeployOptions: mocks.deploy, rollbackToDeployment: mocks.rollback,
  requireServiceOwnership: vi.fn(),
}));
vi.mock("@/lib/builder-auto", () => ({ saveChosenAppBuilder: mocks.builder }));
vi.mock("@/lib/platform/network", async original => ({
  ...await original<typeof import("@/lib/platform/network")>(),
  publicRequest: mocks.request,
}));
vi.mock("@/lib/domain-status-network", () => ({ domainStatusNetwork: { resolve: mocks.resolve } }));
vi.mock("node:dns/promises", () => ({ Resolver: class { resolveCname = mocks.cname; } }));

const deploy = (deploymentId: string, day: number, overrides: Partial<AppDeployment> = {}) => ({
  deploymentId, createdAt: `2026-01-0${day}T12:00:00Z`, status: "done",
  description: "private-info", title: "private-info", rollbackId: "handle_" + deploymentId,
  startedAt: null, finishedAt: null, commit: null, ...overrides,
});
const domain = { domainId: "main", host: "example.com", https: true, path: "/" } as AppDomain;
const app = {
  id: "shop", kind: "application", status: "done", name: "Shop", buildType: "nixpacks", sourceType: "github",
  env: "private-info", webhookUrl: "private-info", repository: "private-info", registryUsername: "private-info",
  domains: [domain], deployments: [deploy("first", 1), deploy("second", 2), deploy("broken", 3, { status: "error" })],
};
const scope = "owner";
const url = "https://example.com/";
const target = { serviceId: "shop", domainId: "main", url };
const response = { status: 200, latencyMs: 42, hasHsts: true };
const check = { action: "check", appId: "shop", domainId: "main", redirect: "none" };
const publish = { action: "publish", appId: "shop", framework: "static", output: "public" };

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "publisher-test-key");
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  mocks.workspace.mockResolvedValue({ services: [app] });
  mocks.request.mockResolvedValue(response);
  mocks.resolve.mockResolvedValue(["8.8.8.8", "2606:4700:4700::1111"]);
  mocks.cname.mockResolvedValue(["alias.example.com"]);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("publish presets", () => {
  it("uses config files, dependencies and HTML, prioritizing framework dependencies over build tools", () => {
    expect(detectFramework(["next.config.mjs"])).toBe("nextjs");
    expect(detectFramework(["index.html"], ["vite", "astro"])).toBe("astro");
    expect(detectFramework(["index.html", "vite.config.ts"])).toBe("vite");
    expect(detectFramework(["public/index.html"])).toBe("static");
    expect(detectFramework(["README.md"])).toBeNull();
  });
  it.each([
    ["nextjs", { buildType: "nixpacks", isStaticSpa: false }],
    ["astro", { buildType: "nixpacks", publishDirectory: "dist", isStaticSpa: false }],
    ["vite", { buildType: "nixpacks", publishDirectory: "dist", isStaticSpa: true }],
    ["static", { buildType: "static", publishDirectory: "public", isStaticSpa: false }],
  ] as const)("sets the %s builder before queuing deployment", async (framework, patch) => {
    const result = await runPublisher(scope, { ...publish, framework, output: presets[framework].output });
    expect(mocks.builder).toHaveBeenCalledWith("shop", patch);
    expect(mocks.deploy).toHaveBeenCalledWith("shop", { kind: "deploy" });
    expect(mocks.builder.mock.invocationCallOrder[0]).toBeLessThan(mocks.deploy.mock.invocationCallOrder[0]);
    expect(result.apps[0].busy).toBe(true);
  });
  it.each([
    { ...publish, output: "." }, { ...publish, output: "../etc" }, { ...publish, output: "dist;ls" },
    { ...publish, framework: "vite" }, { ...publish, framework: "constructor" },
    { ...publish, build: "echo dangerous" }, { ...publish, appId: "/service" },
    Object.create(publish), JSON.parse('{"action":"publish","__proto__":{}}'),
    { ...check, redirect: "http://other.site" },
    { action: "probe", appId: "shop", domainId: "main", threshold: 4.5 },
    { action: "preview", appId: "shop", domainId: "main", minutes: 1441 },
  ])("refuses unknown or unsafe build and command inputs", (value) => {
    expect(() => publisherCommand(value)).toThrow(PublisherError);
  });
  it("blocks publishing an unknown, busy or image-only app", async () => {
    await expect(runPublisher(scope, { ...publish, appId: "absent" })).rejects.toMatchObject({ status: 404 });
    for (const override of [{ status: "running", deployments: [] }, { sourceType: "docker" }, { sourceType: null }]) {
      mocks.workspace.mockResolvedValueOnce({ services: [{ ...app, ...override }] });
      await expect(runPublisher(scope, publish)).rejects.toMatchObject({ status: 409 });
    }
    expect(mocks.deploy).not.toHaveBeenCalled();
    expect(mocks.builder).not.toHaveBeenCalled();
  });
  it("honors the newest build when older records or the service still say running", async () => {
    const deployments = [deploy("terminal", 3), deploy("stale", 2, { status: "running" })];
    mocks.workspace.mockResolvedValue({ services: [{ ...app, status: "running", deployments }] });
    expect((await getPublisher(scope)).apps[0].busy).toBe(false);
    deployments.push(deploy("new", 4, { status: "queued" }));
    await expect(runPublisher(scope, publish)).rejects.toMatchObject({ status: 409 });
  });
});

describe("release snapshots", () => {
  it("freezes completed build summaries without claiming a live release or echoing deployment messages", async () => {
    const result = await getPublisher(scope);
    expect(result.apps[0].releases.map(r => r.id)).toEqual(["second", "first"]);
    expect(result.apps[0].releases[0].diff).not.toMatch(/success|succeed|live release/i);
    expect(Object.isFrozen(result.apps[0].releases[0])).toBe(true);
    expect(app.deployments[0].deploymentId).toBe("first");
    expect(JSON.stringify(result)).not.toMatch(/handle_|private-info/);
    const sha = (hex: string) => ({ sha: hex, url: null, subject: "private-info", branch: null });
    const rows = releaseSnapshots([deploy("old", 1, { commit: sha("1111111") }), deploy("new", 2, { commit: sha("bbbbbbb") })]);
    expect(rows[1].diff).toContain("from bbbbbbb to 1111111");
  });
  it("uses only the selected application's server-side rollback handle", async () => {
    const rollback = { action: "rollback", appId: "shop", releaseId: "first" };
    for (const releaseId of ["other", "second", "broken", "handle_first"]) {
      await expect(runPublisher(scope, { ...rollback, releaseId })).rejects.toMatchObject({ status: 409 });
    }
    expect(mocks.rollback).not.toHaveBeenCalled();
    await runPublisher(scope, rollback);
    expect(mocks.rollback).toHaveBeenCalledExactlyOnceWith("handle_first");
  });
});

describe("signed previews", () => {
  const binding = { appId: "shop", domainId: "main", deploymentId: "first", url };
  const now = 1_800_000_000_000;
  it("rejects malformed preview tokens before fetching the workspace", async () => {
    await expect(previewTarget(scope, "x")).rejects.toThrow(PublisherError);
    expect(mocks.workspace).not.toHaveBeenCalled();
  });
  it("checks validity, scope, destination and current release before returning the target", async () => {
    const signed = await signPreview(scope, binding, 5, now);
    const token = signed.url.split("=")[1];
    expect(signed.url).not.toMatch(/example.com|publisher-test-key/);
    expect(await verifyPreview(scope, token, () => binding, now)).toBe(url);
    await expect(verifyPreview(scope, token, () => binding, signed.expiresAt)).rejects.toThrow(PublisherError);
    await expect(verifyPreview("other", token, () => binding, now)).rejects.toThrow(PublisherError);
    await expect(verifyPreview(scope, token, () => undefined, now)).rejects.toThrow(PublisherError);
    for (const change of [{ url: "https://another.site" }, { deploymentId: "second" }]) {
      await expect(verifyPreview(scope, token, () => ({ ...binding, ...change }), now)).rejects.toThrow(PublisherError);
    }
    const tampered = token.slice(0, -1) + (token.endsWith("1") ? "0" : "1");
    await expect(verifyPreview(scope, tampered, () => binding, now)).rejects.toThrow(PublisherError);
    mocks.resolve.mockResolvedValueOnce(["8.8.8.8", "::1"]);
    await expect(verifyPreview(scope, token, () => binding, now)).rejects.toThrow(PublisherError);
  });
  it("fails closed without the signing key or a published deployment", async () => {
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", "");
    await expect(signPreview(scope, binding, 5)).rejects.toMatchObject({ status: 503 });
    mocks.workspace.mockResolvedValue({ services: [{ ...app, deployments: [] }] });
    await expect(runPublisher("new-owner", { action: "preview", appId: "shop", domainId: "main", minutes: 5 }))
      .rejects.toMatchObject({ status: 409 });
  });
});

describe("domain checks and uptime", () => {
  it.each(["127.1", "0x7f000001", "169.254.169.254", "10.0.0.2", "::1", "fc00::10", "secret@example.com", "api.localhost"])(
    "does not derive a probe from %s", host => expect(targetUrl({ ...domain, host })).toBeNull(),
  );
  it.each(["//other.test", "/../", "/%2fadmin", "/?key=private-info", "/#token"])("drops malformed or sensitive paths", path => {
    expect(targetUrl({ ...domain, path })).toBeNull();
  });
  it("checks DNS families, TLS, HSTS and a permanent www redirect to the apex", async () => {
    mocks.request.mockImplementation(async (target: string) => target.includes("www.")
      ? { ...response, status: 308, redirectOrigin: "https://example.com" } : response);
    const result = await checkDomain(url, "apex", ["www.example.com", "example.com"], "8.8.8.8");
    expect(result).toMatchObject({
      dns: { a: true, aaaa: true, cname: true, matchesServer: true },
      certificate: "issued", hstsReady: true, hstsEnabled: true, redirectReady: true,
      redirectFrom: "www.example.com", redirectTo: "example.com",
    });
  });
  it("never probes a redirect sibling that is not configured", async () => {
    const result = await checkDomain(url, "www", ["example.com"]);
    expect(result).toMatchObject({ redirectReady: false, hstsReady: false });
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect((await checkDomain("http://example.com/", "none", [])).certificate).toBe("disabled");
    mocks.request.mockRejectedValueOnce(new Error("private-info"));
    expect((await checkDomain(url, "none", [])).certificate).toBe("failed");
  });
  it("keeps the checklist and a bounded threshold history isolated by owner and destination", async () => {
    const actor = "monitor-owner";
    await runPublisher(actor, check);
    const command = { action: "probe", appId: "shop", domainId: "main", threshold: 2 };
    mocks.request.mockRejectedValueOnce(new Error("private-info")).mockResolvedValueOnce({ ...response, status: 500 });
    const first = await runPublisher(actor, command);
    expect(first.apps[0].domains[0].monitor).toMatchObject({ failures: 1, down: false });
    expect(JSON.stringify(first)).not.toContain("private-info");
    const second = await runPublisher(actor, command);
    expect(second.apps[0].domains[0].monitor).toMatchObject({ failures: 2, down: true });
    const next = (await runPublisher(actor, command)).apps[0].domains[0];
    expect(next.checklist?.certificate).toBe("issued");
    expect(next.monitor).toMatchObject({ failures: 0, down: false });
    expect(next.monitor.history.map(s => s.status)).toEqual([200, 500, null]);
    expect((await getProbeHistory(actor))[0]).toMatchObject({ serviceId: "shop", ok: true, latencyMs: 42 });
    expect(await getProbeHistory("another-owner")).toEqual([]);
    const sample = await probe(url);
    for (let i = 0; i < 55; i++) await observe(actor, target, { sample, threshold: 3 });
    expect((await getProbeHistory(actor))).toHaveLength(50);
    expect((await loadHistory(actor))({ ...target, url: "https://different.org/" })).toBeUndefined();
  });
});
