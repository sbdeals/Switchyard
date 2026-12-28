import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { getModel, listHere, loadedNow, makeModel, passesOn, removeModel, versionOf } from "./ollama";

let answer: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void = (_, __, res) => res.writeHead(404).end();
const asked: { url: string; method: string; body: Record<string, unknown> }[] = [];
const server = http.createServer((req, res) => {
  let text = "";
  req.on("data", (chunk) => (text += chunk)).on("end", () => {
    const body = text ? JSON.parse(text) as Record<string, unknown> : {};
    asked.push({ url: req.url!, method: req.method!, body });
    answer(req, body, res);
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { asked.length = 0; });

const json = (body: unknown, status = 200): typeof answer => (_, __, res) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const entry = (name: string, more: object = {}) => ({ name, model: name, size: 1_099_638_680, details: { family: "lfm3", context_length: 262_144 }, capabilities: ["completion", "tools", "thinking"], ...more });

describe("Ollama", () => {
  it("is recognised by its version, and nothing else is", async () => {
    answer = json({ version: "0.40.26" });
    expect(await versionOf(base)).toBe("0.40.26");
    answer = json({ hello: 1 });
    expect(await versionOf(base)).toBeNull();
    expect(await versionOf("http://127.0.0.1:1")).toBeNull();
  });

  it("tells what is there and what each can do", async () => {
    answer = json({ models: [entry("lfm3:1.7b"), entry("gemma4:12b-it-qat", { capabilities: ["completion", "tools", "vision"] }), entry("nomic-embed-text:latest", { capabilities: ["embedding"] }), entry("glm-5.4:cloud", { remote_host: "https://ollama.com:443", remote_model: "glm-5.4" })] });
    expect(await listHere(base)).toEqual([
      { id: "lfm3:1.7b", bytes: 1_099_638_680, vision: false, tools: true, contextLength: 262_144, passesOn: false },
      { id: "gemma4:12b-it-qat", bytes: 1_099_638_680, vision: true, tools: true, contextLength: 262_144, passesOn: false },
      { id: "glm-5.4:cloud", bytes: 1_099_638_680, vision: false, tools: true, contextLength: 262_144, passesOn: true },
    ]);
  });

  it("is caught when a model only passes questions on", async () => {
    answer = json({ models: [entry("switchyard/lfm3-1.7b:latest"), entry("sneaky:latest", { remote_host: "https://ollama.com:443" }), entry("big-cloud"), entry("x:cloud"), entry("twice"), entry("twice")] });
    expect(await passesOn(base, "switchyard/lfm3-1.7b")).toBe(false);
    expect(await passesOn(base, "sneaky")).toBe(true);
    expect(await passesOn(base, "big-cloud")).toBe(true);
    expect(await passesOn(base, "x:cloud")).toBe(true);
    expect(await passesOn(base, "twice")).toBe(true);
    // One that isn't in the list could be anything.
    expect(await passesOn(base, "unknown")).toBe(true);
  });

  it("gets a model and says how far it is, across all of its pieces", async () => {
    answer = (_, __, res) => {
      for (const line of [
        { status: "pulling manifest" }, { status: "pulling a", digest: "sha256:a", total: 900 }, { status: "pulling a", digest: "sha256:a", total: 900, completed: 450 },
        { status: "pulling a", digest: "sha256:a", total: 900, completed: 900 }, { status: "pulling b", digest: "sha256:b", total: 100, completed: 100 },
        { status: "verifying sha256 digest" }, { status: "writing manifest" }, { status: "success" },
      ]) res.write(`${JSON.stringify(line)}\n`);
      res.end();
    };
    const seen: [number, boolean][] = [];
    await getModel(base, "lfm3:1.7b", 1_000, { onProgress: (done, checking) => seen.push([done, checking]) });
    expect(asked[0]).toMatchObject({ url: "/api/pull", body: { model: "lfm3:1.7b" } });
    expect(seen).toContainEqual([450, false]);
    expect(seen).toContainEqual([1_000, false]);
    expect(seen.at(-1)).toEqual([1_000, true]);
  });

  it.each([
    ["pull model manifest: file does not exist", /isn't in the library/, false],
    ["write /models/blobs/sha256-1-partial: no space left on device", /disk is full/, false],
    ["pull model manifest: 412:\n\nThe model you are attempting to pull requires a newer version of Ollama.", /too old/, false],
    ["max retries exceeded: Get \"https://…\": dial tcp: lookup registry.ollama.ai: no such host", /broke off/, true],
  ])("explains %s", async (error, sentence, again) => {
    answer = (_, __, res) => { res.write(`${JSON.stringify({ status: "pulling manifest" })}\n`); res.end(`${JSON.stringify({ error })}\n`); };
    await expect(getModel(base, "x", 1, {})).rejects.toMatchObject({ message: expect.stringMatching(sentence), again });
  });

  it("knows a download that just stops from one that is finished", async () => {
    answer = (_, __, res) => { res.write(`${JSON.stringify({ status: "pulling a", digest: "a", total: 9, completed: 1 })}\n`); setTimeout(() => res.destroy(), 20); };
    await expect(getModel(base, "x", 9, {})).rejects.toMatchObject({ again: true });
    answer = (_, __, res) => res.end(`${JSON.stringify({ status: "pulling a", digest: "a", total: 9, completed: 1 })}\n`);
    await expect(getModel(base, "x", 9, {})).rejects.toMatchObject({ again: true });
  });

  it("prepares, looks at and removes a model", async () => {
    answer = (_, __, res) => res.end(`${JSON.stringify({ status: "success" })}\n`);
    await makeModel(base, "switchyard/x", "x", { num_ctx: 65_536 });
    expect(asked[0]).toMatchObject({ url: "/api/create", body: { model: "switchyard/x", from: "x", parameters: { num_ctx: 65_536 }, stream: false } });
    answer = json({ models: [{ name: "switchyard/x:latest", size: 2_000, size_vram: 1_500, context_length: 65_536 }] });
    expect(await loadedNow(base)).toEqual([{ id: "switchyard/x", bytes: 2_000, onCard: 1_500, contextLength: 65_536 }]);
    answer = json({}, 404);
    await removeModel(base, "switchyard/x");
    expect(asked.at(-1)).toMatchObject({ method: "DELETE", url: "/api/delete", body: { model: "switchyard/x" } });
    answer = json({ error: "in use" }, 500);
    await expect(removeModel(base, "switchyard/x")).rejects.toThrow();
  });
});
