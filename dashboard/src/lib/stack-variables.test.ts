import { afterEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "session" }) }) }));
vi.mock("./session", () => ({
  SESSION_COOKIE: "session", openSession: () => ({ dokployCookie: "test-user-session" }),
}));
vi.mock("./docker", () => ({}));

import { composeAction, saveComposeEnvironment } from "./dokploy";
import { readReferenceEnvironment } from "./reference-environment";

afterEach(() => vi.unstubAllGlobals());

// A deployment reads the variables, fills in the links and saves them again.
it.each(["deploy", "redeploy"] as const)("keeps a stack's variables that are saved while a %s fills in the links", async (action) => {
  let env = "PASSWORD=${{Postgres.PGPASSWORD}}";
  let password = "first";
  const saved: string[] = [];
  let slow: Promise<void> | undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const procedure = new URL(url).pathname.replace("/api/", "");
    switch (procedure) {
      case "project.all": return Response.json([{ projectId: "project-1", environments: [{
        environmentId: "environment-1", compose: [{ composeId: "stack-1" }], postgres: [{ postgresId: "db-1" }],
      }] }]);
      case "environment.one": return Response.json({ env: "" });
      case "compose.one": {
        const answer = { name: "Stack", appName: "stack", env };
        await slow;
        return Response.json(answer);
      }
      case "postgres.one": return Response.json({
        name: "Postgres", appName: "postgres", env: null, databaseUser: "user", databaseName: "db", databasePassword: password,
      });
      case "compose.saveEnvironment":
        ({ env } = JSON.parse(String(init.body)));
        saved.push(readReferenceEnvironment(env));
        return Response.json({});
      default: return Response.json({});
    }
  }));
  await saveComposeEnvironment("stack-1", env);
  password = "second"; // So the deployment has something to save.

  let release!: () => void;
  slow = new Promise((resolve) => { release = resolve; });
  const deploy = composeAction("stack-1", action);
  await new Promise((resolve) => setTimeout(resolve, 50)); // It has read the old text.
  slow = undefined;
  const save = saveComposeEnvironment("stack-1", "PASSWORD=${{Postgres.PGPASSWORD}}\nTOKEN=new");
  await new Promise((resolve) => setTimeout(resolve, 100)); // Enough time for a save that doesn't wait.
  release();
  await Promise.all([deploy, save]);
  expect(saved.at(-1)).toBe("PASSWORD=${{Postgres.PGPASSWORD}}\nTOKEN=new");
  expect(readReferenceEnvironment(env)).toBe(saved.at(-1));
  expect(env).toContain("second");
});
