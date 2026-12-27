import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectAgent } from "@/components/ConnectAgent";
import type { ProjectNode } from "@/lib/dokploy";

type Control = {
  role?: string;
  "aria-label"?: string;
  "aria-haspopup"?: string;
  "aria-pressed"?: boolean;
  onChange?: (event: { target: { value: string } }) => void;
  onClick?: () => void | Promise<void>;
  onKeyDown?: (event: unknown) => void;
};

// Retain state and capture handlers while rendering the actual dialog in Node.
const ui = vi.hoisted(() => ({
  states: [] as unknown[], cursor: 0, controls: [] as Control[], panelKey: undefined as unknown,
  capture(props: Control, key: unknown) {
    // React remounts the keyed panel. Don't reuse a scoped form's state for the owner form.
    if (props.role === "tabpanel" && key !== this.panelKey) {
      this.states.splice(this.cursor);
      this.panelKey = key;
    }
    this.controls.push(props);
  },
}));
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
    if (typeof type === "string") ui.capture(props as Control, key);
    return fn(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    if (typeof type === "string") ui.capture(props as Control, rest[0]);
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});
vi.mock("@/lib/client-actions", () => ({}));

const projects = [{ name: "Studio", projectId: "studio", environments: [{ name: "Preview", environmentId: "dev" }] }];

function render(tree: ProjectNode[] = projects) {
  ui.cursor = 0;
  ui.controls = [];
  return renderToStaticMarkup(createElement(ConnectAgent, { projects: tree }));
}

function open(tree: ProjectNode[] = projects) {
  render(tree);
  ui.controls.find((c) => c["aria-haspopup"] === "dialog")!.onClick!();
  return render(tree);
}

function fullAccess() {
  open();
  ui.controls.find((c) => c["aria-pressed"] === false)!.onClick!();
  return render();
}

function change(label: string, value: string) {
  ui.controls.find((c) => c["aria-label"] === label)!.onChange!({ target: { value } });
}

const copies = () => ui.controls.filter((c) => c["aria-label"]?.startsWith("Copy "));
const writeText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
  ui.states = [];
  vi.useFakeTimers();
  vi.stubEnv("DOKPLOY_PASSWORD", "never-send-to-browser");
  vi.stubEnv("SWITCHYARD_MCP_TOKEN", "never-send-to-browser");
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

  it("defaults to scoped Codex with a single-environment viewer grant and a private token reference", async () => {
    const html = open();
    expect(html).toContain("Studio / Preview");
    expect(html).toContain("switchyard mcp revoke --id GRANT_ID");
    expect(html).toContain("separate machine or OS account");
    expect(html).toContain("container health, uptime, replica counts, CPU and memory");
    expect(html).toContain("Neither role gets logs, secret values or raw Docker access");
    expect(html).toContain("<code>get_access</code>");
    expect(html).not.toContain("restart running local containers");
    expect(html).not.toContain("Docker MCP Toolkit");
    expect(html).not.toContain("docker-gateway");
    expect(html).not.toContain("never-send-to-browser");
    expect(html).not.toContain("mcp serve");
    expect(html).not.toContain("--client codex");
    expect(html).not.toContain("type=\"password\"");
    for (const copy of copies()) await copy.onClick!();
    expect(writeText.mock.calls.flat()).toEqual([
      "switchyard mcp grant --name teammate --project=studio --environment=dev --role viewer --ttl-hours 24",
      "switchyard mcp gateway",
      "codex mcp add switchyard-team --url http://127.0.0.1:3741/mcp --bearer-token-env-var SWITCHYARD_MCP_TOKEN",
    ]);
  });

  it("distinguishes identical display names and grants only the selected IDs", async () => {
    const tree = [...projects, {
      name: "Studio", projectId: "another", environments: [{ name: "Preview", environmentId: "preview" }],
    }];
    const html = open(tree);
    expect(html).toContain("Studio / Preview (studio / dev)");
    expect(html).toContain("Studio / Preview (another / preview)");
    change("Project and environment", "another:preview");
    render(tree);
    await copies()[0].onClick!();
    expect(writeText.mock.calls[0][0]).toContain("--project=another --environment=preview");
  });

  it("waits for a scope, warns about operator permissions and never widens a stale grant", async () => {
    const tree = [...projects, { name: "Media", projectId: "second", environments: [] }];
    expect(open(tree)).not.toContain("mcp grant --name");
    change("Project and environment", "studio:dev");
    change("Role", "operator");
    change("Expires in", "8");
    change("Grant name", "user-1");
    const html = render(tree);
    expect(html).toContain("diagnostics and can start or stop services");
    expect(html).toContain("restart running local containers by exact service ID");
    expect(html).toContain("This can interrupt traffic");
    expect(html).toContain("Neither role gets logs, secret values or raw Docker access");
    expect(html).not.toContain("Docker profile ID");
    expect(html).not.toContain("docker-gateway");
    await copies()[0].onClick!();
    expect(writeText).toHaveBeenLastCalledWith(
      "switchyard mcp grant --name user-1 --project=studio --environment=dev --role operator --ttl-hours 8",
    );
    expect(render([{ ...projects[0], environments: [] }])).not.toContain("mcp grant --name");
    change("Project and environment", "studio:");
    expect(render(tree)).toContain("All current and future environments");
    await copies()[0].onClick!();
    expect(writeText).toHaveBeenLastCalledWith(
      "switchyard mcp grant --name user-1 --project=studio --role operator --ttl-hours 8",
    );
  });

  it("allows client setup without offering an unscoped owner command when no project exists", () => {
    const html = open([]);
    expect(html).toContain("No projects available");
    expect(html).not.toContain("mcp grant --name");
    expect(html).toContain("--bearer-token-env-var SWITCHYARD_MCP_TOKEN");
  });

  it("rejects unsafe shell tokens and keeps display names out of copyable grants", async () => {
    const unsafe = "bad; echo unsafe";
    const data = { ...projects[0], name: unsafe };
    open([data]);
    await copies()[0].onClick!();
    expect(writeText.mock.calls[0][0]).not.toContain(unsafe);
    expect(render([{ ...data, projectId: unsafe }])).not.toContain("mcp grant --name");
    expect(render([{ ...data, environments: [{ name: "Test", environmentId: unsafe }] }])).not.toContain("mcp grant --name");
    change("Grant name", "$(id)");
    expect(render()).not.toContain("mcp grant --name");
  });

  it.each([[1, "${SWITCHYARD_MCP_TOKEN}"], [2, "${env:SWITCHYARD_MCP_TOKEN}"]] as const)(
    "configures scoped client %s through the stdio bridge without credentials", async (index, variable) => {
      open();
      ui.controls.filter((c) => c.role === "tab")[index].onClick!();
      const html = render();
      expect(html).not.toContain("never-send-to-browser");
      expect(html).not.toContain("mcp serve");
      await copies().at(-1)!.onClick!();
      expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({
        mcpServers: { "switchyard-team": {
          type: "stdio", command: "switchyard", args: ["mcp", "connect", "--url", "http://127.0.0.1:3741/mcp"],
          env: { SWITCHYARD_MCP_TOKEN: variable },
        } },
      });
    },
  );

  it("requires explicit full access and copies the exact three trusted Codex setup options", async () => {
    const html = fullAccess();
    expect(html).toContain("remove services across projects");
    expect(html).not.toContain("switchyard-team");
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

  it("requires a trusted Docker profile and removes shell commands when the ID becomes invalid", () => {
    const html = fullAccess();
    expect(html).toContain("without the Docker MCP Toolkit");
    expect(html).toContain("Owner only.");
    expect(html).toContain("add servers or switch profiles");
    expect(html).toContain("Switchyard grants and revocation do not apply");
    expect(html).toContain("docker mcp profile list");
    expect(html).not.toContain("docker-gateway");
    change("Docker profile ID", "a".repeat(128));
    expect(render()).toContain("docker-gateway --profile " + "a".repeat(128));
    for (const id of ["--help", "_profile", "$(id)", "a;echo bad", "a b", "a\nb", "a".repeat(129), ""]) {
      change("Docker profile ID", id);
      const invalid = render();
      expect(invalid).not.toContain("docker-gateway");
      expect(invalid.includes('role="alert"')).toBe(Boolean(id));
      expect(copies()).toHaveLength(3);
    }
  });

  it("drops owner-only setup when returning to a scoped connection", () => {
    fullAccess();
    change("Docker profile ID", "owner-tools");
    expect(render()).toContain("docker-gateway --profile owner-tools");
    ui.controls.find((c) => c["aria-pressed"] === false)!.onClick!();
    const scoped = render();
    expect(scoped).toContain("--role viewer");
    expect(scoped).not.toContain("owner-tools");
    expect(scoped).not.toContain("Docker MCP Toolkit");
    ui.controls.find((c) => c["aria-pressed"] === false)!.onClick!();
    expect(render()).not.toContain("docker-gateway");
  });

  it.each([[0, "codex mcp add"], [1, "claude mcp add --scope user"], [2, null]] as const)(
    "copies the Docker profile as a separate local server for client %s", async (index, cli) => {
      fullAccess();
      ui.controls.filter((c) => c.role === "tab")[index].onClick!();
      render();
      change("Docker profile ID", "Local_2-dev");
      const html = render();
      expect(html).not.toContain("SWITCHYARD_MCP_TOKEN");
      expect(html).not.toContain("never-send-to-browser");
      await copies().at(-1)!.onClick!();
      const copied = writeText.mock.calls[0][0];
      if (cli) {
        expect(copied).toBe(`${cli} switchyard-docker -- switchyard mcp docker-gateway --profile Local_2-dev`);
      } else {
        expect(JSON.parse(copied)).toEqual({
          mcpServers: { "switchyard-docker": {
            command: "switchyard", args: ["mcp", "docker-gateway", "--profile", "Local_2-dev"],
          } },
        });
      }
    },
  );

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
    fullAccess();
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
