import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Preview, settingMessage, StackSetup } from "@/components/vertical-stacks/StackSetup";
import { getStack, VERTICAL_STACKS } from ".";

const controls = vi.hoisted(() => ({
  copy: undefined as (() => Promise<void>) | undefined,
  field: undefined as { current: unknown } | undefined,
}));

// Capture the real event handler and its textarea ref in the Node renderer.
function record(type: unknown, props: unknown) {
  const element = props as { onClick?: () => Promise<void>; ref?: { current: unknown } };
  if (type === "button") controls.copy ??= element.onClick;
  if (type === "textarea") controls.field = element.ref;
}
vi.mock("react/jsx-runtime", async original => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (fn: typeof runtime.jsx): typeof runtime.jsx => (type, props, key) => {
    record(type, props);
    return fn(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async original => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    record(type, props);
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});

afterEach(() => {
  controls.copy = undefined;
  controls.field = undefined;
  vi.unstubAllGlobals();
});

describe("keyboard access to setup and export", () => {
  it("keeps the scrollable setup region in the tab order with an inset focus indicator", () => {
    const html = renderToStaticMarkup(createElement(StackSetup, {
      stack: getStack("law-firm")!, canConfigure: false, onClose() {},
    }));
    expect(html).toMatch(/<div [^>]*role="dialog" aria-modal="true"/);
    const scroll = html.match(/<div [^>]*role="region"[^>]*>/)?.[0];
    expect(scroll).toContain('tabindex="0"');
    expect(scroll).toContain('aria-label="Stack setup and configuration"');
    expect(scroll).toContain("focus-visible:-outline-offset-2");
    expect(scroll).toContain("focus-visible:outline-violet");
  });

  it.each(["compose.yaml", "workflow.json"] as const)("selects only the %s preview if clipboard access fails", async file => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
    const content = "</textarea><script>untrusted()</script>";
    const html = renderToStaticMarkup(createElement(Preview, { file, content }));
    const field = html.match(/<textarea [^>]*>/)?.[0];
    expect(field).toContain('readOnly=""');
    expect(field).toContain('aria-label="' + (file === "compose.yaml" ? "Compose file" : "n8n workflow JSON") + ' preview"');
    expect(html).not.toContain("<script>");
    const focus = vi.fn();
    const select = vi.fn();
    controls.field!.current = { focus, select };
    await controls.copy!();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(content);
    expect(focus).toHaveBeenCalledOnce();
    expect(select).toHaveBeenCalledOnce();
  });

  it("offers specific correction guidance for invalid public fields without reflecting input", () => {
    for (const stack of VERTICAL_STACKS) {
      for (const field of stack.env.filter(item => !item.secret)) {
        expect(settingMessage(field, field.default!)).toBe("");
        expect(settingMessage(field, "private-token=123")).toBe(field.description);
      }
    }
    const home = getStack("home-network")!;
    const zone = home.env.find(item => item.name === "TZ")!;
    const port = home.env.find(item => item.name === "VPN_PORT")!;
    expect(settingMessage(zone, "Invalid/Zone")).toBe(zone.description);
    expect(settingMessage(zone, "America/New_York")).toBe("");
    expect(settingMessage(port, "65535")).toBe(port.description);
    expect(settingMessage(port, "51822")).toBe("");
  });
});
