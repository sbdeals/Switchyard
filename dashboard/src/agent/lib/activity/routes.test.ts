import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getChoices } from "@/app/api/agent/activity/choices/route";
import { GET as getFeed } from "@/app/api/agent/activity/feed/route";
import { GET as getSites } from "@/app/api/agent/activity/sites/route";
import { recordActivity } from "../core/activity";
import { closeDb, run } from "../core/db";

vi.mock("server-only", () => ({}));
const dokploy = vi.hoisted(() => ({ accountForRequest: vi.fn(), currentAccount: vi.fn(), request: vi.fn(async () => []) }));
vi.mock("../dokploy", () => dokploy);

const call = async (route: (request: Request) => Promise<Response>, path: string) => {
  const response = await route(new Request(`http://localhost/api/agent/activity/${path}`));
  return { status: response.status, body: await response.json() };
};
const who = (role: string) => dokploy.accountForRequest.mockResolvedValue({ email: "sam@example.test", name: "Sam", role });

beforeEach(() => vi.stubEnv("SWITCHYARD_DB", ":memory:"));
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

describe("the activity page's data", () => {
  it("is for the owner only", async () => {
    recordActivity({ actor: { kind: "owner", name: "Sam" }, action: "x", title: "Something private", result: "done" });
    who("member");
    for (const [route, path] of [[getFeed, "feed"], [getChoices, "choices"], [getSites, "sites"]] as const) {
      const { status, body } = await call(route, path);
      expect(status).toBe(403);
      expect(JSON.stringify(body)).not.toContain("private");
    }
    dokploy.accountForRequest.mockRejectedValue(Object.assign(new Error("Dokploy session expired."), { status: 401 }));
    expect((await call(getFeed, "feed")).status).toBe(401);
  });

  it("takes the view from the address, and 'me' from who asks", async () => {
    who("owner");
    for (const [name, title] of [["sam@example.test", "mine"], ["Alex", "theirs"], ["Sam", "mine too"]]) {
      recordActivity({ actor: { kind: "owner", name }, action: "x", title, result: "done" });
    }
    const first = await call(getFeed, "feed?who=me&limit=1");
    expect(first).toMatchObject({ status: 200, body: { entries: [{ title: "mine too" }], older: true } });
    expect(await call(getFeed, `feed?who=me&before=${first.body.entries[0].id}`)).toMatchObject({ body: { entries: [{ title: "mine" }], older: false } });
  });

  it.each(["limit=0", "limit=100000", "limit=x", "before=%27%20OR%201=1"])("is not confused by %s", async (query) => {
    who("owner");
    recordActivity({ actor: { kind: "owner", name: "Sam" }, action: "x", title: "one", result: "done" });
    const { status, body } = await call(getFeed, `feed?${query}`);
    expect(status).toBe(200);
    expect(body.entries.length).toBeLessThanOrEqual(1);
  });

  it("tells which sites were asked for, and whether the door is open now", async () => {
    who("owner");
    run("INSERT INTO web_visits (at, host, port, allowed, reason) VALUES (1000, 'pypi.org', 443, 1, ''), (2000, 'pypi.org', 443, 1, '')");
    expect(await call(getSites, "sites?zone=Europe/Rome")).toEqual({
      status: 200, body: { internet: false, days: [{ sites: [{ host: "pypi.org", allowed: true, reason: "", times: 2, last: 2000 }] }] },
    });
  });
});
