import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../core/owner", () => ({ ownerOrRefusal: async () => ({ name: "Ada" }) }));
vi.mock("../assistant/change", () => ({ settle: vi.fn(async () => {}) }));
vi.mock("./local", () => ({ follow: vi.fn(), forgetWords: vi.fn() }));
vi.mock("./engines", () => ({ findEngine: async () => null }));
vi.mock("./machine", () => ({ lookAtMachine: async () => ({ total: null, free: null, disk: null }), describeMachine: () => "This computer." }));
import { GET, PATCH } from "@/app/api/agent/brain/route";
import { settle } from "../assistant/change";
import { characterOf, configOf, screen } from "../assistant/home";
import { changeSettings, DEFAULT_SETTINGS, getSettings } from "../core/settings";
import { chosenBrain } from "./brain";
import { fit } from "./dialects";
import { forgetWords } from "./local";
import { DEFAULT_OPTIONS } from "./options";
import type { BrainInfo, Chosen } from "./types";

const path = "http://localhost/api/agent/brain";
const active = async () => ((await (await GET(new Request(path))).json()) as BrainInfo).active!;
const save = (options: object) => PATCH(new Request(path, { method: "PATCH", body: JSON.stringify({ options }) }));
const local: Chosen = { model: "own-x", name: "X", engine: "own", contextLength: 65_536, maxOutput: 4096, price: null, vision: true };

beforeEach(() => {
  vi.clearAllMocks();
  changeSettings("brain", { ...DEFAULT_SETTINGS.brain, id: "local", model: local.model, choices: { local } });
});

it("applies a saved model's settings to the assistant and relay without affecting another model", async () => {
  const { key, options } = await active();
  expect(options).toEqual(DEFAULT_OPTIONS);
  const custom = { turns: 155, tools: "basic", reasoning: "high", hints: true, output: 18_000 };
  expect((await save({ key, ...custom })).status).toBe(200);
  expect((await active()).options).toEqual(custom);
  expect(settle).toHaveBeenCalledOnce();
  expect(forgetWords).toHaveBeenCalledOnce();
  const brain = chosenBrain()!;
  expect(configOf({ brain, settings: DEFAULT_SETTINGS.assistant, timezone: "UTC" }))
    .toMatchObject({ agent: { max_turns: 155 }, platform_toolsets: { cli: ["switchyard"] } });
  expect(fit(brain, {}, null)).toMatchObject({ max_tokens: 18_000, reasoning_effort: "high" });
  changeSettings("brain", { model: "own-y", choices: { local: { ...local, model: "own-y" } } });
  expect(chosenBrain()!.options).toEqual(DEFAULT_OPTIONS);
  expect((await save({ key, ...DEFAULT_OPTIONS })).status).toBe(409);
  changeSettings("brain", { model: local.model, choices: { local } });
  expect(chosenBrain()!.options).toEqual(custom);
  expect((await save({ key, ...DEFAULT_OPTIONS })).status).toBe(200);
  expect(chosenBrain()!.options).toEqual(DEFAULT_OPTIONS);
});

it("rejects invalid controls and never accepts permission changes here", async () => {
  const { key } = await active();
  for (const over of [{ tools: "other" }, { reasoning: "forced" }, { turns: 0 }, { turns: 2.5 }, { hints: 1 }, { output: -2 }, { care: "final" }]) {
    expect((await save({ key, ...DEFAULT_OPTIONS, ...over })).status).toBe(400);
  }
  expect(getSettings("brain").options).toEqual({});
  expect(settle).not.toHaveBeenCalled();
});

it("previews just the active assistant and screen instructions, even when notes are enabled", async () => {
  const settings = changeSettings("assistant", { name: "April", ownerName: "Ada" });
  changeSettings("memory", { enabled: true, memories: [{ id: "one", kind: "notes", text: "Private note" }] });
  const { key, instructions } = await active();
  expect(instructions).toBe([characterOf(settings, chosenBrain()).trim(), screen(settings)].join("\n\n"));
  expect(instructions).toContain("# Your own computer");
  expect(instructions).not.toMatch(/Private note|SWITCHYARD_DOOR_TOKEN|API_SERVER_KEY/);
  expect((await save({ key, ...DEFAULT_OPTIONS, tools: "basic" })).status).toBe(200);
  expect((await active()).instructions).not.toContain("# Your own computer");
});
