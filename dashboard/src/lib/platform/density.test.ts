import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DensitySwitch } from "@/components/platform/Density";
import { ToolSection } from "@/components/platform/ToolSection";
import { densityStore, DENSITY_KEY, parseDensity } from "./density";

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
