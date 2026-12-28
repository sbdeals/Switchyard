import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentKey, AgentKind } from "@/agent/lib/gateway/keys";
import { ComesIn } from "./ComesIn";

vi.mock("./WayIn", () => ({ WayIn: () => null }));

const key = `swy_${"a".repeat(43)}`;
function panel(kind: AgentKind, state: "waiting" | "connected" | "revoked" = "waiting") {
  vi.stubGlobal("window", { location: new URL("http://localhost:3001/agent/settings") });
  vi.stubGlobal("navigator", { userAgent: "Windows" });
  const agent: AgentKey = {
    id: "one", name: "Laptop", kind, createdAt: 1, lastUsedAt: state === "connected" ? 2 : null,
    hint: key.slice(-4), access: "look", projects: "all",
  };
  return renderToStaticMarkup(createElement(ComesIn, {
    made: { agent, key },
    all: { agents: state === "revoked" ? [] : [agent], host: null, listens: null, wrongKeyAt: null },
    onNewKey: vi.fn(), onClose: vi.fn(),
  }));
}

afterEach(() => { vi.unstubAllGlobals(); });

it.each(["claude-code", "codex", "gemini-cli", "cursor", "t3-code", "other"] as const)("keeps %s permissions under user control during setup", (kind) => {
  const html = panel(kind);
  expect(html).toContain("http://localhost:3001/api/agent/mcp");
  expect(html).toContain(`Bearer ${key}`);
  expect(html).toContain("Keep your tool permissions and approval settings");
  expect(html).not.toMatch(/--trust|approval_mode|mcp remove|Say yes|Add-Content/);
});

it("removes the key from the panel after connection or revocation", () => {
  const connected = panel("codex", "connected");
  expect(connected).toContain('href="/agent/activity"');
  expect(connected).not.toContain(key);
  expect(panel("codex", "revoked")).not.toContain(key);
});
