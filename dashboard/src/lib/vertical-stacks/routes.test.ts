import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/vertical-stacks/route";
import { sealSession } from "@/lib/session";
import { buildBlueprint, VERTICAL_STACKS } from "@/lib/vertical-stacks";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/docker", () => ({}));

const origin = "https://dashboard.test";
const endpoint = `${origin}/api/vertical-stacks`;
const upstream = vi.fn();
let cookie: string;
let role: string;

function list(query = "") {
  return GET(new Request(endpoint + query, { headers: { cookie } }));
}

function configure(input: unknown, headers: Record<string, string> = {}) {
  return POST(new Request(endpoint, {
    method: "POST",
    headers: { cookie, origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(input),
  }));
}

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "vertical-stack-test-secret");
  cookie = "switchyard_session=" + sealSession({ dokployCookie: "dokploy=alice", email: "alice@example.test" });
  role = "owner";
  upstream.mockImplementation(async (url: string, init: RequestInit) => {
    if (new Headers(init.headers).get("cookie") !== "dokploy=alice") return new Response(null, { status: 401 });
    if (url.endsWith("/api/project.all")) return Response.json([]);
    if (url.endsWith("/api/user.get")) return Response.json({ role, userId: "alice", organizationId: "org" });
    throw new Error("Unexpected request");
  });
  vi.stubGlobal("fetch", upstream);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("vertical stacks API", () => {
  it("authenticates both routes before catalog access or input validation", async () => {
    cookie = "switchyard_session=forged";
    expect((await list("?category=invalid")).status).toBe(401);
    expect((await configure(null)).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rechecks privileges for blueprint requests even after a successful catalog read", async () => {
    const catalog = await list();
    expect(catalog.headers.get("cache-control")).toContain("no-store");
    const data = await catalog.json();
    expect(data.canConfigure).toBe(true);
    expect(data.stacks).toHaveLength(10);
    role = "member";
    expect((await (await list()).json()).canConfigure).toBe(false);
    const denied = await configure({ id: data.stacks[0].id }, { "x-role": "owner" });
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain("compose");
  });

  it("rejects cross-site blueprint requests", async () => {
    const response = await configure({ id: VERTICAL_STACKS[0].id }, { origin: "https://other.test" });
    expect(response.status).toBe(403);
  });

  it("combines category and search without exposing private service fields", async () => {
    role = "member";
    const stack = VERTICAL_STACKS[0];
    const response = await list(`?category=${stack.category}&q=${encodeURIComponent(stack.name)}`);
    expect(response.status).toBe(200);
    const { stacks } = await response.json();
    expect(stacks).toHaveLength(1);
    expect(stacks[0].id).toBe(stack.id);
    for (const service of stacks[0].services) {
      expect(service).not.toHaveProperty("environment");
      expect(service).not.toHaveProperty("healthcheck");
    }
  });

  it.each(["?category=__proto__", "?category=Home&category=Business", "?q=a&q=b", "?q=" + "a".repeat(129)])(
    "rejects malformed filters %s",
    async (query) => expect((await list(query)).status).toBe(400),
  );

  it.each(["admin", "owner"])("returns a complete blueprint for %s with secrets left as references", async (privilege) => {
    role = privilege;
    const { id, env } = VERTICAL_STACKS[0];
    const response = await configure({ id, values: {} });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const result = await response.json();
    expect(result).toEqual(buildBlueprint(id, {}));
    for (const field of env.filter((item) => item.secret)) {
      expect(result.environment).not.toHaveProperty(field.name);
    }
  });

  it("prevents even an owner from relaxing the law firm's local model policy", async () => {
    const id = "law-firm";
    expect((await configure({ id, hardLocalAiOnly: false })).status).toBe(400);
    const attemptedOverride = await configure({ id, values: { OLLAMA_BASE_URL: "https://external.test" } });
    expect(attemptedOverride.status).toBe(400);
    expect(await attemptedOverride.text()).not.toContain("external.test");
    const authorized = await configure({ id });
    expect(authorized.status).toBe(200);
    expect((await authorized.json()).compose).toContain("http://ollama:11434");
  });

  it("never reflects submitted credentials, unknown keys or invalid stack IDs in errors", async () => {
    const { id, env } = VERTICAL_STACKS[0];
    const secret = env.find((item) => item.secret)!;
    const canary = "should-not-be-returned";
    for (const input of [
      { id, values: { [secret.name]: canary } },
      { id, values: { ["__proto__"]: { polluted: canary } } },
      { id, values: { SECRET_UNKNOWN: canary } },
      { id, command: canary },
      { id: `../../${canary}` },
      { id: [canary] },
      { id, values: [canary] },
      null,
    ]) {
      const response = await configure(input);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(canary);
    }
    expect({}).not.toHaveProperty("polluted");
  });
});
