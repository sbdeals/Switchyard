import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareBlueprint } from "./blueprint";

const network = vi.hoisted(() => ({ request: vi.fn(), lookup: vi.fn() }));
vi.mock("node:http", () => ({ request: network.request }));
vi.mock("node:https", () => ({ request: network.request }));
vi.mock("node:dns", () => ({ lookup: network.lookup }));

const generated = {
  version: 1, name: "Model output", description: "Local inference",
  services: [{ id: "web", name: "Web", source: { type: "docker", image: "nginx:alpine" } }],
};
const prompt = "Build a small site at demo.example.com";
const key = "sensitive-server-key";
const payload = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_URL", "http://localhost:1234/v1/");
  vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_MODEL", "model-name");
  vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_API_KEY", key);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function reply(content: string, statusCode = 200, headers = {}, padding = "") {
  const bytes = Buffer.from(JSON.stringify({ choices: [{ message: { content } }], padding }));
  const response = Object.assign(Readable.from([bytes.subarray(0, 3), bytes.subarray(3)]), { statusCode, headers });
  network.request.mockImplementationOnce((_url, _init, callback) => Object.assign(new EventEmitter(), {
    end: (body: string) => { payload(JSON.parse(body)); callback(response); },
  }));
  return response;
}

describe("optional blueprint model", () => {
  it("uses a bounded non-redirectable request and only sends the prompt", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    reply(JSON.stringify(generated));
    const result = await prepareBlueprint({ prompt });
    expect(result.blueprint).toMatchObject(generated);
    expect(JSON.stringify(result)).not.toContain(key);
    const [url, init] = network.request.mock.calls[0];
    expect(url.href).toBe("http://localhost:1234/v1/chat/completions");
    expect(init).toMatchObject({
      method: "POST", agent: false, rejectUnauthorized: true,
      headers: { Authorization: "Bearer " + key, "Accept-Encoding": "identity" },
    });
    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(payload).toHaveBeenCalledWith(expect.objectContaining({
      model: "model-name", messages: [expect.any(Object), { role: "user", content: prompt }],
    }));
  });

  it("never sends server credentials to a caller-selected origin and checks mixed DNS answers at connect time", async () => {
    reply(JSON.stringify(generated));
    await prepareBlueprint({ prompt, llm: { url: "https://custom.test/v1/chat/completions" } });
    const [url, init] = network.request.mock.calls[0];
    expect(url.href).toBe("https://custom.test/v1/chat/completions");
    expect(JSON.stringify([init, payload.mock.calls])).not.toMatch(/sensitive-server-key|Authorization|model-name/);
    const callback = vi.fn();
    network.lookup.mockImplementationOnce((_name, _options, cb) => cb(null, [
      { address: "10.0.0.4", family: 4 }, { address: "::ffff:a9fe:a9fe", family: 6 },
    ]));
    init.lookup(url.hostname, { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(expect.any(Error), "");
  });

  it.each(["file:///tmp/key", "http://user:pass@localhost", "https://host?a=token", "https://host/#part",
    "http://host/api/delete", "http://host/path/../v1", "http://localhost:1234\\@server", "http:host", "data:text/plain,x",
    "http://169.254.169.254/v1", "http://[::ffff:169.254.169.254]", "http://[fe80::1]", "https://[fd00:ec2::254]",
    "http://metadata.google.internal.", "http://2852039166", "http://0xa9fea9fe"])(
    "falls back without sending to %s", async (url) => {
      vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_URL", url);
      for (const llm of [{ url }, undefined]) {
        const { plan } = await prepareBlueprint({ prompt, llm });
        expect(plan.warnings.join()).toMatch(/built-in composer/);
      }
      expect(network.request).not.toHaveBeenCalled();
    });

  it.each([
    { status: 307, headers: { location: "https://other.test" } },
    { status: 200, headers: { "content-encoding": "gzip" } },
    { status: 200, headers: { "content-length": "1000001" } },
    { status: 200, headers: {}, padding: "é".repeat(500_001) },
  ])("rejects redirects, compressed bodies and oversized responses by bytes (#$#)", async ({ status, headers, padding }) => {
    const response = reply(JSON.stringify(generated), status, headers, padding);
    const result = await prepareBlueprint({ prompt });
    expect(result.plan.warnings.join()).toMatch(/built-in composer/);
    expect(network.request).toHaveBeenCalledOnce();
    expect(response.destroyed).toBe(true);
  });

  it("bounds credentials and drops reflected JSON-escaped bearer tokens", async () => {
    vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_API_KEY", "x".repeat(4097));
    await prepareBlueprint({ prompt });
    expect(network.request).not.toHaveBeenCalled();
    const escaped = 'quoted"secret';
    vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_API_KEY", escaped);
    reply(JSON.stringify({ ...generated, description: escaped }));
    expect((await prepareBlueprint({ prompt })).plan.warnings.join()).toContain("LLM");
  });

  it.each([
    () => network.request.mockImplementationOnce(() => { throw new Error(key); }),
    () => reply(key, 500),
    () => reply('{"version":2}'),
    () => reply("Here is JSON " + JSON.stringify(generated)),
    () => reply(JSON.stringify({ ...generated, description: key })),
    () => reply(JSON.stringify({ ...generated, services: [{ ...generated.services[0], env: { ADMIN_PASSWORD: "literal" } }] })),
    () => reply(JSON.stringify({ ...generated, connections: [{ from: "unknown", to: "web" }] })),
    () => reply(JSON.stringify({ ...generated, services: [{
      id: "bad", name: "raw", source: { type: "compose", yaml: "services:\n  bad:\n    privileged: true" },
    }] })),
  ])("validates the whole response and falls back without leaking failures", async (mock) => {
    mock();
    const result = await prepareBlueprint({ prompt });
    expect(result.blueprint.archetype).toBe("web");
    expect(result.plan.warnings.join()).toContain("LLM");
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it("skips networking with no endpoint or an imported blueprint", async () => {
    await prepareBlueprint({ blueprint: generated });
    vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_URL", "");
    expect((await prepareBlueprint({ prompt })).plan.warnings.join()).not.toContain("LLM");
    expect(network.request).not.toHaveBeenCalled();
  });
});
