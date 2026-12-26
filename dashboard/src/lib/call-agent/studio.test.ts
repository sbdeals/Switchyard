import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Studio } from "@/components/call-agent/Studio";
import { VoiceSetup } from "@/components/call-agent/VoiceSetup";
import { studioFetch } from "@/components/call-agent/request";
import { createPreset } from "./presets";

vi.mock("@/lib/client-actions", () => ({ SessionExpiredBanner: () => null }));

const agent = {
  ...createPreset("plumber"),
  id: "sample",
  greeting: "</textarea><img src=x onerror=alert(1)>",
};
const orgId = "test-workspace";

describe("Call Agent Studio", () => {
  it("labels the keyboard controls and live regions, and escapes agent content", () => {
    const html = renderToStaticMarkup(createElement(Studio, { canEdit: true, initialAgents: [agent], orgId }));
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    for (const section of ["greeting", "hours", "capture", "escalate"]) {
      expect(html).toContain(`aria-controls="editor-${section}"`);
      expect(html).toContain(`id="editor-${section}"`);
    }
    for (const title of ["designer-title", "flow-title", "simulator-title"]) {
      expect(html).toContain(`href="#${title}"`);
      expect(html).toContain(`id="${title}" tabindex="-1"`);
    }
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('role="log" aria-label="Simulated transcript"');
    expect(html).toContain('aria-label="Send caller message"');
    expect(html).toContain('aria-label="Move Caller name up"');
    expect(html).toContain('aria-label="Remove Caller name"');
    expect(html).toContain("Save call to board");
  });

  it("keeps the simulator available to read-only members and hides mutations and routing details", () => {
    const studio = renderToStaticMarkup(createElement(Studio, { canEdit: false, initialAgents: [agent], orgId }));
    expect(studio).toContain("Preview only");
    expect(studio).toContain('aria-label="Caller message"');
    expect(studio).not.toMatch(/Save agent|Delete agent|Save call to board/);
    const dialog = renderToStaticMarkup(createElement(VoiceSetup, {
      orgId, agent, canEdit: false, onChange: vi.fn(), onClose: vi.fn(),
    }));
    expect(dialog).toContain('role="dialog" aria-modal="true" aria-labelledby="voice-title"');
    expect(dialog).toContain('aria-label="Close voice setup"');
    expect(dialog).not.toContain("Check local services");
    expect(dialog).not.toContain(orgId);
  });

  it("binds browser reads and mutations to the rendered organization without replacing content headers", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    try {
      await studioFetch(orgId, "calls");
      await studioFetch(orgId, "agents", {
        method: "POST", headers: { "Content-Type": "application/json", "x-switchyard-call-org": "other" },
      });
      expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/call-agent/calls", "/api/call-agent/agents"]);
      for (const [, options] of fetch.mock.calls) {
        expect(options).toMatchObject({ mode: "same-origin", cache: "no-store", redirect: "error" });
        expect(new Headers(options?.headers).get("X-Switchyard-Call-Org")).toBe(orgId);
      }
      expect(new Headers(fetch.mock.calls[1][1]?.headers).get("Content-Type")).toBe("application/json");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
