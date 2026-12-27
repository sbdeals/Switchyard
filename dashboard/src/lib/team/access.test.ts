import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxy } from "@/proxy";
import { sealSession } from "../session";
import { manageTeam, reconcileTeamProjects, restoreTeamProject, retireTeamProject, withCurrentOperator, withTeamAccess } from "./access";

vi.mock("server-only", () => ({}));
vi.mock("../docker", () => ({}));
let dir: string, cookie: string;
let account = { role: "admin", userId: "admin", organizationId: "one" };
const origin = "https://example.test";
const invite = { action: "invite", name: "Builder", projectId: "project", role: "viewer", ttlHours: 1 };
function admin(body?: object, headers?: Record<string, string>) {
  return manageTeam(new Request(origin + "/api/team", {
    method: body ? "POST" : "GET", body: body && JSON.stringify(body),
    headers: { cookie, origin, "content-type": "application/json", ...headers },
  }));
}
function api(token: string, write = false) {
  return new NextRequest(origin + "/api/devices", {
    method: write ? "POST" : "GET", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "team-"));
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "team-test");
  vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", join(dir, "key"));
  cookie = "switchyard_session=" + sealSession({ email: "owner@example.test", dokployCookie: "lab=test" });
  account = { role: "admin", userId: "admin", organizationId: "one" };
  vi.stubGlobal("fetch", async (url: string) => url.endsWith("project.all") ?
    Response.json([{ projectId: "project", organizationId: account.organizationId, environments: [] }]) : Response.json(account));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe("project invitations", () => {
  it("requires an authenticated admin, matching origin and a visible project", async () => {
    expect((await admin(invite, { origin: "https://evil.invalid" })).status).toBe(403);
    expect((await admin(invite, { cookie: "" })).status).toBe(401);
    expect((await admin({ ...invite, projectId: "elsewhere" })).status).toBe(403);
    for (const extra of [{ role: "owner" }, { ttlHours: 721 }, { name: "bad\nvalue" }, { all: true }]) {
      expect((await admin({ ...invite, ...extra })).status).toBe(400);
    }
    account.role = "editor";
    expect((await admin(invite)).status).toBe(403);
  });
  it("keeps identities separate, logs the human decision and revokes immediately", async () => {
    const { id, token, expiresAt } = await (await admin(invite)).json();
    expect(token).toMatch(/^sy_team_[\w-]{43}$/);
    expect(proxy(api(token)).headers.get("x-middleware-next")).toBe("1");
    const use = vi.fn(async () => Response.json({ ok: true }));
    expect((await withTeamAccess(api(token, true), use, { action: "run" })).status).toBe(403);
    expect((await withTeamAccess(api(token), use)).status).toBe(200);
    const snapshot = await (await admin()).json();
    expect(snapshot.members[0]).toMatchObject({ id, expiresAt });
    expect(use).toHaveBeenCalledExactlyOnceWith({ actor: "team:" + id, organizationId: "one", projectId: "project", role: "viewer", expiresAt: snapshot.members[0].expiresAt });
    expect(JSON.stringify(snapshot)).not.toContain(token);
    expect(snapshot.members[0]).not.toHaveProperty("digest");
    expect(snapshot.audit.map((row: { action: string }) => row.action)).toEqual(["allowed list", "refused write", "invited viewer"]);
    account.organizationId = "two";
    expect(await (await admin()).json()).toEqual({ audit: [], members: [] });
    expect((await admin({ action: "revoke", id })).status).toBe(403);
    account.organizationId = "one";
    expect((await admin({ action: "revoke", id })).status).toBe(200);
    expect((await withTeamAccess(api(token), use)).status).toBe(403);
    const file = join(dir, "team", (await readdir(join(dir, "team")))[0]);
    expect(await readFile(file, "utf8")).not.toMatch(/sy_team_|Builder/);
  });
  it("revokes an operator on deletion and on a later complete admin inventory", async () => {
    const issue = async () => (await (await admin({ ...invite, role: "operator" })).json()).token;
    const first = await issue();
    const operation = await retireTeamProject("one", "project");
    const use = vi.fn(async () => Response.json({ ok: true }));
    expect((await withTeamAccess(api(first, true), use, { action: "run" })).status).toBe(403);
    expect((await admin(invite)).status).toBe(403);
    await expect(retireTeamProject("one", "project")).rejects.toThrow();
    await expect(restoreTeamProject("one", "project", crypto.randomUUID())).rejects.toThrow();
    expect((await admin(invite)).status).toBe(403);
    await restoreTeamProject("one", "project", operation);
    const second = await issue();
    expect(typeof second).toBe("string");
    vi.stubGlobal("fetch", async (url: string) => Response.json(url.endsWith("project.all") ? [] : account));
    expect((await admin()).status).toBe(200);
    expect((await withTeamAccess(api(second, true), use, { action: "run" })).status).toBe(403);
    expect(use).not.toHaveBeenCalled();
  });
  it("requires explicit offline recovery of the matching operation before reauthorizing a survivor", async () => {
    const { token } = await (await admin(invite)).json();
    const operation = await retireTeamProject("one", "project");
    const lock = join(dir, "team", "retire-" + operation + ".lock");
    await writeFile(lock + ".recover", "wrong");
    expect((await admin(invite)).status).toBe(403);
    await rename(lock, lock + ".recover");
    expect((await admin(invite)).status).toBe(200);
    expect((await withTeamAccess(api(token), vi.fn())).status).toBe(403);
    await expect(restoreTeamProject("one", "project", operation)).rejects.toThrow();
  });
  it("refuses delayed inventory and expires a detached snapshot without losing membership", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { token } = await (await admin({ ...invite, ttlHours: 48 })).json();
    const use = vi.fn(async () => Response.json({ ok: true }));
    await expect(reconcileTeamProjects("one", [], Date.now() - 10)).rejects.toThrow();
    expect((await withTeamAccess(api(token), use)).status).toBe(200);
    vi.setSystemTime(Date.now() + 86_400_000);
    expect((await withTeamAccess(api(token), use)).status).toBe(403);
    expect((await admin()).status).toBe(200);
    expect((await withTeamAccess(api(token), use)).status).toBe(200);
  });
  it("revokes a grant even when the device ledger is locked", async () => {
    const { token } = await (await admin(invite)).json();
    const { members } = await (await admin()).json();
    const devices = join(dir, "devices");
    const file = (await readdir(devices)).find(f => f.endsWith(".json"));
    expect(file).toBeTruthy();
    await writeFile(join(devices, file + ".lock"), "");
    expect((await admin({ action: "revoke", id: members[0].id })).status).toBe(200);
    expect((await withTeamAccess(api(token), vi.fn())).status).toBe(403);
  });
  it("rejects remote HTTP before creating storage or returning a grant", async () => {
    const response = await manageTeam(new Request("http://dashboard.test/api/team", {
      method: "POST", headers: { origin: "http://dashboard.test", cookie, "content-type": "application/json" },
      body: JSON.stringify(invite),
    }));
    expect(response.status).toBe(403);
    expect(await readdir(dir)).toEqual([]);
  });
  it.each(["team", "pair", "device", "mcp"])("rejects a %s credential in an invite label", async family => {
    const name = "Builder sy_" + family + "_" + "a_-b".repeat(8);
    expect((await admin({ ...invite, name })).status).toBe(400);
  });
  it("even operators cannot administer, use a dashboard cookie or outlive expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { token, expiresAt } = await (await admin({ ...invite, role: "operator" })).json();
    const use = vi.fn(async () => Response.json({ ok: true }));
    const mixed = api(token);
    mixed.headers.set("cookie", cookie);
    expect((await withTeamAccess(mixed, use)).status).toBe(403);
    expect((await withTeamAccess(api(token, true), use, { action: "approve" })).status).toBe(403);
    expect((await withTeamAccess(api(token, true), use, { action: "run" })).status).toBe(200);
    vi.setSystemTime(expiresAt);
    expect((await withTeamAccess(api(token), use)).status).toBe(403);
    expect(use).toHaveBeenCalledOnce();
  });
  it("rechecks the exact operator at pickup and rejects a grant revoked after admission", async () => {
    const { token } = await (await admin({ ...invite, role: "operator" })).json();
    const response = await withTeamAccess(api(token, true), async grant => Response.json(grant), { action: "request" });
    const scope = await response.json();
    const check = async (authorized: boolean) => authorized;
    expect(await withCurrentOperator(scope, async authorized => {
      const files = await readdir(join(dir, "team"));
      expect(files.some(file => file.endsWith(".json.lock"))).toBe(true);
      return authorized;
    })).toBe(true);
    for (const change of [{ organizationId: "two" }, { projectId: "other" }, { actor: "admin:admin" },
      { expiresAt: scope.expiresAt + 1 }]) {
      expect(await withCurrentOperator({ ...scope, ...change }, check)).toBe(false);
    }
    const viewer = await (await admin(invite)).json();
    const read = await withTeamAccess(api(viewer.token), async grant => Response.json(grant));
    expect(await withCurrentOperator(await read.json(), check)).toBe(false);
    await expect(withCurrentOperator(scope, async () => { throw new Error("Lost lease"); })).rejects.toThrow("Lost lease");
    expect((await admin({ action: "revoke", id: scope.actor.slice("team:".length) })).status).toBe(200);
    expect(await withCurrentOperator(scope, check)).toBe(false);
  });
  it("rejects pickup if the inventory lapses or a temporary operator expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { token, expiresAt } = await (await admin({ ...invite, role: "operator", ttlHours: 48 })).json();
    const response = await withTeamAccess(api(token, true), async grant => Response.json(grant), { action: "request" });
    const scope = await response.json();
    const check = () => withCurrentOperator(scope, async authorized => authorized);
    vi.setSystemTime(expiresAt - 1);
    expect(await check()).toBe(false);
    expect((await admin()).status).toBe(200);
    expect(await check()).toBe(true);
    vi.setSystemTime(expiresAt);
    expect(await check()).toBe(false);
  });
  it.each(["move", "request", "resume"])("audits %s and only admits an operator", async action => {
    const viewer = await (await admin(invite)).json();
    const operator = await (await admin({ ...invite, role: "operator" })).json();
    const use = vi.fn(async () => Response.json({ ok: true }));
    expect((await withTeamAccess(api(viewer.token, true), use, { action })).status).toBe(403);
    expect((await withTeamAccess(api(operator.token, true), use, { action })).status).toBe(200);
    expect(use).toHaveBeenCalledOnce();
    const { audit } = await (await admin()).json();
    expect(audit.slice(0, 3).map((entry: { action: string }) => entry.action))
      .toEqual(["allowed " + action, "requested " + action, "refused write"]);
  });
});
