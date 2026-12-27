import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  CommandDialog, CommandPalette, matchCommands, nextCommandIndex, paletteShortcut, type Command,
} from "./CommandPalette";

const run = vi.fn();
const commands: Command[] = [
  { id: "compare", group: "Projects", label: "Compare environments", disabledReason: "Add a second environment.", run },
  { id: "flow", group: "Canvas", label: "Flow & Health", keywords: "Flowprint topology", hint: "Check service paths", run },
  { id: "ops", group: "Pages", label: "Health", keywords: "/ops", run },
  { id: "backups", group: "Pages", label: "Backups", hint: "Check restore health", run },
  { id: "logs", group: "Café", label: "Service logs", run },
  { id: "agents", group: "Project tools", label: "Agent Workbench", run },
];

describe("More tools search", () => {
  it("preserves authored order, ranks names above descriptions and never runs commands while filtering", () => {
    expect(matchCommands(commands, "   ")).toEqual(commands);
    expect(matchCommands(commands, "health").map((command) => command.id)).toEqual(["ops", "flow", "backups"]);
    expect(matchCommands(commands, "check").map((command) => command.id)).toEqual(["flow", "backups"]);
    expect(matchCommands(commands, "checkout")).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["FLOWPRINT", "flow"], [" /ops ", "ops"], ["workbench   project", "agents"],
    ["Agent-Workbench", "agents"], ["logs cafe", "logs"], ["canvas service", "flow"],
  ])("matches %s with aliases and combined terms", (query, id) => {
    expect(matchCommands(commands, query).map((command) => command.id)).toEqual([id]);
  });

  it("wraps in both directions, skipping commands that cannot be used", () => {
    expect(nextCommandIndex(commands, -1, 1)).toBe(1);
    expect(nextCommandIndex(commands, -1, -1)).toBe(5);
    expect(nextCommandIndex(commands, 1, -1)).toBe(5);
    expect(nextCommandIndex(commands, 5, 1)).toBe(1);
    expect(nextCommandIndex(commands, 4, -1)).toBe(3);
    expect(nextCommandIndex([commands[0]], -1, 1)).toBe(-1);
    expect(nextCommandIndex([], -1, -1)).toBe(-1);
  });
});

describe("More tools keyboard controls", () => {
  const event = {
    key: "k", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
    repeat: false, isComposing: false, defaultPrevented: false,
  };
  it("accepts Ctrl+K and Cmd+K", () => {
    expect(paletteShortcut(event)).toBe(true);
    expect(paletteShortcut({ ...event, key: "K", ctrlKey: false, metaKey: true })).toBe(true);
  });

  it.each([
    { key: "/" }, { ctrlKey: false }, { metaKey: true }, { shiftKey: true }, { altKey: true },
    { repeat: true }, { isComposing: true }, { defaultPrevented: true },
  ])("leaves other input alone with %o", (patch) => {
    expect(paletteShortcut({ ...event, ...patch })).toBe(false);
  });

  it("announces both shortcuts without mounting a dialog or listing command data before opening", () => {
    const html = renderToStaticMarkup(createElement(CommandPalette, { commands }));
    expect(html).toContain('aria-keyshortcuts="Meta+K Control+K"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("More tools");
    expect(html).not.toContain("Service logs");
    expect(html).not.toContain('role="dialog"');
  });

  it("targets the first enabled option, describes blocked ones and escapes service labels", () => {
    const html = renderToStaticMarkup(createElement(CommandDialog, {
      id: "palette", commands: [...commands, { id: "unsafe", label: "<b>name</b>", group: "App", run }], onClose: vi.fn(),
    }));
    expect(html).toContain('role="dialog" aria-modal="true"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-controls="palette-list"');
    expect(html).toContain('id="palette-list" role="listbox"');
    expect(html).toContain('aria-activedescendant="palette-option-1"');
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain("Add a second environment.");
    expect(html).toContain("&lt;b&gt;name&lt;/b&gt;");
    expect(html).not.toContain("<b>name</b>");
    expect(run).not.toHaveBeenCalled();
  });

  it("shows a useful empty state without a stale active descendant", () => {
    const html = renderToStaticMarkup(createElement(CommandDialog, { id: "palette", commands: [], onClose: vi.fn() }));
    expect(html).toContain("No matching tools");
    expect(html).not.toContain("aria-activedescendant");
  });
});
