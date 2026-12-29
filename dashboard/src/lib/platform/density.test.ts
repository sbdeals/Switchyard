import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DensitySwitch } from "@/components/platform/Density";
import { ToolSection } from "@/components/platform/ToolSection";
import { ViewSection } from "@/agent/components/settings/ViewSection";
import { densityStore, DENSITY_KEY, parseDensity, viewPath } from "./density";

describe("default view", () => {
  it("shows the two legacy choices alongside Agent in Settings", () => {
    const html = renderToStaticMarkup(createElement(ViewSection));
    expect(html).toContain("Default view");
    expect(html).toContain('aria-label="Use Agent" aria-pressed="true"');
    for (const view of ["Simple", "Pro"]) expect(html).toContain(`aria-label="Use ${view}" aria-pressed="false"`);
  });

  it("defaults existing browsers to Agent, then follows a deliberate choice and later density changes", () => {
    const values = new Map([[DENSITY_KEY, "pro"]]);
    vi.stubGlobal("window", { localStorage: { getItem: values.get.bind(values), setItem: values.set.bind(values) } });
    const store = densityStore();
    expect(viewPath(store.readView())).toBe("/agent");
    expect(store.saveView("simple")).toBe(true);
    expect(densityStore().readView()).toBe("simple");
    expect(viewPath(store.readView())).toBe("/?workspace=1");
    store.write("pro");
    expect(densityStore().readView()).toBe("pro");
    expect(store.saveView("agent")).toBe(true);
    expect(densityStore().readView()).toBe("agent");
    expect(store.read()).toBe("pro");
    expect(store.saveView("pro")).toBe(true);
    expect(densityStore().readView()).toBe("pro");
    values.clear();
    expect(store.readView()).toBe("agent");
  });

  it("uses a fixed destination and reports a failed save when storage is unavailable", () => {
    vi.stubGlobal("window", { get localStorage() { throw Error("denied"); } });
    expect(densityStore().saveView("pro")).toBe(false);
    expect(viewPath(densityStore().readView())).toBe("/agent");
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("workspace density", () => {
  it.each([undefined, null, 1, {}, "PRO", "Pro", "unexpected", "simple"])("defaults %j to Simple", value => {
    expect(parseDensity(value)).toBe("simple");
  });

  it("uses the calm SSR snapshot before reading local storage", () => {
    const html = renderToStaticMarkup(createElement(DensitySwitch));
    expect(html).toMatch(/aria-pressed="true"[^>]*>.*Simple<\/button>/);
    expect(html).toMatch(/aria-pressed="false"[^>]*>Pro<\/button>/);
  });

  it("persists and synchronizes only density changes and storage clears", () => {
    const browser = new EventTarget();
    const values = new Map<string, string>();
    vi.stubGlobal("window", Object.assign(browser, {
      localStorage: { getItem: values.get.bind(values), setItem: values.set.bind(values) },
    }));
    const store = densityStore();
    const update = vi.fn();
    const unsubscribe = store.subscribe(update);
    store.write("pro");
    expect(update).toHaveBeenCalledOnce();
    expect(values.get(DENSITY_KEY)).toBe("pro");
    expect(densityStore().read()).toBe("pro");
    const send = (key: string | null) => browser.dispatchEvent(Object.assign(new Event("storage"), { key }));
    send("switchyard-theme");
    expect(update).toHaveBeenCalledOnce();
    values.set(DENSITY_KEY, "simple");
    send(DENSITY_KEY);
    expect(store.read()).toBe("simple");
    send(null);
    expect(update).toHaveBeenCalledTimes(3);
    unsubscribe();
    send(DENSITY_KEY);
    expect(update).toHaveBeenCalledTimes(3);
  });

  it("keeps the switch functional when storage is blocked or the last write fails", () => {
    const store = densityStore();
    vi.stubGlobal("window", { get localStorage() { throw Error("denied"); } });
    expect(store.read()).toBe("simple");
    store.write("pro");
    expect(store.read()).toBe("pro");
    vi.stubGlobal("window", { localStorage: { getItem: () => "pro", setItem() { throw Error("quota"); } } });
    store.write("simple");
    expect(store.read()).toBe("simple");
  });

  it("keeps advanced children mounted inside a collapsed native disclosure", () => {
    const html = renderToStaticMarkup(createElement(ToolSection, {
      id: "audit", title: "Change history", advanced: true,
    }, "Audit entries"));
    expect(html).toContain('id="audit"');
    expect(html).toMatch(/<details class="group"><summary.*Change history<\/summary>Audit entries/);
  });
});
