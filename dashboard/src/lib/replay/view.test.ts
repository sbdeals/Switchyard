import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ReplayView from "@/components/replay/ReplayView";
import type { Service } from "../dokploy";
import type { ReplayInput } from "./types";
import { setSessionExpired } from "../session-expiry";

// Run the recording's async effects explicitly. React's server renderer never
// starts them, so we can also test cancellation between authorization and read.
const ui = vi.hoisted(() => ({
  state: [] as unknown[], effects: [] as (() => void | (() => void))[], cursor: 0,
  refresh: vi.fn(), fetch: vi.fn(), player: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const i = ui.cursor++;
    if (!(i in ui.state)) ui.state[i] = typeof initial === "function" ? initial() : initial;
    return [ui.state[i], (value: unknown) => { ui.state[i] = typeof value === "function" ? value(ui.state[i]) : value; }];
  },
  useEffect(effect: () => void | (() => void)) { ui.effects.push(effect); },
}));
vi.mock("@/lib/workspace-refresh", () => ({ refreshWorkspace: ui.refresh }));
vi.mock("@/components/replay/ReplayPlayer", () => ({ ReplayPlayer: ui.player }));

const service = {
  kind: "application", id: "app", projectId: "p", environmentId: "live", name: "Orders", appName: "orders-private",
  serverId: null, sourceType: "docker", domains: [], deployments: [], runtimeObservedAt: 1000,
  runtime: { health: "running", running: 1, total: 1 },
} as Service;
const workspace = {
  services: [{ ...service, id: "other", environmentId: "test" }, service],
  projects: [{ name: "Shop", projectId: "p", environments: [
    { environmentId: "live", name: "Live" }, { environmentId: "test", name: "Test" },
  ] }],
  graph: { edges: [], warnings: {} }, accessDenied: false, onOpen: vi.fn(),
};

function render(props = workspace) {
  ui.effects = [];
  ui.cursor = 0;
  return renderToStaticMarkup(createElement(ReplayView, props));
}
function load() {
  expect(render()).toContain("Loading recording");
  expect(ui.effects).toHaveLength(1);
  return ui.effects[0]();
}

beforeEach(() => {
  vi.resetAllMocks();
  ui.state = [];
  ui.refresh.mockResolvedValue(true);
  vi.stubGlobal("fetch", ui.fetch);
  vi.useFakeTimers();
});
afterEach(() => {
  setSessionExpired(false);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Replay scope and loading", () => {
  it("supports an empty installation and refuses incomplete or inaccessible inventories", () => {
    expect(render({ ...workspace, projects: [], services: [] })).toContain("Try example");
    expect(render({ ...workspace, services: Array(65).fill(service) })).toContain("up to 64");
    const denied = render({ ...workspace, accessDenied: true });
    expect(denied).toContain("access could not be verified");
    expect(denied).not.toMatch(/Shop|Orders|orders-private/);
    expect(ui.effects).toEqual([]);
    expect(ui.player).not.toHaveBeenCalled();
  });

  it("can replay a verified workspace snapshot when durable storage is off", async () => {
    ui.fetch.mockResolvedValue(Response.json({ observations: [], range: "1h", until: 2000, store: "off" }));
    load();
    await vi.advanceTimersByTimeAsync(0);
    expect(render()).toContain("History storage is off");
    expect(ui.refresh).toHaveBeenCalledOnce();
    expect(ui.fetch).toHaveBeenCalledExactlyOnceWith("/api/projects/replay?projectId=p&environmentId=live&range=1h",
      { cache: "no-store", signal: expect.any(AbortSignal) });
    const input: ReplayInput = ui.player.mock.calls[0][0].input;
    expect(input.nodes.map((n) => n.id)).toEqual(["app"]);
    expect(input.observations).toMatchObject([{ id: "app", ts: 1000, health: "running" }]);
    expect(JSON.stringify(input)).not.toMatch(/orders-private|other/);
  });

  it.each([401, 403, 503])("hides stale data and upstream errors on HTTP %i", async (status) => {
    ui.fetch.mockResolvedValue(Response.json({ error: "sensitive-sentinel" }, { status }));
    load();
    await vi.advanceTimersByTimeAsync(0);
    const html = render();
    expect(html).toContain("Retry");
    expect(html).not.toMatch(/sensitive-sentinel|Orders/);
    expect(ui.player).not.toHaveBeenCalled();
  });

  it("discards tab observations when history access is denied and resumes after a verified retry", async () => {
    ui.fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ observations: [], range: "1h", until: 3000, store: "unavailable" }));
    load();
    await vi.advanceTimersByTimeAsync(0);
    const fresh = { ...workspace, services: [{ ...service, runtimeObservedAt: 2000 }] };
    expect(render(fresh)).toContain("Retry");
    ui.effects[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(render(fresh)).toContain("History storage is unavailable");
    const input: ReplayInput = ui.player.mock.calls[0][0].input;
    expect(input.observations).toMatchObject([{ id: "app", ts: 2000 }]);
    expect(ui.refresh).toHaveBeenCalledTimes(2);
  });

  it("does not show stale graph data after a failed workspace refresh", async () => {
    ui.refresh.mockResolvedValue(false);
    load();
    await vi.advanceTimersByTimeAsync(0);
    expect(render()).toContain("Retry");
    expect(ui.fetch).not.toHaveBeenCalled();
    expect(ui.player).not.toHaveBeenCalled();
  });

  it("aborts a pending read and ignores late results on a scope or range change", async () => {
    let finish!: (response: Response) => void;
    ui.fetch.mockReturnValue(new Promise<Response>((resolve) => { finish = resolve; }));
    const unsubscribe = load();
    await vi.advanceTimersByTimeAsync(0);
    if (unsubscribe) unsubscribe();
    expect(ui.fetch.mock.calls[0][1].signal.aborted).toBe(true);
    finish(Response.json({ observations: [], range: "1h", until: 2000, store: "ready" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(render()).toContain("Loading recording");
    expect(ui.player).not.toHaveBeenCalled();
  });
});
