import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/agent-settings/route";
import { sealSession } from "../session";
import { readAgentSettings, withAgentSettings, writeAgentSettings } from "./preferences";
import { normalizeAgentName, type AgentSettings } from "./preferences-types";
import { AgentSessionStore } from "./store";

vi.mock("server-only", () => ({}));
vi.mock("../docker", () => ({}));

const origin = "http://dashboard.test";
const url = origin + "/api/agent-settings";
const fetchMock = vi.fn<typeof fetch>();
let root: string;
let token: string;
let account: { userId?: string; organizationId: string; role?: string };
let organizationId: string;
const store = () => new AgentSessionStore(JSON.stringify(["alpha", "user:member"]));
const session = (id: string) => sealSession({ email: "same@example.test", dokployCookie: "dokploy=" + id });

function get(query = "?projectId=first") {
  return GET(new Request(url + query, { headers: { cookie: "switchyard_session=" + token } }));
}

function post(input: unknown, headers: Record<string, string> = { origin }) {
  return POST(new Request(url, {
    method: "POST",
    headers: { cookie: "switchyard_session=" + token, "content-type": "application/json", ...headers },
    body: JSON.stringify(input),
  }));
}

async function settings(response: Response): Promise<AgentSettings> {
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.status).toBe(200);
  return response.json();
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-preferences-"));
  vi.stubEnv("SWITCHYARD_AGENT_SESSIONS_DIR", join(root, "journal"));
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "preferences-test-secret");
  token = session("one");
  organizationId = "alpha";
  account = { userId: "member", role: "editor", organizationId };
  vi.stubGlobal("fetch", fetchMock.mockReset().mockImplementation(async (url, init) => {
    if (init?.method === "POST") throw new Error("Unexpected workspace write");
    const path = String(url).split("/api/")[1];
    if (path === "project.all") return Response.json(["first", "second"].map(projectId =>
      ({ projectId, organizationId, environments: [] })));
    if (path === "user.get") return Response.json(account);
    throw new Error("Unexpected provider or workspace call");
  }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("agent preferences", () => {
  it("trims Unicode labels, counts code points and rejects invisible or multiline labels", () => {
    expect(normalizeAgentName("  星 A\u0301  ")).toBe("星 Á");
    expect(normalizeAgentName("🤖".repeat(24))).toBe("🤖".repeat(24));
    for (const invalid of [null, {}, false, "", "  ", "🤖".repeat(25), "\u0301", "\u2800", "\u3164",
      "a\t", "\nname", "a\u0000b", "a\u2028b", "\ufeffA", "a\u200bb", "\u202Eabc", "\u2066b", "\ud800"]) {
      expect(normalizeAgentName(invalid)).toBeUndefined();
    }
  });

  it("returns stable defaults without writing a file and persists only encrypted personal settings", async () => {
    const defaults = await settings(await get());
    expect(defaults).toEqual({ name: "Agent", access: "ask", canEdit: true, revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await settings(await get())).toEqual(defaults);
    expect(await readdir(root)).toEqual([]);
    const second = await settings(await get("?projectId=second"));
    expect(second.revision).not.toBe(defaults.revision);
    const saved = await settings(await post({ projectId: "first", name: "  星 Nova ", access: "full", revision: defaults.revision }));
    expect(saved).toMatchObject({ name: "星 Nova", access: "full", canEdit: true });
    expect(saved.revision).not.toBe(defaults.revision);
    expect(await readAgentSettings(store(), "first", true)).toEqual(saved);
    expect(await store().list({ projectId: "first" })).toEqual([]);
    await expect(store().get("settings")).rejects.toMatchObject({ status: 400 });
    const journal = join(root, "journal");
    const directory = join(journal, (await readdir(journal))[0]);
    expect(await readdir(directory)).toEqual(["settings.json"]);
    const raw = await readFile(join(directory, "settings.json"), "utf8");
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(["data", "id", "iv", "tag", "version"]);
    expect(raw).not.toMatch(/星 Nova|"first"|"full"|test-secret|"member"|"alpha"/);
    expect(await settings(await get("?projectId=second"))).toMatchObject({ name: saved.name, access: "ask" });
    expect((await post({ projectId: "second", name: "Agent", access: "read", revision: second.revision })).status).toBe(409);
    expect((await post({ projectId: "second", name: "Agent", access: "read", revision: saved.revision })).status).toBe(409);
    expect(await settings(await get())).toEqual(saved);
  });

  it("separates users, active organizations and legacy sessions, even with the same email", async () => {
    const { revision } = await settings(await get());
    const change = { projectId: "first", name: "My Agent", access: "full", revision };
    const saved = await settings(await post(change));
    token = session("two");
    expect(await settings(await get())).toEqual(saved);
    account.userId = "another";
    expect(await settings(await get())).toMatchObject({ name: "Agent", access: "ask" });
    expect((await post(change)).status).toBe(409);
    account.userId = "member";
    account.organizationId = organizationId = "beta";
    expect(await settings(await get())).toMatchObject({ name: "Agent", access: "ask" });
    account.organizationId = organizationId = "alpha";
    account.userId = undefined;
    const legacy = await settings(await get());
    expect(legacy).toMatchObject({ name: "Agent", access: "ask" });
    await settings(await post({ ...change, revision: legacy.revision }));
    token = session("three");
    expect(await settings(await get())).toMatchObject({ name: "Agent", access: "ask" });
  });

  it("rechecks permissions on each request and lets a viewer rename without granting access", async () => {
    const { revision } = await settings(await get());
    const full = await settings(await post({ projectId: "first", name: "Nova", access: "full", revision }));
    account.role = "viewer";
    const viewer = await settings(await get());
    expect(viewer).toMatchObject({ name: "Nova", canEdit: false, access: "read" });
    expect(viewer.revision).not.toBe(full.revision);
    const change = { projectId: "first", name: "云", access: "read", revision: viewer.revision };
    for (const access of ["ask", "full"]) expect((await post({ ...change, access })).status).toBe(403);
    expect((await post({ ...change, revision: full.revision })).status).toBe(409);
    expect(await settings(await post(change))).toMatchObject({ name: "云", access: "read", canEdit: false });
    account.role = undefined;
    expect(await settings(await get())).toMatchObject({ access: "read", canEdit: false });
  });

  it("requires a verified account, exact scope, same-origin JSON and only the allowed fields", async () => {
    const change = { projectId: "first", name: "Nova", access: "full", revision: "a".repeat(64) };
    const denied: Record<string, string>[] = [{}, { origin: "https://other.test" }, { origin, "sec-fetch-site": "cross-site" }];
    for (const headers of denied) {
      expect((await post(change, headers)).status).toBe(403);
    }
    token = "forged";
    expect((await get()).status).toBe(401);
    expect((await post(change)).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    token = session("one");
    for (const query of ["", "?projectId=first&projectId=second", "?projectId=first&driverId=builtin"]) {
      expect((await get(query)).status).toBe(400);
    }
    expect((await get("?projectId=missing")).status).toBe(403);
    expect((await post({ ...change, projectId: "missing" })).status).toBe(403);
    expect((await post(change, { origin, "content-type": "text/plain" })).status).toBe(400);
    for (const patch of [{ name: "a\u200Db" }, { name: undefined }, { revision: undefined }, { access: "owner" },
      { driverId: "builtin" }, { canEdit: true }, { userId: "member" }, { name: "x".repeat(26000) }]) {
      expect((await post({ ...change, ...patch })).status).toBe(400);
    }
    account.organizationId = "other";
    expect((await get()).status).toBe(403);
    expect((await post(change)).status).toBe(403);
    expect(await readdir(root)).toEqual([]);
  });

  it("serializes competing edits, prevents stale overwrites and leaves other project revisions current", async () => {
    const first = await readAgentSettings(store(), "first", true);
    const second = await readAgentSettings(store(), "second", true);
    const outcomes = await Promise.all(["read", "full"].map(access =>
      post({ projectId: "first", name: first.name, access, revision: first.revision })));
    expect(outcomes.map(o => o.status).sort()).toEqual([200, 409]);
    const winner = await settings(outcomes.find(o => o.ok)!);
    expect(await settings(await get())).toEqual(winner);
    expect(await readAgentSettings(store(), "second", true)).toEqual(second);
    await writeAgentSettings(store(), "second", true, { ...second, access: "read" });
    expect(await settings(await get())).toEqual(winner);
    const restored = await writeAgentSettings(store(), "first", true, { ...winner, access: "ask" });
    expect(restored.revision).not.toBe(first.revision);
    await expect(writeAgentSettings(store(), "first", true, first)).rejects.toMatchObject({ status: 409 });
  });

  it("locks during a guarded operation, preserves another writer's lock and refuses a damaged file", async () => {
    const initial = await settings(await get());
    const saved = await writeAgentSettings(store(), "first", true, { ...initial, access: "read" });
    const journal = join(root, "journal");
    const file = join(journal, (await readdir(journal))[0], "settings.json");
    await withAgentSettings(store(), "first", true, async current => {
      expect(current).toEqual(saved);
      expect(await readFile(file + ".lock", "utf8")).toBe("");
    });
    const change = { projectId: "first", name: saved.name, access: "full", revision: saved.revision };
    await writeFile(file + ".lock", "busy", { flag: "wx" });
    expect((await post(change)).status).toBe(409);
    expect(await readFile(file + ".lock", "utf8")).toBe("busy");
    await rm(file + ".lock");
    await writeFile(file, "{bad-canary");
    for (const response of [await get(), await post(change)]) {
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("canary");
    }
    expect(await readFile(file, "utf8")).toBe("{bad-canary");
  });
});
