import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectAgent } from "@/components/ConnectAgent";

type Control = {
  role?: string;
  "aria-label"?: string;
  "aria-haspopup"?: string;
  onClick?: () => void | Promise<void>;
  onKeyDown?: (event: unknown) => void;
};

// Retain state and capture handlers while rendering the actual dialog in Node.
const ui = vi.hoisted(() => ({ states: [] as unknown[], cursor: 0, controls: [] as Control[] }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = ui.cursor++;
    return [ui.states[index] ??= initial, (next: unknown) => { ui.states[index] = next; }];
  },
}));
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (fn: typeof runtime.jsx): typeof runtime.jsx => (type, props, key) => {
    if (typeof type === "string") ui.controls.push(props as Control);
    return fn(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    if (typeof type === "string") ui.controls.push(props as Control);
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});
vi.mock("@/lib/client-actions", () => ({}));

function render() {
  ui.cursor = 0;
  ui.controls = [];
  return renderToStaticMarkup(createElement(ConnectAgent));
}

function open() {
  render();
  ui.controls.find((c) => c["aria-haspopup"] === "dialog")!.onClick!();
  return render();
}

const copies = () => ui.controls.filter((c) => c["aria-label"]?.startsWith("Copy "));
const writeText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
  ui.states = [];
  vi.useFakeTimers();
  vi.stubEnv("DOKPLOY_PASSWORD", "never-send-to-browser");
  vi.stubGlobal("navigator", { clipboard: { writeText: writeText.mockReset().mockResolvedValue() } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Connect AI agent", () => {
  it("links the workspace opener, named dialog and access warning only while open", () => {
    expect(render()).toContain('aria-haspopup="dialog" aria-expanded="false"');
    expect(render()).not.toContain("aria-controls=");
    const html = open();
    const id = html.match(/aria-expanded="true" aria-controls="([^"]+)"/)?.[1];
    expect(html).toContain(`id="${id}" role="dialog" aria-modal="true" aria-labelledby="${id}-title" aria-describedby="${id}-access"`);
    expect(html).toContain(`<h2 id="${id}-title"`);
    expect(html).toContain(`<p id="${id}-access"`);
    expect(html).toContain("Only connect agents you trust");
    expect(html).not.toContain("<main");
    ui.controls.find((c) => c["aria-label"] === "Close agent setup")!.onClick!();
    expect(render()).not.toContain('role="dialog"');
  });

  it("defaults to Codex and copies the exact three credential-free setup options", async () => {
    const html = open();
    expect(html).toContain("~/.codex/config.toml");
    expect(html).not.toContain("never-send-to-browser");
    const options = [
      "switchyard mcp --client codex",
      "codex mcp add switchyard -- switchyard mcp serve",
      '[mcp_servers.switchyard]\ncommand = "switchyard"\nargs = ["mcp", "serve"]',
    ];
    expect(copies()).toHaveLength(options.length);
    for (const [index, button] of copies().entries()) {
      expect(html).toContain(`<code>${options[index].replaceAll('"', "&quot;")}</code>`);
      await button.onClick!();
      expect(writeText).toHaveBeenNthCalledWith(index + 1, options[index]);
    }
    expect(render()).toMatch(/role="status"[^>]*>Copied\./);
  });

  it("moves focus and selection together with Arrow, Home and End keys", () => {
    expect(open()).toContain('role="tablist" aria-label="MCP client"');
    const tabs = ["Codex", "Claude Code", "Cursor"].map(() => ({ focus: vi.fn() }));
    for (const [key, selected] of [["ArrowLeft", 2], ["ArrowRight", 0], ["End", 2], ["Home", 0], ["ArrowRight", 1]] as const) {
      const preventDefault = vi.fn();
      ui.controls.find((c) => c.role === "tablist")!.onKeyDown!({ key, preventDefault, currentTarget: { querySelectorAll: () => tabs } });
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(tabs[selected].focus).toHaveBeenCalledOnce();
      tabs[selected].focus.mockClear();
      const html = render();
      const tags = html.match(/<button[^>]+role="tab"[^>]+>/g)!;
      expect(tags).toHaveLength(3);
      const panel = tags[selected].match(/aria-controls="([^"]+)"/)![1];
      const id = tags[selected].match(/ id="([^"]+)"/)![1];
      expect(html).toContain(`id="${panel}" role="tabpanel" aria-labelledby="${id}" tabindex="0"`);
      tags.forEach((tag, index) => {
        expect(tag).toContain(`aria-controls="${panel}"`);
        expect(tag).toContain(`aria-selected="${index === selected}" tabindex="${index === selected ? 0 : -1}"`);
      });
    }
  });

  it.each([[1, "claude", ".mcp.json"], [2, "cursor", "~/.cursor/mcp.json"]] as const)("switches to %s and copies JSON for %s", async (index, client, path) => {
    open();
    ui.controls.filter((c) => c.role === "tab")[index].onClick!();
    const html = render();
    expect(html).toContain(path);
    expect(html).toContain(`switchyard mcp --client ${client}`);
    expect(html).not.toContain("codex mcp add");
    expect(html).not.toContain("never-send-to-browser");
    await copies().at(-1)!.onClick!();
    expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({
      mcpServers: { switchyard: { command: "switchyard", args: ["mcp", "serve"] } },
    });
  });

  it("announces clipboard failure without displaying the exception", async () => {
    writeText.mockRejectedValueOnce(new Error("never-send-to-browser"));
    open();
    await copies()[0].onClick!();
    const html = render();
    expect(html).toMatch(/role="status"[^>]*>Could not copy/);
    expect(html).not.toContain("never-send-to-browser");
    expect(html).not.toContain("Copied.");
  });
});
