import { Component, createElement, startTransition, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionResult } from "@/agent/lib/client-actions";
import { dismissUnheard, getUnheard, noteFailure } from "@/agent/lib/unheard";
import { sourcesUsing } from "@/agent/test-support/source";
import { useLifecycle } from "./service/primitives";
import { useStillOpen, useWork } from "./use-work";

// primitives' DangerZone imports the server-only lifecycle actions.
vi.mock("@/agent/lib/client-actions", () => ({
  appLifecycleAction: vi.fn(), composeLifecycleAction: vi.fn(), lifecycleAction: vi.fn(),
}));

class Panel extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? null : this.props.children; }
}

// A real React root: nothing is drawn, so it needs almost nothing of a browser.
function mount<T>(useIt: (tab: string) => T) {
  const shown = { tab: "", caught: [] as unknown[] } as { tab: string; caught: unknown[]; openTab: (tab: string) => void; it: T };
  function Drawer() {
    const [tab, setTab] = useState("overview");
    const hook = useIt(tab);
    // Next changes the address, and with it the drawer's tab, in a transition.
    Object.assign(shown, { tab, it: hook, openTab: (next: string) => startTransition(() => setTab(next)) });
    return null;
  }
  const container = { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: { nodeType: 9, addEventListener() {} }, addEventListener() {} };
  const root = createRoot(container as unknown as Element, { onCaughtError: (error) => { shown.caught.push(error); } });
  root.render(createElement(Panel, null, createElement(Drawer)));
  return Object.assign(shown, { leave: () => root.unmount() });
}

/** An answer of the server that comes when the test says so. */
function answer<T>() {
  let give!: (value: T) => void, fail!: (error: Error) => void;
  const comes = new Promise<T>((resolve, reject) => { give = resolve; fail = reject; });
  return { comes, give, fail };
}

beforeEach(() => { vi.stubGlobal("window", { HTMLIFrameElement: class {} }); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("work that waits for the server", () => {
  it("leaves everything else usable, and is busy until all of it is over", async () => {
    const shown = mount(() => useWork()), first = answer<void>(), second = answer<void>();
    const busy = () => shown.it[0];
    await vi.waitFor(() => expect(shown.tab).toBe("overview"));
    expect(busy()).toBe(false);

    shown.it[1](() => first.comes);
    shown.it[1](() => second.comes);
    await vi.waitFor(() => expect(busy()).toBe(true));
    shown.openTab("logs");
    await vi.waitFor(() => expect(shown.tab).toBe("logs"));

    first.give();
    shown.openTab("metrics");
    await vi.waitFor(() => expect(shown.tab).toBe("metrics"));
    expect(busy()).toBe(true);
    second.give();
    await vi.waitFor(() => expect(busy()).toBe(false));
  });

  it("leaves a lost connection to the panel's error boundary", async () => {
    const shown = mount(() => useWork()), server = answer<void>();
    await vi.waitFor(() => expect(shown.tab).toBe("overview"));
    shown.it[1](() => server.comes);
    const lost = new TypeError("Failed to fetch");
    server.fail(lost);
    await vi.waitFor(() => expect(shown.caught).toEqual([lost]));
  });

  // While an async function runs inside a transition, React holds all others back, and Next opens each page and tab in one.
  it("never runs inside a transition", () => {
    // The first loads the page again, the second leaves it.
    expect(sourcesUsing(/[tT]ransition\(/)).toEqual([
      "agent/components/DokployUnavailable.tsx", "agent/components/shell/Shell.tsx", "agent/components/use-work.ts",
    ]);
  });
});

describe("somebody who doesn't wait for the end", () => {
  beforeEach(() => { for (const { id } of getUnheard()) dismissUnheard(id); });

  it("is noticed, whether the menu was closed, opened anew, or the whole page is gone", async () => {
    const shown = mount((tab) => useStillOpen(tab !== "closed"));
    await vi.waitFor(() => expect(shown.tab).toBe("overview"));
    const { it: stillOpen } = shown;
    const first = stillOpen();
    expect(first()).toBe(true);
    shown.openTab("closed");
    await vi.waitFor(() => expect(first()).toBe(false));
    shown.openTab("overview");
    await vi.waitFor(() => expect(shown.tab).toBe("overview"));
    const second = stillOpen();
    expect([first(), second()]).toEqual([false, true]);
    shown.leave();
    await vi.waitFor(() => expect(second()).toBe(false));
  });

  it("hears of a failure all the same, but not twice", async () => {
    const shown = mount((tab) => useWork({ open: tab !== "closed", place: "whoami, Compose" }));
    const early = answer<ActionResult>(), late = answer<ActionResult>(), fine = answer<ActionResult>();
    await vi.waitFor(() => expect(shown.tab).toBe("overview"));
    for (const server of [early, late, fine]) shown.it[1](async () => { await noteFailure(server.comes); });
    early.give({ ok: false, error: "The form shows this one." });
    await vi.waitFor(() => expect(shown.it[0]).toBe(true));
    shown.openTab("closed");
    await vi.waitFor(() => expect(shown.tab).toBe("closed"));
    late.give({ ok: false, error: "Nothing was saved." });
    fine.give({ ok: true });
    await vi.waitFor(() => expect(shown.it[0]).toBe(false));
    expect(getUnheard()).toEqual([{ id: expect.any(Number), place: "whoami, Compose", text: "Nothing was saved." }]);
  });
});

describe("the drawer's lifecycle buttons", () => {
  it("show what Dokploy answered", async () => {
    const server = answer<ActionResult>();
    const shown = mount(() => useLifecycle(() => server.comes));
    await vi.waitFor(() => expect(shown.tab).toBe("overview"));
    void shown.it.run("deploy");
    await vi.waitFor(() => expect(shown.it).toMatchObject({ pending: true, error: null }));
    server.give({ ok: false, error: "The service did not start within 45 seconds" });
    await vi.waitFor(() => expect(shown.it).toMatchObject({ pending: false, error: "The service did not start within 45 seconds" }));
  });
});
