import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Service } from "./dokploy";

type Control = { tag: string; props: Record<string, unknown> };
const ui = vi.hoisted(() => ({
  states: [] as unknown[], cursor: 0, controls: [] as Control[],
  effects: [] as (() => void | (() => void))[], fetch: vi.fn(), refresh: vi.fn(),
}));
// The repository uses server-rendered component tests. Capture handlers/effects
// and retain their state updates so errors are checked in actual rendered UI.
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) => {
      const index = ui.cursor++;
      if (!(index in ui.states)) ui.states[index] = typeof initial === "function" ? initial() : initial;
      return [ui.states[index], (next: unknown) => {
        ui.states[index] = typeof next === "function" ? next(ui.states[index]) : next;
      }];
    },
    useEffect: (effect: () => void | (() => void)) => { ui.effects.push(effect); },
  };
});
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (fn: typeof runtime.jsx): typeof runtime.jsx => (type, props, key) => {
    if (typeof type === "string") ui.controls.push({ tag: type, props: props as Record<string, unknown> });
    return fn(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    if (typeof type === "string") ui.controls.push({ tag: type, props: props as Record<string, unknown> });
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});
vi.mock("@/agent/components/DirtyGuard", () => ({ useDirtyGuard: () => {} }));
vi.mock("@/agent/components/use-work", () => ({ useWork: () => [false, (work: () => void) => work()] }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: ui.refresh }) }));
vi.mock("@/agent/lib/client-actions", () => ({}));
vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
  motion: {
    aside: ({ children, className }: { children: ReactNode; className: string }) => createElement("aside", { className }, children),
    div: ({ children, className }: { children: ReactNode; className: string }) => createElement("div", { className }, children),
  },
}));

import { ConsoleTab } from "../components/service/ConsoleTab";
import { DataTab } from "../components/service/DataTab";
import { DeploymentNetworkLogs } from "../components/service/DeploymentNetworkLogs";
import { DeploymentRuntimeLogs } from "../components/service/DeploymentRuntimeLogs";
import { LogsTab } from "../components/service/LogsTab";
import { MetricsTab } from "../components/service/MetricsTab";
import { SESSION_EXPIRED_MESSAGE } from "./action-call";
import { isSessionExpired, setSessionExpired } from "./session-expiry";

const cleanups: (() => void)[] = [];
class TestEventSource extends EventTarget {
  static latest: TestEventSource;
  static CLOSED = 2;
  /** The browser gives up after an answer that is an error. */
  readyState = TestEventSource.CLOSED;
  close = vi.fn();
  constructor() { super(); TestEventSource.latest = this; }
}
function render(element: ReactNode) {
  ui.cursor = 0;
  ui.controls = [];
  ui.effects = [];
  return renderToStaticMarkup(element);
}
function mountEffects() {
  for (const effect of ui.effects) {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  }
}
function control(matches: (control: Control) => boolean) {
  const found = ui.controls.find(matches);
  expect(found).toBeDefined();
  return found!.props;
}
function change(matches: (control: Control) => boolean, value: string) {
  (control(matches).onChange as (e: { target: { value: string } }) => void)({ target: { value } });
}
function click(matches: (control: Control) => boolean) {
  return (control(matches).onClick as () => void | Promise<void>)();
}
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  ui.states = [];
  ui.fetch.mockReset();
  ui.refresh.mockReset();
  setSessionExpired(false);
  vi.useFakeTimers();
  vi.stubGlobal("fetch", ui.fetch);
  vi.stubGlobal("EventSource", TestEventSource);
  vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => callback());
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setSessionExpired(false);
});

describe.each([
  [401, "unauthenticated", SESSION_EXPIRED_MESSAGE],
  [403, "forbidden", "Unknown or unmanaged service."],
  [503, "unavailable", "Workspace unavailable."],
] as const)("client rendering of HTTP %s", (status, code, message) => {
  beforeEach(() => { ui.fetch.mockImplementation(async () => Response.json({ error: message, code }, { status })); });
  afterEach(() => expect(isSessionExpired()).toBe(status === 401));

  it("shows an exec rejection in the console transcript", async () => {
    const element = createElement(ConsoleTab, { appName: "test" });
    render(element);
    change(({ tag }) => tag === "input", "echo draft");
    render(element);
    (control(({ tag }) => tag === "form").onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault() {} });
    await settle();
    const html = render(element);
    expect(html).toContain(message);
    expect(html).toContain("echo draft");
  });

  it("shows a Postgres rejection instead of attempting to parse plain text as JSON", async () => {
    const element = createElement(DataTab, { service: { appName: "test" } as Service });
    render(element);
    mountEffects();
    await settle();
    expect(render(element)).toContain(message);
  });

  it("shows EventSource authorization failures after probing the failed stream", async () => {
    const element = createElement(LogsTab, { appName: "test", active: true });
    render(element);
    mountEffects();
    expect(render(element)).toContain("Connecting…");
    const refused = TestEventSource.latest;
    refused.dispatchEvent(new Event("error"));
    await settle();
    expect(render(element)).toContain(message);
    expect(render(element)).toContain("Disconnected");
    expect(ui.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(TestEventSource.latest).not.toBe(refused);
    TestEventSource.latest.dispatchEvent(new Event("open"));
    const html = render(element);
    expect(html).toContain("Live");
    expect(html).not.toContain(message);
  });

  it("shows log-download errors without saving an error response as a file", async () => {
    const element = createElement(LogsTab, { appName: "test", active: false });
    render(element);
    await click(({ tag, props }) => tag === "button" && Array.isArray(props.children) && props.children.includes(" Download .log"));
    expect(render(element)).toContain(message);
  });

  it.each(["/api/agent/services/metrics", "/api/agent/services/metrics/history", "/api/agent/services/http-metrics"])("renders errors from polling %s", async (path) => {
    ui.fetch.mockImplementation(async (url: string) => new URL(url, "http://dashboard.test").pathname === path
      ? Response.json({ error: message, code }, { status })
      : Response.json({ enabled: false, samples: [], status: "not-running", sample: null, available: false, points: [] }));
    const element = createElement(MetricsTab, { appName: "test", active: true });
    render(element);
    mountEffects();
    await settle();
    expect(render(element)).toContain(message);
  });
});

describe("live logs of a deployment", () => {
  it.each([
    ["deploy logs", DeploymentRuntimeLogs, 3_000, { lines: [{ ts: 0, text: "listening", severity: "info" }], live: true }, "listening"],
    ["HTTP logs", DeploymentNetworkLogs, 5_000, { state: "ready", live: true, entries: [{ time: "2026-01-01T12:00:00Z", method: "GET", path: "/listening", status: 200, durationMs: 1, client: null }] }, "/listening"],
  ])("goes on after a failed refresh (%s)", async (_name, Logs, interval, data, text) => {
    const element = createElement(Logs, { service: { id: "app" } as Service, deploymentId: "build" });
    ui.fetch.mockImplementation(async () => Response.json(data));
    render(element);
    mountEffects();
    await settle();
    expect(render(element)).toContain(text);

    ui.fetch.mockImplementation(async () => Response.json({ error: "Try again later.", code: "unavailable" }, { status: 503 }));
    await vi.advanceTimersByTimeAsync(interval);
    expect(render(element)).toContain("Try again later.");

    ui.fetch.mockImplementation(async () => Response.json(data));
    await vi.advanceTimersByTimeAsync(interval);
    const html = render(element);
    expect(html).toContain(text);
    expect(html).not.toContain("Try again later.");
  });
});
