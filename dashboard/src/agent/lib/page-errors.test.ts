import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redirect } from "next/navigation";

const mocks = vi.hoisted(() => ({
  loadWorkspace: vi.fn(),
  workspace: vi.fn(),
  ensureCollector: vi.fn(),
  unstableRethrow: vi.fn(),
  refresh: vi.fn(),
  pending: false,
  startTransition: vi.fn((callback: () => void) => callback()),
  effects: [] as (() => (() => void) | void)[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/docker", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/agent/lib/docker")>()), listVolumeDiskUsage: vi.fn(async () => null) }));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useTransition: () => [mocks.pending, mocks.startTransition],
  useEffect: (run: () => void) => { mocks.effects.push(run); },
  useEffectEvent: (run: () => void) => run,
}));
vi.mock("@/agent/lib/dokploy", () => ({
  loadWorkspace: mocks.loadWorkspace,
  currentAccount: async () => ({ email: "tom@example.test", name: "", role: "member", guest: true }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "test-session" }) }),
}));
vi.mock("@/agent/lib/session", () => ({
  SESSION_COOKIE: "switchyard_session",
  openSession: vi.fn(() => ({ email: "test@example.test" })),
}));
vi.mock("@/agent/lib/collector", () => ({ ensureCollector: mocks.ensureCollector }));
vi.mock("@/agent/components/Workspace", () => ({
  Workspace: mocks.workspace,
}));
vi.mock("@/agent/components/DokployUnavailable", async () =>
  import("../components/DokployUnavailable"));
vi.mock("@/agent/lib/workspace-error", async () => import("./workspace-error"));
vi.mock("next/navigation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/navigation")>();
  return {
    ...actual,
    unstable_rethrow: (error: unknown) => {
      mocks.unstableRethrow(error);
      actual.unstable_rethrow(error);
    },
    useRouter: () => ({ refresh: mocks.refresh }),
  };
});

import Page from "@/app/agent/apps/page";
import ErrorPage from "../app/error";
import GlobalError from "../app/global-error";
import NotFound from "../app/not-found";
import Loading from "../app/loading";
import { DokployUnavailable } from "../components/DokployUnavailable";
import { OTHER_PAGE_MESSAGE } from "./action-call";

function findRetry(node: ReactNode): (() => void) | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const retry = findRetry(child);
      if (retry) return retry;
    }
  }
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return;
  if (node.type === "button") return node.props.onClick;
  return findRetry(node.props.children);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.workspace.mockImplementation(() => createElement("div", null, "Workspace loaded"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.pending = false;
  mocks.effects.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("workspace load failures", () => {
  it("renders the workspace after a successful load", async () => {
    mocks.loadWorkspace.mockResolvedValueOnce({ services: [], projects: [] });
    const html = renderToStaticMarkup(await Page());
    expect(html).toContain("Workspace loaded");
    expect(mocks.workspace.mock.calls[0][0]).toEqual({
      services: [], projects: [], graph: { edges: [], warnings: {} }, notificationScope: expect.any(String), userId: expect.any(String), guest: true,
    });
  });

  it("renders a sanitized outage state with a way to try again", async () => {
    const error = new TypeError("fetch failed", {
      cause: new Error("private backend address and credentials"),
    });
    mocks.loadWorkspace.mockRejectedValueOnce(error);
    const html = renderToStaticMarkup(await Page());
    expect(mocks.unstableRethrow).toHaveBeenCalledWith(error);
    expect(html).toContain("Your apps can&#x27;t be shown right now");
    expect(html).toContain("Your apps don&#x27;t need it to go on running");
    expect(html).toContain("Try again");
    expect(html).toContain("npx switchyard-cli up");
    expect(html).toContain("switchyard-cli config set dokployUrlInContainer");
    // Without it, the second one changes only that person's own settings, and says that all is well.
    expect(html.match(/on Linux with <code>sudo<\/code> in front/g)).toHaveLength(2);
    expect(html).toContain("DOKPLOY_URL");
    expect(html).toContain(".env.local");
    expect(html).toMatch(/<details\b[^>]*>.*Show details<\/summary><pre[^>]*>fetch failed<\/pre><\/details>/);
    expect(html).not.toMatch(/<details\b[^>]*\bopen(?:\s|=|>)/);
    expect(html).not.toContain("private backend");
  });

  it("propagates actual Next auth redirects before rendering a failure state", async () => {
    let authRedirect: unknown;
    try {
      redirect("/login");
    } catch (error) {
      authRedirect = error;
    }
    expect(authRedirect).toBeDefined();
    mocks.loadWorkspace.mockRejectedValueOnce(authRedirect);
    await expect(Page()).rejects.toBe(authRedirect);
    expect(mocks.unstableRethrow).toHaveBeenCalledWith(authRedirect);
  });

  it("propagates a redirect nested inside an apparent network error", async () => {
    let authRedirect: unknown;
    try {
      redirect("/login");
    } catch (error) {
      authRedirect = error;
    }
    mocks.loadWorkspace.mockRejectedValueOnce(new TypeError("fetch failed", { cause: authRedirect }));
    await expect(Page()).rejects.toBe(authRedirect);
  });

  it.each([
    new TypeError("Cannot read properties of undefined"),
    new SyntaxError("Invalid JSON"),
  ])("renders a generic panel and reference for non-transport errors: %s", async (error) => {
    mocks.loadWorkspace.mockRejectedValueOnce(error);
    const html = renderToStaticMarkup(await Page());
    expect(html).toContain("Something went wrong");
    expect(html).toMatch(/Error reference: <code>[a-f0-9]{8}<\/code>/);
    expect(html).toContain("Show details");
    expect(mocks.unstableRethrow).toHaveBeenCalledWith(error);
  });

  it("says what an account without an organization can do", async () => {
    mocks.loadWorkspace.mockRejectedValueOnce(Object.assign(new Error("Your Dokploy account isn't allowed to do this."), { status: 403 }));
    const html = renderToStaticMarkup(await Page());
    expect(html).toContain("Your Dokploy account isn&#x27;t allowed to do this.");
    expect(html).not.toContain("We couldn&#x27;t load this page.");
  });
});

describe("route fallback UI", () => {
  it("refreshes workspace data when retrying an outage", () => {
    const retry = findRetry(DokployUnavailable());
    expect(retry).toBeDefined();
    retry!();
    expect(mocks.startTransition).toHaveBeenCalledOnce();
    expect(mocks.refresh).toHaveBeenCalledOnce();
  });

  it("comes back by itself once Dokploy does, and only looks while somebody waits for it", () => {
    vi.useFakeTimers();
    const document = { visibilityState: "visible" };
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("document", document);
    DokployUnavailable();
    const stops = mocks.effects.map((run) => run());
    vi.advanceTimersByTime(25_000);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    document.visibilityState = "hidden";
    vi.advanceTimersByTime(60_000);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    document.visibilityState = "visible";
    stops.forEach((stop) => stop?.());
    vi.advanceTimersByTime(60_000);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it("disables it while a workspace refresh is pending", () => {
    mocks.pending = true;
    const html = renderToStaticMarkup(createElement(DokployUnavailable));
    expect(html).toContain("Trying…");
    expect(html).toContain('disabled=""');
  });

  it.each([
    ["page", ErrorPage],
    ["global", GlobalError],
  ] as const)("shows a safe %s error reference, and asks the server again", (_name, Component) => {
    // Next hands over "reset" as well, which only shows the same broken page once more.
    const retry = vi.fn(), reset = vi.fn();
    const error = Object.assign(new Error("sensitive exception details"), {
      digest: "report-123",
      stack: "sensitive stack trace",
    });
    const element = Component({ error, retry, reset } as Parameters<typeof Component>[0]);
    const html = renderToStaticMarkup(element);
    expect(html).toContain("Something went wrong");
    expect(html).toContain("report-123");
    expect(html).toContain('href="/agent"');
    expect(html).toContain("Back to Switchyard");
    expect(html).not.toContain(error.message);
    expect(html).not.toContain(error.stack);
    expect(html).not.toContain("Show details");
    findRetry(element)!();
    expect(retry).toHaveBeenCalledOnce();
    expect(reset).not.toHaveBeenCalled();
  });

  it("says why a change was refused", () => {
    const html = renderToStaticMarkup(createElement(ErrorPage, { error: new Error(OTHER_PAGE_MESSAGE), retry: vi.fn() }));
    expect(html).toContain("Nothing was changed, because this request didn&#x27;t come from a page of this dashboard.");
    expect(html).toContain("Host header");
    expect(html).not.toContain("load this page");
  });

  it("renders global errors with their own document", () => {
    const html = renderToStaticMarkup(createElement(GlobalError, {
      error: new Error("hidden"), retry: vi.fn(),
    }));
    expect(html).toContain('<html lang="en">');
    expect(html).toContain("<body");
    expect(html).not.toContain("Error reference");
  });

  it("provides a project navigation link for missing pages", () => {
    const html = renderToStaticMarkup(createElement(NotFound));
    expect(html).toContain("404");
    expect(html).toContain("Page not found");
    expect(html).toContain('href="/agent"');
    expect(html).toContain("Back to Switchyard");
  });

  it("announces loading while hiding decorative skeletons", () => {
    const html = renderToStaticMarkup(createElement(Loading));
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-label="Loading your apps"');
    expect(html).toContain('aria-hidden="true"');
  });
});
