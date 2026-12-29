import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadComposeFileAction,
  loadServiceCommandsAction,
  loadServiceWebhookAction,
  pushProblemAction,
  saveComposeFileAction,
  setAppDockerSourceAction,
  updateApplicationAction,
  updateDatabaseAction,
  updateGitDeployAction,
  updateAppGitBranchAction,
} from "../app/actions";
import { ENGINES, setSystemKeyStore, type DockerRegistryPatch, type MountServiceType } from "./dokploy";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  openSession: vi.fn(),
  imageAfterUpdate: vi.fn(),
  redirect: new Error("NEXT_REDIRECT"),
}));

vi.mock("server-only", () => ({}));
vi.mock("./docker", () => ({ imageAfterUpdate: mocks.imageAfterUpdate }));
// Persistence and its extra detail reads are covered by pending-change-actions.test.ts.
// Keep these fixtures focused on the original authorization and secret-handling calls.
vi.mock("./pending-changes-server", () => ({
  readPendingChanges: async () => ({ count: 0, revision: "test" }),
  withPendingChangeTracking: (_type: string, _id: string, _readDetail: unknown, mutate: () => Promise<unknown>) => mutate(),
}));
vi.mock("./session", () => ({ SESSION_COOKIE: "test-session", openSession: mocks.openSession }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "sealed-test-session" }) }),
}));
vi.mock("next/navigation", () => ({
  redirect: () => { throw mocks.redirect; },
  unstable_rethrow: (error: unknown) => {
    if (error === mocks.redirect) throw error;
  },
}));

function projectsWith(type: MountServiceType, id = "owned-id") {
  return [{
    projectId: "owned-project",
    name: "Owned project",
    environments: [{
      environmentId: "owned-environment",
      name: "test",
      applications: [],
      compose: [],
      postgres: [],
      mysql: [],
      mariadb: [],
      mongo: [],
      redis: [],
      [type === "application" ? "applications" : type]: [{ [`${type}Id`]: id }],
    }],
  }];
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openSession.mockReturnValue({ dokployCookie: "test-user-session" });
  vi.stubGlobal("fetch", mocks.fetch);
});

afterEach(() => vi.unstubAllGlobals());

describe("Docker registry credential preservation", () => {
  const stored = {
    dockerImage: "private/image:old",
    username: "SENTINEL_saved_user",
    password: 'SENTINEL_saved_"password\\secret',
    registryUrl: "https://SENTINEL_url_user:SENTINEL_registry@registry.example",
  };
  const credentials = {
    username: stored.username,
    password: stored.password,
    registryUrl: stored.registryUrl,
  };
  const cases: { name: string; patch?: DockerRegistryPatch; expected: typeof credentials | {
    username: null; password: null; registryUrl: null;
  } }[] = [
    { name: "image-only edit", expected: credentials },
    { name: "untouched fields", patch: {}, expected: credentials },
    { name: "null fields", patch: { username: null, password: null, registryUrl: null }, expected: credentials },
    { name: "blank username and password", patch: { username: "", password: "" }, expected: credentials },
    { name: "changed username", patch: { username: "new-user" }, expected: { ...credentials, username: "new-user" } },
    { name: "changed password", patch: { password: "new-password" }, expected: { ...credentials, password: "new-password" } },
    { name: "redacted registry URL", patch: { registryUrl: "https://registry.example" }, expected: credentials },
    { name: "changed registry URL", patch: { registryUrl: "https://other.example" }, expected: { ...credentials, registryUrl: "https://other.example" } },
    { name: "empty registry URL", patch: { registryUrl: "" }, expected: { ...credentials, registryUrl: "" } },
    { name: "explicit clear", patch: { clearCredentials: true }, expected: { username: null, password: null, registryUrl: null } },
    { name: "clear overrides drafts", patch: { ...credentials, clearCredentials: true }, expected: { username: null, password: null, registryUrl: null } },
  ];

  it.each(cases)("handles $name without returning secrets", async ({ patch, expected }) => {
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json(stored))
      .mockResolvedValueOnce(Response.json({}));

    expect(await setAppDockerSourceAction("owned-id", " private/image:new ", patch)).toEqual({ ok: true });
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    expect(mocks.fetch.mock.calls[2][0]).toMatch(/\/api\/application\.saveDockerProvider$/);
    expect(JSON.parse(mocks.fetch.mock.calls[2][1].body)).toEqual({
      applicationId: "owned-id",
      dockerImage: "private/image:new",
      ...expected,
    });
  });

  it.each([false, true])("scrubs stored credentials from backend errors (clear: %s)", async (clearCredentials) => {
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json(stored))
      .mockResolvedValueOnce(new Response(
        `Invalid registry ${stored.registryUrl}; user ${stored.username}; password ${stored.password}; ${JSON.stringify({ password: stored.password })}`,
        { status: 400 },
      ));

    expect(await setAppDockerSourceAction("owned-id", "private/image:new", { clearCredentials })).toEqual({
      ok: false,
      error: 'Dokploy application.saveDockerProvider failed (400): Invalid registry ***; user ***; password ***; {"password":"***"}',
    });
  });
});

const readers = [
  { name: "webhook", type: "application" as const, run: loadServiceWebhookAction, error: "Could not load webhook URL." },
  { name: "compose file", type: "compose" as const, run: loadComposeFileAction, error: "Could not load compose file." },
  ...(["application", ...ENGINES] as const).map((type) => ({
    name: `${type} commands`, type,
    run: (id: string) => loadServiceCommandsAction(type, id),
    error: "Could not load service commands.",
  })),
];

describe("branch-only server action", () => {
  it("saves only the branch without resubmitting stored credentials or triggers", async () => {
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json({
        sourceType: "git", customGitUrl: "https://user:SENTINEL_git@host/repo.git",
        autoDeploy: true, watchPaths: ["src/**"],
      }))
      .mockResolvedValueOnce(Response.json({}));
    expect(await updateAppGitBranchAction("owned-id", " feature/next ")).toEqual({ ok: true });
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    expect(JSON.parse(mocks.fetch.mock.calls[2][1].body)).toEqual({
      applicationId: "owned-id", customGitBranch: "feature/next",
    });
  });

  it.each(["read", "write"])("hides backend secrets on a failed %s", async (stage) => {
    mocks.fetch.mockResolvedValueOnce(Response.json(projectsWith("application")));
    if (stage === "write") mocks.fetch.mockResolvedValueOnce(Response.json({ sourceType: "git" }));
    mocks.fetch.mockResolvedValueOnce(new Response("SENTINEL_private_backend_detail", { status: 500 }));
    expect(await updateAppGitBranchAction("owned-id", "main")).toEqual({
      ok: false, error: "Could not save Git branch.",
    });
  });

  it("preserves expired-session redirects", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(updateAppGitBranchAction("owned-id", "main")).rejects.toBe(mocks.redirect);
  });
});

describe.each(readers)("$name lazy loading", ({ type, run, error }) => {
  it("rejects another account's service before reading detail", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json(projectsWith(type)));
    expect(await run("other-id")).toEqual({ ok: false, error });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0][0]).toMatch(/\/api\/project\.all$/);
    expect(mocks.fetch.mock.calls[0][1].headers.Cookie).toBe("test-user-session");
  });

  it.each([null, undefined, "", " ", 123, {}])("rejects an invalid runtime ID (%s)", async (id) => {
    expect(await run(id as string)).toEqual({ ok: false, error });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("does not expose backend errors", async () => {
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith(type)))
      .mockResolvedValueOnce(new Response("SENTINEL_private_backend_detail", { status: 500 }));
    expect(await run("owned-id")).toEqual({ ok: false, error });
  });

  it("preserves the login redirect when the session is missing", async () => {
    mocks.openSession.mockReturnValue(null);
    await expect(run("owned-id")).rejects.toBe(mocks.redirect);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("preserves the login redirect when Dokploy rejects the session", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(run("owned-id")).rejects.toBe(mocks.redirect);
  });
});

describe("the address for pushes", () => {
  const settings = (own: Record<string, unknown>) => Response.json({ result: { data: { json: { letsEncryptEmail: "SENTINEL_mail", ...own } } } });
  const problem = async () => {
    const answer = await pushProblemAction();
    return answer.ok ? answer.problem : answer;
  };
  afterEach(() => setSystemKeyStore(undefined));

  it.each([
    [{ host: "dokploy.example.com", https: true }, "https://dokploy.example.com"],
    [{ host: "dokploy.example.com", https: false }, "http://dokploy.example.com"],
    [{ host: null, https: false }, "http://localhost:3000"],
  ])("is the one that Dokploy was given, if it has one (%o)", async (own, origin) => {
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json({ refreshToken: "SENTINEL_webhook" }))
      .mockResolvedValueOnce(settings(own));
    expect(await loadServiceWebhookAction("owned-id")).toEqual({ ok: true, webhookUrl: `${origin}/api/deploy/SENTINEL_webhook` });
  });

  it("is only of use to a Git host if the internet can reach it, and says what to do if not", async () => {
    mocks.fetch.mockResolvedValueOnce(settings({ host: null }));
    expect(await problem()).toBe("No Git host can reach Dokploy, because its address only works on this computer. " +
      "It needs one on the internet first: a domain that leads to this computer. " +
      "Enter it in Dokploy (http://localhost:3000) under Settings, Web Server, Server Domain.");
    mocks.fetch.mockResolvedValueOnce(settings({ host: "dokploy.fritz.box" }));
    expect(await problem()).toMatch(/^Only a Git host in your own network can reach Dokploy\. For GitHub and others, it needs an address on the internet first/);
    mocks.fetch.mockResolvedValueOnce(settings({ host: "dokploy.example.com", https: true }));
    expect(await problem()).toBeNull();
  });

  it("is known to everybody, although only an admin may read Dokploy's settings", async () => {
    setSystemKeyStore({ read: () => "own-key", write: () => {}, clear: () => {} });
    mocks.fetch.mockImplementation(async (_: string, { headers }: { headers: Record<string, string> }) =>
      headers["x-api-key"] === "own-key" ? settings({ host: "dokploy.example.com" }) : Response.json({ code: "UNAUTHORIZED" }, { status: 401 }));
    expect(await problem()).toBeNull();
    setSystemKeyStore(undefined);
    expect(await problem()).toMatch(/^No Git host/);
    mocks.fetch.mockReset();
  });
});

describe("owned secret loading", () => {
  it("loads only the webhook URL and encodes the owned ID", async () => {
    const id = "owned/id?x=1";
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application", id)))
      .mockResolvedValueOnce(Response.json({ refreshToken: "SENTINEL_webhook", env: "SENTINEL_unrelated" }));
    const result = await loadServiceWebhookAction(id);
    expect(result).toEqual({ ok: true, webhookUrl: expect.stringMatching(/\/api\/deploy\/SENTINEL_webhook$/) });
    expect(mocks.fetch.mock.calls[1][0]).toContain(`applicationId=${encodeURIComponent(id)}`);
    expect(mocks.fetch.mock.calls[1][1].headers.Cookie).toBe("test-user-session");
  });

  it("returns null when the owned app has no webhook", async () => {
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json({ refreshToken: null }));
    expect(await loadServiceWebhookAction("owned-id")).toEqual({ ok: true, webhookUrl: null });
  });

  it.each([null, "services:\n  web:\n    environment: [TOKEN=SENTINEL_compose]\n"])("loads compose text (%s)", async (composeFile) => {
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("compose")))
      .mockResolvedValueOnce(Response.json({ composeFile, env: "SENTINEL_unrelated" }));
    expect(await loadComposeFileAction("owned-id")).toEqual({ ok: true, composeFile: composeFile ?? "" });
  });

  it.each(["application", ...ENGINES] as const)("loads %s commands and only application health checks", async (type) => {
    const command = "echo SENTINEL_command";
    const healthCheckSwarm = { Test: ["CMD-SHELL", "curl -H SENTINEL_health localhost"] };
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith(type)))
      .mockResolvedValueOnce(Response.json({ command, healthCheckSwarm, env: "SENTINEL_unrelated" }));
    expect(await loadServiceCommandsAction(type, "owned-id")).toEqual({
      ok: true, command, healthCheckSwarm: type === "application" ? healthCheckSwarm : null,
    });
  });

  it("rejects service kinds outside the runtime allowlist", async () => {
    expect(await loadServiceCommandsAction("destination" as MountServiceType, "owned-id"))
      .toEqual({ ok: false, error: "Could not load service commands." });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("does not treat another service kind's ID as ownership", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json(projectsWith("compose")));
    expect(await loadServiceWebhookAction("owned-id"))
      .toEqual({ ok: false, error: "Could not load webhook URL." });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("secret-bearing settings saves", () => {
  it("round-trips compose YAML without modifying inline secrets", async () => {
    const composeFile = "services:\n  web:\n    environment: [TOKEN=SENTINEL_compose]\n";
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("compose")))
      .mockResolvedValueOnce(Response.json({}));
    expect(await saveComposeFileAction("owned-id", composeFile)).toEqual({ ok: true });
    expect(JSON.parse(mocks.fetch.mock.calls[1][1].body)).toEqual({ composeId: "owned-id", composeFile });
  });

  it("doesn't save over a compose file that was changed elsewhere", async () => {
    mocks.fetch.mockImplementation(async (url) => Response.json(String(url).includes("project.all") ? projectsWith("compose") : { composeFile: "services: { theirs: {} }" }));
    expect(await saveComposeFileAction("owned-id", "services: { mine: {} }", false, "services: {}"))
      .toEqual({ ok: false, error: expect.stringContaining("this file was changed somewhere else after you opened it") });
    expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    expect(await saveComposeFileAction("owned-id", "services: { mine: {} }", false, "services: { theirs: {} }")).toEqual({ ok: true });
  });

  it("does not echo compose content when the save itself fails", async () => {
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("compose")))
      .mockResolvedValueOnce(new Response("SENTINEL_compose: invalid YAML", { status: 400 }));
    expect(await saveComposeFileAction("owned-id", "SENTINEL_compose"))
      .toEqual({ ok: false, error: "Could not save compose file." });
  });

  it("saves commands and health checks after checking application ownership", async () => {
    const patch = { command: "echo SENTINEL_command", healthCheckSwarm: { Test: ["CMD-SHELL", "echo SENTINEL_health"] } };
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json({}));
    expect(await updateApplicationAction("owned-id", patch)).toEqual({ ok: true });
    expect(JSON.parse(mocks.fetch.mock.calls[1][1].body)).toEqual({ applicationId: "owned-id", ...patch });
  });

  it.each([
    { type: "application" as const, run: () => updateApplicationAction("owned-id", { cpuLimit: "invalid" }), endpoint: "application.update" },
    { type: "postgres" as const, run: () => updateDatabaseAction("postgres", "owned-id", { cpuLimit: "invalid" }), endpoint: "postgres.update" },
  ])("preserves $type scalar validation errors", async ({ type, run, endpoint }) => {
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith(type)))
      .mockResolvedValueOnce(new Response("Value must be positive", { status: 400 }));
    expect(await run()).toEqual({ ok: false, error: `Dokploy ${endpoint} failed (400): Value must be positive` });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it.each([0, -1, 1.5, "2"])("refuses %j replicas, because Dokploy would wait ten minutes for none", async (replicas) => {
    expect(await updateApplicationAction("owned-id", { replicas: replicas as number }, true))
      .toEqual({ ok: false, error: "Use at least 1. To stop the app, press Stop." });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("preserves local Docker image validation", async () => {
    expect(await setAppDockerSourceAction("owned-id", " "))
      .toEqual({ ok: false, error: "Image is required." });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { command: "echo SENTINEL_fragment" },
    { healthCheckSwarm: { Test: ["CMD-SHELL", "echo SENTINEL_fragment"] } },
    { description: "inline secret: SENTINEL_fragment" },
  ])("keeps a generic error for free-text secret excerpts (%j)", async (patch) => {
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(new Response("Invalid value: SENTINEL_fragment", { status: 400 }));
    expect(await updateApplicationAction("owned-id", patch))
      .toEqual({ ok: false, error: "Could not save application settings." });
  });

  it("preserves stored Git URL credentials when a form resubmits the redacted URL", async () => {
    const customGitUrl = "https://user:SENTINEL_git@host/repo.git";
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json({ customGitUrl }))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json({ sourceType: "git", env: "PORT=3000" }))
      .mockResolvedValueOnce(Response.json({}));
    expect(await updateGitDeployAction("owned-id", { gitUrl: "https://host/repo.git", branch: "other", autoDeploy: false }))
      .toEqual({ ok: true });
    expect(JSON.parse(mocks.fetch.mock.calls[2][1].body)).toMatchObject({ customGitUrl, customGitBranch: "other" });
  });

  it("accepts a deliberately changed Git URL", async () => {
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json({ customGitUrl: "https://user:SENTINEL_git@host/repo.git" }))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json({ sourceType: "git", env: "PORT=3000" }))
      .mockResolvedValueOnce(Response.json({}));
    await updateGitDeployAction("owned-id", { gitUrl: "https://other/repo.git", autoDeploy: false });
    expect(JSON.parse(mocks.fetch.mock.calls[2][1].body).customGitUrl).toBe("https://other/repo.git");
  });

  it("preserves stored Docker image and registry URL userinfo", async () => {
    const dockerImage = "https://user:SENTINEL_image@host/image:tag";
    const registryUrl = "https://user:SENTINEL_registry@host";
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json({ dockerImage, registryUrl }))
      .mockResolvedValueOnce(Response.json({}));
    expect(await setAppDockerSourceAction("owned-id", "https://host/image:tag", {
      username: "", password: "", registryUrl: "https://host",
    })).toEqual({ ok: true });
    expect(JSON.parse(mocks.fetch.mock.calls[2][1].body)).toMatchObject({ dockerImage, registryUrl });
  });

  it("preserves stored database image URL userinfo", async () => {
    const dockerImage = "https://user:SENTINEL_image@host/redis:7";
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("redis")))
      .mockResolvedValueOnce(Response.json({ dockerImage }))
      .mockImplementation(async () => Response.json({}));
    expect(await updateDatabaseAction("redis", "owned-id", { dockerImage: "https://host/redis:7" })).toEqual({ ok: true });
    expect(JSON.parse(mocks.fetch.mock.calls[2][1].body)).toMatchObject({ dockerImage });
  });

  // Dokploy deploys a new port itself, and its "reload" would start the old image with the old limits again.
  it.each([
    { patch: { dockerImage: "redis:6" }, posts: ["redis.update", "redis.deploy"] },
    { patch: { memoryLimit: "1" }, posts: ["redis.update", "redis.deploy"] },
    { patch: { externalPort: 16379 }, posts: ["redis.saveExternalPort"] },
    { patch: { externalPort: null, dockerImage: "redis:6" }, posts: ["redis.update", "redis.deploy", "redis.saveExternalPort"] },
    { patch: { name: "cache" }, posts: ["redis.update"] },
  ])("applies $patch to a database with $posts", async ({ patch, posts }) => {
    mocks.fetch.mockImplementation(async (url: string) =>
      Response.json(url.endsWith("project.all") ? projectsWith("redis") : { dockerImage: "redis:7", env: "" }));
    expect(await updateDatabaseAction("redis", "owned-id", patch)).toEqual({ ok: true });
    expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => String(url).split("/api/")[1])).toEqual(posts);
  });

  describe("a new version of a database", () => {
    const timeout = new DOMException("deadline", "TimeoutError");
    const change = async (
      engine: "mongo" | "redis", deploy: () => Response, image: string | Error | undefined,
      { serverId, before = `${engine}:6`, requested = `${engine}:8` }: { serverId?: string; before?: string; requested?: string } = {},
    ) => {
      mocks.fetch.mockImplementation(async (url: string) => url.endsWith(".deploy") ? deploy()
        : Response.json(url.endsWith("project.all") ? projectsWith(engine) : { appName: "db-app", serverId, dockerImage: before }));
      mocks.imageAfterUpdate.mockImplementation(async () => { if (image instanceof Error) throw image; return image; });
      const result = await updateDatabaseAction(engine, "owned-id", { dockerImage: requested, externalPort: 9000 });
      const posts = mocks.fetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([url, init]) => {
        const { dockerImage } = JSON.parse(init.body);
        return `${String(url).split("/api/")[1]}${dockerImage ? ` ${dockerImage}` : ""}`;
      });
      return { result, posts };
    };
    const done = () => Response.json({});
    const oldPin = `redis:6@sha256:${"a".repeat(64)}`;
    const newPin = `redis:6@sha256:${"b".repeat(64)}`;

    it.each([true, false])("never inspects or rolls back a remote database via the local socket (success: %s)", async (ok) => {
      const deploy = ok ? done : () => Response.json({ message: "failed" }, { status: 500 });
      const { result, posts } = await change("redis", deploy, "redis:6", { serverId: "remote" });
      expect(mocks.imageAfterUpdate).not.toHaveBeenCalled();
      expect(result.ok).toBe(ok);
      expect(posts).toEqual(["redis.update redis:8", "redis.deploy", ...(ok ? ["redis.saveExternalPort"] : [])]);
    });

    it("does not rewrite the image on an unconfirmed rollback", async () => {
      const { result, posts } = await change("redis", done, undefined);
      expect(result).toEqual({ ok: false, error: expect.stringContaining("not confirmed") });
      expect(posts).toEqual(["redis.update redis:8", "redis.deploy"]);
    });

    it("restores the exact digest Swarm resolved for the old tag", async () => {
      const image = `docker.io/library/${oldPin}`;
      const { result, posts } = await change("redis", done, image);
      expect(result.ok).toBe(false);
      expect(posts).toEqual(["redis.update redis:8", "redis.deploy", `redis.update ${image}`]);
    });

    it.each([oldPin, newPin])("distinguishes a rollback from a successful digest-only update to the same tag: %s", async (image) => {
      const { result, posts } = await change("redis", done, image, { before: oldPin, requested: newPin });
      expect(result.ok).toBe(image === newPin);
      expect(posts).toEqual([`redis.update ${newPin}`, "redis.deploy", image === oldPin ? `redis.update ${oldPin}` : "redis.saveExternalPort"]);
    });

    it("stays when it runs, or when Docker can't be asked", async () => {
      for (const image of ["redis:8", "redis:8@sha256:123", new Error("no Docker here")]) {
        mocks.fetch.mockClear();
        const { result, posts } = await change("redis", done, image);
        expect(result).toEqual({ ok: true });
        expect(posts).toEqual(["redis.update redis:8", "redis.deploy", "redis.saveExternalPort"]);
      }
    });

    it("is taken back when Docker went back to the old one, or every later change would be undone too", async () => {
      const { result, posts } = await change("mongo", done, "mongo:6");
      expect(result).toEqual({ ok: false, error: expect.stringMatching(/^The new version didn't start with this database's data, so the old one runs again\. MongoDB first needs/) });
      expect(posts).toEqual(["mongo.update mongo:8", "mongo.deploy", "mongo.update mongo:6"]);
      expect(mocks.imageAfterUpdate).toHaveBeenLastCalledWith("db-app");
    });

    it("is taken back when it can't be downloaded, but not while Dokploy still works on it", async () => {
      const refused = await change("redis", () => Response.json({ message: "manifest unknown" }, { status: 500 }), "redis:6");
      expect(refused.result).toEqual({ ok: false, error: expect.not.stringContaining("so the old one runs again") });
      expect(refused.posts).toEqual(["redis.update redis:8", "redis.deploy", "redis.update redis:6"]);
      mocks.fetch.mockClear();
      const late = await change("redis", () => { throw timeout; }, "redis:6");
      expect(late.result).toEqual({ ok: false, error: expect.stringContaining("Dokploy has not answered yet") });
      expect(late.posts).toEqual(["redis.update redis:8", "redis.deploy"]);
    });
  });

  it("keeps PostgreSQL on its version, because another one starts empty and loses everything with a restart", async () => {
    mocks.fetch.mockImplementation(async (url: string) =>
      Response.json(url.endsWith("project.all") ? projectsWith("postgres") : { dockerImage: "postgres:18" }));
    expect(await updateDatabaseAction("postgres", "owned-id", { name: "orders", dockerImage: "postgres:16" }))
      .toEqual({ ok: false, error: expect.stringContaining("PostgreSQL can't open the data of another version.") });
    expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
  });

  const sourceMutations = [
    { type: "application" as const, field: "customGitUrl", run: (url: string) => updateGitDeployAction("owned-id", { gitUrl: url, autoDeploy: false }), endpoint: "application.saveGitProvider" },
    { type: "application" as const, field: "dockerImage", run: (url: string) => setAppDockerSourceAction("owned-id", url), endpoint: "application.saveDockerProvider" },
    { type: "redis" as const, field: "dockerImage", run: (url: string) => updateDatabaseAction("redis", "owned-id", { dockerImage: url }), endpoint: "redis.update" },
  ];

  describe.each(sourceMutations)("$endpoint error redaction", ({ type, field, run, endpoint }) => {
    it.each([false, true])("scrubs complete URLs and credential fragments (preserved: %s)", async (preserved) => {
      const url = "https://SENTINEL_user:SENTINEL_password@host/repo";
      const submitted = preserved ? "https://host/repo" : url;
      mocks.fetch
        .mockResolvedValueOnce(Response.json(projectsWith(type)))
        .mockResolvedValueOnce(Response.json({ [field]: preserved ? url : null }))
        .mockResolvedValueOnce(new Response(`Invalid source ${submitted}; stored ${url}; user SENTINEL_user; password SENTINEL_password`, { status: 400 }));
      expect(await run(submitted)).toEqual({
        ok: false,
        error: `Dokploy ${endpoint} failed (400): Invalid source ***; stored ***; user ***; password ***`,
      });
      expect(mocks.fetch).toHaveBeenCalledTimes(3);
    });
  });

  it("scrubs registry credentials and JSON-escaped password echoes", async () => {
    const registry = { username: "SENTINEL_user", password: 'SENTINEL_"password\\secret', registryUrl: "https://registry.example" };
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(new Response(`Invalid registry ${registry.registryUrl}; user ${registry.username}; password ${registry.password}; ${JSON.stringify({ password: registry.password })}`, { status: 400 }));
    expect(await setAppDockerSourceAction("owned-id", "image:tag", registry)).toEqual({
      ok: false,
      error: 'Dokploy application.saveDockerProvider failed (400): Invalid registry ***; user ***; password ***; {"password":"***"}',
    });
  });

  it("uses a generic fallback when a backend body may truncate a secret", async () => {
    const password = `SENTINEL_${"x".repeat(350)}`;
    mocks.fetch
      .mockResolvedValueOnce(Response.json(projectsWith("application")))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(new Response(`Invalid registry password: ${password}`, { status: 400 }));
    expect(await setAppDockerSourceAction("owned-id", "image:tag", { username: "", password, registryUrl: "" }))
      .toEqual({ ok: false, error: "Could not save Docker source." });
  });

  const mutations = [
    { type: "compose" as const, run: () => saveComposeFileAction("other-id", "SENTINEL"), error: "Could not save compose file.", generic: true },
    { type: "application" as const, run: () => updateGitDeployAction("other-id", { gitUrl: "https://host/repo.git", autoDeploy: false }), error: "Could not save Git deploy settings.", generic: false },
    { type: "application" as const, run: () => setAppDockerSourceAction("other-id", "image:tag"), error: "Could not save Docker source.", generic: false },
    { type: "application" as const, run: () => updateApplicationAction("other-id", { command: "SENTINEL" }), error: "Could not save application settings.", generic: true },
    { type: "postgres" as const, run: () => updateDatabaseAction("postgres", "other-id", { dockerImage: "image:tag" }), error: "Could not save database settings.", generic: false },
    { type: "postgres" as const, run: () => updateDatabaseAction("postgres", "other-id", { name: "renamed-db" }), error: "Could not save database settings.", generic: false },
  ];

  it.each(mutations)("rejects unowned $type settings before detail reads or mutation ($error)", async ({ type, run, error, generic }) => {
    mocks.fetch.mockResolvedValueOnce(Response.json(projectsWith(type)));
    expect(await run()).toEqual({ ok: false, error: generic ? error : "Service unavailable." });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(mutations)("scrubs backend errors or keeps the safe fallback ($error)", async ({ run, error, generic }) => {
    mocks.fetch.mockResolvedValueOnce(new Response("Connection refused: https://SENTINEL_user:SENTINEL_password@host/api/deploy/SENTINEL_webhook", { status: 500 }));
    expect(await run()).toEqual({
      ok: false,
      error: generic ? error : "Dokploy project.all failed (500): Connection refused: https://host/api/deploy/***",
    });
  });

  it.each(mutations)("preserves login redirects ($error)", async ({ run }) => {
    mocks.openSession.mockReturnValue(null);
    await expect(run()).rejects.toBe(mocks.redirect);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
