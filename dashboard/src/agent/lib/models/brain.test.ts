import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { changeSettings, DEFAULT_SETTINGS } from "../core/settings";
import { dropSecret, putSecret } from "../core/vault";
import { activeBrain, brainOf, keyName, upstreamOf } from "./brain";
import { DEFAULT_OPTIONS } from "./options";
import type { Chosen } from "./types";

const granite: Chosen = { model: "switchyard/granite4-tiny-h", name: "Granite 4", contextLength: 65_536, maxOutput: 4_096, vision: false, price: null, engine: "own", from: "granite4:tiny-h" };
const HOME = "http://192.168.1.20:11434/v1";

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "for-tests-only-0123456789abcdef");
  changeSettings("brain", DEFAULT_SETTINGS.brain);
  for (const name of [keyName("openai"), keyName("anthropic"), keyName("custom", HOME), keyName("custom", "https://ai.example.com/v1")]) dropSecret(name);
});

describe("which brain answers", () => {
  it("is nobody before the owner has chosen", async () => {
    expect(await activeBrain()).toBeNull();
    changeSettings("brain", { id: "local" });
    expect(await activeBrain()).toBeNull();
  });

  it("gives existing local choices full defaults without a speed-derived output cap", async () => {
    changeSettings("brain", { id: "local", model: granite.model, choices: { local: granite } });
    expect(await activeBrain()).toMatchObject({ id: "local", label: "Granite 4 on this computer", name: "Granite 4", local: true, model: granite.model, speaks: "chat", contextLength: 65_536, maxOutput: null, options: DEFAULT_OPTIONS });
    changeSettings("brain", { private: true });
    expect((await activeBrain())?.local).toBe(true);
  });

  it("is a company, which is asked the way it understands", async () => {
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    expect(await activeBrain()).toMatchObject({ label: "GPT-6.2 Sol from OpenAI", local: false, speaks: "responses", maxOutput: 128_000, options: DEFAULT_OPTIONS, vision: true });
    changeSettings("brain", { id: "anthropic", model: "claude-opus-5-6" });
    expect(await activeBrain()).toMatchObject({ label: "Claude Opus 5.6 from Anthropic", speaks: "anthropic" });
  });

  it("doesn't carry endless conversations to a company, because each question would pay for them again", async () => {
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    expect((await activeBrain())!.contextLength).toBe(200_000);
  });

  it("is never called private when it is an address somebody typed in, however near that is", async () => {
    changeSettings("brain", { id: "custom", model: "qwen3", url: HOME });
    expect(await activeBrain()).toMatchObject({ local: false, label: "qwen3 on your own server", speaks: "chat" });
    changeSettings("brain", { private: true });
    expect(await activeBrain()).toBeNull();
  });

  it("is the model on this computer while private mode is on, and the other one again afterwards", async () => {
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol", choices: { local: granite }, private: true });
    expect((await activeBrain())?.label).toBe("Granite 4 on this computer");
    changeSettings("brain", { private: false });
    expect((await activeBrain())?.label).toBe("GPT-6.2 Sol from OpenAI");
  });

  it("is nobody outside while private mode is on", async () => {
    for (const id of ["openai", "anthropic", "openrouter", "google", "chatgpt"] as const) {
      changeSettings("brain", { id, model: "x", private: true });
      expect(await activeBrain(), id).toBeNull();
      expect(brainOf(id), id).toBeNull();
    }
  });
});

describe("where it is asked", () => {
  it("is the company's own address, with the owner's key", async () => {
    putSecret(keyName("anthropic"), "sk-ant-123456789");
    changeSettings("brain", { id: "anthropic", model: "claude-opus-5-6" });
    expect(await upstreamOf((await activeBrain())!)).toEqual({ url: "https://api.anthropic.com", headers: { "x-api-key": "sk-ant-123456789", "anthropic-version": "2023-06-01" } });
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    expect(await upstreamOf((await activeBrain())!)).toBeNull();
  });

  it("gives a key only to the address it was entered for", async () => {
    putSecret(keyName("custom", HOME), "home-key-123456");
    changeSettings("brain", { id: "custom", model: "qwen3", url: HOME });
    expect(await upstreamOf((await activeBrain())!)).toEqual({ url: HOME, headers: { authorization: "Bearer home-key-123456" }, own: true });
    changeSettings("brain", { url: "https://ai.example.com/v1" });
    expect(await upstreamOf((await activeBrain())!)).toEqual({ url: "https://ai.example.com/v1", headers: {}, own: true });
  });
});
