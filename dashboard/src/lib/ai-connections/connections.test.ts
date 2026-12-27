import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/ai/connections/route";
import { GET as list, POST as create } from "@/app/api/agent-sessions/route";
import { POST as handoff } from "@/app/api/agent-sessions/[id]/handoff/route";
import { POST as turn } from "@/app/api/agent-sessions/[id]/turns/route";
import { POST as draft } from "@/app/api/workflows/agents/draft/route";
import { sealSession, SESSION_COOKIE } from "../session";
import { endpoint, saved } from "./store";

const mocks = vi.hoisted(() => ({ probe: vi.fn(), deviceModels: vi.fn(), runDeviceModel: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../docker", () => ({ listRuntimeStates: async () => [] }));
vi.mock("../ai-probe", () => ({ probeAiNode: mocks.probe }));
vi.mock("../devices/inference", () => mocks);

const origin = "https://dashboard.test";
const key = "fixture-key-canary";
const input = { action: "connect", name: "Laptop", model: "local-model", kind: "compatible", url: "https://model.test", key };
const scope = { projectId: "demo" };
const params = (id: string) => ({ params: Promise.resolve({ id }) });
let cookie: string;
let root: string;
let user: { organizationId?: string; userId?: string; role: string };
let projects: { projectId: string; organizationId?: string; name: string; environments: unknown[] }[];

beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), "ai-connections-"));
  vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", join(root, "key"));
  vi.stubEnv("SWITCHYARD_AGENT_SESSIONS_DIR", join(root, "sessions"));
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "secret-canary");
  vi.stubEnv("SWITCHYARD_ASSUME_HTTPS", "");
  vi.stubEnv("SWITCHYARD_AGENT_CLI_DIR", "");
  vi.stubEnv("SWITCHYARD_OPENAI_BASE_URL", "");
  vi.stubEnv("SWITCHYARD_OLLAMA_URL", "");
  cookie = SESSION_COOKIE + "=" + sealSession({ email: "user@example.test", dokployCookie: "sid=caller-canary" });
  user = { userId: "owner", role: "owner", organizationId: "org" };
  projects = ["demo", "other"].map(projectId => ({ projectId, name: projectId, organizationId: "org", environments: [] }));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (new Headers(init.headers).get("cookie") !== "sid=caller-canary") throw new Error("Unexpected session");
    if (url.endsWith("/api/project.all")) return Response.json(projects);
    if (url.endsWith("/api/user.get")) return Response.json(user);
    throw new Error("Unexpected request");
  }));
  mocks.probe.mockResolvedValue({ models: ["local-model", "sy_team_" + "x".repeat(43)] });
  mocks.deviceModels.mockResolvedValue(["pool/model", "pool/model", "bad\nmodel"]);
  mocks.runDeviceModel.mockResolvedValue("Test reply");
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function request(body?: unknown, headers?: Record<string, string>, path = "/api/ai/connections") {
  return new Request(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin, cookie, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function read(response: Response, status = 200) {
  const text = await response.text();
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(text).not.toMatch(/canary|sy_team_|authorization|switchyard_session/i);
  expect(response.status, text).toBe(status);
  return JSON.parse(text);
}

async function api(body?: unknown, status = 200, headers?: Record<string, string>) {
  return read(await (body === undefined ? GET : POST)(request(body, headers)), status);
}

const choose = (id: string | null, projectId?: string, status?: number) => api({ action: "select", id, projectId }, status);
const sessions = (projectId = "demo") => list(request(undefined, {}, "/api/agent-sessions?projectId=" + projectId)).then(res => read(res));

describe("AI connections", () => {
  it("checks the public dashboard transport before accepting a connection or using a saved key", async () => {
    async function submit(base: string, body: object, status: number) {
      return read(await POST(new Request(base + "/api/ai/connections", {
        method: "POST", headers: { cookie, origin: base, "content-type": "application/json" }, body: JSON.stringify(body),
      })), status);
    }
    const insecure = "http://dashboard.test";
    await submit(insecure, input, 403);
    expect((await api()).models).toEqual([]);
    const { id } = await submit("http://127.0.0.1:3001", input, 201);
    for (const action of ["test", "select", "remove"]) await submit(insecure, { action, id }, 403);
    expect((await api()).models).toHaveLength(1);
  });

  it("rejects Switchyard credentials in all connection fields", async () => {
    for (const type of ["pair", "team", "device", "mcp"]) {
      const token = "sy_" + type + "_" + "a_b-".repeat(8);
      for (const field of ["name", "model", "key", "url"]) {
        await api({ ...input, [field]: field === "url" ? "https://model.test/" + token : token }, 400);
      }
    }
    expect((await api()).models).toEqual([]);
  });

  it("requires a single same-origin owner or admin session and a verified workspace before discovery", async () => {
    const query = { action: "discover" };
    await api(query, 403, { origin: "https://other.test" });
    await api(query, 401, { cookie: "" });
    await api(query, 401, { cookie: cookie + "; " + cookie });
    await api({ ...query, projectId: "outside" }, 403);
    for (const role of ["member", "editor", "viewer"]) {
      user.role = role;
      await api(undefined, 403);
      await api(query, 403);
    }
    user.role = "owner";
    user.userId = undefined;
    await api(query, 403);
    user.userId = "owner";
    user.organizationId = "other-org";
    await api(query, 403);
    user.organizationId = "org";
    projects.push(projects[0]);
    await api(query, 403);
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("does not accept arbitrary discovery destinations, credentials in labels or plaintext keys on a LAN", async () => {
    await api({ action: "discover", url: "http://127.0.0.1" }, 400);
    for (const fields of [
      { url: "http://192.168.1.2" }, { url: "http://host.docker.internal" }, { url: "https://user:pass@example.test" },
      { url: "https://host.test/?api_key=canary" }, { model: key }, { name: "sy_pair_" + "x".repeat(32) },
      { key: "a\ncanary" }, { key: "sy_team_" + "x".repeat(43) }, { extra: "canary" }, { kind: "shell" }, { name: "A\u202eB" },
    ]) await api({ ...input, ...fields }, 400);
    for (const url of ["http://8.8.8.8", "http://example.test", "http://127.1", "https://169.254.169.254",
      "http://[::ffff:7f00:1]", "https://metadata.google.internal", "http://100.100.100.200"]) {
      expect(() => endpoint(url)).toThrow();
    }
    expect(endpoint("http://localhost:1234/v1/", key)).toBe("http://127.0.0.1:1234/v1");
    expect(endpoint("http://[::1]:1234", key)).toBe("http://[::1]:1234");
    expect(endpoint("http://host.docker.internal:11434")).toBe("http://host.docker.internal:11434");
    expect((await api()).models).toEqual([]);
  });

  it("encrypts credentials, isolates organizations and fails closed on removal instead of inheriting another external provider", async () => {
    const [a, b] = await Promise.all([api(input, 201), api({ ...input, name: "Studio" }, 201)]);
    expect(a.hasKey).toBe(true);
    expect(a.id).toMatch(/^ai-[a-f0-9]{32}$/);
    await choose(a.id);
    await choose(b.id, "demo");
    expect((await sessions()).preference.id).toBe(b.id);
    expect((await sessions("other")).preference.id).toBe(a.id);
    const dir = join(root, "ai-connections");
    const [file] = await readdir(dir);
    expect(await readFile(join(dir, file), "utf8")).not.toMatch(/canary|Laptop|model\.test/);
    await api({ action: "remove", id: b.id });
    expect((await sessions()).preference.id).toBe("builtin");
    await choose(b.id, "demo", 409);
    await choose(null, "demo");
    expect((await sessions()).preference.id).toBe(a.id);
    for (const project of projects) project.organizationId = "other-org";
    user.organizationId = "other-org";
    expect((await api()).models).toEqual([]);
    await choose(a.id, "demo", 409);
    await api({ action: "test", id: a.id }, 409);
  });

  it("cannot acknowledge deletion while a second process could still restore a stale key", async () => {
    const { id } = await api(input, 201);
    const directory = join(root, "ai-connections");
    const [file] = await readdir(directory);
    // A second writer has read the old encrypted snapshot but has not yet
    // persisted it. Keep the process alive until every competing write fails.
    const writer = spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      const file = process.argv[1];
      fs.closeSync(fs.openSync(file + ".lock", "wx", 0o600));
      const old = fs.readFileSync(file);
      process.stdout.write("locked");
      process.stdin.once("data", () => {
        fs.writeFileSync(file, old);
        fs.unlinkSync(file + ".lock");
      });
    `, join(directory, file)], { env: { SystemRoot: process.env.SystemRoot }, timeout: 15_000 });
    const closed = once(writer, "close");
    try {
      await Promise.race([once(writer.stdout, "data"), closed.then(() => { throw new Error("Lock failed"); })]);
      await api({ action: "remove", id }, 409);
      await choose("builtin", undefined, 409);
      await api({ ...input, name: "Another" }, 409);
    } finally {
      writer.stdin.end("finish");
      expect((await closed)[0]).toBe(0);
    }
    await api({ action: "remove", id });
    await choose(id, "demo", 409);
    await expect(saved("org", id)).rejects.toMatchObject({ status: 409 });
    expect(await readdir(directory)).toEqual([file]);
  }, 20_000);

  it("discovers local servers without credentials and rechecks the project scope before dispatching to pooled devices", async () => {
    const data = await api({ action: "discover", ...scope });
    expect(data.found.map((row: { name: string }) => row.name)).toEqual(expect.arrayContaining(["Ollama", "LM Studio", "llama.cpp", "vLLM"]));
    for (const [{ endpointUrl }, key] of mocks.probe.mock.calls) {
      expect(endpointUrl).toMatch(/^http:\/\/(?:127\.0\.0\.1|host\.docker\.internal):(?:1234|11434|8080|8000)$/);
      expect(key).toBeUndefined();
    }
    expect(data.pool).toHaveLength(1);
    expect(data.drivers.find((d: { id: string }) => d.id === "codex-cli").available).toBe(false);
    await choose("codex-cli", undefined, 409);
    const id = data.pool[0].id;
    await choose(id, undefined, 409);
    await choose(id, "other", 409);
    await choose(id, "demo");
    expect((await api({ action: "test", ...scope, id })).ok).toBe(true);
    expect(mocks.runDeviceModel).toHaveBeenCalledExactlyOnceWith("org", "demo", "pool/model",
      expect.stringContaining("OK"), expect.any(AbortSignal), "probe");
    mocks.deviceModels.mockResolvedValue([]);
    await api({ action: "test", ...scope, id }, 409);
    expect(mocks.runDeviceModel).toHaveBeenCalledOnce();
  });

  it("authorizes the current driver at creation, handoff and each turn without rerouting an existing session", async () => {
    const { pool: [{ id }] } = await api({ action: "discover", ...scope });
    await choose(id, "demo");
    user.role = "editor";
    await read(await create(request({ projectId: "other", driverId: id })), 409);
    const { session } = await read(await create(request(scope)), 201);
    expect(session.activeDriver).toBe(id);
    const ask = () => turn(request({ kind: "ask", prompt: "Status?\nTOKEN=hidden-canary", expectedDriverId: id }), params(session.id)).then(res => read(res));
    expect((await ask()).session.turns.at(-1).source).toBe("external");
    expect(mocks.runDeviceModel.mock.calls[0][3]).not.toMatch(/canary/);
    expect(mocks.runDeviceModel.mock.calls[0][5]).toBe("answer");
    user.role = "viewer";
    expect((await sessions()).preference).toBeUndefined();
    expect((await ask()).session.turns.at(-1).source).toBe("builtin");
    user.role = "admin";
    await choose("builtin", "demo");
    expect((await ask()).session.turns.at(-1).source).toBe("builtin");
    await read(await handoff(request({ driverId: "builtin" }), params(session.id)));
    await read(await handoff(request({ driverId: id }), params(session.id)), 409);
    expect(mocks.runDeviceModel).toHaveBeenCalledOnce();
  });
});

describe("loopback provider integration", () => {
  it.each([
    { kind: "compatible", path: "/proxy/v1/chat/completions" },
    { kind: "ollama", path: "/proxy/api/chat" },
    { kind: "messages", path: "/proxy/v1/messages" },
  ])("uses the saved $kind protocol for explicit tests, turns and workflow drafts", async ({ kind, path }) => {
    const requests: { url?: string; headers: Record<string, unknown>; body: string }[] = [];
    const workflow = {
      name: "Morning check", trigger: { type: "cron", expression: "0 9 * * 1-5" },
      steps: [{ type: "internal", action: "record", field: "priority" }],
    };
    let content = "Test response containing " + key;
    let redirect = false;
    let tools = false;
    let limited = false;
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ url: req.url, headers: req.headers, body });
      if (redirect) return res.writeHead(307, { Location: "/other" }).end(key);
      const message = { content, tool_calls: tools ? [{ name: "run" }] : undefined };
      const data = kind === "compatible" ? { choices: [{ message, finish_reason: limited ? "length" : "stop" }] }
        : kind === "ollama" ? { done: true, done_reason: limited ? "length" : undefined, message }
          : { stop_reason: tools ? "tool_use" : limited ? "max_tokens" : "end_turn", content: [{ type: "text", text: content }] };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(data));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No test port");
      const url = "http://127.0.0.1:" + address.port + "/proxy" + (kind === "ollama" ? "" : "/v1");
      const { id } = await api({ ...input, kind, url }, 201);
      await choose(id);
      expect(requests).toHaveLength(0);
      expect(await api({ action: "test", id })).toEqual({ ok: true, latencyMs: expect.any(Number) });
      expect(requests[0].body).not.toMatch(/demo|canary/);
      expect(requests[0].body).toContain("just the word OK");
      const { session } = await read(await create(request(scope)), 201);
      const result = await read(await turn(request({ kind: "ask", prompt: "Check my app" }), params(session.id)));
      expect(result.session.turns[0]).toMatchObject({ source: "external", response: "Test response containing [REDACTED]" });
      content = JSON.stringify(workflow);
      const goal = { driverId: id, goal: "Check the queue on weekdays" };
      expect(await read(await draft(request(goal)))).toEqual({ workflow });
      // A tiny local model can exhaust the budget on an OK prompt. Even
      // syntactically valid JSON marked as truncated is never a usable draft.
      limited = true;
      expect(await api({ action: "test", id })).toEqual({ ok: true, latencyMs: expect.any(Number) });
      const probe = JSON.parse(requests.at(-1)!.body);
      expect(kind === "ollama" ? probe.options.num_predict : probe.max_tokens).toBe(64);
      await read(await draft(request(goal)), 502);
      const retry = await read(await turn(request({ kind: "ask", prompt: "Try again" }), params(session.id)));
      expect(retry.session.turns.at(-1).source).toBe("builtin");
      await choose("builtin");
      await read(await draft(request(goal)), 409);
      tools = true;
      await api({ action: "test", id }, 502);
      redirect = true;
      await api({ action: "test", id }, 502);
      expect(requests).toHaveLength(8);
      for (const req of requests) {
        expect(req.url).toBe(path);
        expect(req.headers.cookie).toBeUndefined();
        expect(req.headers.authorization).toBe(kind === "messages" ? undefined : "Bearer " + key);
        expect(req.headers["x-api-key"]).toBe(kind === "messages" ? key : undefined);
        expect(JSON.parse(req.body)).toMatchObject({ model: input.model, stream: false });
        expect(req.body).not.toContain("canary");
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
