import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AiPlanner, PrivacySelector } from "@/components/AiPlanner";
import { isAiModel } from "../ai-node";
import {
  AI_CATALOG, DEFAULT_AI_PLAN, HARDWARE_OPTIONS, PRIVACY_TIERS, decodeAiPlan, encodeAiPlan, findAiPreset,
  isPrivacyTier, parseAiPlan, recommendedModels, type AiPlan,
} from "./catalog";
import { planBadge, plannedConnection } from "./connection";

function renderPlan(presetId: string, modelsOnly = false, turboQuant = false) {
  return renderToStaticMarkup(createElement(AiPlanner, {
    value: { presetId, tier: "local", turboQuant }, onChange: vi.fn(), modelsOnly,
  }));
}

describe("release catalog", () => {
  it("has unique slugs, hardware and setup requirements, with safe aliases only for chat models", () => {
    expect(new Set(AI_CATALOG.map(preset => preset.id)).size).toBe(AI_CATALOG.length);
    for (const preset of AI_CATALOG) {
      expect(preset.id).toMatch(/^[a-z0-9-]+$/);
      expect(preset.hardware).toBeTruthy();
      expect(preset.summary).toBeTruthy();
      expect(preset.requirements).toBeTruthy();
      const draft = plannedConnection({ ...DEFAULT_AI_PLAN, presetId: preset.id });
      if (preset.kind === "model" || preset.kind === "quantized") {
        expect(isAiModel(preset.modelId)).toBe(true);
        expect(draft).toMatchObject({ name: preset.name, defaultModel: preset.modelId });
        expect(draft?.endpointUrl).toMatch(/^http:\/\/host\.docker\.internal:/);
      } else {
        expect(draft).toBeUndefined();
        expect(preset.modelId).toBeUndefined();
      }
    }
    expect(JSON.stringify(AI_CATALOG)).not.toMatch(/https?:|apiKey/);
  });

  it("matches memory and platform independently, keeping unknown requirements out of filtered recommendations", () => {
    const ids = (hardware: string) => recommendedModels(hardware).map(preset => preset.id);
    for (const option of HARDWARE_OPTIONS) expect(ids(option.label).length).toBeGreaterThan(0);
    expect(ids("")).toHaveLength(6);
    expect(ids("8GB Laptop")).toEqual(["loyal-6gb"]);
    expect(ids("24GB GPU")).toEqual(["inkling-2-mini"]);
    expect(ids("24GB Mac")).toContain("muse-glimmer");
    expect(ids("24GB Mac")).not.toContain("qwen4-35b-a3b");
    expect(ids("32GB Mac")).toContain("qwen4-35b-a3b");
    expect(ids("48GB+ Mac")).not.toContain("deepseek-flash");
    expect(ids("64GB+ Mac")).toContain("deepseek-flash");
    expect(ids("64GB–128GB RAM")).not.toContain("nemotron-lightning");
    expect(findAiPreset("inkling-2-mini")?.summary).toMatch(/26\.4B.*3\.4B.*20GB/);
    expect(findAiPreset("nemotron-lightning")?.summary).toContain("NeMo Switchyard");
    expect(findAiPreset("nemo-switchyard")?.requirements).toContain("disable cloud fallback");
  });

  it("distinguishes quantization, cache compression and training with runtime caveats", () => {
    const small = renderPlan("loyal-6gb", true, true);
    expect(small).toContain("(-1, 0, +1)");
    expect(small).toContain("6.16GB GGUF");
    expect(small).toContain("patched llama.cpp");
    expect(small).toContain("up to 6×");
    expect(small).toContain("This plan does not change the runtime");
    expect(small).not.toContain("DeskDive");
    expect(renderPlan("deepseek-flash")).toContain("64GB–128GB RAM");
    expect(renderPlan("inkling-lora")).toMatch(/Inkling-2-Mini LoRA.*Human-writing.*train locally/);
  });

  it("identifies all voice and computer-use companions and highlights permission boundaries", () => {
    expect(AI_CATALOG.filter(preset => preset.kind === "voice").map(preset => preset.id))
      .toEqual(["caramel-2", "ego-persona", "muse-duplex"]);
    expect(renderPlan("caramel-2")).toMatch(/MLX.*laughs, hesitations and pauses.*0.2s/);
    expect(renderPlan("ego-persona")).toMatch(/24GB GPU \/ 48GB\+ Mac.*Avoid Ego’s hosted try page/);
    expect(renderPlan("muse-duplex")).toContain("intended window");
    expect(AI_CATALOG.filter(preset => preset.kind === "agent").map(preset => preset.id))
      .toEqual(["noca", "freefall", "skyfall", "opensky", "deskdive"]);
    expect(renderPlan("noca")).toMatch(/Docker harness.*Inkling.*OpenShell sandbox/);
    expect(renderPlan("freefall")).toMatch(/Ollama, LM Studio or vLLM and local Whisper/);
    expect(renderPlan("skyfall")).toMatch(/Apple Neural Engine.*82ms/);
    expect(renderPlan("opensky")).toContain("Verify the installer signature");
    expect(renderPlan("deskdive")).toContain("Keep the MCP connection local");
  });
});

describe("privacy selection and cross-page setup", () => {
  it.each(PRIVACY_TIERS)("shows the $id goal, caveats and distinct radio values without claiming verification", tier => {
    const onChange = vi.fn();
    const html = renderToStaticMarkup(createElement(PrivacySelector, { value: tier.id, onChange }));
    expect(html.match(/type="radio"/g)).toHaveLength(3);
    expect(html.match(/checked=""/g)).toHaveLength(1);
    expect(html).toContain(tier.label);
    expect(html).toContain(tier.description);
    expect(html).toContain(tier.note);
    expect(onChange).not.toHaveBeenCalled();
    if (tier.id === "local") expect(html).toContain("every component on the same device");
    if (tier.id === "tee") expect(html).toMatch(/Tinfoil.*Maple.*PPQ\.AI.*confidentialinference\.net.*cannot attest/);
    if (tier.id === "policy") expect(html).toContain("not hardware-enforced");
  });

  it("renders only the local choice enabled for restricted contexts even with a stale cloud goal", () => {
    const html = renderToStaticMarkup(createElement(PrivacySelector, { value: "tee", localOnly: true, onChange: vi.fn() }));
    expect(html.match(/disabled=""/g)).toHaveLength(2);
    expect(html).toMatch(/<input [^>]*checked="" value="local"/);
    expect(html).toContain("Nothing leaves your machine.");
  });

  it("encodes just a known goal, preset and flag, without accepting a custom endpoint or unknown ID", () => {
    for (const item of AI_CATALOG) {
      const plan: AiPlan = { ...DEFAULT_AI_PLAN, presetId: item.id, turboQuant: !!item.modelId };
      expect(decodeAiPlan(encodeAiPlan(plan))).toEqual(plan);
      expect(planBadge(plan)).toBe(item.hardware);
    }
    for (const bad of [null, "", "LOCAL.inkling-2-mini.0", "local.unknown.0", "local.noca.1",
      "tee.inkling-2-mini.1", "local.loyal-6gb.1.extra", "local.loyal-6gb.true", "a".repeat(1000)]) {
      expect(decodeAiPlan(bad)).toBeUndefined();
    }
    for (const bad of [undefined, null, 1, "__proto__", "LOCAL", ["local"]]) expect(isPrivacyTier(bad)).toBe(false);
    expect(parseAiPlan(Object.create(DEFAULT_AI_PLAN))).toBeUndefined();
    expect(parseAiPlan({ ...DEFAULT_AI_PLAN, turboQuant: "false" })).toBeUndefined();
    const forged = { ...DEFAULT_AI_PLAN, endpointUrl: "https://untrusted.invalid" };
    expect(encodeAiPlan(forged)).toBe("");
    expect(plannedConnection(forged)).toBeUndefined();
  });

  it.each(["tee", "policy"] as const)("leaves %s cloud URL and model blank for a deliberate choice", tier => {
    const plan = { ...DEFAULT_AI_PLAN, tier };
    expect(decodeAiPlan(encodeAiPlan(plan))).toEqual(plan);
    expect(plannedConnection(plan)).toMatchObject({ endpointUrl: "", defaultModel: "" });
    expect(planBadge(plan)).toContain("goal");
  });
});
