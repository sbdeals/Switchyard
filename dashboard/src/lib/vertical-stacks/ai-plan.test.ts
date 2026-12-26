import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CatalogBrowser } from "@/components/vertical-stacks/StackCatalog";
import { publicSettings, StackSetup } from "@/components/vertical-stacks/StackSetup";
import { DEFAULT_AI_PLAN, decodeAiPlan, encodeAiPlan } from "@/lib/ai-nodes/catalog";
import { buildBlueprint, getStack } from ".";

const regulated = getStack("law-firm")!;

function catalog(canConfigure: boolean) {
  return renderToStaticMarkup(createElement(CatalogBrowser, { stacks: [regulated], canConfigure }));
}

describe("AI planning in the stack catalog", () => {
  it("starts collapsed and hands a separate workspace node only the validated plan", () => {
    const html = catalog(true);
    expect(html).toContain('id="ai-catalog"');
    expect(html).toMatch(/<details(?![^>]* open)[^>]*><summary[^>]*>.*?Plan your AI setup/);
    expect(html).toContain("100% Local");
    expect(html).toContain("TEE");
    expect(html).toContain("Zero-Retention");
    const href = html.match(/href="(\/\?tool=ai&amp;plan=[^"]+)"/)?.[1];
    expect(href).toBeDefined();
    const { searchParams } = new URL(href!.replaceAll("&amp;", "&"), "https://dashboard.invalid");
    expect([...searchParams.keys()]).toEqual(["tool", "plan"]);
    expect(decodeAiPlan(searchParams.get("plan"))).toEqual(DEFAULT_AI_PLAN);
    expect(html).toContain("Hard Local AI Only");
  });

  it("lets readers browse hardware choices without offering workspace setup", () => {
    const html = catalog(false);
    expect(html).toContain("Plan your AI setup");
    expect(html).not.toContain("?tool=ai");
  });

  it("keeps the planner outside the regulated stack's settings and generated files", () => {
    const html = renderToStaticMarkup(createElement(StackSetup, {
      stack: regulated, canConfigure: true, onClose() {},
    }));
    expect(html).toContain("This stack stays local");
    expect(html).not.toMatch(/\?tool=ai|Zero-Retention/);
    const form = new FormData();
    form.set("TZ", "America/New_York");
    const build = () => buildBlueprint(regulated.id, { ...publicSettings(regulated, form).values });
    const original = build();
    for (const tier of ["tee", "policy"] as const) {
      form.set("plan", encodeAiPlan({ ...DEFAULT_AI_PLAN, tier }));
      expect(build()).toEqual(original);
    }
  });
});
