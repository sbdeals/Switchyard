import { createElement, isValidElement, useState, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AutoDomainDetails, AutoDomainNotice } from "@/components/service/AutoDomainNotice";
import type { AutoDomainStatus } from "./auto-domains";

const mocks = vi.hoisted(() => ({
  getAutoDomainStatusAction: vi.fn(),
  repairAutoDomainsAction: vi.fn(),
  refresh: vi.fn(),
  effects: [] as (() => void | (() => void))[],
}));

vi.mock("@/lib/client-actions", () => mocks);
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: vi.fn((initial: unknown) => [initial, vi.fn()]),
  useRef: (initial: unknown) => ({ current: initial }),
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => void | (() => void)) => { mocks.effects.push(effect); },
}));

type Element = ReactElement<Record<string, unknown>>;
function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}

function status(patch: Partial<AutoDomainStatus> = {}): AutoDomainStatus {
  return {
    currentIp: "203.0.113.20",
    dokployIp: "203.0.113.10",
    dokployIpStale: true,
    embeddedIps: ["203.0.113.10"],
    staleCount: 2,
    domains: [
      { serviceType: "application", serviceId: "app", domainId: "domain-one", host: "app-abc123-203-0-113-10.sslip.io", newHost: "app-abc123-203-0-113-20.sslip.io", oldIp: "203.0.113.10" },
      { serviceType: "compose", serviceId: "compose", domainId: "domain-two", host: "web-abc123-203-0-113-10.traefik.me", newHost: "web-abc123-203-0-113-20.traefik.me", oldIp: "203.0.113.10" },
    ],
    ...patch,
  };
}

function details(patch: Partial<Parameters<typeof AutoDomainDetails>[0]> = {}) {
  return AutoDomainDetails({
    status: status(), loading: false, pending: false, error: null, message: null,
    onUpdate: vi.fn(), onRecheck: vi.fn(), ...patch,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.effects.length = 0;
  mocks.getAutoDomainStatusAction.mockResolvedValue({ ok: true, status: status() });
});

describe("auto URL repair notice", () => {
  it("compares embedded and current IPs and makes the bulk scope explicit", () => {
    const html = renderToStaticMarkup(details());
    expect(html).toContain("Server IP changed (203.0.113.10 → 203.0.113.20).");
    expect(html).toContain("Current host IP:");
    expect(html).toContain("IPs in auto URLs:");
    expect(html).toContain("Update 2 auto URLs</button>");
    expect(html).toContain("across your local services");
    expect(html).toContain("Custom domains");
    expect(html).toContain("HTTPS, port, and path stay unchanged");
    expect(html).toContain("This update also fixes future generated URLs.");
    expect(html).toContain("Compose URL changes take effect after redeploying the affected stacks.");
  });

  it("requires an explicit click before invoking the update handler", () => {
    const onUpdate = vi.fn();
    const node = details({ onUpdate });
    expect(onUpdate).not.toHaveBeenCalled();
    const button = elements(node).find((element) => element.type === "button" && element.props.onClick === onUpdate)!;
    expect(button.props.disabled).toBe(false);
    (button.props.onClick as () => void)();
    expect(onUpdate).toHaveBeenCalledOnce();
  });

  it("offers the same explicit action when only Dokploy's server setting is stale", () => {
    const html = renderToStaticMarkup(details({ status: status({ staleCount: 0, domains: [], embeddedIps: [] }) }));
    expect(html).toContain("Update Dokploy server IP</button>");
    expect(html).not.toContain("Update 0 auto URLs");
  });

  it("shows current values without a repair button when there is nothing to update", () => {
    const html = renderToStaticMarkup(details({ status: status({ staleCount: 0, domains: [], dokployIpStale: false, embeddedIps: ["203.0.113.20"] }) }));
    expect(html).toContain("Current host IP:");
    expect(html).not.toContain("Server IP changed");
    expect(html).not.toContain("Update ");
  });

  it("explains an unavailable host IP and does not offer a repair", () => {
    const html = renderToStaticMarkup(details({ status: status({ currentIp: null, staleCount: 0, domains: [], embeddedIps: [], dokployIpStale: false }) }));
    expect(html).toContain("Unavailable");
    expect(html).toContain("switchyard up");
    expect(html).not.toContain("Update ");
  });

  it("disables both controls during repair and exposes safe feedback accessibly", () => {
    const html = renderToStaticMarkup(details({ pending: true, error: "One domain could not be updated.", message: "Updated 1 auto URL." }));
    expect(html).toContain('aria-busy="true"');
    expect(html.match(/disabled=""/g)).toHaveLength(2);
    expect(html).toContain("Updating…");
    expect(html).toContain('role="alert"');
    expect(html).toContain('role="status"');
  });

  it("keeps the required Compose redeploy visible after the domain records are repaired", () => {
    const html = renderToStaticMarkup(details({
      status: status({ staleCount: 0, domains: [], dokployIpStale: false }),
      composeNeedsDeploy: ["compose-one", "compose-two"],
      composeLabels: { "compose-one": "Production API", "compose-two": "Analytics" },
    }));
    expect(html).toContain("Redeploy these Compose stacks from Overview to activate their updated URLs: Production API, Analytics.");
    expect(html).not.toContain("compose-one");
    expect(html).toContain('role="status"');
    expect(html).not.toContain("Update 2 auto URLs");
  });

  it("retains an explicit retry after the saved host is current but routing failed", () => {
    const html = renderToStaticMarkup(details({
      status: status({ staleCount: 0, domains: [], dokployIpStale: false }),
      retryDomainIds: ["domain-one"],
    }));
    expect(html).toContain("Retry updating auto URLs</button>");
    expect(html).toContain("Retry to finish applying them.");
    expect(html).not.toContain("Server IP changed");
  });
});

describe("auto URL notice lifecycle", () => {
  it("only reads on mount and discards a response after navigation", async () => {
    let resolve!: (result: unknown) => void;
    mocks.getAutoDomainStatusAction.mockReturnValue(new Promise((done) => { resolve = done; }));
    const setStatus = vi.fn();
    vi.mocked(useState).mockReturnValueOnce([null, setStatus]);
    renderToStaticMarkup(createElement(AutoDomainNotice));
    const cleanup = mocks.effects[0]();
    await Promise.resolve();
    expect(mocks.getAutoDomainStatusAction).toHaveBeenCalledOnce();
    expect(mocks.repairAutoDomainsAction).not.toHaveBeenCalled();
    if (cleanup) cleanup();
    resolve({ ok: true, status: status() });
    await Promise.resolve();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("refreshes domains and rereads remaining changes after a partial repair", async () => {
    vi.mocked(useState).mockReturnValueOnce([status(), vi.fn()]).mockReturnValueOnce([false, vi.fn()]);
    const node = AutoDomainNotice();
    mocks.effects[0]();
    await Promise.resolve();
    mocks.repairAutoDomainsAction.mockResolvedValue({ ok: false, error: "One auto URL could not be updated.", updated: 1, serverIpUpdated: true, composeNeedsDeploy: ["compose"] });
    node.props.onUpdate();
    await vi.waitFor(() => expect(mocks.getAutoDomainStatusAction).toHaveBeenCalledTimes(2));
    expect(mocks.repairAutoDomainsAction).toHaveBeenCalledOnce();
    expect(mocks.refresh).toHaveBeenCalledOnce();
  });

  it("passes only retry IDs on an explicit retry and clears them after success", async () => {
    const clearRetries = vi.fn();
    for (const value of [status({ staleCount: 0, domains: [], dokployIpStale: false }), false, false, null, null, null, []]) {
      vi.mocked(useState).mockReturnValueOnce([value, vi.fn()]);
    }
    vi.mocked(useState).mockReturnValueOnce([["domain-one"], clearRetries]);
    const node = AutoDomainNotice();
    mocks.effects[0]();
    await Promise.resolve();
    mocks.repairAutoDomainsAction.mockResolvedValue({ ok: true, updated: 1, serverIpUpdated: false, composeNeedsDeploy: [], failedDomainIds: [] });
    node.props.onUpdate();
    await vi.waitFor(() => expect(clearRetries).toHaveBeenCalledWith([]));
    expect(mocks.repairAutoDomainsAction).toHaveBeenCalledExactlyOnceWith(["domain-one"]);
  });

  it("retains Compose display names before refreshing away repaired candidates", async () => {
    const candidates = status();
    candidates.domains[1].serviceName = "Production API";
    const saveLabels = vi.fn();
    for (const value of [candidates, false, false, null, null, null, [], []]) {
      vi.mocked(useState).mockReturnValueOnce([value, vi.fn()]);
    }
    vi.mocked(useState).mockReturnValueOnce([{}, saveLabels]);
    const node = AutoDomainNotice();
    mocks.effects[0]();
    await Promise.resolve();
    mocks.repairAutoDomainsAction.mockResolvedValue({ ok: true, updated: 2, serverIpUpdated: false, composeNeedsDeploy: ["compose"], failedDomainIds: [] });
    node.props.onUpdate();
    await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
    expect(saveLabels.mock.calls[0][0]({ earlier: "Earlier stack" })).toEqual({ earlier: "Earlier stack", compose: "Production API" });
  });
});
