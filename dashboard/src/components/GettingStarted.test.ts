import { Children, isValidElement, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AI_PLAN, type AiPlan } from "@/lib/ai-nodes/catalog";
import { AiPlanner } from "./AiPlanner";
import { GettingStarted } from "./GettingStarted";

// Retain the guide's local state between renders in Vitest's Node environment.
const ui = vi.hoisted(() => ({ state: [] as unknown[], cursor: 0, dismissed: false }));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const index = ui.cursor++;
    if (!(index in ui.state)) ui.state[index] = initial;
    return [ui.state[index], (value: unknown) => { ui.state[index] = value; }];
  },
  useSyncExternalStore: () => ui.dismissed,
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("./AiPlanner", () => ({ AiPlanner: () => null }));

const onLaunch = vi.fn();
const onNavigate = vi.fn();
const onDismiss = vi.fn();
const project = { projectId: "p", name: "Shop", environments: [{ environmentId: "prod", name: "Production" }] };

type GuideButton = {
  children?: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  "aria-label"?: string;
};

function render(options: Partial<ComponentProps<typeof GettingStarted>> = {}) {
  ui.cursor = 0;
  const tree = GettingStarted({
    userId: null, projects: [project], services: [], canAddAi: true,
    onLaunch, onNavigate, onDismiss, ...options,
  });
  const buttons = new Map<string, GuideButton>();
  let planner: ComponentProps<typeof AiPlanner> | undefined;
  function visit(node: ReactNode) {
    Children.forEach(node, child => {
      if (!isValidElement<{ children?: ReactNode }>(child)) return;
      if (child.type === "button" && isValidElement<GuideButton>(child)) {
        buttons.set(child.props["aria-label"] ?? renderToStaticMarkup(child.props.children), child.props);
      }
      if (child.type === AiPlanner && isValidElement<ComponentProps<typeof AiPlanner>>(child)) planner = child.props;
      visit(child.props.children);
    });
  }
  visit(tree);
  function button(label: string) {
    const match = [...buttons.entries()].find(([text]) => text.includes(label));
    if (!match) throw new Error(`Missing control ${label}`);
    return match[1];
  }
  return { html: renderToStaticMarkup(tree), planner, button, click: (label: string) => button(label).onClick() };
}

beforeEach(() => {
  vi.clearAllMocks();
  ui.state = [];
  ui.dismissed = false;
});

describe("guided first run", () => {
  it("reopens a previously dismissed guide and keeps the real checklist one disclosure away", () => {
    ui.dismissed = true;
    expect(render().html).toBe("");
    const guide = render({ forceGuide: true });
    expect(guide.html).toContain("Pick a goal");
    expect(guide.html).toContain("Setup checklist");
    expect(guide.html).toContain("1 of 5 complete");
    guide.click("Dismiss getting started");
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(onLaunch).not.toHaveBeenCalled();
  });

  it.each([
    ["Launch an app", "Browse app templates", "app"],
    ["Automate a workflow", "Open workflow editor", "workflow"],
  ])("lets owners skip AI for %s", (goal, action, destination) => {
    render().click(goal);
    render().click("Continue without AI");
    expect(onLaunch).not.toHaveBeenCalled();
    render().click(action);
    expect(onLaunch).toHaveBeenCalledWith(destination, undefined);
  });

  it("retains the selected plan on Back and only hands it off after explicit review", () => {
    render().click("Run private AI");
    const plan: AiPlan = { ...DEFAULT_AI_PLAN, tier: "tee" };
    const setup = render();
    expect(setup.planner?.modelsOnly).toBe(true);
    setup.planner!.onChange(plan);
    render().click("Review AI plan");
    render().click("Back");
    expect(render().planner?.value).toEqual(plan);
    render().click("Review AI plan");
    expect(onLaunch).not.toHaveBeenCalled();
    render().click("Open AI setup");
    expect(onLaunch).toHaveBeenCalledWith("ai", plan);
  });

  it("keeps an optional AI setup separate from the app launch", () => {
    render().click("Launch an app");
    const plan: AiPlan = { ...DEFAULT_AI_PLAN, presetId: "loyal-6gb", turboQuant: true };
    render().planner!.onChange(plan);
    render().click("Review AI plan");
    const review = render();
    expect(review.html).toContain("Loyal 6GB");
    expect(review.html).toContain("TurboQuant");
    review.click("Set up AI first");
    expect(onLaunch).toHaveBeenCalledWith("ai", plan);
    render().click("Browse app templates");
    expect(onLaunch).toHaveBeenLastCalledWith("app", undefined);
  });

  it("rechecks project and permission changes while the guide is open", () => {
    render().click("Run private AI");
    render().click("Review AI plan");
    render({ projects: [] }).click("Create a project");
    expect(onNavigate).toHaveBeenCalledWith(expect.objectContaining({ id: "project" }));
    expect(render({ canAddAi: false }).button("AI setup unavailable").disabled).toBe(true);
    expect(onLaunch).not.toHaveBeenCalled();
  });
});
