import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxy } from "@/proxy";
import { sealSession } from "../session";
import { manageTeam, withTeamAccess } from "./access";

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
    const { token } = await (await admin(invite)).json();
    expect(token).toMatch(/^sy_team_[\w-]{43}$/);
    expect(proxy(api(token)).headers.get("x-middleware-next")).toBe("1");
    const use = vi.fn(async () => Response.json({ ok: true }));
    expect((await withTeamAccess(api(token, true), use, { action: "run" })).status).toBe(403);
    expect((await withTeamAccess(api(token), use)).status).toBe(200);
    const snapshot = await (await admin()).json();
    const id = snapshot.members[0].id;
    expect(use).toHaveBeenCalledExactlyOnceWith({ actor: "team:" + id, organizationId: "one", projectId: "project", role: "viewer" });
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
});
