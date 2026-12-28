import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unstable_rethrow } from "next/navigation";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  openSession: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "test-session" }) }),
}));
vi.mock("./session", () => ({
  SESSION_COOKIE: "switchyard_session",
  openSession: mocks.openSession,
}));
vi.mock("./docker", () => ({
  deriveComposeRuntime: vi.fn(),
  deriveSwarmRuntime: vi.fn(),
  listRuntimeStates: vi.fn(),
}));

import { createDatabase, databaseAction, listProjects, request, updateDatabase, type Action, type Engine } from "./dokploy";
import { classifyWorkspaceError } from "./workspace-error";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.openSession.mockReturnValue({ dokployCookie: "test-cookie" });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Dokploy request failures", () => {
  it("checks the engine and lifecycle action before selecting a database procedure", async () => {
    const engine = "application" as Engine;
    await expect(createDatabase({ engine, name: "example", environmentId: "env", databasePassword: "fixture" }))
      .rejects.toThrow("Invalid database engine.");
    await expect(databaseAction(engine, "id", "deploy")).rejects.toThrow("Invalid database action.");
    await expect(databaseAction("postgres", "id", "update" as Action)).rejects.toThrow("Invalid database action.");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("sends secret-bearing mutations only to the configured Dokploy endpoint", async () => {
    mocks.fetch.mockImplementation(async () => Response.json({}));
    await request("application.saveEnvironment", {
      method: "POST", body: { applicationId: "app-1", env: "TOKEN=test", buildSecrets: "KEY=test" },
    });
    expect(mocks.fetch).toHaveBeenCalledWith(expect.stringContaining("/api/application.saveEnvironment"),
      expect.objectContaining({ redirect: "error" }));
  });

  it.each([
    [{ externalPort: 5433 }, ["postgres.saveExternalPort"]],
    [{ externalPort: null }, ["postgres.saveExternalPort"]],
    [{ externalPort: 5433, name: "Orders" }, ["postgres.update", "postgres.saveExternalPort"]],
    [{ memoryLimit: null }, ["postgres.update"]],
    [{ memoryLimit: undefined }, []],
  ])("sends %j of a database only where Dokploy accepts it", async (patch, paths) => {
    // Like Dokploy: an update without a value fails.
    mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => {
      const values = Object.keys(JSON.parse(String(init.body))).filter((key) => key !== "postgresId");
      return values.length ? Response.json({}) : Response.json({ message: "No values to set" }, { status: 500 });
    });
    await updateDatabase("postgres", "db-1", patch);
    expect(mocks.fetch.mock.calls.map(([url]) => String(url).split("/api/")[1])).toEqual(paths);
  });

  it("lists the environments in the same order after one of them was changed", async () => {
    const environments = [
      { environmentId: "env-3", name: "staging", isDefault: false },
      { environmentId: "env-1", name: "production", isDefault: true },
      { environmentId: "env-2", name: "preview", isDefault: false },
    ];
    for (const order of [environments, [...environments].reverse()]) {
      mocks.fetch.mockResolvedValueOnce(Response.json([{ projectId: "p", name: "Shop", environments: order }]));
      expect((await listProjects())[0].environments).toEqual([environments[1], environments[2], environments[0]]);
    }
  });

  it.each(["TimeoutError", "AbortError"])("preserves %s as a classifiable cause", async (name) => {
    const cause = new DOMException("Request deadline reached", name);
    mocks.fetch.mockRejectedValueOnce(cause);
    const error = await request("project.all").catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty("cause", cause);
    expect(error).toHaveProperty("message", expect.stringContaining("timed out"));
    expect(classifyWorkspaceError(error)).toBe("unreachable");
  });

  it("propagates connection failures without losing their cause", async () => {
    const error = new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    mocks.fetch.mockRejectedValueOnce(error);
    await expect(request("project.all")).rejects.toBe(error);
  });

  it("preserves transport errors when reading the response body", async () => {
    const error = new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } });
    const response = new Response("{}");
    vi.spyOn(response, "text").mockRejectedValueOnce(error);
    mocks.fetch.mockResolvedValueOnce(response);
    await expect(request("project.all")).rejects.toBe(error);
    expect(classifyWorkspaceError(error)).toBe("unreachable");
  });

  it.each([403, 500])("retains HTTP %i status for classification", async (status) => {
    mocks.fetch.mockResolvedValueOnce(new Response("API error", { status }));
    const error = await request("project.all").catch((error: unknown) => error);
    expect(error).toHaveProperty("status", status);
    expect(classifyWorkspaceError(error)).toBe(status === 403 ? "auth" : "unknown");
  });

  it.each([
    ["project.all", undefined],
    ["application.update", { method: "POST", body: { applicationId: "test-app" } }],
  ] as const)("redirects a backend 401 from %s through session recovery for pages and actions", async (path, init) => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ message: "Unauthorized" }, { status: 401 }));
    const error = await request(path, init).catch((error: unknown) => error);
    expect(error).toHaveProperty("digest", expect.stringContaining(";/api/session/expired;"));
    expect(() => unstable_rethrow(error)).toThrow(error as Error);
  });

  it("doesn't take a missing right for an ended session", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ message: "Permission denied", code: "UNAUTHORIZED" }, { status: 401 }));
    const error = await request("application.update", { method: "POST", body: { applicationId: "test-app" } }).catch((error: unknown) => error);
    expect(error).toMatchObject({ status: 403, message: expect.stringContaining("isn't allowed to do this") });
    expect(error).not.toHaveProperty("digest");
  });

  it("says it in plain words when somebody may not make a project", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ message: 'Error creating the project: unauthorized to access resource "project"', code: "BAD_REQUEST" }, { status: 400 }));
    const error = await request("project.create", { method: "POST", body: { name: "Mine" } }).catch((error: unknown) => error);
    expect(error).toMatchObject({ status: 403, message: "Your account isn't allowed to do this. The owner of this Switchyard can change that." });
  });

  it("redirects an invalid session before making a request", async () => {
    mocks.openSession.mockReturnValueOnce(null);
    const error = await request("project.all").catch((error: unknown) => error);
    expect(error).toHaveProperty("digest", expect.stringContaining(";/login;"));
    expect(() => unstable_rethrow(error)).toThrow(error as Error);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("keeps malformed JSON distinct from a connectivity failure", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response("invalid json"));
    const error = await request("project.all").catch((error: unknown) => error);
    expect(error).toBeInstanceOf(SyntaxError);
    expect(classifyWorkspaceError(error)).toBe("unknown");
  });

  describe("of a deployment", () => {
    const reason = "Error on deploy postgresError: (HTTP code 400) unexpected - rpc error: code = InvalidArgument desc = "
      + "port '5432' is already in use by service 'other-x1' (w2s0jq0aq4y9gk0n0a4m9f4zr) as an ingress port";
    const deploy = (type: string, action: string, answer: (signal: AbortSignal) => Promise<Response>) => {
      mocks.fetch.mockImplementation(async (url: string, init: { signal: AbortSignal }) => url.includes(`${type}.one?`) ? Response.json({
        databaseUser: "appuser", databasePassword: "db-password-1", password: "registry-password-1",
        env: "API=token-value-1\nURL=postgresql://user:linked-password-1@other/app\nPORT=5432",
      }) : answer(init.signal));
      return request(`${type}.${action}`, { method: "POST", body: { [`${type}Id`]: "service-1" } })
        .then(() => null, (error: Error) => error.message);
    };

    it.each([["postgres", "deploy"], ["application", "redeploy"], ["compose", "deploy"]])("shows Dokploy's reason for %s.%s without secrets", async (type, action) => {
      const answer = (message: string) => async () => Response.json({ message, code: "INTERNAL_SERVER_ERROR",
        data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: `${type}.${action}`, zodError: null } }, { status: 500 });

      expect(await deploy(type, action, answer(reason))).toBe(`Could not deploy the service. Dokploy says: ${reason}`);
      expect(await deploy(type, action, answer("db-password-1, registry-password-1, token-value-1, linked-password-1, appuser")))
        .toBe("Could not deploy the service. Dokploy says: ***, ***, ***, ***, appuser");
    });

    it.each([["postgres", "deploy"], ["mysql", "saveExternalPort"]])("waits for the reason why a database does not start with %s.%s", async (type, action) => {
      vi.useFakeTimers();
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException("Request deadline reached", "TimeoutError")), ms);
        return controller.signal;
      });
      try {
        // Dokploy downloads the image, then waits 45 seconds for the database.
        const message = deploy(type, action, (signal) => new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
          setTimeout(() => resolve(Response.json({ message: "Service db did not converge within 45000ms" }, { status: 500 })), 75_000);
        }));
        await vi.advanceTimersByTimeAsync(100_000);
        expect(await message).toContain("Service db did not converge within 45000ms");
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    });

    it.each([
      ["postgres", "deploy"], ["redis", "saveExternalPort"], ["mongo", "reload"], ["application", "start"], ["compose", "redeploy"],
    ])("says in plain words that Dokploy has not answered %s.%s in time", async (type, action) => {
      expect(await deploy(type, action, async () => { throw new DOMException("Request deadline reached", "TimeoutError"); }))
        .toBe("Dokploy has not answered yet. The service may still be starting. Check its status in a minute.");
    });

    it("shows a short answer in another format as it is", async () => {
      expect(await deploy("postgres", "deploy", async () => Response.json({ error: "db-password-1 refused" }, { status: 502 })))
        .toBe('Dokploy postgres.deploy failed (502): {"error":"*** refused"}');
    });

    it("does not show a long answer in another format", async () => {
      expect(await deploy("postgres", "deploy", async () => new Response(`<html>${"x".repeat(400)}</html>`, { status: 502 })))
        .toBe("Could not deploy the service. Check your session, service access and deployment variables.");
    });
  });
});
