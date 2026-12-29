import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../core/owner", () => ({ ownerOrRefusal: async () => ({ name: "Alex", email: "alex@example.test", role: "owner" }) }));
/** What Docker says about the dashboard's own container. */
const docker = vi.hoisted(() => ({ ports: null as { HostIp: string; HostPort: string }[] | null }));
vi.mock("dockerode", () => ({
  default: class {
    getContainer = () => ({
      inspect: async () => {
        if (!docker.ports) throw Object.assign(new Error("no such container"), { statusCode: 404 });
        return { Id: "self", Config: { Image: "switchyard" }, HostConfig: { PortBindings: { "3001/tcp": docker.ports } } };
      },
    });
  },
}));

import { DELETE, PATCH, POST as RENEW } from "@/app/api/agent/agents/[id]/route";
import { GET, POST } from "@/app/api/agent/agents/route";
import { POST as KNOCK } from "@/app/api/agent/mcp/route";
import { changeAssistant } from "../assistant/change";
import { listActivity } from "../core/activity";
import { closeDb, run } from "../core/db";
import { subscribe } from "../core/live";
import { changeSettings, getSettings } from "../core/settings";
import type { LiveEvent } from "../core/types";
import { agentWithKey, listAgentKeys, newKey, revokeAgentKey, wasTakenBack, type AgentKey, type Agents } from "./keys";

const heard: LiveEvent[] = [];
let quiet = () => {};
const news = () => heard.filter((event) => event.type === "settings" && event.area === "agents").length;

const request = (body?: unknown) => new Request("http://localhost:3001/api/agent/agents", body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
const at = (id: string) => ({ params: Promise.resolve({ id }) });
const letIn = async (change: object = {}) => {
  const response = await POST(request({ name: "Claude Code", kind: "claude-code", access: "work", projects: "all", ...change }));
  return { status: response.status, ...await response.json() as { agent: AgentKey; key: string; error?: string } };
};

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret");
  closeDb();
  delete (globalThis as { __switchyardWrongKeyAt?: number }).__switchyardWrongKeyAt;
  heard.length = 0;
  quiet = subscribe((event) => heard.push(event));
});
afterEach(() => { quiet(); vi.useRealTimers(); });

describe("letting another assistant in", () => {
  it("gives the key once, and writes down what it may do", async () => {
    const { status, agent, key } = await letIn({ projects: ["p1", "p1", "p2"], access: "look" });
    expect(status).toBe(201);
    expect(key).toMatch(/^swy_[\w-]{43}$/);
    expect(agent).toMatchObject({ name: "Claude Code", kind: "claude-code", access: "look", projects: ["p1", "p2"], hint: key.slice(-4), lastUsedAt: null });
    expect(JSON.stringify(await (await GET(request())).json())).not.toContain(key);
    expect(listActivity()).toMatchObject([{ actor: { kind: "owner", name: "Alex" }, title: "Let Claude Code in", detail: "It may look at 2 projects, but change nothing" }]);
    expect(JSON.stringify(listActivity())).not.toContain(key);
  });

  it.each([
    [{ name: "" }, "name"], [{ name: "x".repeat(61) }, "60 letters"], [{ name: 5 }, "name"],
    [{ access: undefined }, "what it may do"], [{ access: "everything" }, "what it may do"],
    // Nothing chosen must never become "all of them".
    [{ projects: undefined }, "at least one project"], [{ projects: [] }, "at least one project"], [{ projects: "p1" }, "at least one project"], [{ projects: [1] }, "at least one project"],
  ])("refuses %j", async (change, words) => {
    const { status, error } = await letIn(change);
    expect(status).toBe(400);
    expect(error).toContain(words);
    expect(listAgentKeys()).toEqual([]);
  });

  it("keeps the names apart, also from those who live here already", async () => {
    changeSettings("assistant", { name: "Friday" });
    await letIn();
    expect((await letIn({ name: " claude   CODE " })).error).toBe('"claude CODE" is already connected. Choose another name, such as "claude CODE 2".');
    for (const name of ["friday", "Switchyard"]) expect((await letIn({ name })).error).toContain("already lives here");
    expect(listAgentKeys()).toHaveLength(1);
  });

  it("doesn't let the one who lives here take the name of one who comes in", async () => {
    changeSettings("assistant", { name: "Friday" });
    const { agent } = await letIn({ name: "Codex on the desktop" });
    await expect(changeAssistant({ name: "codex  on the Desktop" })).rejects.toThrow('"codex on the Desktop" is another assistant that works here. Choose a name you can tell apart.');
    expect(getSettings("assistant").name).toBe("Friday");
    revokeAgentKey(agent.id);
    await changeAssistant({ name: "Codex on the desktop" });
    expect(getSettings("assistant").name).toBe("Codex on the desktop");
  });
});

describe("the moment it comes in", () => {
  it("recognizes an existing key index before and after revocation", () => {
    const key = "swy_" + Buffer.alloc(32, 42).toString("base64url");
    const stored = "e601e489d077763da7202388f50a2c14f57716ecfdc31e546c4910d71ea32c6a";
    run(
      "INSERT INTO agent_keys (id, name, kind, hash, hint, access, projects, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      "old", "Existing client", "other", stored, key.slice(-4), "look", '["p1"]', 1,
    );
    expect(agentWithKey(key)).toMatchObject({ id: "old", access: "look", projects: ["p1"] });
    expect(wasTakenBack(key)).toBe(false);
    expect(revokeAgentKey("old")).toBe(true);
    expect(agentWithKey(key)).toBeNull();
    expect(wasTakenBack(key)).toBe(true);
  });

  it("is told to every open page at once, and later not for every single request", async () => {
    vi.useFakeTimers();
    const { key } = await letIn();
    const before = news();
    expect(agentWithKey(key)).not.toBeNull();
    expect(news()).toBe(before + 1);
    expect(listAgentKeys()[0].lastUsedAt).toBe(Date.now());
    agentWithKey(key);
    expect(news()).toBe(before + 1);
    vi.advanceTimersByTime(31_000);
    agentWithKey(key);
    expect(news()).toBe(before + 2);
    agentWithKey(`${key.slice(0, -1)}!`);
    expect(news()).toBe(before + 2);
  });
});

describe("what the page needs to help", () => {
  const seen = async () => await (await GET(request())).json() as Agents;
  const knock = (authorization?: string) => KNOCK(new Request("http://localhost:3001/api/agent/mcp", { method: "POST", headers: authorization ? { authorization } : {}, body: "{}" }));

  // Codex and Gemini CLI don't tell their owner what is wrong.
  it("tells a page that waits when somebody came with a key that doesn't work", async () => {
    vi.useFakeTimers();
    const { agent, key } = await letIn();
    expect((await seen()).wrongKeyAt).toBeNull();
    const before = news();
    await knock();
    expect((await seen()).wrongKeyAt).toBeNull();
    for (const wrong of [`Bearer ${newKey()}`, "Bearer swy_cut-off"]) {
      vi.advanceTimersByTime(60_000);
      expect((await knock(wrong)).status).toBe(401);
      expect((await seen()).wrongKeyAt).toBe(Date.now());
    }
    expect(news()).toBe(before + 2);
    for (let i = 0; i < 50; i++) await knock("Bearer swy_cut-off");
    expect(news()).toBe(before + 2);
    revokeAgentKey(agent.id);
    vi.advanceTimersByTime(60_000);
    expect((await (await knock(`Bearer ${key}`)).json()).error).toContain("The owner took this key back");
    expect((await seen()).wrongKeyAt).toBe(Date.now());
  });

  it.each([
    [[{ HostIp: "127.0.0.1", HostPort: "3005" }], { port: 3005, onlyHere: true }],
    [[{ HostIp: "0.0.0.0", HostPort: "3001" }], { port: 3001, onlyHere: false }],
    [[{ HostIp: "", HostPort: "3001" }], { port: 3001, onlyHere: false }],
    // Without a container nobody can say.
    [null, null],
  ])("knows where Switchyard listens: %j", async (ports, listens) => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "192.0.2.10");
    delete (globalThis as { __switchyardSelf?: unknown }).__switchyardSelf;
    docker.ports = ports;
    expect(await seen()).toMatchObject({ agents: [], listens, host: "192.0.2.10" });
  });
});

describe("changing one that is in", () => {
  const change = async (id: string, body: object) => {
    const response = await PATCH(request(body), at(id));
    return { status: response.status, ...await response.json() as { agents: AgentKey[]; error?: string } };
  };

  it("renames it and changes its rights, and says so", async () => {
    const { agent } = await letIn();
    const { agents } = await change(agent.id, { name: "Claude Code on the laptop", access: "look", projects: ["p1"] });
    expect(agents).toMatchObject([{ id: agent.id, name: "Claude Code on the laptop", access: "look", projects: ["p1"] }]);
    expect(listActivity().slice(0, 2)).toMatchObject([
      { title: "Changed what Claude Code on the laptop may do", detail: "It may look at one project, but change nothing" }, { title: "Renamed Claude Code to Claude Code on the laptop" },
    ]);
    const entries = listActivity().length;
    await change(agent.id, { name: "Claude Code on the laptop", access: "look", projects: ["p1"] });
    expect(listActivity()).toHaveLength(entries);
  });

  it("refuses half a change as a whole", async () => {
    const { agent } = await letIn();
    await letIn({ name: "Codex" });
    for (const wrong of [{ access: "look", projects: [] }, { access: "look", name: "codex" }, { access: "look", name: "" }, { access: "all" }, { access: "look", projects: null }]) {
      expect((await change(agent.id, wrong)).status, JSON.stringify(wrong)).toBe(400);
    }
    expect(listAgentKeys().find(({ id }) => id === agent.id)).toMatchObject({ name: "Claude Code", access: "work", projects: "all" });
  });

  it("makes a new key when the old one was lost. The old one stops working", async () => {
    const { agent, key } = await letIn({ access: "look", projects: ["p1"] });
    const response = await RENEW(request({}), at(agent.id));
    const next = await response.json() as { agent: AgentKey; key: string };
    expect(response.status).toBe(201);
    expect(next.agent).toMatchObject({ name: "Claude Code", kind: "claude-code", access: "look", projects: ["p1"], lastUsedAt: null });
    expect(agentWithKey(key)).toBeNull();
    expect(agentWithKey(next.key)?.id).toBe(next.agent.id);
    expect(listAgentKeys()).toHaveLength(1);
    expect(listActivity()[0].title).toBe("Made a new key for Claude Code");
  });

  it("leaves the old key alone when no new one can be made", async () => {
    const { agent, key } = await letIn();
    changeSettings("assistant", { name: "Claude Code" });
    const response = await RENEW(request({}), at(agent.id));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("already lives here");
    expect(agentWithKey(key)?.id).toBe(agent.id);
  });

  it("takes the key back once", async () => {
    const { agent, key } = await letIn();
    const before = news();
    expect((await DELETE(request(), at(agent.id))).status).toBe(200);
    expect(news()).toBe(before + 1);
    expect(agentWithKey(key)).toBeNull();
    expect(listActivity()[0].title).toBe("Took the key of Claude Code back");
    const again = await DELETE(request(), at(agent.id));
    expect(again.status).toBe(404);
    expect((await again.json()).error).toBe("This assistant isn't connected anymore.");
    expect((await change(agent.id, { access: "look" })).status).toBe(404);
    expect((await RENEW(request({}), at(agent.id))).status).toBe(404);
  });
});
