import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import type { Brain } from "./brain";
import { fit, longNames } from "./dialects";
import { DEFAULT_OPTIONS } from "./options";

const brain = (over: Partial<Brain>): Brain => ({
  id: "openrouter", model: "the/model", name: "Model", label: "Model", local: false, speaks: "chat", contextLength: 200_000, maxOutput: 8_000, vision: true, options: DEFAULT_OPTIONS, price: null, ...over,
});
const tool = { type: "function", function: { name: "list_apps", description: "", parameters: {} } };

describe("the common way", () => {
  const asked = { model: "x", messages: [{ role: "user", content: "Hi" }], tools: [tool], tool_choice: "auto", stream: true, stream_options: { include_usage: true }, reasoning_effort: "medium" };

  it("asks the owner's model, counts, and lowers the longest answer to what the model can write", () => {
    expect(fit(brain({}), { ...asked, max_tokens: 65_536 }, null)).toEqual({ ...asked, model: "the/model", max_tokens: 8_000 });
    expect(fit(brain({}), { ...asked, max_tokens: 100 }, null).max_tokens).toBe(100);
    expect(fit(brain({}), { ...asked, max_completion_tokens: 9_000 }, null)).toMatchObject({ max_completion_tokens: 8_000 });
    expect(fit(brain({}), asked, null)).not.toHaveProperty("max_tokens");
    // What is left of the owner's limit counts as well.
    expect(fit(brain({}), asked, 1_200)).toMatchObject({ max_tokens: 1_200 });
    expect(fit(brain({ maxOutput: null }), { ...asked, max_tokens: 9_999 }, null).max_tokens).toBe(9_999);
  });

  it("leaves out everything that costs extra, asks another model, or lets somebody else read along", () => {
    const more = { models: ["dear/one"], route: "fallback", plugins: [{ id: "web" }], web_search_options: {}, service_tier: "priority", provider: { sort: "price" }, transforms: [], user: "me", metadata: {}, store: true, n: 5 };
    expect(fit(brain({}), { ...asked, ...more, tools: [tool, { type: "openrouter:web_search" }] }, null)).toEqual({ ...asked, model: "the/model" });
  });

  it.each(["own", "ollama", "lmstudio", "docker"] as const)("only sends a reasoning override and output cap to %s when selected", (engine) => {
    const local = brain({ id: "local", local: true, model: "switchyard/x", engine, maxOutput: null });
    expect(fit(local, asked, null)).toEqual({ model: "switchyard/x", messages: asked.messages, tools: [tool], stream: true, stream_options: { include_usage: true } });
    const options = { ...DEFAULT_OPTIONS, reasoning: "high" as const, output: 20_000 };
    expect(fit({ ...local, options }, { ...asked, tool_choice: "none" }, null)).toMatchObject({ reasoning_effort: "high", max_tokens: 20_000, tool_choice: "none" });
    expect(fit({ ...local, options }, { ...asked, max_tokens: 100 }, null).max_tokens).toBe(100);
    expect(fit({ ...local, options: { ...options, reasoning: "none" } }, asked, null).reasoning_effort).toBe("none");
    expect(fit(brain({ id: "custom" }), asked, null)).not.toHaveProperty("reasoning_effort");
  });

  it("calls our tools as our texts do, and gives the assistant's engine its own names back", async () => {
    const named = (name: string) => ({ type: "function", function: { name, description: "Then call read_logs." } });
    const call = (name: string) => ({ id: "1", type: "function", function: { name, arguments: '{"name":"read_logs"}' } });
    const talk = (start: string) => ({ tools: [named(`${start}read_logs`), named("memory")], messages: [{ role: "assistant", content: "", tool_calls: [call(`${start}read_logs`)] }, { role: "tool", tool_call_id: "1", content: `<result source="${start}read_logs">` }] });
    expect(fit(brain({}), talk("mcp__switchyard__"), null)).toEqual({ model: "the/model", ...talk("") });

    const answer = (start: string) => [call(`${start}read_logs`), call("memory"), call("terminal")].map((one) => `data: ${JSON.stringify({ choices: [{ delta: { content: "“read_logs”", tool_calls: [one] } }] })}\n\n`).join("");
    // In pieces that end in the middle of a name, and of a letter.
    const bytes = new TextEncoder().encode(answer(""));
    const pieces = new ReadableStream<Uint8Array>({ start(out) { for (let at = 0; at < bytes.length; at += 7) out.enqueue(bytes.slice(at, at + 7)); out.close(); } });
    expect(await new Response(pieces.pipeThrough(longNames(talk("mcp__switchyard__").tools))).text()).toBe(answer("mcp__switchyard__"));
  });

  it("wants the numbers with every answer", () => {
    expect(fit(brain({}), { model: "x", messages: [], stream: true }, null).stream_options).toEqual({ include_usage: true });
    expect(fit(brain({}), { model: "x", messages: [] }, null)).not.toHaveProperty("stream_options");
  });
});

describe("Anthropic's way", () => {
  const opus = brain({ id: "anthropic", speaks: "anthropic", model: "claude-opus-5-6", maxOutput: 128_000 });
  const haiku = { ...opus, model: "claude-haiku-4-5", maxOutput: 64_000 };
  const asked = { model: "claude-opus-5-6", max_tokens: 32_000, system: [{ type: "text", text: "You", cache_control: { type: "ephemeral" } }], messages: [], tools: [{ name: "a", input_schema: {} }], tool_choice: { type: "auto" }, stream: true };

  it("passes on what is asked, and nothing that costs extra or tells who it is", () => {
    const more = { service_tier: "auto", speed: "fast", mcp_servers: [{}], fallbacks: "default", container: "x", inference_geo: "us", metadata: { user_id: "me" }, temperature: 0.3, top_p: 1, top_k: 4 };
    expect(fit(opus, { ...asked, ...more, thinking: { type: "adaptive" }, output_config: { effort: "high" } }, null)).toEqual({ ...asked, thinking: { type: "adaptive" }, output_config: { effort: "high" } });
    expect(fit(opus, { ...asked, max_tokens: 200_000 }, null).max_tokens).toBe(128_000);
    expect(fit(opus, { ...asked, max_tokens: undefined }, 5_000).max_tokens).toBe(5_000);
  });

  it("keeps the tools of the program and leaves out those that work at the company", () => {
    const tools = [{ name: "Bash", input_schema: {} }, { type: "custom", name: "Read" }, { type: "bash_20250124", name: "bash" }, { type: "web_search_20260318", name: "web_search" }, { type: "code_execution_20260120", name: "code" }, { type: "mcp_toolset" }];
    expect((fit(opus, { ...asked, tools }, null).tools as { name: string }[]).map(({ name }) => name)).toEqual(["Bash", "Read", "bash"]);
    const only = fit(opus, { ...asked, tools: [tools[3]], tool_choice: { type: "tool", name: "web_search" } }, null);
    expect(only).not.toHaveProperty("tools");
    expect(only).not.toHaveProperty("tool_choice");
  });

  it("thinks the way this model can", () => {
    expect(fit({ ...opus, options: { ...DEFAULT_OPTIONS, reasoning: "low", output: 9_000 } }, asked, null))
      .toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "low" }, max_tokens: 9_000 });
    const thinking = (model: typeof opus, how: object) => fit(model, { ...asked, thinking: how, output_config: { effort: "high", format: { type: "json_schema" } } }, null);
    expect(thinking(opus, { type: "enabled", budget_tokens: 10_000 }).thinking).toEqual({ type: "adaptive" });
    expect(thinking(opus, { type: "disabled" })).not.toHaveProperty("thinking");
    expect(thinking(haiku, { type: "adaptive" })).toMatchObject({ output_config: { format: { type: "json_schema" } } });
    expect(thinking(haiku, { type: "adaptive" })).not.toHaveProperty("thinking");
    expect(thinking(haiku, { type: "enabled", budget_tokens: 10_000 }).thinking).toEqual({ type: "enabled", budget_tokens: 10_000 });
    // It has to be less than the whole answer.
    expect(fit(haiku, { ...asked, thinking: { type: "enabled", budget_tokens: 10_000 } }, 4_000)).not.toHaveProperty("thinking");
    expect(fit(opus, { ...asked, tool_choice: { type: "any" } }, null).tool_choice).toEqual({ type: "auto" });
    expect(fit(haiku, { ...asked, tool_choice: { type: "any" } }, null).tool_choice).toEqual({ type: "any" });
  });
});

describe("OpenAI's newer way", () => {
  const gpt = brain({ id: "openai", speaks: "responses", model: "gpt-6.2-sol", maxOutput: 128_000 });
  const asked = {
    model: "gpt-6.2-sol", instructions: "You", input: [{ role: "user", content: "Hi" }], tools: [{ type: "function", name: "a" }], stream: true, store: false, include: ["reasoning.encrypted_content"],
    reasoning: { effort: "medium", summary: "auto" }, prompt_cache_key: "pck_1", parallel_tool_calls: true, tool_choice: "auto",
  };

  it("lets nothing be kept there, and leaves out what costs extra", () => {
    const more = { service_tier: "priority", background: true, previous_response_id: "r", conversation: "c", metadata: {}, user: "me", temperature: 1, top_p: 1 };
    const tools = [...asked.tools, { type: "custom", name: "apply_patch" }, { type: "web_search" }, { type: "image_generation" }, { type: "code_interpreter" }, { type: "mcp" }];
    expect(fit(gpt, { ...asked, ...more, store: true, include: ["reasoning.encrypted_content", "web_search_call.results"], tools }, null)).toEqual({ ...asked, tools: tools.slice(0, 2) });
    expect(fit(gpt, asked, 2_000).max_output_tokens).toBe(2_000);
    expect(fit(gpt, { ...asked, max_output_tokens: 500_000 }, null).max_output_tokens).toBe(128_000);
  });

  it("speaks to a plan the way OpenAI's own program does", () => {
    const plan = { ...gpt, id: "chatgpt" as const, speaks: "codex" as const, model: "gpt-6-sol", maxOutput: null };
    expect(fit({ ...plan, options: { ...DEFAULT_OPTIONS, reasoning: "high" } }, asked, null).reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(fit({ ...gpt, options: { ...DEFAULT_OPTIONS, output: 6_000 } }, asked, 2_500).max_output_tokens).toBe(2_500);
    expect(fit(plan, { ...asked, stream: false, max_output_tokens: 900, input: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello" }, { type: "function_call_output", call_id: "1", output: "x" }] }, null)).toEqual({
      ...asked, model: "gpt-6-sol",
      input: [{ role: "user", content: [{ type: "input_text", text: "Hi" }] }, { role: "assistant", content: [{ type: "output_text", text: "Hello" }] }, { type: "function_call_output", call_id: "1", output: "x" }],
    });
  });
});
