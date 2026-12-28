import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const fake = vi.hoisted(() => ({ deployments: {} as Record<string, string[]>, runs: {} as Record<string, { running: number; wanted: number }> }));
vi.mock("../dokploy", () => ({ quietly: async (path: string) => ({ deployments: (fake.deployments[path.split("=")[1]] ?? []).map((status, i) => ({ status, createdAt: `2026-12-${20 - i}` })) }) }));
vi.mock("../docker-tasks", () => ({ readRunState: async ({ appName }: { appName: string }) => fake.runs[appName] ?? { running: 0, wanted: 0 } }));
import { updating, type App } from "./projects";

const app = (kind: App["kind"], appName: string, more: Partial<App> = {}): App => ({ kind, id: appName, name: appName, appName, busy: true, remote: false, ...more });
const names = async (...apps: App[]) => (await updating(apps)).map(({ appName }) => appName);

describe("what is being updated right now", () => {
  it("an app: its list of updates knows, also when Dokploy was cut off and goes on calling it busy", async () => {
    fake.deployments = { a: ["running", "done"], b: ["queued"], c: ["error", "running"] };
    expect(await names(app("application", "a"), app("compose", "b"), app("application", "c"), app("application", "a", { busy: false }), app("application", "a", { remote: true }))).toEqual(["a", "b"]);
  });

  it("a database has no such list, so Docker says whether it is on its way", async () => {
    fake.runs = { starts: { running: 0, wanted: 1 }, runs: { running: 1, wanted: 1 }, off: { running: 0, wanted: 0 } };
    expect(await names(app("postgres", "starts"), app("postgres", "runs"), app("mongo", "off"), app("redis", "gone"))).toEqual(["starts"]);
  });
});
