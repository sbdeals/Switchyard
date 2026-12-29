import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

vi.mock("server-only", () => ({}));
const dokploy = vi.hoisted(() => ({ says: {} as object, cookie: "", members: [] as object[] | Error }));
vi.mock("../dokploy", () => {
  const ask = async () => { if (dokploy.says instanceof Error) throw dokploy.says; return dokploy.says; };
  const listMembers = async () => { if (dokploy.members instanceof Error) throw dokploy.members; return dokploy.members; };
  return { accountForRequest: ask, currentAccount: ask, listMembers, hasSystemCredentials: () => true, withSystemSession: (work: () => unknown) => work() };
});
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: dokploy.cookie }) }) }));
vi.mock("@/agent/components/CantLoad", () => ({ CantLoad: () => null }));
import { sealSession, SESSION_COOKIE, SESSION_MAX_AGE } from "../session";
import { closeDb } from "./db";
import { forgetFormerOwners, forgetOwner, ownerOrRefusal } from "./owner";
import { OwnerOnly } from "./owner-only";
import { getSettings } from "./settings";

const ADA = { email: "ada@example.test", name: "Ada", role: "owner" };
const no = (status: number) => Object.assign(new Error("no"), { status });
const from = (dokployCookie: string, iat = Date.now()) => new Request("http://switchyard.test/", { headers: { cookie: `${SESSION_COOKIE}=${sealSession({ dokployCookie, email: ADA.email, iat })}` } });
const ask = async (request: Request, says: object, lastKnown = true) => {
  dokploy.says = says;
  const answer = await ownerOrRefusal(request, { lastKnown });
  return answer instanceof Response ? answer.status : answer;
};

beforeEach(() => { vi.stubEnv("SWITCHYARD_DB", ":memory:"); vi.stubEnv("SWITCHYARD_SESSION_SECRET", "a secret"); });
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

describe("who is an owner", () => {
  it("keeps device preferences separate from owner controls", async () => {
    const page = { children: "owner controls", member: "view only" };
    dokploy.says = { ...ADA, role: "member" };
    expect(await OwnerOnly(page)).toBe("view only");
    await expect(OwnerOnly({ children: "owner controls" })).rejects.toMatchObject({ digest: expect.stringContaining("/agent/apps") });
    dokploy.says = ADA;
    expect(await OwnerOnly(page)).toBe("owner controls");
  });

  it("is asked every time, and a no counts at once", async () => {
    expect(await ask(from("a"), ADA)).toEqual(ADA);
    expect(await ask(from("a"), { ...ADA, role: "member" })).toBe(403);
    expect(await ask(from("a"), no(401))).toBe(401);
  });

  it.each([["its database is gone", no(500)], ["it isn't there at all", new Error("fetch failed")]])("while Dokploy can't say it, because %s, whoever was one with this session still is, for what makes it well again", async (_, broken) => {
    const session = from("a");
    expect(await ask(session, broken)).toBe(503);
    await ask(session, ADA, false);
    expect(await ask(session, broken)).toEqual({ email: ADA.email, name: "", role: "owner", lastKnown: true });
    // For nothing else, and nobody else.
    expect(await ask(session, broken, false)).toBe(503);
    expect(await ask(from("b"), broken)).toBe(503);
    expect(await ask(new Request("http://switchyard.test/"), broken)).toBe(503);
  });

  it.each([["took it away", { ...ADA, role: "member" }], ["ended the session", no(401)], ["refused it", no(403)]])("that is over as soon as Dokploy %s", async (_, says) => {
    await ask(from("a"), ADA);
    await ask(from("a"), says);
    expect(await ask(from("a"), no(500))).toBe(503);
  });

  it("and also if they don't come back until Dokploy is broken", async () => {
    const bob = { email: "bob@example.test", name: "Bob", role: "admin" };
    const [a, b] = [from("a"), from("b")];
    await ask(a, ADA);
    await ask(b, bob);
    const known = async () => [await ask(a, no(500)), await ask(b, no(500))].map((answer) => answer !== 503);
    // Without an answer, and also with one that can't be true, it stays as it was.
    for (const members of [[ADA, bob], no(500), []]) {
      dokploy.members = members;
      await forgetFormerOwners().catch(() => {});
      expect(await known()).toEqual([true, true]);
    }
    for (const members of [[ADA, { ...bob, role: "member" }], [ADA]]) {
      await ask(b, bob);
      dokploy.members = members;
      await forgetFormerOwners();
      expect(await known()).toEqual([true, false]);
    }
  });

  it("and when somebody signs out, or the session gets too old", async () => {
    await ask(from("a"), ADA);
    forgetOwner({ dokployCookie: "a", email: ADA.email, iat: 1 });
    expect(await ask(from("a"), no(500))).toBe(503);
    const old = Date.now() - SESSION_MAX_AGE * 1000 + 60_000;
    await ask(from("b", old), ADA);
    vi.useFakeTimers({ now: Date.now() + 120_000, toFake: ["Date"] });
    expect(await ask(from("b", old), no(500))).toBe(503);
    await ask(from("c"), ADA);
    expect(Object.keys(getSettings("signIn").owners)).toHaveLength(1);
    vi.useRealTimers();
  });

  it("opens the page with the copies, and no other", async () => {
    const page = async (without?: string) => { const shown = await OwnerOnly({ children: "all of it", without }); return typeof shown === "string" ? shown : "can't be loaded"; };
    const iat = Date.now();
    dokploy.cookie = sealSession({ dokployCookie: "a", email: ADA.email, iat });
    dokploy.says = no(500);
    expect(await page("the copies")).toBe("can't be loaded");
    await ask(from("a", iat), ADA);
    expect(await page("the copies")).toBe("all of it");
    dokploy.says = no(500);
    expect([await page("the copies"), await page()]).toEqual(["the copies", "can't be loaded"]);
    dokploy.says = no(403);
    expect(await page("the copies")).toBe("can't be loaded");
  });

  it("isn't lost when Switchyard can't write it down", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "switchyard-owner-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "not-a-directory");
    writeFileSync(file, "");
    vi.stubEnv("SWITCHYARD_DB", path.join(file, "switchyard.db"));
    expect(await ask(from("a"), ADA)).toEqual(ADA);
    expect(await ask(from("a"), no(500))).toBe(503);
  });
});
