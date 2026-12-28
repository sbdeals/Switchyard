import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/core/owner", () => ({ ownerOrRefusal: async () => ({ email: "ada@example.test", name: "Ada", role: "owner" }) }));
const keeper = vi.hoisted(() => vi.fn(async (_path: string, _body: object, send: () => Promise<unknown>) => send()));
vi.mock("@/agent/lib/walls/keeper", () => ({ keeper }));
const noteWhatIsDeployed = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/agent/lib/dokploy", () => ({ noteWhatIsDeployed }));
vi.mock("@/agent/lib/walls/projects", () => ({ readSaved: async () => ({ name: "shop" }) }));
import { listActivity } from "@/agent/lib/core/activity";
import { all, closeDb } from "@/agent/lib/core/db";
import { Refusal } from "@/agent/lib/core/route";
import { POST } from "./route";

const ask = async (body: unknown) => {
  const response = await POST(new Request("http://switchyard.test/api/agent/walls/place", { method: "POST", body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
};

beforeEach(() => { vi.stubEnv("SWITCHYARD_DB", ":memory:"); keeper.mockClear(); noteWhatIsDeployed.mockClear(); });
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

it("does for the app what every start from here does first, and starts nothing itself", async () => {
  expect(await ask({ application: "app1" })).toEqual({ status: 200, body: { ready: true } });
  expect(keeper).toHaveBeenCalledExactlyOnceWith("application.dropDeployment", { applicationId: "app1" }, expect.any(Function));
});

it("notes what goes online, so that the app doesn't seem to have changes that wait", async () => {
  keeper.mockImplementationOnce(async (_path, _body, send) => {
    expect(noteWhatIsDeployed).not.toHaveBeenCalled();
    return send();
  });
  await ask({ application: "app1" });
  expect(noteWhatIsDeployed).toHaveBeenCalledExactlyOnceWith("application", "app1");
});

it("knows from then on whose deployment comes next", async () => {
  await ask({ application: "app1" });
  expect(listActivity()).toMatchObject([{ actor: { kind: "owner", name: "ada@example.test" }, title: "Put shop online", target: { id: "app1" } }]);
  expect(all("SELECT service_id, title, entry_id FROM deployments")).toEqual([{ service_id: "app1", title: "Manual deployment", entry_id: listActivity()[0].id }]);
});

it("says why the app may not start now", async () => {
  keeper.mockRejectedValueOnce(new Refusal("The wall around this project is changing right now, which takes a minute. Try again after that.", 409));
  expect(await ask({ application: "app1" })).toEqual({ status: 409, body: { error: expect.stringMatching(/^The wall around this project/) } });
  expect(noteWhatIsDeployed).not.toHaveBeenCalled();
  expect(listActivity()).toEqual([]);
});

it.each([{}, { application: "" }, { application: 7 }])("wants to know which app: %j", async (body) => {
  expect((await ask(body)).status).toBe(400);
  expect(keeper).not.toHaveBeenCalled();
});
