import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "sealed" }) }) }));
vi.mock("next/navigation", () => ({ redirect: () => { throw new Error("Login required"); }, unstable_rethrow: () => {} }));
vi.mock("./session", () => ({ SESSION_COOKIE: "test-session", openSession: () => ({ dokployCookie: "current-user-session" }) }));
vi.mock("./docker", () => ({}));

import { deployTemplate } from "./dokploy";

const PUBLIC = "shop-n8n-1a2b3c-203-0-113-5.sslip.io";
let app: { env: string; composeFile: string; domains: Record<string, unknown>[]; mounts: Record<string, unknown>[] };
let refuse = "";
const saved: Record<string, Record<string, unknown>[]> = {};

const page = (domainId: string, host: string, more = {}) =>
  ({ domainId, host, port: 5678, path: "/", https: false, certificateType: "none", serviceName: "n8n", ...more });

beforeEach(() => {
  refuse = "";
  for (const name of Object.keys(saved)) delete saved[name];
  app = {
    env: `N8N_HOST=${PUBLIC}`, composeFile: "services:\n  n8n:\n    environment:\n      - WEBHOOK_URL=https://${N8N_HOST}/\n",
    domains: [page("d1", PUBLIC)], mounts: [{ mountId: "m1", type: "file", filePath: "app.conf", content: `url = "https://${PUBLIC}"` }],
  };
  vi.stubEnv("SWITCHYARD_HOST_IP", "");
  vi.stubEnv("SWITCHYARD_APPS_PORT", "8080");
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(url);
    const call = pathname.replace("/api/", "");
    if (call === refuse) return new Response("{}", { status: 403 });
    if (init?.method === "POST") (saved[call] ??= []).push(JSON.parse(String(init.body)));
    if (call === "compose.deployTemplate") return Response.json({ composeId: "c1" });
    if (call === "project.all") return Response.json([{ projectId: "p1", environments: [{ environmentId: "e1", compose: [{ composeId: "c1" }] }] }]);
    if (call === "compose.one") return Response.json({ composeId: "c1", name: "n8n", ...app });
    if (call === "domain.one") return Response.json(app.domains.find(({ domainId }) => domainId === searchParams.get("domainId")));
    return Response.json({});
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const pages = () => (saved["domain.update"] ?? []).map(({ domainId, host, https, certificateType }) => ({ domainId, host, https, certificateType }));
const composeFile = () => (saved["compose.update"] ?? []).findLast((body) => "composeFile" in body)?.composeFile;

test("on a Mac or Windows computer an app from the catalogue opens on this computer, and knows its address", async () => {
  await expect(deployTemplate("n8n", "e1", new Set())).resolves.toBe("c1");
  expect(pages()).toEqual([{ domainId: "d1", host: "n8n.localhost", https: false, certificateType: "none" }]);
  expect(saved["compose.saveEnvironment"]).toEqual([{ composeId: "c1", env: "N8N_HOST=n8n.localhost" }]);
  expect(composeFile()).toContain("WEBHOOK_URL=http://${N8N_HOST}:8080/");
  expect(saved["mounts.update"]).toEqual([{ mountId: "m1", content: 'url = "http://n8n.localhost:8080"' }]);
});

test("a name that is taken gets four letters more", async () => {
  await deployTemplate("n8n", "e1", new Set(["n8n.localhost"]));
  expect(pages()[0].host).toMatch(/^n8n-[a-z0-9]{4}\.localhost$/);
});

test("several pages of one app get different addresses, names in front stay, and an address of no page becomes the first one", async () => {
  const [second, stray] = [PUBLIC.replace("1a2b3c", "aaaaaa"), PUBLIC.replace("1a2b3c", "bbbbbb")];
  app.domains = [page("d1", `api.${PUBLIC}`), page("d2", `www.${PUBLIC}`, { https: true }), page("d3", second), page("d4", second.replace("aaaaaa", "cccccc"))];
  app.env = `A=https://api.${PUBLIC}\nB=${second}\nC=https://${stray}`;
  await deployTemplate("n8n", "e1", new Set());
  const [api, www, third, fourth] = pages();
  expect([api.host, www.host, www.https, third.host]).toEqual(["api.n8n.localhost", "www.n8n.localhost", false, "n8n-n8n.localhost"]);
  expect(fourth.host).toMatch(/^n8n-n8n-[a-z0-9]{4}\.localhost$/);
  expect(saved["compose.saveEnvironment"][0].env).toBe("A=http://api.n8n.localhost:8080\nB=n8n-n8n.localhost\nC=http://n8n.localhost:8080");
});

test("on a server in a home the address stays, but links don't promise a certificate that nobody can have", async () => {
  const home = PUBLIC.replace("203-0-113-5", "192-168-1-20");
  app.env = `N8N_HOST=${home}\nURL=https://${home}`;
  app.domains = [page("d1", home)];
  app.mounts = [];
  vi.stubEnv("SWITCHYARD_HOST_IP", "192.168.1.20");
  vi.stubEnv("SWITCHYARD_APPS_PORT", "");
  await deployTemplate("n8n", "e1");
  expect(pages()).toEqual([]);
  expect(saved["compose.saveEnvironment"][0].env).toBe(`N8N_HOST=${home}\nURL=http://${home}`);
  expect(composeFile()).toContain("WEBHOOK_URL=http://${N8N_HOST}/");
});

test("on a server on the internet everything stays, and only an address that has changed since is replaced", async () => {
  vi.stubEnv("SWITCHYARD_HOST_IP", "203.0.113.5");
  await deployTemplate("n8n", "e1");
  expect(Object.keys(saved)).toEqual(["compose.deployTemplate", "compose.update"]);
  vi.stubEnv("SWITCHYARD_HOST_IP", "203.0.113.99");
  await deployTemplate("n8n", "e1");
  const now = PUBLIC.replace("113-5", "113-99");
  expect(pages()).toMatchObject([{ host: now }]);
  expect(saved["compose.saveEnvironment"]).toEqual([{ composeId: "c1", env: `N8N_HOST=${now}` }]);
  expect(saved["mounts.update"]).toEqual([{ mountId: "m1", content: `url = "https://${now}"` }]);
  expect(composeFile()).toBeUndefined();
});

test("saved data of a database stays in a volume, also when the address can't be changed", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  refuse = "compose.saveEnvironment";
  app.composeFile = "services:\n  db:\n    volumes:\n      - ../files/db:/var/lib/postgresql/data\n";
  await expect(deployTemplate("n8n", "e1")).resolves.toBe("c1");
  expect(composeFile()).not.toContain("../files/db");
  expect(warn).toHaveBeenCalled();
});
