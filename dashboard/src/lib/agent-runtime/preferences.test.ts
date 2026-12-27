import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/agent-settings/route";
import { sealSession } from "../session";
import { readAgentSettings, withAgentSettings, writeAgentSettings } from "./preferences";
import { AGENT_ACCESS, legacyToolName, normalizeAgentName, toolPermission, type AgentSettings } from "./preferences-types";
import { AgentSessionStore } from "./store";
import { toolCatalog } from "./tools/catalog";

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
  it("evaluates the entire tool catalog under each preset, including shell and explicit exceptions", () => {
    expect(toolCatalog).toHaveLength(57);
    for (const { name, risk } of toolCatalog) {
      const editor = { canEdit: true };
      expect(toolPermission({ ...editor, access: "full" }, name)).toBe("allow");
      expect(toolPermission({ ...editor, access: "read" }, name)).toBe(risk === "look" ? "allow" : "deny");
      expect(toolPermission({ ...editor, access: "ask" }, name)).toBe(risk === "look" ? "allow" : "ask");
      for (const access of AGENT_ACCESS) {
        for (const rule of ["allow", "ask", "deny"] as const) {
          const toolRules = { [name]: rule };
          expect(toolPermission({ access, canEdit: true, toolRules }, name)).toBe(rule);
          expect(toolPermission({ access, canEdit: false, toolRules }, name)).toBe(risk === "look" ? "allow" : "deny");
        }
      }
    }
    expect(toolPermission({ access: "ask", canEdit: true }, "run_in_app")).toBe("ask");
    expect(toolPermission({ access: "full", canEdit: true }, "unknown_tool" as never)).toBe("deny");
    const invalid = { access: "full", canEdit: true, toolRules: { run_in_app: "always" } } as never;
    expect(toolPermission(invalid, "run_in_app")).toBe("deny");
    expect(legacyToolName("service.deploy")).toBe("deploy_again");
    expect(legacyToolName("service.restart")).toBe("app_power");
    expect(legacyToolName("env.update")).toBe("set_variables");
    expect(legacyToolName("blueprint.apply")).toBe("add_from_catalogue");
  });

  it("migrates old Full to Ask until an editor explicitly saves the expanded preset", async () => {
    const version = randomUUID();
    const old = {
      version: 1, name: "Nova", nameVersion: "",
      projects: [
        { projectId: "first", version, access: "full" },
        { projectId: "second", version: randomUUID(), access: "read" },
      ],
    };
    await store().withSettings((_, save) => save(old));
    const first = await settings(await get());
    expect(first).toMatchObject({ name: "Nova", access: "ask", reviewFullAccess: true, toolRules: {} });
    expect(toolPermission(first, "run_in_app")).toBe("ask");
    expect((await settings(await get("?projectId=second"))).access).toBe("read");
    expect(await store().readSettings()).toEqual(old);
    const previous = store().settingsRevision("first", true, "", version);
    const change = { projectId: "first", name: first.name, access: "full", revision: first.revision };
    expect(first.revision).not.toBe(previous);
    expect((await post({ ...change, revision: previous, toolRules: {} })).status).toBe(409);
    expect((await post(change)).status).toBe(409);
    expect((await post({ ...change, access: "ask" })).status).toBe(409);
    expect(await settings(await get())).toEqual(first);
    const saved = await settings(await post({ ...change, toolRules: {} }));
    expect(saved.reviewFullAccess).toBeUndefined();
    expect(toolPermission(saved, "run_in_app")).toBe("allow");
    expect(saved.revision).not.toBe(first.revision);
    expect(await store().readSettings()).toMatchObject({ version: 2 });
    expect(await settings(await get())).toEqual(saved);
    expect((await settings(await get("?projectId=second"))).access).toBe("read");
  });

  it("preserves an unreviewed migration when editing another project and accepts an explicit Ask choice", async () => {
    await store().withSettings((_, save) => save({
      version: 1, name: "Nova", nameVersion: "",
      projects: [{ projectId: "first", version: randomUUID(), access: "full" }],
    }));
    const first = await settings(await get());
    const second = await settings(await get("?projectId=second"));
    await writeAgentSettings(store(), "second", true, { ...second, toolRules: { list_apps: "deny" } });
    expect(await settings(await get())).toEqual(first);
    const reviewed = await settings(await post({
      projectId: "first", name: first.name, access: "ask", revision: first.revision, toolRules: {},
    }));
    expect(reviewed.reviewFullAccess).toBeUndefined();
    expect(reviewed.revision).not.toBe(first.revision);
    expect(toolPermission(reviewed, "run_in_app")).toBe("ask");
  });

  it("round-trips project exceptions atomically and detects only meaningful changes to the map", async () => {
    const first = await settings(await get());
    const second = await settings(await get("?projectId=second"));
    const base = { projectId: "first", name: first.name, access: first.access, revision: first.revision };
    const toolRules = { run_in_app: "allow", read_logs: "deny", list_apps: "ask" };
    const saved = await settings(await post({ ...base, toolRules }));
    expect(saved.revision).not.toBe(first.revision);
    expect(saved.toolRules).toEqual(toolRules);
    expect(await settings(await get())).toEqual(saved);
    expect(await settings(await get("?projectId=second"))).toEqual(second);
    expect((await post({ ...base, toolRules: {} })).status).toBe(409);
    const update = { ...base, revision: saved.revision };
    expect((await post(update)).status).toBe(409);
    const reordered = Object.fromEntries(Object.entries(toolRules).reverse());
    expect(await settings(await post({ ...update, toolRules: reordered }))).toEqual(saved);
    const cleared = await settings(await post({ ...update, toolRules: {} }));
    expect(cleared.revision).not.toBe(saved.revision);
    expect(cleared.toolRules).toEqual({});
    expect(toolPermission(cleared, "run_in_app")).toBe("ask");
  });

  it("accepts a rule for every tool in one settings request", async () => {
    const { name, revision } = await settings(await get());
    const rules = ["allow", "ask", "deny"];
    const toolRules = Object.fromEntries(toolCatalog.map(({ name }, index) => [name, rules[index % rules.length]]));
    const saved = await settings(await post({ projectId: "first", name, access: "full", toolRules, revision }));
    expect(saved.toolRules).toEqual(toolRules);
    const fresh = await settings(await get());
    for (const { name } of toolCatalog) expect(toolPermission(fresh, name)).toBe(toolRules[name]);
  });

  it("rejects invalid tools, rule values, prototype keys and client-supplied review metadata", async () => {
    const first = await settings(await get());
    const base = { projectId: "first", name: first.name, access: "ask", revision: first.revision };
    for (const toolRules of [null, false, [], "full", { run_in_app: true }, { run_in_app: "ALLOW" },
      { run_in_app: null }, { run_in_app: ["allow"] }, { shell: "allow" }, { constructor: "allow" },
      { run_in_app: "deny", unknown: "allow" }, { ["__proto__"]: "allow" }, { toString: "deny" }]) {
      expect((await post({ ...base, toolRules })).status).toBe(400);
    }
    expect((await post({ ...base, reviewFullAccess: true })).status).toBe(400);
    expect(await settings(await get())).toEqual(first);
    expect(await store().readSettings()).toBeUndefined();
  });

  it("fails closed on malformed encrypted project metadata", async () => {
    const project = { projectId: "first", version: randomUUID(), access: "full" };
    for (const extra of [{}, { toolRules: { run_in_app: "unknown" } }, { toolRules: { canary: "allow" } },
      { toolRules: {}, reviewFullAccess: true }, { toolRules: {}, driver: "local-ollama" }]) {
      await store().withSettings((_, save) => save({
        version: 2, name: "Nova", nameVersion: "", projects: [{ ...project, ...extra }],
      }));
      const response = await get();
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("canary");
    }
  });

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
    const saved = await settings(await post({
      projectId: "first", name: "  星 Nova ", access: "full", toolRules: {}, revision: defaults.revision,
    }));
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
    const change = { projectId: "first", name: "My Agent", access: "full", toolRules: {}, revision };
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
    const full = await settings(await post({
      projectId: "first", name: "Nova", access: "full", toolRules: { run_in_app: "ask" }, revision,
    }));
    account.role = "viewer";
    const viewer = await settings(await get());
    expect(viewer).toMatchObject({ name: "Nova", canEdit: false, access: "read" });
    expect(viewer.toolRules).toBeUndefined();
    expect(viewer.revision).not.toBe(full.revision);
    const change = { projectId: "first", name: "云", access: "read", revision: viewer.revision };
    for (const access of ["ask", "full"]) expect((await post({ ...change, access })).status).toBe(403);
    for (const rule of ["allow", "ask", "deny"]) {
      expect((await post({ ...change, toolRules: { run_in_app: rule } })).status).toBe(403);
    }
    expect((await post({ ...change, revision: full.revision })).status).toBe(409);
    expect(await settings(await post(change))).toMatchObject({ name: "云", access: "read", canEdit: false });
    account.role = undefined;
    expect(await settings(await get())).toMatchObject({ access: "read", canEdit: false });
    account.role = "editor";
    expect(await settings(await get())).toMatchObject({ name: "云", access: "full", toolRules: full.toolRules });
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
      post({ projectId: "first", name: first.name, access, toolRules: {}, revision: first.revision })));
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
