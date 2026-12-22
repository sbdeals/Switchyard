import { Component, createElement, startTransition, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLifecycle } from "../components/service/primitives";
import type { ActionResult } from "./client-actions";

// primitives' DangerZone imports the server-only lifecycle actions.
vi.mock("@/lib/client-actions", () => ({
  appLifecycleAction: vi.fn(), composeLifecycleAction: vi.fn(), lifecycleAction: vi.fn(),
}));

class Panel extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? null : this.props.children; }
}

// A real React root: nothing is drawn, so it needs almost nothing of a browser.
function mount(request: Promise<ActionResult>) {
  const shown = { tab: "", caught: [] as unknown[] } as {
    tab: string; caught: unknown[]; openTab: (tab: string) => void; lifecycle: ReturnType<typeof useLifecycle>;
  };
  function Drawer() {
    const [tab, setTab] = useState("overview");
    const lifecycle = useLifecycle(() => request);
    // Next changes the address, and with it the drawer's tab, in a transition.
    Object.assign(shown, { tab, lifecycle, openTab: (next: string) => startTransition(() => setTab(next)) });
    return null;
  }
  const container = { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: { nodeType: 9, addEventListener() {} }, addEventListener() {} };
  createRoot(container as unknown as Element, { onCaughtError: (error) => { shown.caught.push(error); } })
    .render(createElement(Panel, null, createElement(Drawer)));
  return shown;
}

beforeEach(() => { vi.stubGlobal("window", { HTMLIFrameElement: class {} }); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("the drawer's lifecycle buttons", () => {
  it("leave the tabs usable while Dokploy waits for a database, then show its answer", async () => {
    let answer!: (result: ActionResult) => void;
    const shown = mount(new Promise((resolve) => { answer = resolve; }));
    await vi.waitFor(() => expect(shown.tab).toBe("overview"));

    void shown.lifecycle.run("deploy");
    await vi.waitFor(() => expect(shown.lifecycle.pending).toBe(true));
    shown.openTab("logs");
    await vi.waitFor(() => expect(shown.tab).toBe("logs"));
    expect(shown.lifecycle).toMatchObject({ pending: true, error: null });

    answer({ ok: false, error: "The service did not start within 45 seconds" });
    await vi.waitFor(() => expect(shown.lifecycle).toMatchObject({
      pending: false, error: "The service did not start within 45 seconds",
    }));
  });

  it("leave a lost connection to the panel's error boundary", async () => {
    let lose!: (error: Error) => void;
    const shown = mount(new Promise((_resolve, reject) => { lose = reject; }));
    await vi.waitFor(() => expect(shown.tab).toBe("overview"));

    void shown.lifecycle.run("deploy");
    const lost = new TypeError("Failed to fetch");
    lose(lost);
    await vi.waitFor(() => expect(shown.caught).toEqual([lost]));
  });
});
