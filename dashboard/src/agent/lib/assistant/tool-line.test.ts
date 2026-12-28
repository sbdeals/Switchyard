import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EngineError } from "./link";
import { bringTools, lookAtTools, toolLine } from "./tool-line";

type Ours = { connected: boolean; status: string; tools: number };
const up: Ours = { connected: true, status: "connected", tools: 33 };
const away: Ours = { connected: false, status: "failed", tools: 0 };
const connecting: Ours = { connected: false, status: "connecting", tools: 0 };
const now = { howMany: 33, stamp: "now" };

/** Answers with one state after the other. The last one stays. */
function engine(...states: (Ours | null)[]) {
  const calls: string[] = [];
  return {
    calls,
    refuses: null as Error | null,
    async call<T>(method: string) {
      calls.push(method);
      if (method === "reload.mcp" && this.refuses) throw this.refuses;
      const state = states.length > 1 && method === "mcp.servers.status" ? states.shift() : states[0];
      return { servers: state ? [{ name: "other", connected: true, status: "connected", tools: 1 }, { name: "switchyard", ...state }] : [] } as T;
    },
  };
}

describe("the engine's list of Switchyard's tools", () => {
  beforeEach(() => { vi.useFakeTimers(); toolLine.wasRead("now"); });
  afterEach(() => { vi.useRealTimers(); });

  it("is handed on to open conversations once it is there", async () => {
    const line = engine(up);
    expect(await bringTools(line, async () => now)).toBe("there");
    expect(line.calls).toEqual(["mcp.servers.status", "reload.mcp"]);
  });

  it("is read again if it is another one, also if only the words are different", async () => {
    for (const was of ["before", null]) {
      toolLine.wasRead(was);
      const line = engine(up);
      // The engine reads it as soon as it hears that there is a new one.
      const stop = toolLine.listen(() => { setTimeout(() => toolLine.wasRead("now"), 100); });
      const done = bringTools(line, async () => now);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await done).toBe("there");
      // Conversations get what the engine has, so only after that.
      expect(line.calls).toEqual(["mcp.servers.status", "mcp.servers.status", "reload.mcp"]);
      stop();
    }
  });

  it("is asked for until the line is up and it is there", async () => {
    const line = engine(away, connecting, { ...up, tools: 32 }, up);
    const done = bringTools(line, async () => now);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await done).toBe("there");
    expect(line.calls.join(" ")).toBe("mcp.servers.status reload.mcp mcp.servers.status reload.mcp mcp.servers.status mcp.servers.status reload.mcp");
  });

  it("is there even if the engine still complains about the time before", async () => {
    const line = engine(up);
    line.refuses = new EngineError("mcp_servers_unavailable", 4001);
    expect(await bringTools(line, async () => now)).toBe("there");
    line.refuses = new Error("not connected");
    await expect(bringTools(line, async () => now)).rejects.toThrow("not connected");
  });

  it.each([["stuck", connecting], ["away", away], ["away", null], ["old", { ...up, tools: 4 }]] as const)("ends as “%s” if nothing helps", async (are, state) => {
    const done = bringTools(engine(state), async () => now);
    await vi.advanceTimersByTimeAsync(46_000);
    expect(await done).toBe(are);
  });

  it("can be looked at without asking for it", async () => {
    const line = engine(up);
    expect(await lookAtTools(line, now)).toBe("there");
    expect(await lookAtTools(line, { ...now, howMany: 34 })).toBe("old");
    expect(await lookAtTools(line, { ...now, stamp: "new" })).toBe("old");
    expect(line.calls).not.toContain("reload.mcp");
  });
});
