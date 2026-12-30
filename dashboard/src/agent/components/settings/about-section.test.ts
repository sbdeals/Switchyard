import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { AboutSection, Version, versionDetails } from "./AboutSection";

const mocks = vi.hoisted(() => ({ state: vi.fn(), effect: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useState: mocks.state, useEffect: mocks.effect }));
vi.mock("@/agent/components/shell/assistant", () => ({ useAssistant: () => ({ info: null }) }));
vi.mock("@/agent/components/shell/use-load", () => ({ useLoad: () => ({ data: null }) }));
vi.mock("@/agent/components/service/primitives", () => ({ CopyButton: () => null, useSavedFlash: () => [false, vi.fn()] }));

const about = { version: "1.2.1-beta.11", desktop: true, docker: null, engine: null, computer: null };
const settle = () => new Promise(setImmediate);
type Channel = "stable" | "beta";

afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

it("keeps the three views and the legacy #view jump inside About while server details load", () => {
  mocks.state.mockImplementation((initial) => [initial, vi.fn()]);
  const html = renderToStaticMarkup(createElement(AboutSection));
  expect(html).toContain('id="view"');
  expect(html).toContain("Default view");
  for (const view of ["Agent", "Simple", "Pro"]) expect(html).toContain(`aria-label="Use ${view}"`);
});

function button(node: ReactNode, title: string): (() => void) | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const click = button(child, title);
      if (click) return click;
    }
  } else if (isValidElement<{ children?: ReactNode; action?: ReactNode; onClick?: () => void }>(node)) {
    const { children, action, onClick } = node.props;
    if (node.type === "button" && children === title) return onClick;
    return button(action, title) ?? button(children, title);
  }
}

async function mount(initial: Channel | null, web = false, installed?: { desktop: string; cli: string }) {
  let notify: (channel: Channel) => void = () => {};
  const off = vi.fn();
  const updates = {
    getChannel: vi.fn(async () => initial),
    setChannel: vi.fn(async (channel: Channel): Promise<Channel | null> => channel),
    check: vi.fn(async () => true),
    onChange: (listener: typeof notify) => { notify = listener; return off; },
  };
  vi.stubGlobal("window", web ? {} : { switchyardUpdates: updates });
  const states: unknown[] = [];
  const draw = () => {
    let index = 0;
    mocks.state.mockImplementation((initial) => {
      const at = index++;
      if (!(at in states)) states[at] = initial;
      return [states[at], (value: unknown) => { states[at] = typeof value === "function" ? value(states[at]) : value; }];
    });
    const result = Version({ about, installed });
    mocks.state.mockImplementation((initial) => [initial, vi.fn()]);
    return result;
  };
  draw();
  const unmount = mocks.effect.mock.calls[0][0]();
  await settle();
  return {
    updates, notify, unmount, off,
    html: () => renderToStaticMarkup(draw()),
    click: async (label: string) => { button(draw(), label)!(); await settle(); },
  };
}

it("reports the installed desktop and bundled CLI separately from the running dashboard", async () => {
  const installed = { desktop: "1.2.1-beta.18", cli: "1.2.1-beta.16" };
  const app = await mount("stable", false, installed);
  const initial = app.html();
  app.notify("beta");
  for (const html of [initial, app.html()]) {
    expect(html).toContain("Switchyard desktop 1.2.1-beta.18");
    expect(html).toContain("Versions differ");
    expect(html).toContain("Dashboard 1.2.1-beta.11");
    expect(html).toContain("Bundled CLI 1.2.1-beta.16");
    expect(html).not.toContain("in sync");
  }
  expect(versionDetails(about.version, installed)).toBe(
    "Switchyard desktop 1.2.1-beta.18\nSwitchyard dashboard 1.2.1-beta.11\nBundled CLI 1.2.1-beta.16",
  );
});

it("shows a single matched version only when all three components agree", async () => {
  const app = await mount("stable", false, { desktop: about.version, cli: about.version });
  expect(app.html()).toContain("Desktop, dashboard and CLI in sync");
  expect(app.html().split(about.version)).toHaveLength(2);
});

it("labels only the known dashboard version on older Windows clients", async () => {
  const app = await mount("beta");
  expect(app.html()).toContain("Switchyard dashboard " + about.version);
  expect(app.html()).not.toContain("in sync");
  expect(versionDetails(about.version)).toBe("Switchyard dashboard " + about.version);
});

it("uses the actual native channel, follows tray changes and honors cancelled switches", async () => {
  const app = await mount("stable");
  const selected = (name: string) => expect(app.html()).toMatch(new RegExp(`aria-pressed="true"[^>]*>${name}</button>`));
  selected("Stable");
  app.updates.setChannel.mockResolvedValueOnce("stable");
  await app.click("Beta");
  expect(app.updates.setChannel).toHaveBeenCalledWith("beta");
  selected("Stable");
  await app.click("Beta");
  selected("Beta");
  await app.click("Check for updates");
  expect(app.updates.check).toHaveBeenCalledOnce();
  app.notify("stable");
  selected("Stable");
  app.unmount();
  expect(app.off).toHaveBeenCalledOnce();
});

it("reports a failed native update without presenting a successful channel change", async () => {
  const app = await mount("beta");
  app.updates.setChannel.mockResolvedValueOnce(null);
  await app.click("Stable");
  expect(app.html()).toMatch(/aria-pressed="true"[^>]*>Beta<\/button>/);
  expect(app.html()).toContain("Couldn’t change the update channel");
  app.updates.check.mockResolvedValueOnce(false);
  await app.click("Check for updates");
  expect(app.html()).toContain("Couldn’t start the update check");
});

it.each([true, false])("keeps npm stable checks when native updates are unavailable (browser %s)", async (web) => {
  const app = await mount(null, web);
  expect(app.html()).toContain("Check for stable updates");
  expect(app.html()).not.toContain('aria-label="Update channel"');
});
