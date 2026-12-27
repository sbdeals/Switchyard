import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toolRedactor } from "../../context-graph/redact";
import type { ToolContext, ToolInput } from "./contract";
import { toolPreview } from "./preview";
import { publicationStamp, publishTools } from "./publish";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "sealed" }) }) }));
vi.mock("../../session", () => ({
  SESSION_COOKIE: "test", openSession: () => ({ dokployCookie: "session=caller" }),
}));
vi.mock("../../pending-changes-server", () => ({
  withPendingChangeTracking: async (_type: string, _id: string, read: () => Promise<object>, run: (detail: object) => unknown) => run(await read()),
}));

const scope = { projectId: "p", environmentId: "e" };
const page = { name: "site", html: "<!doctype html><title>été</title>", files: { "styles/main.css": "p {color: blue}" } };
const existing = { name: "site", appName: "site-abc", environmentId: "e", kind: "application", serviceId: "a", sourceType: "drop" };

function context(services: object[] = [], options: Partial<ToolContext> = {}): ToolContext {
  return {
    ...scope, projectName: "Demo", organizationId: "org", role: "owner", actorId: "alice",
    driverId: "local-ollama", sessionId: "chat", callId: "call", fields: {},
    signal: new AbortController().signal, redact: toolRedactor([]), requestStatus: vi.fn(),
    service: vi.fn(), environment: () => "e", snapshot: { scope, services } as ToolContext["snapshot"],
    ...options,
  };
}

async function approved(tool: string, input: ToolInput, ctx = context()) {
  ctx.expectedStamp = await publicationStamp(tool, input, ctx);
  return publishTools[tool](input, ctx);
}

let directory: string;
let detail: Record<string, unknown>;
let posts: string[];
let uploads: RequestInit[];
let uploadStatus: number;
let afterBuildSave: Record<string, unknown>;

// Exercise the real authenticated adapter, port management and source packing.
// Only the upstream network, session lookup and durable pending store are faked.
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "agent-publish-"));
  vi.stubEnv("AGENT_OWNER_FOLDERS", JSON.stringify([{ name: "Shared", projectId: "p", organizationId: "org", path: directory }]));
  vi.stubEnv("SWITCHYARD_HOST_IP", "");
  vi.stubEnv("SWITCHYARD_LOCAL_HTTP_PORT", "80");
  posts = [];
  uploads = [];
  uploadStatus = 200;
  afterBuildSave = {};
  detail = {
    ...scope, applicationId: "a", name: "site", appName: "site-abc", applicationStatus: "idle",
    sourceType: "drop", buildType: "static", serverId: null, env: "EXISTING=keep", buildArgs: "",
    buildSecrets: "", createEnvFile: false, domains: [], ports: [], deployments: [],
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const method = new URL(url).pathname.slice("/api/".length);
    if (method === "project.all") return Response.json([{ ...scope, organizationId: "org", name: "Demo",
      environments: [{ ...scope, name: "Production", applications: [{ applicationId: "a" }] }] }]);
    if (method === "application.one") return Response.json(detail);
    posts.push(method);
    if (method === "application.dropDeployment") {
      uploads.push(init);
      return new Response("echoed-canary-source", { status: uploadStatus });
    }
    const body = JSON.parse(String(init.body));
    if (method === "application.create") return Response.json({ applicationId: "a" });
    if (["application.update", "application.saveEnvironment", "application.saveBuildType"].includes(method)) {
      Object.assign(detail, body);
      if (method === "application.saveBuildType") Object.assign(detail, afterBuildSave);
    } else if (method === "domain.create") detail.domains = [{ ...body, domainId: "d" }];
    else throw new Error("Unexpected upstream request");
    return Response.json({});
  }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function uploadedBytes(): Promise<Map<string, Buffer>> {
  expect(uploads).toHaveLength(1);
  const [init] = uploads;
  expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
  const headers = new Headers(init.headers);
  expect(headers.get("cookie")).toBe("session=caller");
  expect(headers.has("content-type")).toBe(false); // fetch supplies multipart boundary
  const form = init.body as FormData;
  expect(form.get("applicationId")).toBe("a");
  expect(form.get("dropBuildPath")).toBe("");
  const blob = form.get("zip") as File;
  expect(blob.type).toBe("application/zip");
  const zip = Buffer.from(await blob.arrayBuffer());
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const result = new Map<string, Buffer>();
  let entry = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    expect(zip.readUInt32LE(entry)).toBe(0x02014b50);
    const local = zip.readUInt32LE(entry + 42);
    expect(zip.readUInt32LE(local)).toBe(0x04034b50);
    const length = zip.readUInt16LE(entry + 28);
    const name = zip.toString("utf8", entry + 46, entry + 46 + length);
    const start = local + 30 + length;
    const contents = inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(entry + 20)));
    expect(crc32(contents)).toBe(zip.readUInt32LE(entry + 16));
    result.set(name, contents);
    entry += 46 + length;
  }
  expect(entry).toBe(end);
  return result;
}

async function uploadedFiles() {
  return new Map([...(await uploadedBytes())].map(([name, data]) => [name, data.toString()]));
}

describe("private values in published files", () => {
  const canary = "orchid-lake-92817";
  const redact = toolRedactor([canary]);

  it.each([
    { html: `<p>${canary}</p>` },
    { files: { "client.js": `document.title = "${canary}"` } },
    { files: { [canary + ".txt"]: "ordinary" } },
    { files: { "client.js": 'fetch("https://demo.test?signature=ordinary")' } },
  ])("stops before any write when review masks a page asset (%#)", async changes => {
    const input = { ...page, ...changes };
    const preview = toolPreview({ name: "publish_page", input }, redact);
    expect(preview).toContain("[REDACTED]");
    expect(preview).not.toContain(canary);
    await expect(approved("publish_page", input, context([], { redact }))).rejects.toThrow(/Remove private values/);
    expect(posts).toEqual([]);
  });

  it.each(["publish_folder", "deploy_folder"])("rejects a project value spanning two scan windows in %s", async tool => {
    await writeFile(join(directory, "index.html"), page.html);
    await writeFile(join(directory, "client.js"), " ".repeat(512 * 1024 - 5) + canary);
    const input = tool === "publish_folder" ? { name: "site", folder: "Shared" } : { name: "site" };
    await expect(approved(tool, input, context([], { redact }))).rejects.toThrow(/Remove private values/);
    expect(posts).toEqual([]);
  });

  it("rechecks the current private values immediately before dispatch", async () => {
    const input = { ...page, html: `<div>${canary}</div>` };
    const ctx = context();
    ctx.expectedStamp = await publicationStamp("publish_page", input, ctx);
    await expect(publishTools.publish_page(input, { ...ctx, redact })).rejects.toThrow(/Remove private values/);
    expect(posts).toEqual([]);
  });

  it("keeps harmless code, line endings, Unicode and binary assets byte for byte", async () => {
    const binary = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 254, 255, 128]);
    const text = Buffer.from('const title = "été";\r\n' + " ".repeat(530_000) + 'fetch("https://demo.test/a%20b")');
    await writeFile(join(directory, "index.html"), page.html);
    await writeFile(join(directory, "client.js"), text);
    await writeFile(join(directory, "logo.png"), binary);
    const result = await approved("deploy_folder", { name: "site" }, context([], { redact }));
    expect(result.ok).toBe(true);
    const files = await uploadedBytes();
    expect(files.get("logo.png")?.equals(binary)).toBe(true);
    expect(files.get("client.js")?.equals(text)).toBe(true);
  });
});

describe("publishing a page", () => {
  it("queues a single deployment with HTML, assets, and local desktop routing", async () => {
    detail.sourceType = "github";
    detail.buildType = "nixpacks";
    const result = await approved("publish_page", page);
    expect(result).toMatchObject({ ok: true, text: expect.stringMatching(/queued.*localhost.*check_app/i) });
    expect(detail.domains).toMatchObject([{ port: 80, https: false }]);
    expect(detail).toMatchObject({ sourceType: "drop", buildType: "static" });
    expect(posts).not.toContain("application.deploy");
    expect(await uploadedFiles()).toEqual(new Map([["index.html", page.html], ["styles/main.css", page.files["styles/main.css"]]]));
  });

  it("keeps the existing app, builder and address on replacement", async () => {
    detail.domains = [{ host: "site.example.org", port: 80, domainId: "d" }];
    detail.env = "PORT=80";
    const result = await approved("publish_page", page, context([existing], { driverId: "codex-cli" }));
    expect(result.ok).toBe(true);
    expect(posts).toEqual(["application.dropDeployment"]);
  });

  it.each([
    { html: "not HTML" }, { files: { "../secret.txt": "no" } }, { files: { "/offsite.js": "no" } },
    { files: { "credentials.json": "{ }" } }, { files: { "index.html": "wrong" } },
    { html: "<html>-----BEGIN PRIVATE KEY-----</html>" },
  ])("rejects unsafe page content before mutation (%#)", async changes => {
    await expect(approved("publish_page", { ...page, ...changes })).rejects.toMatchObject({ status: 400 });
    expect(posts).toEqual([]);
  });

  it("reports an unconfirmed upload without retrying, leaking the response or claiming success", async () => {
    uploadStatus = 502;
    const result = await approved("publish_page", page);
    expect(result).toMatchObject({ ok: false, text: expect.stringMatching(/uncertain/i) });
    expect(result.text).not.toContain("canary");
    expect(uploads).toHaveLength(1);
  });
});

describe("folder publications", () => {
  it("packs only eligible files in the selected subfolder and sets a private Dockerfile port", async () => {
    const app = join(directory, "app");
    await mkdir(app);
    const docker = "FROM node:22-alpine\nEXPOSE 8181";
    for (const [file, content] of Object.entries({
      Dockerfile: docker, "server.js": "listen()", ".env": "password=secret",
      ".gitignore": "ignored.*", ".dockerignore": "notes.txt\nconfig.json", "ignored.js": "secret",
      "notes.txt": "secret", "config.json": '{"access_token":"abcdefghijklmnopqrstuvwxyz"}',
      "prod.env": "TOKEN=value", "client-credentials.json": "private", "state.tfvars": "private",
    })) await writeFile(join(app, file), content);
    await writeFile(join(directory, "outside.js"), "unrelated");
    const result = await approved("publish_folder", {
      name: "site", folder: "Shared/app", private: true, variables: { MODE: "test" },
    });
    expect(result).toMatchObject({ ok: true, text: expect.stringMatching(/Skipped/) });
    expect(detail.buildType).toEqual("dockerfile");
    expect(detail.env).toContain("EXISTING=keep");
    expect(detail.env).toContain("MODE=test");
    expect(detail.env).toContain("PORT=8181");
    expect(posts).not.toContain("domain.create");
    expect(await uploadedFiles()).toEqual(new Map([["Dockerfile", docker], ["server.js", "listen()"]]));
  });

  it("deploys the shared working root for any provider, selecting the public publisher's Vite preset", async () => {
    const manifest = JSON.stringify({ devDependencies: { vite: "*" }, scripts: { build: "vite build" } });
    await writeFile(join(directory, "package.json"), manifest);
    const result = await approved("deploy_folder", { name: "site" }, context([], { driverId: "gemini-cli" }));
    expect(result.ok).toBe(true);
    expect(detail).toMatchObject({ buildType: "nixpacks", publishDirectory: "dist", isStaticSpa: true });
    expect(await uploadedFiles()).toEqual(new Map([["package.json", manifest]]));
  });

  it("does not upload a folder changed since approval", async () => {
    const ctx = context();
    const input = { name: "site", folder: "Shared" };
    await writeFile(join(directory, "index.html"), "approved");
    ctx.expectedStamp = await publicationStamp("publish_folder", input, ctx);
    await writeFile(join(directory, "index.html"), "changed");
    await expect(publishTools.publish_folder(input, ctx)).rejects.toMatchObject({ status: 409 });
    expect(posts).toEqual([]);
  });

  it("refuses mixed static source, ambiguous working roots and out-of-scope paths", async () => {
    await writeFile(join(directory, "index.html"), "<html></html>");
    await writeFile(join(directory, "notes.txt"), "private");
    await expect(approved("deploy_folder", { name: "site" })).rejects.toMatchObject({ status: 400 });
    await expect(approved("publish_folder", { name: "site", folder: "Shared/.." })).rejects.toMatchObject({ status: 400 });
    vi.stubEnv("AGENT_OWNER_FOLDERS", JSON.stringify(["First", "Second"].map(name => ({
      name, path: join(directory, name), projectId: "p", organizationId: "org",
    }))));
    await expect(approved("deploy_folder", { name: "site" })).rejects.toThrow(/shared project folder/);
    expect(posts).toEqual([]);
  });
});

describe("publication authorization", () => {
  it.each([
    { domains: [{ domainId: "d", host: "example.org" }] }, { ports: [{ publishedPort: 7000 }] },
    { buildType: "static" }, { buildType: "nixpacks" }, { sourceType: "docker" },
    { deployments: [{ status: "queued", createdAt: "2026-01-01" }] },
  ])("rechecks visibility, source, builder and active deployments after setup (%#)", async changes => {
    afterBuildSave = changes;
    await writeFile(join(directory, "Dockerfile"), "FROM node:22-alpine");
    const result = await approved("deploy_folder", { name: "site", private: true });
    expect(result.ok).toBe(false);
    expect(posts).toContain("application.saveBuildType");
    expect(uploads).toEqual([]);
  });

  it("refuses cross-project, ambiguous and non-upload targets, and requires an approval", async () => {
    await expect(approved("publish_page", { ...page, project: "other" })).rejects.toMatchObject({ status: 403 });
    await expect(approved("publish_page", page, context([], { role: "viewer" }))).rejects.toMatchObject({ status: 403 });
    await expect(approved("publish_page", page, context([existing, existing]))).rejects.toMatchObject({ status: 400 });
    await expect(approved("publish_page", page, context([{ ...existing, sourceType: "git" }]))).rejects.toMatchObject({ status: 400 });
    await expect(publishTools.publish_page(page, context())).rejects.toMatchObject({ status: 409 });
    expect(posts).toEqual([]);
  });

  it("blocks stale identity, active deployments and a change in public exposure", async () => {
    const ctx = context([existing]);
    ctx.expectedStamp = await publicationStamp("publish_page", page, ctx);
    detail.domains = [{ host: "site.example.org", port: 80, domainId: "d" }];
    await expect(publishTools.publish_page(page, ctx)).rejects.toMatchObject({ status: 409 });
    detail.deployments = [{ status: "queued", createdAt: "2026-01-01" }];
    await expect(approved("publish_page", page, ctx)).rejects.toThrow(/finish/);
    detail.environmentId = "other";
    await expect(approved("publish_page", page, ctx)).rejects.toMatchObject({ status: 403 });
    expect(posts).toEqual([]);
  });

  it("refuses to upload an app into a static site or to treat an existing public address as private", async () => {
    await writeFile(join(directory, "Dockerfile"), "FROM node:22");
    const ctx = context([existing]);
    await expect(approved("deploy_folder", { name: "site" }, ctx)).rejects.toThrow(/incompatible/);
    detail.domains = [{ host: "site.example.org", domainId: "d" }];
    await expect(approved("deploy_folder", { name: "site", private: true }, ctx)).rejects.toThrow(/Private/);
    await expect(approved("deploy_folder", { name: "site", variables: { PASSWORD: "secret" } }, ctx)).rejects.toThrow(/secret/);
    expect(posts).toEqual([]);
  });
});
