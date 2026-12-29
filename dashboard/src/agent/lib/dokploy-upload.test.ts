import { afterEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "test-session" }) }) }));
vi.mock("./session", () => ({ SESSION_COOKIE: "test-session", openSession: () => ({ dokployCookie: "test-cookie" }) }));

import { createUploadApplication, deployUpload } from "./dokploy";

afterEach(() => vi.unstubAllGlobals());

it("makes an app whose code is uploaded, tells it its port, and sends the code as a form that Dokploy can read", async () => {
  const asked: { path: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit = {}) => {
    const path = new URL(input).pathname.replace("/api/", "");
    asked.push({ path, init });
    if (path === "application.create") return Response.json({ applicationId: "app-1" });
    if (path === "project.all") return Response.json([{ projectId: "p", name: "Shop", environments: [{ environmentId: "env-1", name: "production", applications: [{ applicationId: "app-1" }] }] }]);
    if (path === "application.one") return Response.json({ applicationId: "app-1", appName: "shop-1", sourceType: "drop", env: "", buildArgs: null, buildSecrets: null, createEnvFile: false, replicas: 1, domains: [], serverId: null });
    return Response.json(true);
  }));
  expect(await createUploadApplication("Shop", "env-1")).toBe("app-1");
  expect(JSON.parse(String(asked.find(({ path }) => path === "application.update")!.init.body))).toEqual({ applicationId: "app-1", sourceType: "drop" });

  await deployUpload("app-1", Buffer.from("PK the code"), 8080);
  const [saved, sent] = ["application.saveEnvironment", "application.dropDeployment"].map((wanted) => asked.findIndex(({ path }) => path === wanted));
  expect(JSON.parse(String(asked[saved].init.body)).env).toMatch(/^PORT=8080 /);
  expect(saved).toBeLessThan(sent);
  const { init } = asked[sent];
  // With a type of ours the line between the parts would be missing.
  expect(Object.keys(init.headers ?? {}).map((name) => name.toLowerCase())).not.toContain("content-type");
  const form = await new Response(init.body).formData();
  expect(form.get("applicationId")).toBe("app-1");
  const zip = form.get("zip") as File;
  expect([zip.name, zip.type, await zip.text()]).toEqual(["source.zip", "application/zip", "PK the code"]);
  expect(init.redirect).toBe("error");
});
