import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { BrainInfo } from "@/agent/lib/models/types";
import { Here } from "./Here";

function page(connected: boolean, online: boolean) {
  const id = "qwen3:8b";
  const brain: BrainInfo = {
    state: { stage: "none", text: "", progress: null }, active: null, leaves: "", private: false, otherwise: null, monthlyLimit: null,
    month: { cost: 0, unpriced: 0, by: [] }, signIn: { state: "out" },
    engine: { kind: online ? "ollama" : null, name: "Ollama", needsProgram: !online, gets: online, card: null, computer: "" },
    ways: [{
      id: "local", kind: "local", name: "Local", line: "", ready: connected, engine: connected ? "ollama" : undefined,
      model: connected ? id : null, models: online ? [{ id, name: id, line: "", installed: true }] : [],
    }],
  };
  return renderToStaticMarkup(createElement(Here, { brain, jobs: [], acting: { busy: "", failed: () => "", act: async () => true } }));
}

it("distinguishes a Switchyard connection from the original model installed in Ollama", () => {
  const connected = page(true, true);
  expect(connected).toContain("Disconnect from Switchyard");
  expect(connected).toContain("qwen3:8b stays installed in Ollama.");
  expect(connected).toContain("Delete from Ollama");
  expect(connected).not.toContain("Delete original model");
  const offline = page(true, false);
  expect(offline).toContain("Disconnect from Switchyard");
  expect(offline).not.toContain("Delete from Ollama");
  const disconnected = page(false, true);
  expect(disconnected).not.toContain("Disconnect from Switchyard");
  expect(disconnected).toContain("Use it");
});
