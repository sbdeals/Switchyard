import { createElement, isValidElement, useState, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AutoDomainDetails, AutoDomainNotice } from "@/agent/components/service/AutoDomainNotice";
import type { AutoDomainStatus } from "./auto-domains";

const mocks = vi.hoisted(() => ({
  getAutoDomainStatusAction: vi.fn(),
  repairAutoDomainsAction: vi.fn(),
  effects: [] as (() => void | (() => void))[],
}));

vi.mock("@/agent/lib/client-actions", () => mocks);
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
    expect(html).toContain("This computer&#x27;s IP address changed (203.0.113.10 → 203.0.113.20).");
    expect(html).toContain("IP address now:");
    expect(html).toContain("In the addresses of your apps:");
    expect(html).toContain("Update 2 addresses</button>");
    expect(html).toContain("in all your apps");
    expect(html).toContain("Nothing else in them changes, and addresses of your own stay as they are.");
    expect(html).toContain("After the update, new addresses are right, too.");
    expect(html).toContain("Some of these apps have to be deployed again before their new address opens.");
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
    expect(html).toContain("Tell Dokploy the new IP address</button>");
    expect(html).not.toContain("Update 0 addresses");
  });

  it("shows current values without a repair button when there is nothing to update", () => {
    const html = renderToStaticMarkup(details({ status: status({ staleCount: 0, domains: [], dokployIpStale: false, embeddedIps: ["203.0.113.20"] }) }));
    expect(html).toContain("IP address now:");
    expect(html).not.toContain("IP address changed");
    expect(html).not.toContain("Update ");
  });

  it("explains an unavailable host IP and does not offer a repair", () => {
    const html = renderToStaticMarkup(details({ status: status({ currentIp: null, staleCount: 0, domains: [], embeddedIps: [], dokployIpStale: false }) }));
    expect(html).toContain("Unknown");
    expect(html).toContain("npx switchyard-cli up");
    expect(html).not.toContain("Update ");
  });

  it("disables both controls during repair and exposes safe feedback accessibly", () => {
    const html = renderToStaticMarkup(details({ pending: true, error: "Not every address could be updated.", message: "Updated 1 address." }));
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
    expect(html).toContain("Deploy these again, then their new addresses open: Production API, Analytics.");
    expect(html).not.toContain("compose-one");
    expect(html).toContain('role="status"');
    expect(html).not.toContain("Update 2 addresses");
  });

  it("retains an explicit retry after the saved host is current but routing failed", () => {
    const html = renderToStaticMarkup(details({
      status: status({ staleCount: 0, domains: [], dokployIpStale: false }),
      retryDomainIds: ["domain-one"],
    }));
    expect(html).toContain("Try the rest again</button>");
    expect(html).toContain("Try again to finish.");
    expect(html).not.toContain("IP address changed");
  });
});

describe("on the Overview", () => {
  const overview = (state: AutoDomainStatus | null) => {
    vi.mocked(useState).mockReturnValueOnce([state, vi.fn()]);
    return renderToStaticMarkup(createElement(AutoDomainNotice, { quiet: true }));
  };

  it("is only there when an address has to be updated", () => {
    expect(overview(null)).toBe("");
    expect(overview(status({ currentIp: null, staleCount: 0, domains: [], embeddedIps: [], dokployIpStale: false }))).toBe("");
    expect(overview(status({ staleCount: 0, domains: [], dokployIpStale: false, embeddedIps: ["203.0.113.20"] }))).toBe("");
    expect(overview(status())).toContain("Update 2 addresses</button>");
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

  it("rereads the remaining changes after a partial repair", async () => {
    vi.mocked(useState).mockReturnValueOnce([status(), vi.fn()]).mockReturnValueOnce([false, vi.fn()]);
    const node = AutoDomainNotice({})!;
    mocks.effects[0]();
    await Promise.resolve();
    mocks.repairAutoDomainsAction.mockResolvedValue({ ok: false, error: "Not every address could be updated.", updated: 1, serverIpUpdated: true, composeNeedsDeploy: ["compose"] });
    node.props.onUpdate();
    await vi.waitFor(() => expect(mocks.getAutoDomainStatusAction).toHaveBeenCalledTimes(2));
    expect(mocks.repairAutoDomainsAction).toHaveBeenCalledOnce();
  });

  it("passes only retry IDs on an explicit retry and clears them after success", async () => {
    const clearRetries = vi.fn();
    for (const value of [status({ staleCount: 0, domains: [], dokployIpStale: false }), false, false, null, null, null, []]) {
      vi.mocked(useState).mockReturnValueOnce([value, vi.fn()]);
    }
    vi.mocked(useState).mockReturnValueOnce([["domain-one"], clearRetries]);
    const node = AutoDomainNotice({})!;
    mocks.effects[0]();
    await Promise.resolve();
    mocks.repairAutoDomainsAction.mockResolvedValue({ ok: true, updated: 1, serverIpUpdated: false, composeNeedsDeploy: [], failedDomainIds: [] });
    node.props.onUpdate();
    await vi.waitFor(() => expect(clearRetries).toHaveBeenCalledWith([]));
    expect(mocks.repairAutoDomainsAction).toHaveBeenCalledExactlyOnceWith(["domain-one"]);
  });

  it("retains Compose display names before rereading without the repaired candidates", async () => {
    const candidates = status();
    candidates.domains[1].serviceName = "Production API";
    const saveLabels = vi.fn();
    for (const value of [candidates, false, false, null, null, null, [], []]) {
      vi.mocked(useState).mockReturnValueOnce([value, vi.fn()]);
    }
    vi.mocked(useState).mockReturnValueOnce([{}, saveLabels]);
    const node = AutoDomainNotice({})!;
    mocks.effects[0]();
    await Promise.resolve();
    mocks.repairAutoDomainsAction.mockResolvedValue({ ok: true, updated: 2, serverIpUpdated: false, composeNeedsDeploy: ["compose"], failedDomainIds: [] });
    node.props.onUpdate();
    await vi.waitFor(() => expect(mocks.getAutoDomainStatusAction).toHaveBeenCalledTimes(2));
    expect(saveLabels.mock.calls[0][0]({ earlier: "Earlier stack" })).toEqual({ earlier: "Earlier stack", compose: "Production API" });
  });
});
