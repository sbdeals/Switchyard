import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
/** What was done with Docker, in its order. */
const did = vi.hoisted(() => [] as string[]);
const docker = vi.hoisted(() => ({ isNew: false, isEnding: false, boxes: [] as import("../containers").Box[], files: [] as import("../containers").BoxFile[] }));
vi.mock("../containers", async () => {
  const { Refusal } = await import("../core/route");
  const does = (what: string) => async (name: unknown) => { did.push(`${what} ${typeof name === "string" ? name : (name as { name: string }).name}`); };
  return {
    CORE_NETWORK: "switchyard-core", ownContainer: async () => null, dashboardAddress: async () => "http://dashboard",
    ensureNetwork: async (name: string, { closed, who }: { closed: boolean; who: string }) => { did.push(`network ${name} ${closed ? "closed" : "open"}`); if (!docker.isNew) throw new Refusal(`${who} needs Docker 28 or newer.`); },
    ensureCoreNetwork: async () => {}, ensureImage: does("fetch"), stopBox: does("stop"), runInBox: async () => ({ code: 0 }),
    putFiles: async (_name: string, files: typeof docker.files) => { docker.files.push(...files); },
    // The rest of the way needs an engine that answers.
    ensureBox: async (box: (typeof docker.boxes)[number]) => {
      docker.boxes.push(box);
      if (box.name !== "switchyard-assistant") return;
      if (!docker.isEnding) throw new Refusal("Far enough.");
      docker.isEnding = false;
    },
    addressOf: async () => null, boxState: async () => null,
  };
});

import { closeDb } from "../core/db";
import { changeSettings } from "../core/settings";
import { bringAssistant, listenToRuntime, runtimeProblem } from "./runtime";
import { tokenFor } from "./tokens";

beforeEach(() => { vi.stubEnv("SWITCHYARD_SESSION_SECRET", "a secret of the tests"); did.length = 0; docker.isNew = docker.isEnding = false; docker.boxes.length = docker.files.length = 0; vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { closeDb(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("fetches nothing and runs nothing while its computer can't be closed, and says why once", async () => {
  changeSettings("assistant", { on: true });
  const states: object[] = [];
  listenToRuntime({ onEvent: () => {}, onState: (state) => states.push(state) });
  await expect(bringAssistant()).rejects.toThrow("The assistant needs Docker 28 or newer.");
  // Docker starts both by itself after a restart, and the owner couldn't remove a network that is in use.
  expect(did).toEqual(["network switchyard-assistant closed", "stop switchyard-assistant", "stop switchyard-door"]);
  expect(states).toEqual([{ awake: false, problem: "The assistant needs Docker 28 or newer." }]);
  expect(runtimeProblem()).toBe("The assistant needs Docker 28 or newer.");
  await expect(bringAssistant()).rejects.toThrow("needs Docker 28");
  expect(console.error).toHaveBeenCalledTimes(1);
});

it("keeps the keys of the assistant where only the assistant can read them, and gives its helpers a home and a shared folder", async () => {
  docker.isNew = true;
  changeSettings("assistant", { on: true });
  await expect(bringAssistant()).rejects.toThrow("Far enough.");
  const [door, box] = docker.boxes;
  // What a box has in its environment, every program in there gets, whoever runs it.
  for (const name of ["door", "helper", "api", "session"] as const) expect(JSON.stringify([door, box]), name).not.toContain(tokenFor(name));
  expect(door.env!.TOOLS_KEY_HASH).toMatch(/^[0-9a-f]{64}$/);
  expect(door.env!.CODER_PROXY_SOCKET).toBe("/coder-proxy/web.sock");
  expect(door.volumes!["switchyard-assistant-proxy"]).toBe("/coder-proxy");
  expect(door.first).toEqual([{ path: "/coder-proxy/", content: "", mode: 0o755, owner: 1000 }]);
  expect(box.volumes).not.toHaveProperty("switchyard-assistant-proxy");
  const written = Object.fromEntries(docker.files.map(({ path, mode, owner, content }) => [path, { mode, owner, content }]));
  expect(written["/assistant/"]).toMatchObject({ mode: 0o700, owner: 10_000 });
  expect(written["/assistant/.env"]).toMatchObject({ mode: 0o400, owner: 10_000 });
  expect(written["/assistant/start.env"]).toMatchObject({ mode: 0o400, owner: 10_000, content: expect.stringContaining(tokenFor("api")) });
  expect(written["/assistant/passwd"]).toMatchObject({ mode: 0o444, content: expect.stringMatching(/^helper:x:10001:10001::\/home\/helper:/m) });

  expect(box).toMatchObject({ user: "10000:10000", groups: ["10002"], readOnly: true, tmpfs: { "/tmp": expect.stringMatching(/^uid=10000,.*mode=700,/) } });
  expect(box.volumes).toMatchObject({ "switchyard-assistant-helpers": "/home/helper", "switchyard-assistant-config": "/etc/hermes:ro" });
  expect(box.files!.filter(({ write }) => write).map(({ volume, file, at }) => `${volume}/${file} ${at}`)).toEqual([
    "switchyard-assistant-data/workspace /opt/data/workspace", "switchyard-assistant-data/workspace /workspace",
  ]);
  expect(box.first).toEqual([
    { path: "/opt/data/", content: "", mode: 0o700, owner: 10_000 },
    { path: "/opt/data/workspace/", content: "", mode: 0o2775, owner: 10_000, group: 10_002 },
    { path: "/home/helper/", content: "", mode: 0o700, owner: 10_001 },
  ]);
});

it("starts its computer again if that still ran when it was looked at, but was just ending", async () => {
  docker.isNew = docker.isEnding = true;
  changeSettings("assistant", { on: true });
  await expect(bringAssistant()).rejects.toThrow("Far enough.");
  expect(docker.boxes.map(({ name }) => name)).toEqual(["switchyard-door", "switchyard-assistant", "switchyard-assistant"]);
});

it("gives Docker nothing of the engine's log, which quotes what programs answered and would outlive the conversation", async () => {
  docker.isNew = true;
  changeSettings("assistant", { on: true });
  await expect(bringAssistant()).rejects.toThrow("Far enough.");
  expect(docker.boxes[1].command).toEqual(["gateway", "run", "--quiet"]);
});
