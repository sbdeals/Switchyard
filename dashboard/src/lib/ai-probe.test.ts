import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiNode } from "./ai-node";
import { probeAiNode } from "./ai-probe";

const network = vi.hoisted(() => ({ http: vi.fn(), https: vi.fn(), lookup: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("node:http", () => ({ request: network.http }));
vi.mock("node:https", () => ({ request: network.https }));
vi.mock("node:dns", () => ({ lookup: network.lookup }));

const key = "sk-private-test-key";
const node: AiNode = {
  id: "node", projectId: "project", environmentId: "production", name: "Local",
  providerType: "ollama", endpointUrl: "http://host.docker.internal:11434/",
  defaultModel: "llama3.3:70b", hasApiKey: false, connectedServiceIds: [],
};

function respond(data: unknown, statusCode = 200, headers = {}) {
  return (_url: URL, _options: unknown, callback: (stream: Readable) => void) => {
    const bytes = Buffer.from(typeof data === "string" ? data : JSON.stringify(data));
    const response = Object.assign(Readable.from([bytes.subarray(0, 5), bytes.subarray(5)]), { statusCode, headers });
    return Object.assign(new EventEmitter(), { end: () => callback(response) });
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  network.http.mockImplementation(respond({ models: [{ name: node.defaultModel }] }));
  network.https.mockImplementation(respond({ data: [{ id: node.defaultModel }] }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AI model discovery", () => {
  it("checks Ollama tags, accepting name and model while de-duplicating safe IDs", async () => {
    network.http.mockImplementation(respond({ models: [
      { name: "qwen2.5-coder:32b" }, { model: node.defaultModel }, { name: node.defaultModel },
      { name: "bad\nKEY=1" }, null, { model: 42 },
    ] }));
    const result = await probeAiNode(node);
    const [url, options] = network.http.mock.calls[0];
    expect(url.href).toBe("http://host.docker.internal:11434/api/tags");
    expect(options.headers).toEqual({ Accept: "application/json", "Accept-Encoding": "identity" });
    expect(result).toMatchObject({ status: "online", reachable: true, models: ["qwen2.5-coder:32b", node.defaultModel] });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(new Date(result.checkedAt).toISOString()).toBe(result.checkedAt);
  });

  it.each(["openai-compatible", "vllm", "custom"] as const)("uses bearer auth and one /v1/models for %s", async (providerType) => {
    const endpointUrl = providerType === "vllm" ? "https://provider.lan/proxy" : "https://provider.lan/proxy/v1/";
    const result = await probeAiNode({ ...node, providerType, endpointUrl }, key);
    const [url, options] = network.https.mock.calls[0];
    expect(url.href).toBe("https://provider.lan/proxy/v1/models");
    expect(options).toMatchObject({ agent: false, rejectUnauthorized: true, headers: { Authorization: `Bearer ${key}` } });
    expect(result).toMatchObject({ status: "online", models: [node.defaultModel] });
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it("uses Anthropic headers without bearer credentials or reflected keys", async () => {
    network.https.mockImplementation(respond({ data: [
      { id: key }, { id: `prefix-${key}` }, { id: node.defaultModel, display_name: key },
    ] }));
    const result = await probeAiNode({ ...node, providerType: "anthropic-compatible", endpointUrl: "https://api.example.org" }, key);
    const [url, options] = network.https.mock.calls[0];
    expect(url.pathname).toBe("/v1/models");
    expect(options.headers).toMatchObject({ "x-api-key": key, "anthropic-version": "2023-06-01" });
    expect(options.headers.Authorization).toBeUndefined();
    expect(result.models).toEqual([node.defaultModel]);
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it("bounds a large model catalog while retaining the configured model", async () => {
    const data = Array.from({ length: 800 }, (_, i) => ({ id: `model-${i}` }));
    network.https.mockImplementation(respond({ data: [...data, { id: node.defaultModel }] }));
    const result = await probeAiNode({ ...node, providerType: "custom", endpointUrl: "https://provider.example" });
    expect(result.status).toBe("online");
    expect(result.models).toHaveLength(512);
    expect(result.models).toContain(node.defaultModel);
  });

  it.each([
    { models: [], error: /no models/i },
    { models: [{ name: "another-model" }], error: /default model/i },
  ])("degrades with actionable guidance for $models", async ({ models, error }) => {
    network.http.mockImplementation(respond({ models }));
    expect(await probeAiNode(node)).toMatchObject({
      status: "degraded", reachable: true, error: expect.stringMatching(error), hint: expect.any(String),
    });
  });

  it.each([401, 403, 503, 302])("never reflects errors or follows redirects for HTTP %i", async (status) => {
    network.http.mockImplementation(respond({ error: key }, status, { location: "https://other.example" }));
    const result = await probeAiNode(node, key);
    expect(result).toMatchObject({ status: "offline", reachable: true, models: [] });
    expect(result.error).toContain(String(status));
    if (status === 401 || status === 403) expect(result.hint).toMatch(/api key/i);
    expect(JSON.stringify(result)).not.toContain(key);
    expect(network.http).toHaveBeenCalledOnce();
    expect(network.https).not.toHaveBeenCalled();
  });

  it.each([
    { body: key, headers: {} },
    { body: { models: key }, headers: {} },
    { body: { models: [] }, headers: { "content-length": "1048577" } },
    { body: { models: [] }, headers: { "content-encoding": "gzip" } },
    { body: { models: [], padding: "a".repeat(1048576) }, headers: {} },
  ])("rejects malformed, compressed or oversized responses (#$#)", async ({ body, headers }) => {
    network.http.mockImplementation(respond(body, 200, headers));
    const result = await probeAiNode(node, key);
    expect(result).toMatchObject({ status: "offline", error: "Invalid model list." });
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it("does not expose raw transport errors or headers in responses or logs", async () => {
    const logs = [vi.spyOn(console, "warn"), vi.spyOn(console, "log"), vi.spyOn(console, "error")];
    network.http.mockImplementation(() => { throw new Error(`Authorization: Bearer ${key}`); });
    const result = await probeAiNode(node, key);
    expect(result).toMatchObject({ status: "offline", reachable: false, hint: expect.stringMatching(/docker.*tailscale/i) });
    expect(JSON.stringify(result)).not.toContain(key);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it("aborts an unresponsive endpoint within the probe deadline", async () => {
    vi.useFakeTimers();
    network.http.mockImplementation((_url, { signal }) => {
      const req = Object.assign(new EventEmitter(), { end: vi.fn() });
      signal.addEventListener("abort", () => req.emit("error", signal.reason));
      return req;
    });
    const result = probeAiNode(node);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await result).toMatchObject({ status: "offline", reachable: false, error: expect.stringMatching(/timed out/i) });
  });
});

describe("AI probe destination checks", () => {
  it("refuses a blocked literal even if the saved record is malformed", async () => {
    expect(await probeAiNode({ ...node, endpointUrl: "http://169.254.169.254" })).toMatchObject({ status: "offline" });
    expect(network.http).not.toHaveBeenCalled();
  });

  it("checks every socket DNS answer, rejecting mixed metadata aliases before connection", async () => {
    await probeAiNode(node);
    const { lookup } = network.http.mock.calls[0][1];
    const lan = { address: "192.168.1.100", family: 4 };
    for (const blocked of ["169.254.169.254", "::ffff:a9fe:a9fe", "fd00:ec2::254", "8.8.8.8", "2606:4700:4700::1111"]) {
      const callback = vi.fn();
      network.lookup.mockImplementationOnce((_host, _options, cb) => cb(null, [lan, { address: blocked }]));
      lookup("host.docker.internal", { all: true }, callback);
      expect(callback).toHaveBeenCalledWith(expect.any(Error), "");
    }
    const callback = vi.fn();
    network.lookup.mockImplementation((_host, _options, cb) => cb(null, [lan]));
    lookup("host.docker.internal", { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(null, [lan]);
    lookup("host.docker.internal", {}, callback);
    expect(callback).toHaveBeenCalledWith(null, lan.address, 4);
  });
});
