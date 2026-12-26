import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateCron } from "@/lib/platform/cron";
import { TriggerEditor, scheduleLabel } from "./TriggerEditor";
import { WorkflowStudio } from "./WorkflowStudio";

const density = vi.hoisted(() => ({ mode: "simple" }));
vi.mock("@/components/platform/Density", () => ({ useDensity: () => density }));

function schedule(expression: string) {
  return renderToStaticMarkup(createElement(TriggerEditor, {
    trigger: { type: "cron", expression }, change: vi.fn(),
  }));
}

describe("workflow disclosure", () => {
  beforeEach(() => { density.mode = "simple"; });

  it.each([
    ["0 9 * * 1-5", "Weekdays at 09:00 UTC"],
    ["0 9 * * *", "Every day at 09:00 UTC"],
    ["0 9 * * 1", "Mondays at 09:00 UTC"],
    ["0 * * * *", "Every hour, on the hour"],
  ])("shows an accurate preset for %s and the same expression in Pro", (expression, label) => {
    expect(validateCron(expression)).toBe(true);
    expect(scheduleLabel(expression)).toBe(label);
    const simple = schedule(expression);
    expect(simple).toContain(`value="${expression}" selected="">${label}</option>`);
    expect(simple).toContain("Custom schedule (advanced)");
    expect(simple).not.toContain("Cron schedule in UTC");
    density.mode = "pro";
    const pro = schedule(expression);
    expect(pro).toContain("Cron schedule in UTC");
    expect(pro).toContain(`value="${expression}"`);
  });

  it("keeps custom schedules visible and never silently substitutes a preset", () => {
    const expression = "5 4 * * SAT";
    expect(scheduleLabel(expression)).toBeUndefined();
    const html = schedule(expression);
    expect(html).toContain(`value="${expression}"`);
    expect(html).toContain('aria-invalid="false"');
    expect(schedule("bad")).toContain('aria-invalid="true"');
  });

  it.each(["simple", "pro"])("retains launcher anchors and safe test controls in %s", mode => {
    density.mode = mode;
    const html = renderToStaticMarkup(createElement(WorkflowStudio));
    for (const id of ["workflow-editor", "simulator", "run-history"]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain(mode === "simple" ? "Copy or check a value" : "Internal action");
    expect(html).toContain("Dry run");
    expect(html).toContain("Use sample data without secrets");
    expect(html).not.toContain("Run live");
    expect(html.includes('<details open=""')).toBe(mode === "pro");
  });
});
