import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ComputerSection } from "./ComputerSection";

const mocks = vi.hoisted(() => ({ state: vi.fn(), load: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useState: mocks.state }));
vi.mock("@/agent/components/shell/use-load", () => ({ useLoad: mocks.load }));

afterEach(() => vi.resetAllMocks());
function render(data: unknown[], editing: string | null = null) {
  mocks.state.mockImplementation((initial) => [initial, vi.fn()]);
  mocks.state.mockReturnValueOnce([editing, vi.fn()]);
  mocks.load.mockImplementation((path: string) => ({ data: path === "/api/agent/peers" ? { peers: [] } : data, problem: "" }));
  return renderToStaticMarkup(createElement(ComputerSection));
}

it("offers independent access types without opening a form or allowing anything by default", () => {
  const html = render([]);
  expect(html).toContain("Link computer");
  expect(html).toContain("An owner or admin must approve each action");
  for (const label of ["Desktop", "Browser", "Terminal"]) expect(html).toContain(label);
  expect(html).not.toContain("<form");
  const form = render([], "browser");
  expect(form).toMatch(/<input[^>]*type="password"[^>]*name="token"/);
  const consent = form.match(/<input[^>]*name="consent"[^>]*>/)?.[0];
  expect(consent).toContain("required");
  expect(consent).not.toContain("checked");
  expect(form).toContain("may reach my selected AI");
});

it("names the saved device and provides a disconnect control without exposing credentials", () => {
  const html = render([{ controller: "browser", name: "Test box", revision: "rev", token: "secret-token" }]);
  expect(html).toContain('aria-label="Disconnect browser on Test box"');
  expect(html).not.toContain("secret-token");
  expect(html).not.toContain("Ask once per task");
  expect(html).not.toContain("<form");
});

it("shows the current approval choice only on the paired desktop and explains the Windows stop control", () => {
  const desktop = { controller: "computer", name: "Work PC", revision: "revision" };
  expect(render([desktop])).not.toContain("Ask once per task");
  for (const taskMode of [true, false]) {
    const html = render([{ ...desktop, taskMode, permissionRevision: "permissions" }]);
    expect(html).toContain("Ask once per task");
    expect(html).toContain("Ask before every action");
    expect(html).toContain("Press Esc to stop");
    const selected = html.match(/<input[^>]*type="radio"[^>]*checked[^>]*>/g);
    expect(selected).toHaveLength(1);
    expect(selected?.[0]).toContain(`value="${taskMode ? "task" : "action"}"`);
    expect(html).not.toContain("must approve each action");
  }
});
