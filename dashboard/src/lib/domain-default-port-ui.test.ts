import { beforeEach, describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import type { Application } from "./dokploy";
import { DomainsTab } from "../components/service/AppTabs";

const mocks = vi.hoisted(() => ({
  states: [] as unknown[],
  cursor: 0,
  transitions: [] as Promise<unknown>[],
  useDirtyGuard: vi.fn(),
  createDomainAction: vi.fn(),
  generateDomainAction: vi.fn(),
}));

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = mocks.cursor++;
    if (index >= mocks.states.length) mocks.states.push(typeof initial === "function" ? initial() : initial);
    return [mocks.states[index], (next: unknown) => {
      mocks.states[index] = typeof next === "function" ? next(mocks.states[index]) : next;
    }];
  },
  useTransition: () => [false, (run: () => Promise<unknown>) => { mocks.transitions.push(run()); }],
}));
vi.mock("@/components/DirtyGuard", () => ({ useDirtyGuard: mocks.useDirtyGuard }));
vi.mock("@/lib/client-actions", () => ({
  createDomainAction: mocks.createDomainAction,
  generateDomainAction: mocks.generateDomainAction,
}));
vi.mock("@/app/actions", () => ({}));
vi.mock("@/app/deploy-trigger-actions", () => ({}));
vi.mock("@/app/deploy-actions", () => ({}));
vi.mock("@/app/compose-export-actions", () => ({}));
vi.mock("@/components/service/DomainHttpsToggle", () => ({
  useDomainHttps: () => ({ https: false, hint: "", onChange: vi.fn() }),
  DomainHttpsToggle: () => null,
}));

type Element = ReactElement<Record<string, unknown>>;
function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}
function component(node: ReactNode, name: string): Element {
  const found = elements(node).find((item) => typeof item.type === "function" && item.type.name === name);
  if (!found) throw new Error(`Missing ${name}`);
  return found;
}
function render(app: Application): ReactNode {
  mocks.cursor = 0;
  return DomainsTab({ app });
}
function port(node: ReactNode): string {
  return (component(node, "DomainFields").props.value as { port: string }).port;
}
function edit(node: ReactNode, patch: Record<string, string>) {
  (component(node, "DomainFields").props.onChange as (patch: Record<string, string>) => void)(patch);
}
function generate(node: ReactNode) {
  (component(node, "GenerateUrlBtn").props.onClick as () => void)();
}
function add(node: ReactNode) {
  const button = elements(node).find((item) => item.type === "button");
  if (!button) throw new Error("Missing Add button");
  (button.props.onClick as () => void)();
}

const app = { id: "app-1", appName: "example-app", kind: "application", sourceType: "git", domains: [] } as unknown as Application;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.states = [];
  mocks.cursor = 0;
  mocks.transitions = [];
  mocks.createDomainAction.mockResolvedValue({ ok: true });
  mocks.generateDomainAction.mockResolvedValue({ ok: true, host: "example.invalid" });
});

describe("new domain defaults", () => {
  it.each(["git", "github", null] as const)("defaults a repo/CLI app (%s source) to 3000 without making the form dirty", (sourceType) => {
    const node = render({ ...app, sourceType });
    expect(port(node)).toBe("3000");
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Domains", false);
    generate(node);
    expect(mocks.generateDomainAction).toHaveBeenCalledWith("app-1", "example-app", 3000);
  });

  it("defaults Docker images to 80 without making the form dirty", () => {
    const node = render({ ...app, sourceType: "docker" });
    expect(port(node)).toBe("80");
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Domains", false);
  });

  it("honors the server's numeric PORT or existing-domain hint", () => {
    const node = render({ ...app, suggestedDomainPort: 5006 });
    expect(port(node)).toBe("5006");
    generate(node);
    expect(mocks.generateDomainAction).toHaveBeenCalledWith("app-1", "example-app", 5006);
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Domains", false);
  });

  it("follows a refreshed hint only while untouched", () => {
    render(app);
    expect(port(render({ ...app, suggestedDomainPort: 5006 }))).toBe("5006");
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Domains", false);
  });

  it("preserves edits and their dirty baseline when a background port hint changes", () => {
    let node = render(app);
    edit(node, { port: "8080" });
    node = render({ ...app, suggestedDomainPort: 5006 });
    expect(port(node)).toBe("8080");
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Domains", true);
    edit(node, { port: "3000" });
    node = render({ ...app, suggestedDomainPort: 5006 });
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Domains", false);
    expect(port(node)).toBe("5006");
    generate(node);
    expect(mocks.generateDomainAction).toHaveBeenCalledWith("app-1", "example-app", 5006);
  });

  it("saves the edited port, then resets to the app hint and a clean baseline", async () => {
    const hinted = { ...app, suggestedDomainPort: 5006 };
    let node = render(hinted);
    edit(node, { host: "new.example.invalid", port: "8080" });
    node = render(hinted);
    add(node);
    await Promise.all(mocks.transitions);
    expect(mocks.createDomainAction).toHaveBeenCalledWith("app-1", expect.objectContaining({
      host: "new.example.invalid", port: 8080,
    }));
    node = render(hinted);
    expect(port(node)).toBe("5006");
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Domains", false);
  });
});
