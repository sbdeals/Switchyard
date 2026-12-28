import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../../../../desktop/src/main/logging.js", () => ({ log: vi.fn() }));
vi.mock("./core/owner", () => ({ ownerOrRefusal: async () => ({}) }));

import { GET as live } from "@/app/api/agent/live/route";
import { watchApprovals } from "../../../../desktop/src/main/approvals";
import { establishDashboardSession } from "../../../../desktop/src/main/autologin";
import { explain } from "../../../../desktop/src/main/problems";
import { permissionDecision, shouldShowStatusOnLoadFailure } from "../../../../desktop/src/main/url-policy";
import { defaultConfig } from "../../../../cli/src/core/config";
import { publish } from "./core/live";
import type { Approval } from "./core/types";
import { openSession as openDashboardSession } from "@/lib/session";
import { openSession, sealSession, SESSION_COOKIE, SESSION_MAX_AGE } from "./session";

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "desktop-test-secret");
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  vi.stubEnv("SWITCHYARD_ASSUME_HTTPS", "");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", {
    headers: { "set-cookie": "better-auth.session_token=desktop-test-session; Path=/; HttpOnly" },
  })));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("keeps the dashboard open on Keep editing but shows status for a real load failure", () => {
  expect(shouldShowStatusOnLoadFailure("dashboard", -3)).toBe(false); // ERR_ABORTED
  expect(shouldShowStatusOnLoadFailure("dashboard", -102)).toBe(true); // ERR_CONNECTION_REFUSED
  expect(shouldShowStatusOnLoadFailure("status", -102)).toBe(false);
});

it("lets only the dashboard use the microphone, and nobody the camera", () => {
  const page = "http://127.0.0.1:3001/";
  const may = (permission: string, url: string, media?: (string | undefined)[]) =>
    permissionDecision(permission, url, "/app/index.html", page, media);
  expect(may("media", page, ["audio"])).toBe(true);
  for (const media of [["video"], ["audio", "video"], ["unknown"], [undefined], [], undefined]) {
    expect(may("media", page, media)).toBe(false);
  }
  expect(may("media", "https://example.com/", ["audio"])).toBe(false);
  expect(may("media", "file:///app/index.html", ["audio"])).toBe(false);
  expect(may("clipboard-sanitized-write", page)).toBe(true);
  expect(may("notifications", page)).toBe(false);
});

it("tells the owner once what waits for them, also from before, and takes it back when it is answered", async () => {
  const ask = (id: string, status = "waiting") => ({ id, status, plan: { title: `Restart ${id}`, why: "It takes a minute." } }) as Approval;
  let waiting = [ask("the shop"), ask("the blog")];
  let cut!: AbortController;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (!url.endsWith("/api/agent/live")) return Response.json({ approvals: waiting });
    cut = new AbortController();
    return live(new Request(url, { signal: cut.signal }));
  }));
  const cookies = Object.assign(new EventEmitter(), { get: vi.fn(async () => [{ value: "sealed" }]) });
  const session = { cookies } as unknown as Parameters<typeof watchApprovals>[0];
  const shown = new Set<string>();
  const notify = vi.fn((_title: string, body: string) => { shown.add(body.split("\n")[0]); return () => void shown.delete(body.split("\n")[0]); });
  const stop = watchApprovals(session, "http://127.0.0.1:3001", notify, 10);

  await vi.waitFor(() => expect([...shown]).toEqual(["Restart the shop", "Restart the blog"]));
  expect(notify).toHaveBeenCalledWith("Switchyard needs your OK", "Restart the shop\nIt takes a minute.");
  expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:3001/api/agent/live", expect.objectContaining({ headers: { cookie: `${SESSION_COOKIE}=sealed` } }));
  expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:3001/api/agent/approvals", expect.objectContaining({ redirect: "error" }));

  publish({ type: "apps" });
  publish({ type: "approval", approval: ask("the shop") });
  publish({ type: "approval", approval: ask("the wiki") });
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(3));
  publish({ type: "approval", approval: ask("the shop", "approved") });
  await vi.waitFor(() => expect([...shown]).toEqual(["Restart the blog", "Restart the wiki"]));

  // What happened while the line was cut.
  waiting = [ask("the wiki"), ask("the mail")];
  cut.abort();
  await vi.waitFor(() => expect([...shown]).toEqual(["Restart the wiki", "Restart the mail"]));
  expect(notify).toHaveBeenCalledTimes(4);
  cookies.get.mockResolvedValue([]);
  cookies.emit("changed", {}, { name: SESSION_COOKIE });
  expect(shown.size).toBe(0);
  stop();
  expect(cookies.listenerCount("changed")).toBe(0);
  cut.abort();
});

it("closes the open stream when the approval list is refused", async () => {
  const streams: AbortSignal[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, { signal }: { signal: AbortSignal }) => {
    if (url.endsWith("/api/agent/live")) {
      streams.push(signal);
      return live(new Request(url, { signal }));
    }
    return new Response(null, { status: 403 });
  }));
  const cookies = Object.assign(new EventEmitter(), { get: async () => [{ value: "sealed" }] });
  const session = { cookies } as unknown as Parameters<typeof watchApprovals>[0];
  const notify = vi.fn();
  const stop = watchApprovals(session, "http://127.0.0.1:3001", notify);
  try {
    await vi.waitFor(() => expect(streams[0]?.aborted).toBe(true));
    expect(notify).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("says what to do with its buttons, not with commands that this person may not have", () => {
  const old = explain("Found Dokploy's data from an earlier install (the dokploy-postgres volume), but the database's password is gone.\n`switchyard up --force` gives the database a new one.");
  expect(old).toMatchObject({ title: "There is data from an earlier install", actions: [{ id: "forceKeepData" }, { id: "freshStart" }, { id: "logs" }] });
  expect(old.message).toMatch(/^Switchyard was here before/);

  const purge = explain("Some apps are still off. Run `switchyard up`: it finishes that by itself. When all apps are on again, run `switchyard down --purge` once more.", true);
  expect(purge).toMatchObject({ title: "Not everything is gone yet", actions: [{ id: "freshStart" }, { id: "start", label: "Start Switchyard" }, { id: "logs" }] });
  expect(purge.message).toBe("Some apps are still off. Start Switchyard: it finishes that by itself. When all apps are on again, start over once more.");

  const unfinished = explain("There is nothing in it yet, so you lose nothing if you run `switchyard down --purge` and set it up again.");
  expect(unfinished).toMatchObject({ title: "Something needs attention", actions: [{ id: "retry", kind: "primary" }, { id: "freshStart", label: "Start over…" }, { id: "logs" }] });
  expect(unfinished.message).toBe("There is nothing in it yet, so you lose nothing if you start over and set it up again.");

  expect(explain("Remove what still uses it, then run `switchyard down --purge` again.", true).message).toBe("Remove what still uses it, then start over again.");
  expect(explain("Docker has stopped answering.\nStart it again, then re-run `switchyard up`.").message).toBe("Docker has stopped answering.\nStart it again, then try again.");
  expect(explain("The install looks incomplete. Re-run `switchyard up`.").message).toBe("The install looks incomplete. Try again.");
  expect(explain("Check that the platform is running (`switchyard up`).").message).toBe("Check that the platform is running.");
  expect(explain("If another program has the port, choose another one with `switchyard up --dokploy-port 3300`.").message).toBe("If another program has the port, close that program and try again.");
});

describe("desktop session cookie", () => {
  const cfg = { ...defaultConfig("docker-desktop"), sessionSecret: "desktop-test-secret", adminEmail: "desktop@example.test", adminPassword: "test-password", dokployKey: "desktop-key" };
  it("limits legacy key-only windows to the Agent view", () => {
    const token = sealSession({ dokployCookie: "", dokployKey: cfg.dokployKey, email: cfg.adminEmail });
    expect(openSession(token)).toEqual({ dokployCookie: "", dokployKey: cfg.dokployKey, email: cfg.adminEmail, iat: expect.any(Number) });
    expect(openDashboardSession(token)).toBeNull();
  });

  it("leaves two-step sign-in to the person even when there is an installer key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "set-cookie": "better-auth.two_factor=waiting; Path=/" } })));
    const set = vi.fn();
    expect(await establishDashboardSession({ cookies: { set } } as unknown as Parameters<typeof establishDashboardSession>[0], cfg)).toBe(false);
    expect(set).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { assumeHttps: false, env: "" },
    { assumeHttps: true, env: "" },
    { assumeHttps: false, env: "1" },
    { assumeHttps: false, env: "true" },
    { assumeHttps: true, env: "1" },
    { assumeHttps: true, env: "true" },
  ])("keeps the loopback HTTP cookie non-Secure for config=$assumeHttps and env=$env", async ({ assumeHttps, env }) => {
    vi.stubEnv("SWITCHYARD_ASSUME_HTTPS", env);
    const set = vi.fn();
    const electronSession = { cookies: { set } } as unknown as Parameters<typeof establishDashboardSession>[0];
    const cfg = {
      ...defaultConfig("docker-desktop"), assumeHttps,
      sessionSecret: "desktop-test-secret", adminEmail: "desktop@example.test", adminPassword: "test-password",
    };
    expect(await establishDashboardSession(electronSession, cfg)).toBe(true);
    expect(set).toHaveBeenCalledExactlyOnceWith({
      url: "http://127.0.0.1:3001", name: SESSION_COOKIE, value: expect.any(String),
      path: "/", httpOnly: true, sameSite: "lax", expirationDate: expect.any(Number),
    });
    const cookie = set.mock.calls[0][0];
    expect(cookie).not.toHaveProperty("secure");
    const opened = openSession(cookie.value);
    expect(opened).toEqual({
      dokployCookie: "better-auth.session_token=desktop-test-session", email: cfg.adminEmail, iat: expect.any(Number),
    });
    expect(cookie.expirationDate - Math.floor(opened!.iat / 1000)).toBeCloseTo(SESSION_MAX_AGE, -1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
