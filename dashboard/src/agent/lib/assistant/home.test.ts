import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { DEFAULT_SETTINGS } from "../core/settings";
import { DEFAULT_OPTIONS } from "../models/options";
import type { ActiveBrain } from "../models/types";
import { characterOf, configOf, homeFiles, toolsFor } from "./home";

const brain = (speaks: ActiveBrain["speaks"]): ActiveBrain => ({ id: "openai", label: "A from B", local: false, model: "a-1", speaks, contextLength: 200_000, vision: true, options: DEFAULT_OPTIONS });
const engine = { api: "api-key", session: "session-key" };
const home = (one: ActiveBrain | null) => ({ settings: DEFAULT_SETTINGS.assistant, brain: one, timezone: "Europe/Berlin" });

describe("which brain the engine is told to use", () => {
  it("gives a local model and a plan the same tools, step budget and instructions", () => {
    const local = { ...brain("chat"), id: "local" as const, local: true };
    const plan = { ...brain("codex"), id: "chatgpt" as const };
    const tools = ["terminal", "file", "code_execution", "skills", "todo", "delegation", "switchyard"];
    for (const model of [local, plan]) {
      expect(configOf(home(model))).toMatchObject({ agent: { max_turns: 90 }, platform_toolsets: { cli: tools, api_server: tools, cron: ["switchyard"] } });
      expect(toolsFor(model, true)).toEqual([...tools, "web"]);
      const basic = { ...model, options: { ...DEFAULT_OPTIONS, tools: "basic" as const, turns: 120 } };
      expect(configOf(home(basic))).toMatchObject({ agent: { max_turns: 120 }, platform_toolsets: { cli: ["switchyard"] } });
      expect(characterOf(DEFAULT_SETTINGS.assistant, basic)).not.toContain("# Your own computer");
    }
    expect(characterOf(DEFAULT_SETTINGS.assistant, local)).toEqual(characterOf(DEFAULT_SETTINGS.assistant, plan));
  });

  it("is always the relay behind the door, spoken to in the brain's own way", () => {
    const way = (speaks: ActiveBrain["speaks"]) => { const { base_url, api_mode } = configOf(home(brain(speaks))).model as Record<string, string>; return [base_url, api_mode]; };
    expect(way("chat")).toEqual(["http://switchyard-door:8080/v1", undefined]);
    expect(way("responses")).toEqual(["http://switchyard-door:8080/v1", "codex_responses"]);
    expect(way("codex")).toEqual(["http://switchyard-door:8080/codex", "codex_responses"]);
    expect(way("anthropic")).toEqual(["http://switchyard-door:8080/anthropic", "anthropic_messages"]);
    expect(configOf(home(brain("chat"))).model).toMatchObject({ provider: "custom", default: "a-1", context_length: 200_000, supports_vision: true });
    expect(configOf(home(null)).model).toMatchObject({ default: "none" });
  });

  it.each(["codex", "responses"] as const)("keeps %s on Responses at the internal door with a named Hermes provider", (speaks) => {
    const plan = { ...brain(speaks), model: "gpt-6.3-astra", id: speaks === "codex" ? "chatgpt" as const : "openai" as const };
    const files = homeFiles({ ...home(plan), token: "door-token", engine });
    const config = JSON.parse(String(files.find(file => file.path === "config.yaml")!.content));
    const base_url = `http://switchyard-door:8080/${speaks === "codex" ? "codex" : "v1"}`;
    expect(config.model).toMatchObject({
      provider: "custom:switchyard", default: plan.model, base_url, api_mode: "codex_responses", api_key: "${SWITCHYARD_DOOR_TOKEN}",
    });
    expect(config.providers).toEqual({
      switchyard: { base_url, api_mode: "codex_responses", key_env: "SWITCHYARD_DOOR_TOKEN" },
    });
  });

  it("leaves Chat Completions and Anthropic independent of the Responses endpoint", () => {
    for (const model of [brain("chat"), brain("anthropic"), null]) {
      const config = configOf(home(model));
      expect(config.model).toMatchObject({ provider: "custom" });
      expect(config).not.toHaveProperty("providers");
    }
  });

  it("only believes it can look at pictures if that brain can", () => {
    const told = (vision: boolean) => homeFiles({ ...home({ ...brain("chat"), vision }), token: "t", engine }).find(({ path }) => path === "SOUL.md")!.content;
    expect(told(true)).toContain("read_owner_file reads it by its name. Pictures you see yourself, without a tool.\n");
    expect(told(false)).toContain("read_owner_file reads it by its name.\n");
  });

  it("lets it send helpers, but not a crowd of them, and none for ever", () => {
    expect(configOf(home(brain("chat"))).delegation).toEqual({ max_concurrent_children: 4, max_tasks_per_call: 12, max_iterations: 60 });
  });

  it("doesn't write down what is said to it", () => {
    expect(configOf(home(brain("chat"))).logging).toEqual({ level: "ERROR" });
  });

  it("knows no key but the one for the door and those of its engine, and nobody else can read these", () => {
    const files = homeFiles({ ...home(brain("codex")), token: "door-token", engine });
    expect(files.filter(({ content }) => /door-token|api-key|session-key/.test(String(content)))).toEqual([
      { path: ".env", content: "SWITCHYARD_DOOR_TOKEN=door-token\n", mode: 0o400 },
      { path: "start.env", content: "API_SERVER_KEY=api-key\nHERMES_DASHBOARD_SESSION_TOKEN=session-key\n", mode: 0o400 },
    ]);
    expect((configOf(home(brain("codex"))).model as Record<string, string>).api_key).toBe("${SWITCHYARD_DOOR_TOKEN}");
  });
});
