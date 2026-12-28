import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAiNodes } from "../components/use-ai-nodes";
import type { AiNode } from "./ai-node";
import { isSessionExpired, setSessionExpired } from "./session-expiry";

const ui = vi.hoisted(() => ({
  state: [] as unknown[], index: 0, fetch: vi.fn(),
  effect: () => undefined as void | (() => void),
}));
vi.mock("react", () => ({
  useEffect: (fn: typeof ui.effect) => { ui.effect = fn; ui.index = 0; },
  useRef: (initial: unknown) => (ui.state[ui.index++] ??= { current: initial }),
  useState: (initial: unknown) => {
    const i = ui.index++;
    return [ui.state[i] ??= initial, (v: unknown) => { ui.state[i] = typeof v === "function" ? v(ui.state[i]) : v; }];
  },
}));

const project = { projectId: "p", name: "Demo", environments: [{ environmentId: "e", name: "Test" }] };
const model: AiNode = {
  id: "model", projectId: "p", environmentId: "e", providerType: "ollama", endpointUrl: "http://localhost:11434",
  name: "Ollama", defaultModel: "llama3", hasApiKey: true, connectedServiceIds: [],
};
function TestCanvas(active = true, probe?: boolean) {
  return useAiNodes([project], project.projectId, active, probe);
}
async function poll(active = true, probe?: boolean) {
  TestCanvas(active, probe);
  ui.effect();
  await vi.advanceTimersByTimeAsync(0);
  return TestCanvas(active, probe);
}
beforeEach(() => {
  vi.useFakeTimers();
  ui.state = [];
  ui.fetch.mockReset();
  vi.stubGlobal("fetch", ui.fetch);
  vi.stubGlobal("document", { hidden: false });
});
afterEach(() => {
  setSessionExpired(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("AI canvas requests", () => {
  it("does not expire a newly loaded workspace when a cancelled request returns 401", async () => {
    let finish!: (response: Response) => void;
    ui.fetch.mockReturnValueOnce(new Promise<Response>(done => { finish = done; }));
    TestCanvas();
    const cancel = ui.effect();
    cancel?.();
    ui.fetch.mockResolvedValueOnce(Response.json({ nodes: [model], canEdit: false }));
    await poll();
    finish(new Response(null, { status: 401 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(isSessionExpired()).toBe(false);
    expect(TestCanvas()).toMatchObject({ nodes: [model], issue: "" });
  });

  it("clears AI details and shows only the session recovery notice on expiry", async () => {
    ui.fetch.mockResolvedValueOnce(Response.json({ nodes: [model], canEdit: true }));
    expect((await poll(true, false)).canEdit).toBe(true);
    ui.fetch.mockResolvedValueOnce(Response.json({ code: "unauthenticated" }, { status: 401 }));
    expect(await poll()).toMatchObject({ nodes: [], canEdit: false, issue: "", ready: true });
    expect(isSessionExpired()).toBe(true);
  });

  it("distinguishes an AI access denial from a session or network failure", async () => {
    ui.fetch.mockResolvedValueOnce(Response.json({ code: "forbidden" }, { status: 403 }));
    expect(await poll()).toMatchObject({ nodes: [], canEdit: false, issue: expect.stringMatching(/access/i) });
    expect(isSessionExpired()).toBe(false);
    ui.fetch.mockRejectedValueOnce(new TypeError("network error"));
    expect((await poll()).issue).toContain("Refresh");
  });

  it("loads bindings for the drawer without probing even an editable, unchecked model", async () => {
    const bound = { ...model, connectedServiceIds: ["app"] };
    ui.fetch.mockResolvedValueOnce(Response.json({ nodes: [bound], canEdit: true }));
    expect((await poll(true, false)).nodes).toEqual([bound]);
    expect(ui.fetch.mock.calls.map(([url]) => url)).toEqual(["/api/ai-nodes"]);
  });

  it("drops stale model details and permissions when role verification becomes unavailable", async () => {
    ui.fetch.mockResolvedValueOnce(Response.json({ nodes: [model], canEdit: true }))
      .mockResolvedValueOnce(Response.json({ checkedAt: new Date().toISOString() }));
    expect((await poll()).canEdit).toBe(true);
    ui.fetch.mockResolvedValueOnce(Response.json({ code: "unavailable" }, { status: 503 }));
    expect(await poll()).toMatchObject({ nodes: [], canEdit: false });
  });

  it("serializes position saves, drops superseded positions and permits retry after failure", async () => {
    ui.fetch.mockResolvedValueOnce(Response.json({ nodes: [], canEdit: true }));
    const canvas = await poll();
    let finish!: (response: Response) => void;
    ui.fetch.mockReturnValueOnce(new Promise<Response>((done) => { finish = done; }));
    const first = canvas.move(model, { x: 10, y: 20 });
    await vi.advanceTimersByTimeAsync(0);
    const superseded = canvas.move(model, { x: 15, y: 25 });
    const last = canvas.move(model, { x: 20, y: 30 });
    expect(ui.fetch).toHaveBeenCalledTimes(2);
    ui.fetch.mockRejectedValueOnce(new TypeError("private details"));
    finish(Response.json({}));
    await Promise.all([first, superseded, last]);
    expect(ui.fetch.mock.calls.slice(1).map(([, init]) => JSON.parse(init.body).position.x)).toEqual([10, 20]);
    expect(TestCanvas().issue).toContain("Drag it again");
    ui.fetch.mockResolvedValueOnce(Response.json({}));
    await canvas.move(model, { x: 30, y: 40 });
    expect(TestCanvas().issue).toBe("");
  });

  it("checks at most two stale visible models per workspace refresh without retrying them on every poll", async () => {
    const probe = { checkedAt: new Date().toISOString(), status: "online", latencyMs: 30, reachable: true, models: ["llama3"] };
    const nodes = [
      { ...model, id: "hidden", projectId: "other" }, { ...model, id: "fresh", lastProbe: probe },
      model, { ...model, id: "second" }, { ...model, id: "third" },
    ];
    ui.fetch.mockImplementation(async (url: string) => Response.json(url === "/api/ai-nodes" ? { nodes, canEdit: true } : probe));
    const state = await poll();
    expect(state.nodes.find((n) => n.id === model.id)?.lastProbe).toEqual(probe);
    expect(ui.fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/ai-nodes",
      "/api/ai-nodes/model/probe?projectId=p&environmentId=e",
      "/api/ai-nodes/second/probe?projectId=p&environmentId=e",
    ]);
    await poll();
    expect(ui.fetch.mock.calls.slice(3).map(([url]) => url)).toEqual([
      "/api/ai-nodes", "/api/ai-nodes/third/probe?projectId=p&environmentId=e",
    ]);
    await state.move(model, { x: 1, y: 2 });
    expect(ui.fetch).toHaveBeenLastCalledWith("/api/ai-nodes/model?projectId=p&environmentId=e",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ position: { x: 1, y: 2 } }) }));
  });

  it("leaves hidden tabs, inactive canvases and read-only nodes alone", async () => {
    await poll(false);
    vi.stubGlobal("document", { hidden: true });
    await poll();
    expect(ui.fetch).not.toHaveBeenCalled();
    vi.stubGlobal("document", { hidden: false });
    ui.fetch.mockResolvedValueOnce(Response.json({ nodes: [model], canEdit: false }));
    const state = await poll();
    expect(state.nodes).toEqual([model]);
    await state.move(model, { x: 1, y: 2 });
    expect(ui.fetch).toHaveBeenCalledOnce();
  });

  it("never overwrites local creates, probes, or deletions with a late list response", async () => {
    ui.fetch.mockResolvedValueOnce(Response.json({ nodes: [], canEdit: false }));
    const state = TestCanvas();
    const cancel = ui.effect();
    cancel?.();
    state.change(model.id, model);
    state.change(model.id, { ...model, name: "Updated" });
    await vi.advanceTimersByTimeAsync(0);
    expect(TestCanvas(false).nodes).toEqual([{ ...model, name: "Updated" }]);
    state.change(model.id, null);
    expect(TestCanvas(false).nodes).toEqual([]);
  });
});
