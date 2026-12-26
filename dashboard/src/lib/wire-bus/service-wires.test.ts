import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useServiceWires } from "@/components/wire-bus/use-service-wires";

const hooks = vi.hoisted(() => ({
  state: null as unknown,
  effect: vi.fn<() => void | (() => void)>(),
}));
vi.mock("react", () => ({
  useState: () => [hooks.state, (value: unknown) => { hooks.state = value; }],
  useEffect: (effect: () => void | (() => void)) => { hooks.effect.mockImplementation(effect); },
}));

const service = { id: "orders", projectId: "shop", environmentId: "prod" };
const projects = [{ projectId: "shop", name: "Shop", environments: [{ environmentId: "prod", name: "Production" }] }];
const wire = { projectId: "shop", environmentId: "prod", source: "orders", target: "ai:local", topic: "order.created" };
const fetch = vi.fn();

describe("Overview event connections", () => {
  beforeEach(() => {
    hooks.state = null;
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("fetch", fetch.mockReset());
  });
  afterEach(() => vi.unstubAllGlobals());

  it("projects only valid neighboring endpoints and immediately forgets revoked grants", async () => {
    fetch.mockResolvedValueOnce(Response.json({ wires: [
      { ...wire, payload: "private" }, { ...wire, environmentId: "dev" }, { ...wire, projectId: "other" },
      { ...wire, source: "sibling" }, { ...wire, target: "orders" }, { ...wire, topic: "secret:private" },
    ] }));
    expect(useServiceWires(service, projects)).toEqual([]);
    const cleanup = hooks.effect();
    expect(fetch).toHaveBeenCalledWith("/api/wires/traces?projectId=shop&environmentId=prod&connectionsFor=orders",
      expect.objectContaining({ cache: "no-store" }));
    await vi.waitFor(() => expect(useServiceWires(service, projects)).toEqual([wire]));
    cleanup?.();
    expect(useServiceWires(service, [])).toEqual([]);
    hooks.effect();
    expect(useServiceWires(service, projects)).toEqual([]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([null, { ...service, environmentId: "other" }, { ...service, id: "invalid/ID" }])(
    "skips inactive or out-of-scope services (%j)", (selected) => {
      expect(useServiceWires(selected, projects)).toEqual([]);
      hooks.effect();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("aborts pending reads on close", () => {
    fetch.mockImplementationOnce(() => new Promise(() => {}));
    useServiceWires(service, projects);
    const cleanup = hooks.effect();
    cleanup?.();
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  });
});
