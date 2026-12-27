import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { toolInstructions } from "@/lib/agent-runtime/model-instructions";
import { AGENT_ACCESS, type AgentSettings } from "@/lib/agent-runtime/preferences-types";
import { toolCatalog } from "@/lib/agent-runtime/tools/catalog";
import { AgentSettingsDialog } from "./AgentSettingsDialog";
import { ToolPermissions } from "./ToolPermissions";

function dialog(overrides: Partial<AgentSettings> = {}) {
  return renderToStaticMarkup(createElement(AgentSettingsDialog, {
    settings: { name: "Scout", access: "ask", canEdit: true, revision: "r", ...overrides },
    projectName: "Shop", error: "", close: vi.fn(), save: vi.fn(),
  }));
}

describe("Agent permissions", () => {
  it("explains the expanded Full preset without opting a previous user into shell", () => {
    const html = dialog({ reviewFullAccess: true });
    expect(html).toContain("Full access used to cover four actions.");
    expect(html).toContain("Allow all 57 tools, including shell commands, without asking.");
    expect(html).toContain("local and subscription models");
    expect(html).toMatch(/<input[^>]+checked=""[^>]+value="ask"/);
    expect(html).not.toContain("Allow full access");
    expect(html).toContain("Customize tools");
    expect(html).not.toContain("<select");
    expect(html).toContain(renderToStaticMarkup(toolInstructions));
  });

  it("keeps a viewer's display name editable without tool controls", () => {
    const html = dialog({ canEdit: false, access: "read" });
    expect(html).toContain("Agent name");
    expect(html.match(/type="radio"/g)).toHaveLength(1);
    expect(html).toContain("Your project role allows viewing only.");
    expect(html).not.toContain("Customize tools");
  });

  it.each(AGENT_ACCESS)("exposes all three options with the correct %s default for every tool", access => {
    const html = renderToStaticMarkup(createElement(ToolPermissions, {
      access, rules: {}, change: vi.fn(), back: vi.fn(),
    }));
    expect(html).toContain('aria-label="Search tools"');
    expect(html.match(/<summary/g)).toHaveLength(new Set(toolCatalog.map(tool => tool.group)).size);
    expect(html.match(/<select/g)).toHaveLength(toolCatalog.length);
    for (const { name, risk } of toolCatalog) {
      const field = html.split(`<select id="permission-${name}"`)[1]?.split("</select>")[0];
      expect(html).toContain(`for="permission-${name}"`);
      for (const option of ["allow", "ask", "deny"]) expect(field).toContain(`value="${option}"`);
      const expected = risk === "look" || access === "full" ? "allow" : access === "read" ? "deny" : "ask";
      expect(field).toContain(`value="${expected}" selected=""`);
    }
  });

  it("shows exceptions and the effective shell warning even with a Read only preset", () => {
    const html = dialog({ access: "read", toolRules: { run_in_app: "allow", read_logs: "deny" } });
    for (const label of ["Custom access", "Changing presets clears", "2 exceptions", "Reset all",
      "Run a shell command", "Allow", "Read logs", "Deny", "Shell commands can read secrets"]) {
      expect(html).toContain(label);
    }
    expect(dialog({ access: "read", toolRules: { run_in_app: "ask" } })).toContain("with your approval");
    expect(dialog({ access: "full", toolRules: { run_in_app: "deny" } })).not.toContain("Shell commands can read secrets");
  });

  it("offers a per-tool reset to each inherited setting and an exceptions filter", () => {
    const html = renderToStaticMarkup(createElement(ToolPermissions, {
      access: "ask", rules: { run_in_app: "deny", read_logs: "ask" }, change: vi.fn(), back: vi.fn(),
    }));
    expect(html).toContain("Show exceptions (2)");
    expect(html).toContain("Reset Run a shell command to Ask");
    expect(html).toContain("Reset Read logs to Allow");
    expect(html.match(/aria-label="Reset /g)).toHaveLength(2);
  });
});
