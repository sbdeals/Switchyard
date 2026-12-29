import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), cookies: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("./builder-selection-store", () => ({ readBuilderSelection: async () => undefined }));
vi.mock("./docker", () => ({ listRuntimeStates: vi.fn() }));

let stored: string | null;
let passwordWorks: boolean;
let keyWorks: boolean;
/** Dokploy's own database. Without it Dokploy refuses good keys, too. */
let databaseThere: boolean;
let role: string;
/** One that somebody removed. */
let refused: string;
const calls: { path: string; cookie: string | null; key: string | null; body: string }[] = [];

beforeEach(() => {
  vi.resetModules();
  delete (globalThis as { __switchyardSystem?: unknown }).__switchyardSystem;
  stored = null; passwordWorks = true; keyWorks = true; databaseThere = true; role = "owner"; refused = ""; calls.length = 0;
  vi.stubEnv("DOKPLOY_EMAIL", "installer@example.test");
  vi.stubEnv("DOKPLOY_PASSWORD", "installer-password");
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.cookies.mockRejectedValue(new Error("No request context"));
  mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    calls.push({ path: new URL(url).pathname, cookie: headers.get("cookie"), key: headers.get("x-api-key"), body: String(init.body ?? "") });
    if (!databaseThere) return headers.get("x-api-key") ? new Response("Unauthorized", { status: 401 }) : new Response("Internal Server Error", { status: 500 });
    if (url.endsWith("/sign-in/email")) {
      return passwordWorks ? new Response("{}", { headers: { "set-cookie": "dokploy=session; Path=/" } })
        : new Response("{}", { headers: { "set-cookie": "better-auth.two_factor=x; Path=/" } });
    }
    if (headers.get("x-api-key") && (!keyWorks || headers.get("x-api-key") === refused)) return new Response("Unauthorized", { status: 401 });
    if (url.endsWith("/user.get")) return Response.json({ organizationId: "org", role, user: { email: "installer@example.test" } });
    if (url.endsWith("/user.createApiKey")) { keyWorks = true; return Response.json({ key: "the-new-key" }); }
    return Response.json([]);
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function load() {
  const dokploy = await import("./dokploy");
  dokploy.setSystemKeyStore({ read: () => stored, write: (key) => { stored = key; }, clear: () => { stored = null; } });
  return dokploy;
}

describe("Switchyard's own key", () => {
  it("is made once with the installer's password and used from then on", async () => {
    const { ensureSystemKey, listProjects, withSystemSession } = await load();
    await withSystemSession(ensureSystemKey);
    expect(stored).toBe("the-new-key");
    expect(JSON.parse(calls.find(({ path }) => path.endsWith("createApiKey"))!.body))
      .toMatchObject({ metadata: { organizationId: "org" }, rateLimitEnabled: false });
    calls.length = 0;
    await withSystemSession(ensureSystemKey);
    await withSystemSession(listProjects);
    expect(calls).toEqual([{ path: "/api/project.all", cookie: null, key: "the-new-key", body: "" }]);
  });

  it("keeps working after two-step sign-in is switched on for that account", async () => {
    const { listProjects, ping, withSystemSession } = await load();
    stored = "the-key";
    passwordWorks = false;
    await expect(withSystemSession(listProjects)).resolves.toEqual([]);
    await expect(ping()).resolves.toBeUndefined();
  });

  it("falls back to the password when somebody removed the key", async () => {
    const { listProjects, ping, withSystemSession } = await load();
    stored = "a-removed-key";
    keyWorks = false;
    await expect(withSystemSession(listProjects)).rejects.toThrow();
    expect(stored).toBeNull();
    await expect(withSystemSession(listProjects)).resolves.toEqual([]);
    stored = "a-removed-key";
    await expect(ping()).resolves.toBeUndefined();
  });

  it("is kept while Dokploy's own database is away, as after a restart of the computer", async () => {
    const { listProjects, ping, withSystemSession } = await load();
    stored = "the-key";
    databaseThere = false;
    await expect(withSystemSession(listProjects)).rejects.toThrow();
    await expect(ping()).rejects.toThrow();
    expect(stored).toBe("the-key");
    databaseThere = true;
    calls.length = 0;
    await expect(withSystemSession(listProjects)).resolves.toEqual([]);
    expect(calls).toEqual([{ path: "/api/project.all", cookie: null, key: "the-key", body: "" }]);
  });

  it("is kept when the password alone doesn't open the door any more, and that isn't tried again and again", async () => {
    const { listProjects, withSystemSession } = await load();
    stored = "the-key";
    keyWorks = false; passwordWorks = false;
    for (let i = 0; i < 5; i++) await expect(withSystemSession(listProjects)).rejects.toThrow();
    expect(stored).toBe("the-key");
    expect(calls.filter(({ path }) => path.endsWith("/sign-in/email"))).toHaveLength(1);
  });

  it("is made again with the session of an owner who signs in", async () => {
    const { listProjects, renewSystemKey, systemKeyWorks, withSystemSession } = await load();
    stored = "a-removed-key";
    keyWorks = false; passwordWorks = false;
    expect(await systemKeyWorks()).toBe(false);
    await renewSystemKey("dokploy=owner");
    expect(stored).toBe("the-new-key");
    expect(calls.find(({ path }) => path.endsWith("createApiKey"))!.cookie).toBe("dokploy=owner");
    await expect(withSystemSession(listProjects)).resolves.toEqual([]);
    calls.length = 0;
    await renewSystemKey("dokploy=owner");
    expect(calls.map(({ path }) => path)).toEqual(["/api/user.get"]);
  });

  it("isn't made with the session of somebody who may see less", async () => {
    const { renewSystemKey } = await load();
    role = "member";
    await expect(renewSystemKey("dokploy=member")).rejects.toThrow();
    expect(stored).toBeNull();
  });

  it("says what to do when there is none and the password isn't enough", async () => {
    const { listProjects, withSystemSession } = await load();
    passwordWorks = false;
    await expect(withSystemSession(listProjects)).rejects.toThrow(/Two-step sign-in is on.*Sign in to Switchyard once/);
  });

  it("isn't needed for the first step in: the installer's key opens Dokploy without a password, also with two-step sign-in", async () => {
    vi.stubEnv("DOKPLOY_KEY", "installer-key");
    passwordWorks = false;
    const { ensureSystemKey, listProjects, ping, withSystemSession } = await load();
    await Promise.all([withSystemSession(listProjects), ping(), withSystemSession(ensureSystemKey)]);
    expect(stored).toBe("the-new-key");
    expect(calls.find(({ path }) => path.endsWith("createApiKey"))!.key).toBe("installer-key");
    expect(calls.some(({ path }) => path.endsWith("/sign-in/email"))).toBe(false);
  });

  it("is replaced through the installer's key when somebody removed it", async () => {
    vi.stubEnv("DOKPLOY_KEY", "installer-key");
    const { ensureSystemKey, listProjects, withSystemSession } = await load();
    passwordWorks = false;
    refused = "a-removed-key";
    stored = "a-removed-key";
    await expect(withSystemSession(listProjects)).rejects.toThrow();
    expect(stored).toBeNull();
    await withSystemSession(ensureSystemKey);
    expect(stored).toBe("the-new-key");
  });

  it("falls back to the password when somebody removed the installer's key", async () => {
    vi.stubEnv("DOKPLOY_KEY", "installer-key");
    refused = "installer-key";
    const { listProjects, ping, withSystemSession } = await load();
    await expect(ping()).resolves.toBeUndefined();
    await expect(withSystemSession(listProjects)).resolves.toEqual([]);
    expect(calls.filter(({ path }) => path.endsWith("/sign-in/email"))).toHaveLength(1);
  });

  it.each(["member", "another account"])("keeps a configured key for %s out of both background sessions", async (kind) => {
    vi.stubEnv("DOKPLOY_KEY", "installer-key");
    if (kind === "member") role = "member";
    else vi.stubEnv("DOKPLOY_EMAIL", "different@example.test");
    const agent = await load();
    const dashboard = await import("@/lib/dokploy");
    for (const client of [agent, dashboard]) {
      await client.withSystemSession(() => client.request("project.all"));
    }
    const attempts = calls.filter(({ path }) => path.endsWith("/project.all"));
    expect(attempts).toHaveLength(2);
    for (const attempt of attempts) expect(attempt).toMatchObject({ cookie: "dokploy=session", key: null });
  });

  it("isn't there yet at the first start: everything that starts then shares one sign-in", async () => {
    const { listProjects, withSystemSession } = await load();
    await Promise.all(Array.from({ length: 9 }, () => withSystemSession(listProjects)));
    expect(calls.filter(({ path }) => path.endsWith("/sign-in/email"))).toHaveLength(1);
  });

  it("is never used for a request of a person", async () => {
    const { listProjects } = await load();
    stored = "the-key";
    await expect(listProjects()).rejects.toThrow("No request context");
    expect(calls).toEqual([]);
  });

  it("reports each change once, with who and how long, and survives a full disk", async () => {
    const { onDokployChange, quietly, request, withSystemSession } = await load();
    stored = "the-key";
    const heard: string[] = [];
    onDokployChange((change) => { heard.push(`${change.path}${change.quiet ? ", on the side" : ""}`); throw new Error("disk full"); });
    await withSystemSession(async () => {
      await request("project.all");
      await request("project.create", { method: "POST", body: { name: "Home" } });
      await quietly("network.create", { method: "POST", body: { name: "wall" } });
    });
    expect(heard).toEqual(["project.create", "network.create, on the side"]);
  });

  it("is one sign-in for every copy that Next makes of this file", async () => {
    const one = await load();
    stored = "the-key";
    vi.resetModules();
    const other = await load();
    expect(other).not.toBe(one);
    // A tool that came from one copy is called by the other.
    await expect(one.withSystemSession(() => other.listProjects())).resolves.toEqual([]);
    expect(calls).toEqual([{ path: "/api/project.all", cookie: null, key: "the-key", body: "" }]);
  });

  it("asks for the password once, however many copies want to start at the same moment", async () => {
    const one = await load();
    vi.resetModules();
    const other = await load();
    await Promise.all([one, other, one, other].map((copy) => copy.withSystemSession(copy.listProjects)));
    expect(calls.filter(({ path }) => path.endsWith("/sign-in/email"))).toHaveLength(1);
  });
});
