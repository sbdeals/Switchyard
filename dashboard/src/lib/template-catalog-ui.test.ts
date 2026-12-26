import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QuickDeployMenu } from "@/components/QuickDeployMenu";
import { CURATED_TEMPLATES, TEMPLATE_CATEGORIES } from "./switchyard-templates";

type Control = {
  "aria-label"?: string;
  role?: string;
  children?: unknown;
  disabled?: boolean;
  value?: string;
  href?: string;
  download?: string;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
  onKeyDown?: (event: unknown) => void;
};
const ui = vi.hoisted(() => ({
  states: [] as unknown[], cursor: 0, controls: [] as Control[], transitions: [] as Promise<void>[],
  list: vi.fn(), community: vi.fn(), curated: vi.fn(), deployed: vi.fn(), blueprint: vi.fn(), close: vi.fn(),
  ai: vi.fn(), image: vi.fn(),
}));

// Preserve hook state and run the actual event handlers between static renders.
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const i = ui.cursor++;
    if (!(i in ui.states)) ui.states[i] = typeof initial === "function" ? initial() : initial;
    return [ui.states[i], (next: unknown) => {
      ui.states[i] = typeof next === "function" ? next(ui.states[i]) : next;
    }];
  },
  useTransition: () => [false, (run: () => Promise<void>) => ui.transitions.push(run())],
}));
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (fn: typeof runtime.jsx): typeof runtime.jsx => (type, props, key) => {
    if (typeof type === "string") ui.controls.push(props as Control);
    return fn(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    if (typeof type === "string") ui.controls.push(props as Control);
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});
vi.mock("@/lib/client-actions", () => ({
  listTemplatesAction: ui.list, quickDeployTemplateAction: ui.community, quickDeployCuratedTemplateAction: ui.curated,
  quickDeployImageAction: ui.image,
}));
vi.mock("@/components/GithubDeployModal", () => ({ GithubDeployModal: () => null }));
vi.mock("@/components/use-focus-trap", () => ({ useDialogFocus: () => undefined }));
vi.mock("@/lib/engines", () => ({ ENGINE_LIST: [] }));

const environments = [{ environmentId: "prod", name: "Production" }, { environmentId: "dev", name: "Preview" }];
function render(envs = environments) {
  ui.cursor = 0;
  ui.controls = [];
  return renderToStaticMarkup(createElement(QuickDeployMenu, {
    projects: [{ projectId: "business", name: "Office", environments: envs }],
    menuOpen: true, onDeployed: ui.deployed, onBlueprint: ui.blueprint, onMenuOpenChange: ui.close,
    onAddAi: ui.ai,
  }));
}
function control(label: string): Control {
  const result = ui.controls.findLast((c) => c["aria-label"] === label || c.children === label
    || (c.role === "tab" && Array.isArray(c.children) && c.children[0] === label));
  if (!result) throw new Error(`Missing control ${label}`);
  return result;
}
function open(envs = environments) {
  render(envs);
  control("App catalog").onClick!();
  return render(envs);
}
const settle = () => Promise.all(ui.transitions.splice(0));

beforeEach(() => {
  vi.clearAllMocks();
  ui.states = [];
  ui.transitions = [];
  ui.list.mockResolvedValue({ ok: true, templates: [
    { id: "sample", name: "Example", description: "A test service", tags: ["automation"], logo: "" },
    { id: "other", name: "Another example", description: "Demo", tags: [], logo: "" },
  ] });
  ui.community.mockResolvedValue({ ok: true, id: "community-1" });
  ui.curated.mockResolvedValue({ ok: true, id: "stack-1" });
});

describe("template catalog", () => {
  it("preserves the deployment destination through reordering and passes it to AI creation", () => {
    render();
    render([...environments].reverse());
    expect(control("Target project and environment").value).toBe("prod");
    control("Target project and environment").onChange!({ target: { value: "dev" } });
    render();
    control("Add AI Node").onClick!();
    expect(ui.ai).toHaveBeenCalledExactlyOnceWith("dev");
  });

  it("requires a new selection after a target disappears, even if only one remains", async () => {
    open();
    const remaining = [environments[1]];
    expect(render(remaining)).toContain("Select a destination");
    expect(control("Deploy Home Jarvis Starter").disabled).toBe(true);
    control("Deploy Home Jarvis Starter").onClick!();
    expect(ui.curated).not.toHaveBeenCalled();
    control("Target project and environment").onChange!({ target: { value: "dev" } });
    render(remaining);
    control("Deploy Home Jarvis Starter").onClick!();
    await settle();
    expect(ui.curated).toHaveBeenCalledExactlyOnceWith("home-jarvis-starter", "dev");
  });

  it("recovers from a rejected quick deploy without disclosing the exception or losing the input", async () => {
    ui.image.mockRejectedValueOnce(new Error("private upstream data"));
    render();
    control("Docker image").onChange!({ target: { value: "nginx" } });
    render();
    const press = () => control("Docker image").onKeyDown!({ key: "Enter" });
    press();
    render();
    expect(control("Docker image").disabled).toBe(true);
    expect(control("Target project and environment").disabled).toBe(true);
    press();
    await settle();
    const html = render();
    expect(html).toContain("Check the service list before retrying.");
    expect(html).not.toContain("private upstream data");
    expect(control("Docker image")).toMatchObject({ value: "nginx", disabled: false });
    expect(ui.image).toHaveBeenCalledExactlyOnceWith("nginx", undefined, "prod", "");
  });

  it.each(["Describe a stack (Blueprint)", "Build with Blueprint"])("opens %s in the selected environment without deploying", (label) => {
    if (label === "Build with Blueprint") open();
    else render();
    control("Target project and environment").onChange!({ target: { value: "dev" } });
    render();
    control(label).onClick!();
    expect(ui.close).toHaveBeenCalledWith(false);
    expect(ui.blueprint).toHaveBeenCalledExactlyOnceWith("dev");
    expect(render()).not.toContain("Search app catalog");
    expect(ui.curated).not.toHaveBeenCalled();
    expect(ui.community).not.toHaveBeenCalled();
  });

  it("opens the local catalog with accessible tabs, deployment targets and setup instructions", () => {
    const html = open();
    expect(ui.list).not.toHaveBeenCalled();
    expect(html).toContain('aria-label="Close app catalog"');
    expect(html).toContain('aria-label="Search app catalog"');
    expect(html).toContain("Office / Production");
    expect(html.match(/role="tablist"/g)).toHaveLength(2);
    expect(html.match(/role="tab"/g)).toHaveLength(TEMPLATE_CATEGORIES.length + 3);
    const selected = [...html.matchAll(/role="tab" id="([^"]+)" aria-selected="true" tabindex="0"/g)];
    expect(selected).toHaveLength(2);
    for (const [, id] of selected) expect(html).toContain(`role="tabpanel" aria-labelledby="${id}"`);
    for (const tag of html.match(/<button[^>]*role="tab"[^>]*>/g)!) {
      const panel = tag.match(/aria-controls="([^"]+)"/)?.[1];
      expect(html).toContain(`id="${panel}" role="tabpanel"`);
    }
    expect(html.match(/<article\b/g)).toHaveLength(CURATED_TEMPLATES.length);
    expect(html.match(/Post-deploy setup checklist/g)).toHaveLength(CURATED_TEMPLATES.length);
    expect(html).toContain("Database or cache");
    expect(html).toContain("generated at deploy time");
    expect(html).toContain("Keep initial setup private.");
    expect(html).toContain("Download n8n workflow");
    const link = control("Download n8n workflow");
    const workflow = CURATED_TEMPLATES.find((t) => t.workflow)!.workflow!;
    expect(link.download).toBe(workflow.filename);
    expect(link.href).toBe(`data:application/json;charset=utf-8,${encodeURIComponent(workflow.json)}`);
  });

  it("combines category and search and moves focus on keyboard tab selection", () => {
    open();
    const focus = vi.fn();
    control("Template category").onKeyDown!({
      key: "End", preventDefault: vi.fn(),
      currentTarget: { querySelectorAll: () => Array.from({ length: TEMPLATE_CATEGORIES.length + 1 }, () => ({ focus })) },
    });
    const web = render();
    expect(focus).toHaveBeenCalledOnce();
    expect(web).toContain("Business Website");
    expect(web).not.toContain("Home Jarvis");
    control("Search app catalog").onChange!({ target: { value: "  gHoSt " } });
    expect(render().match(/<article\b/g)).toHaveLength(1);
    control("Home & Personal").onClick!();
    expect(render()).toContain("No templates match your search.");
    expect(ui.list).not.toHaveBeenCalled();
  });

  it("deploys to the selected environment and reports busy, failure and success", async () => {
    ui.curated.mockResolvedValueOnce({ ok: false, error: "Service unavailable." });
    open();
    control("Target project and environment").onChange!({ target: { value: "dev" } });
    render();
    control("Deploy Home Jarvis Starter").onClick!();
    expect(ui.curated).toHaveBeenCalledWith("home-jarvis-starter", "dev");
    expect(render()).toContain("Deploying…");
    expect(control("Deploy Inbound Document Pipeline").disabled).toBe(true);
    expect(control("Close app catalog").disabled).toBe(true);
    expect(control("Community (Dokploy)").disabled).toBe(true);
    control("Close app catalog").onClick!();
    expect(render()).toContain("Deploying…");
    await settle();
    expect(render()).toMatch(/role="alert"[^>]*>.*Service unavailable\./);
    control("Deploy Home Jarvis Starter").onClick!();
    await settle();
    expect(ui.deployed).toHaveBeenCalledWith("stack-1");
    expect(render()).not.toContain("Search app catalog");
    expect(ui.community).not.toHaveBeenCalled();
  });

  it("loads Dokploy lazily, allows retry and keeps community search and deployment", async () => {
    ui.list.mockResolvedValueOnce({ ok: false, error: "Catalog unavailable" });
    open();
    control("Community (Dokploy)").onClick!();
    expect(render()).toContain("Loading catalog…");
    await settle();
    expect(render()).toContain("Catalog unavailable");
    control("Retry").onClick!();
    await settle();
    render();
    control("Switchyard Templates").onClick!();
    expect(render()).toContain("Home Jarvis Starter");
    control("Community (Dokploy)").onClick!();
    expect(render()).toContain("Another example");
    expect(ui.list).toHaveBeenCalledTimes(2);
    control("Search app catalog").onChange!({ target: { value: "AUTOMATION" } });
    expect(render()).not.toContain("Another example");
    control("Deploy Example").onClick!();
    await settle();
    expect(ui.community).toHaveBeenCalledWith("sample", "prod");
    expect(ui.deployed).toHaveBeenCalledWith("community-1");
    expect(ui.curated).not.toHaveBeenCalled();
  });

  it("reports an interrupted request without revealing the response or leaving deployment disabled", async () => {
    ui.curated.mockRejectedValueOnce(new TypeError("network failure with private values"));
    open();
    control("Deploy Home Jarvis Starter").onClick!();
    await settle();
    const html = render();
    expect(html).toContain("Check the service list before retrying.");
    expect(html).not.toContain("private values");
    expect(control("Deploy Home Jarvis Starter").disabled).toBe(false);
    expect(ui.deployed).not.toHaveBeenCalled();
  });

  it("guards both deploy actions if a project has no environments", async () => {
    expect(open([])).toContain("Add an environment in Projects");
    expect(control("Deploy Home Jarvis Starter").disabled).toBe(true);
    control("Deploy Home Jarvis Starter").onClick!();
    control("Community (Dokploy)").onClick!();
    await settle();
    render([]);
    expect(control("Deploy Example").disabled).toBe(true);
    control("Deploy Example").onClick!();
    expect(ui.community).not.toHaveBeenCalled();
    expect(ui.curated).not.toHaveBeenCalled();
  });
});
