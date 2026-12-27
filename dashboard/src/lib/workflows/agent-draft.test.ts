import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/workflows/agents/draft/route";
import { GET as list, POST as create } from "@/app/api/workflows/route";
import { PUT as edit } from "@/app/api/workflows/[id]/route";
import { POST as run } from "@/app/api/workflows/[id]/run/route";
import { GET as history } from "@/app/api/workflows/[id]/runs/route";
import { editAiNode } from "@/lib/ai-node-store";
import { sealSession, SESSION_COOKIE } from "@/lib/session";

vi.mock("server-only", () => ({}));
const mock = vi.hoisted(() => ({
  cli: vi.fn(), model: vi.fn(), records: vi.fn(), send: vi.fn(), read: vi.fn(),
}));
vi.mock("@/lib/agent-runtime/driver-cli", () => ({ invokeCli: mock.cli }));
vi.mock("@/lib/agent-runtime/driver-http", () => ({ runModel: mock.model }));
vi.mock("@/lib/ai-node-store", async original => ({
  ...await original<typeof import("@/lib/ai-node-store")>(), readAiNodes: mock.records,
}));
vi.mock("@/lib/ai-http", () => ({ requestAi: mock.send, readAiBody: mock.read }));

const origin = "https://dashboard.test";
const scope = { projectId: "project", environmentId: "environment" };
const key = "saved-credential-canary";
const goal = "Check the queue on weekdays";
const workflow = {
  name: "Weekday check", trigger: { type: "cron", expression: "0 9 * * 1-5" },
  steps: [{ type: "internal", action: "record", field: "priority" }],
};
const draft = JSON.stringify(workflow);
let role: string;
let cookie: string;

beforeEach(() => {
  vi.resetAllMocks();
  role = "admin";
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "draft-test-session-secret");
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  cookie = SESSION_COOKIE + "=" + sealSession({ email: "user@example.test", dokployCookie: "sid=private-cookie" });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (new Headers(init.headers).get("cookie") !== "sid=private-cookie") throw new Error("Unexpected cookie");
    if (url.endsWith("/api/project.all")) return Response.json([
      { projectId: scope.projectId, organizationId: "org", environments: [scope] },
    ]);
    if (url.endsWith("/api/user.get")) return Response.json({ role, userId: "owner", organizationId: "org" });
    throw new Error("Unexpected request");
  }));
  mock.cli.mockResolvedValue(draft);
  mock.model.mockResolvedValue(draft);
  mock.send.mockResolvedValue({ statusCode: 200, destroy: vi.fn() });
});

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function submit(value: unknown, headers: Record<string, string> = {}) {
  return POST(new Request(origin + "/api/workflows/agents/draft", {
    method: "POST", headers: { cookie, origin, "content-type": "application/json", ...headers },
    body: JSON.stringify(value),
  }));
}

function saved(providerType = "openai-compatible") {
  const settings = { providerType, endpointUrl: "https://provider.test", defaultModel: "model" };
  const record = editAiNode(scope, { ...settings, name: "Saved provider", apiKey: key });
  mock.records.mockResolvedValue([record]);
  return { ...settings, ...scope, nodeId: record.node.id, goal };
}

describe("Workflow agent drafts", () => {
  it("requires the workflow owner's or administrator's same-origin session before using any driver", async () => {
    const value = { driverId: "codex-cli", goal };
    expect((await submit(value, { cookie: "" })).status).toBe(401);
    expect((await submit(value, { origin: "https://other.test" })).status).toBe(403);
    for (role of ["editor", "viewer", "member"]) expect((await submit(value)).status).toBe(403);
    expect(mock.cli).not.toHaveBeenCalled();
  });

  it.each([
    { id: "owner", organizationId: "org" },
    { userId: "owner", activeOrganizationId: "org" },
    { userId: "owner", organizationId: "other" },
    { userId: "owner", organizationId: "org", activeOrganizationId: "other" },
  ])("requires the same verified membership as the workflow editor for %j", async member => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json([
      { projectId: "project", organizationId: "org", environments: [scope] },
    ])).mockResolvedValueOnce(Response.json({ ...member, role: "owner" }));
    expect((await submit({ driverId: "codex-cli", goal })).status).toBe(403);
    expect(mock.cli).not.toHaveBeenCalled();
  });

  it("rejects mixed, untrusted or sensitive inputs before a provider call", async () => {
    const cli = { driverId: "claude-code", goal };
    for (const input of [
      { ...cli, goal: "x".repeat(1025) }, { ...cli, goal: "token=private" }, { ...cli, goal: "private-cookie" },
      { ...cli, apiKey: key }, { ...cli, ...saved() }, { ...cli, driverId: "unknown" },
      { draft, goal }, { draft: "x".repeat(32_769) }, { draft: JSON.stringify({ ...workflow, webhookSecret: key }) },
    ]) expect((await submit(input)).status).toBe(400);
    expect(mock.cli).not.toHaveBeenCalled();
    expect(mock.send).not.toHaveBeenCalled();
  });

  it.each(["codex-cli", "claude-code"])("uses the selected %s launcher under the verified identity", async driverId => {
    role = "owner";
    const response = await submit({ goal, driverId });
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ workflow });
    expect(vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).pathname))
      .toEqual(["/api/project.all", "/api/user.get"]);
    expect(mock.cli).toHaveBeenCalledExactlyOnceWith(driverId, "owner", expect.stringContaining(goal));
    expect(mock.model).not.toHaveBeenCalled();
  });

  it("hands a draft to the existing workflow API without saving, running or granting extra permissions", async () => {
    const request = (path = "", method = "GET", body?: unknown) => new Request(origin + "/api/workflows" + path, {
      method, headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const { workflow: proposal } = await (await submit({ driverId: "codex-cli", goal })).json();
    expect((await (await list(request())).json()).workflows).toEqual([]);
    const { id } = await (await create(request("", "POST", proposal))).json();
    const context = { params: Promise.resolve({ id }) };
    const name = "Edited check";
    expect(await (await edit(request("/" + id, "PUT", { ...proposal, name }), context)).json()).toMatchObject({ id, name });
    const runs = async () => (await history(request("/" + id + "/runs"), context)).json();
    expect(await runs()).toEqual([]);
    const simulate = () => run(request("/" + id + "/run", "POST", { dryRun: true, payload: {} }), context);
    expect(await (await simulate()).json()).toMatchObject({ dryRun: true, status: "succeeded" });
    expect(await runs()).toHaveLength(1);
    role = "member";
    expect((await simulate()).status).toBe(403);
  });

  it("prepares nested destinations and local AI for review in pasted and generated drafts", async () => {
    const text = JSON.stringify({ ...workflow, steps: [{
      type: "condition", field: "priority", equals: "high",
      then: [{ type: "notification", url: "https://example.invalid/", message: "Review." }],
      else: [{ type: "ai", prompt: "Classify {{subject}}", schema: { urgent: "boolean" }, localOnly: false }],
    }] });
    mock.model.mockResolvedValue(text);
    for (const input of [{ draft: text }, { goal, driverId: "local-ollama" }]) {
      expect(await (await submit(input)).json()).toMatchObject({
        workflow: { steps: [{ then: [{ url: "" }], else: [{ localOnly: true }] }] },
      });
    }
    expect(mock.model).toHaveBeenCalledExactlyOnceWith("local-ollama", expect.any(String), JSON.stringify({ goal }));
  });

  it("checks the project scope and connection revision before sending anything", async () => {
    const input = saved();
    expect((await submit({ ...input, projectId: "other" })).status).toBe(403);
    expect(mock.records).not.toHaveBeenCalled();
    expect((await submit({ ...input, endpointUrl: "https://other.test" })).status).toBe(409);
    expect((await submit({ ...input, defaultModel: "other" })).status).toBe(409);
    expect(mock.send).not.toHaveBeenCalled();
  });

  it.each([
    ["openai-compatible", "/v1/chat/completions", { choices: [{ finish_reason: "stop", message: { content: draft } }] }],
    ["anthropic-compatible", "/v1/messages", { stop_reason: "end_turn", content: [{ type: "text", text: draft }] }],
    ["ollama", "/api/chat", { done: true, message: { content: draft } }],
  ] as const)("uses the saved %s protocol and keeps the key out of the prompt and response", async (type, path, result) => {
    mock.read.mockResolvedValue(JSON.stringify(result));
    expect(await (await submit(saved(type))).json()).toEqual({ workflow });
    const [url, options] = mock.send.mock.calls[0];
    expect(url.href).toBe("https://provider.test" + path);
    expect(options.headers).toMatchObject(type === "anthropic-compatible" ? { "x-api-key": key } : { Authorization: "Bearer " + key });
    expect(options.body).toContain(goal);
    expect(options.body).not.toContain(key);
    expect(options.body).not.toContain("private-cookie");
  });

  it("rejects reflected credentials, malformed drafts and upstream failures without retrying elsewhere", async () => {
    const input = saved();
    const content = JSON.stringify({ ...workflow, name: key }).replace("saved", "\\u0073aved");
    mock.read.mockResolvedValue(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    const reflected = await submit(input);
    expect(reflected.ok).toBe(false);
    expect(await reflected.text()).not.toContain(key);
    mock.cli.mockResolvedValueOnce(JSON.stringify({ ...workflow, steps: [] })).mockRejectedValueOnce(new Error(key));
    const cli = { driverId: "codex-cli", goal };
    expect((await submit(cli)).ok).toBe(false);
    const failed = await submit(cli);
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain(key);
    expect(mock.model).not.toHaveBeenCalled();
    expect(mock.send).toHaveBeenCalledTimes(1);
  });
});
