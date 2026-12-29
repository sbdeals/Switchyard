import { beforeEach, describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import type { Application } from "./dokploy";
import { DomainsTab } from "../components/service/AppTabs";

const mocks = vi.hoisted(() => ({
  states: [] as unknown[],
  cursor: 0,
  started: [] as Promise<unknown>[],
  useDirtyGuard: vi.fn(),
  createDomainAction: vi.fn(),
  generateDomainAction: vi.fn(),
  updateDomainAction: vi.fn(),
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
}));
vi.mock("@/agent/components/use-work", () => ({ useWork: () => [false, (work: () => Promise<unknown>) => { mocks.started.push(work()); }] }));
vi.mock("@/agent/components/DirtyGuard", () => ({ useDirtyGuard: mocks.useDirtyGuard }));
vi.mock("@/agent/lib/client-actions", () => ({
  createDomainAction: mocks.createDomainAction,
  generateDomainAction: mocks.generateDomainAction,
  updateDomainAction: mocks.updateDomainAction,
}));
vi.mock("@/agent/app/actions", () => ({}));
vi.mock("@/agent/app/deploy-trigger-actions", () => ({}));
vi.mock("@/agent/app/deploy-actions", () => ({}));
vi.mock("@/agent/app/compose-export-actions", () => ({}));
vi.mock("@/agent/components/service/DomainHttpsToggle", () => ({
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
function click(node: ReactNode, label: string) {
  const button = elements(node).find((item) => item.type === "button" &&
    (item.props["aria-label"] === label || [item.props.children].flat().includes(label)));
  if (!button) throw new Error(`Missing ${label} button`);
  (button.props.onClick as () => void)();
}

const app = { id: "app-1", appName: "example-app", kind: "application", sourceType: "git", domains: [] } as unknown as Application;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.states = [];
  mocks.cursor = 0;
  mocks.started = [];
  mocks.createDomainAction.mockResolvedValue({ ok: true });
  mocks.generateDomainAction.mockResolvedValue({ ok: true, host: "example.invalid" });
  mocks.updateDomainAction.mockResolvedValue({ ok: true });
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

  it("keeps a typed port when the hint changes in the background, also one that equals an older hint", () => {
    edit(render(app), { port: "8080" });
    const hinted = { ...app, suggestedDomainPort: 5006 };
    expect(port(render(hinted))).toBe("8080");
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Domains", true);
    edit(render(hinted), { port: "3000" });
    const node = render(hinted);
    expect(port(node)).toBe("3000");
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Domains", true);
    generate(node);
    expect(mocks.generateDomainAction).toHaveBeenCalledWith("app-1", "example-app", 3000);
  });

  it("is clean again when what has been typed is what the form shows by itself", () => {
    edit(render(app), { host: "www", port: "8080" });
    edit(render(app), { host: "", port: "3000" });
    render(app);
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Domains", false);
  });

  // The app's port is a guess until its image has been pulled.
  it("follows a corrected port while only something else has been typed", async () => {
    edit(render(app), { host: "www.example.invalid" });
    const node = render({ ...app, suggestedDomainPort: 8080 });
    expect(port(node)).toBe("8080");
    click(node, "Add");
    await Promise.all(mocks.started);
    expect(mocks.createDomainAction).toHaveBeenCalledWith("app-1", expect.objectContaining({ host: "www.example.invalid", port: 8080 }));
  });

  it.each(["80", "8080", "800"])("lets somebody type %s after the port was corrected from 80 to 3000", async (typed) => {
    const image = { ...app, sourceType: "docker" } as Application;
    edit(render(image), { host: "www.example.invalid" });
    const corrected = { ...image, suggestedDomainPort: 3000 };
    let field = "";
    for (const key of typed) {
      edit(render(corrected), { port: field + key });
      field = port(render(corrected));
    }
    expect(field).toBe(typed);
    click(render(corrected), "Add");
    await Promise.all(mocks.started);
    expect(mocks.createDomainAction).toHaveBeenCalledWith("app-1", expect.objectContaining({ port: Number(typed) }));
  });

  it.each([[{}, 8080], [{ port: "3000" }, 3000]])("edits a link whose port gets corrected meanwhile: %j", async (typed, saved) => {
    const row = (port: number) => {
      const states = mocks.states;
      mocks.states = [];
      const { type, props } = component(render({ ...app, domains: [{
        domainId: "domain-1", host: "web.example.invalid", port, https: true, certificateType: "none", path: "/",
      }] } as unknown as Application), "DomainRow");
      Object.assign(mocks, { states, cursor: 0 });
      return (type as (props: unknown) => ReactNode)(props);
    };
    click(row(80), "Edit domain");
    edit(row(80), { path: "/app", ...typed });
    click(row(8080), "Save");
    await Promise.all(mocks.started);
    expect(mocks.updateDomainAction).toHaveBeenCalledWith("domain-1", expect.objectContaining({ path: "/app", port: saved }));
  });

  it("saves the edited port, then resets to the app hint and a clean baseline", async () => {
    const hinted = { ...app, suggestedDomainPort: 5006 };
    let node = render(hinted);
    edit(node, { host: "new.example.invalid", port: "8080" });
    node = render(hinted);
    click(node, "Add");
    await Promise.all(mocks.started);
    expect(mocks.createDomainAction).toHaveBeenCalledWith("app-1", expect.objectContaining({
      host: "new.example.invalid", port: 8080,
    }));
    node = render(hinted);
    expect(port(node)).toBe("5006");
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Domains", false);
  });
});
