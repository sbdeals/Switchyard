import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DEFAULT_OPTIONS } from "@/agent/lib/models/options";
import type { BrainInfo } from "@/agent/lib/models/types";
import { ModelSettings } from "./ModelSettings";

const render = (over: Partial<NonNullable<BrainInfo["active"]>>) => renderToStaticMarkup(createElement(ModelSettings, {
  active: { id: "local", key: "local:x", model: "x", label: "My model", local: true, speaks: "chat", options: DEFAULT_OPTIONS, ...over },
  busy: false, problem: "", save: async () => true,
}));

it("shows the actual saved settings and explains the optional prompt changes", () => {
  const local = render({});
  expect(local).toContain("90 steps · Full tools · Reasoning automatic · App hints off");
  expect(local).toContain("matching app names and tool suggestions");
  expect(local).toContain("Max output tokens");
  expect(render({ options: { turns: 130, tools: "basic", reasoning: "high", hints: true, output: 8000 } }))
    .toContain("130 steps · Basic tools · Reasoning high · App hints on · 8000 output tokens");
});

it("offers the same step and tool defaults on a plan without unsupported controls", () => {
  const plan = render({ id: "chatgpt", local: false, speaks: "codex" });
  expect(plan).toContain("90 steps · Full tools · Reasoning automatic");
  expect(plan).not.toContain("Max output tokens");
  expect(plan).not.toContain("Add app hints");
});

it("keeps the preview collapsed and renders the instructions as text", () => {
  const html = render({ instructions: "Hello <test>" });
  expect(html).toContain("Preview Switchyard instructions");
  expect(html).not.toMatch(/<details[^>]*\bopen\b/);
  expect(html).toContain("Hello &lt;test&gt;");
});
