import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareBlueprint } from "./blueprint";

const generated = {
  version: 1, name: "Model output", description: "Local inference",
  services: [{ id: "web", name: "Web", source: { type: "docker", image: "nginx:alpine" } }],
};
const prompt = "Build a small site at demo.example.com";
const key = "sensitive-server-key";
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_URL", "http://localhost:1234/v1/");
  vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_MODEL", "model-name");
  vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_API_KEY", key);
  fetchMock.mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const reply = (content: string) => Response.json({ choices: [{ message: { content } }] });

describe("optional blueprint model", () => {
  it("uses a bounded non-redirectable request and only sends the prompt", async () => {
    fetchMock.mockResolvedValueOnce(reply(JSON.stringify(generated)));
    const result = await prepareBlueprint({ prompt });
    expect(result.blueprint).toMatchObject(generated);
    expect(JSON.stringify(result)).not.toContain(key);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:1234/v1/chat/completions");
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { Authorization: "Bearer " + key } });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body)).toMatchObject({ model: "model-name", messages: [expect.any(Object), { role: "user", content: prompt }] });
  });

  it("never sends server credentials to a caller-selected origin", async () => {
    fetchMock.mockResolvedValueOnce(reply(JSON.stringify(generated)));
    await prepareBlueprint({ prompt, llm: { url: "https://custom.test/v1/chat/completions" } });
    expect(fetchMock.mock.calls[0][0]).toBe("https://custom.test/v1/chat/completions");
    expect(JSON.stringify(fetchMock.mock.calls)).not.toMatch(/sensitive-server-key|Authorization|model-name/);
  });

  it.each(["file:///tmp/key", "http://user:pass@localhost", "https://host?a=token", "https://host/#part",
    "http://host/api/delete", "http://host/path/../v1", "http://localhost:1234\\@server", "http:host", "data:text/plain,x"])(
    "falls back without sending to %s", async (url) => {
      const { plan } = await prepareBlueprint({ prompt, llm: { url } });
      expect(plan.warnings.join()).toMatch(/built-in composer/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

  it.each([
    () => Promise.reject(new Error(key)),
    () => new Response(key, { status: 500 }),
    () => reply('{"version":2}'),
    () => reply("Here is JSON " + JSON.stringify(generated)),
    () => reply(JSON.stringify({ ...generated, description: key })),
    () => reply(JSON.stringify({ ...generated, services: [{ ...generated.services[0], env: { ADMIN_PASSWORD: "literal" } }] })),
    () => reply(JSON.stringify({ ...generated, connections: [{ from: "unknown", to: "web" }] })),
    () => reply(JSON.stringify({ ...generated, services: [{
      id: "bad", name: "raw", source: { type: "compose", yaml: "services:\n  bad:\n    privileged: true" },
    }] })),
  ])("validates the whole response and falls back without leaking failures", async (mock) => {
    fetchMock.mockImplementationOnce(mock);
    const result = await prepareBlueprint({ prompt });
    expect(result.blueprint.archetype).toBe("web");
    expect(result.plan.warnings.join()).toContain("LLM");
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it("skips networking with no endpoint or an imported blueprint", async () => {
    await prepareBlueprint({ blueprint: generated });
    vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_URL", "");
    expect((await prepareBlueprint({ prompt })).plan.warnings.join()).not.toContain("LLM");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
