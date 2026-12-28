import { afterEach, describe, expect, it, vi } from "vitest";

type Effect = { dependencies?: readonly unknown[]; cleanup?: () => void };
type HookInstance = { slots: unknown[]; cursor: number; pending: (() => void)[] };
const hooks = vi.hoisted(() => ({ current: null as HookInstance | null }));

// Exercise the actual hook's listeners and ref lifecycle without a DOM package.
// Each instance retains hook slots, effects and cleanup across explicit renders.
vi.mock("react", () => ({
  useRef: (initial: unknown) => {
    const instance = hooks.current!;
    const index = instance.cursor++;
    return instance.slots[index] ??= { current: initial };
  },
  useState: (initial: unknown) => {
    const instance = hooks.current!;
    const index = instance.cursor++;
    if (!(index in instance.slots)) instance.slots[index] = initial;
    return [instance.slots[index], (update: unknown) => {
      instance.slots[index] = typeof update === "function" ? update(instance.slots[index]) : update;
    }];
  },
  useCallback: (callback: unknown) => { hooks.current!.cursor++; return callback; },
  useEffect: (callback: () => void | (() => void), dependencies?: readonly unknown[]) => {
    const instance = hooks.current!;
    const index = instance.cursor++;
    const previous = instance.slots[index] as Effect | undefined;
    if (previous && dependencies && previous.dependencies
      && dependencies.length === previous.dependencies.length
      && dependencies.every((value, position) => Object.is(value, previous.dependencies![position]))) return;
    const effect: Effect = { dependencies };
    instance.slots[index] = effect;
    instance.pending.push(() => { previous?.cleanup?.(); effect.cleanup = callback() || undefined; });
  },
}));

import { useDialogFocus } from "../components/use-focus-trap";

let activeElement: FakeElement | null = null;
const setActiveElement = (element: FakeElement) => { activeElement = element; for (const listener of focusListeners) listener(); };
const listeners = new Set<(event: KeyboardEvent) => void>();
const focusListeners = new Set<() => void>();
const instances: ReturnType<typeof createHook>[] = [];

class FakeElement {
  isConnected = true;
  tabIndex = 0;
  disabled = false;
  escapeHandled = false;
  children: FakeElement[] = [];
  attributes = new Set<string>();
  focus = vi.fn(() => setActiveElement(this));
  hasAttribute(name: string) { return this.attributes.has(name); }
  getClientRects() { return [{}]; }
  matches() { return this.disabled; }
  closest() { return this.escapeHandled ? this : null; }
  contains(child: FakeElement): boolean { return child === this || this.children.some((node) => node.contains(child)); }
  querySelector() { return null; }
  querySelectorAll() { return this.children; }
}

function installDocument() {
  activeElement = new FakeElement();
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible" }));
  vi.stubGlobal("document", {
    get activeElement() { return activeElement; },
    addEventListener: (type: string, listener: () => void) => (type === "focusin" ? focusListeners : listeners).add(listener),
    removeEventListener: (type: string, listener: () => void) => (type === "focusin" ? focusListeners : listeners).delete(listener),
  });
}

function dispatch(key: string, target = activeElement, shiftKey = false) {
  let stopped = false;
  const event = {
    key, target, shiftKey,
    preventDefault: vi.fn(),
    stopImmediatePropagation: vi.fn(() => { stopped = true; }),
  };
  for (const listener of listeners) {
    listener(event as unknown as KeyboardEvent);
    if (stopped) break;
  }
  return event;
}

function createHook(onClose: () => void) {
  const instance: HookInstance = { slots: [], cursor: 0, pending: [] };
  let callback: (node: HTMLElement | null) => void;
  let close = onClose;
  const render = (nextClose = close) => {
    close = nextClose;
    instance.cursor = 0;
    hooks.current = instance;
    // eslint-disable-next-line react-hooks/rules-of-hooks -- The mocked dispatcher above runs this hook inside an explicit render/cleanup harness.
    callback = useDialogFocus<HTMLElement>(close);
    hooks.current = null;
    for (const effect of instance.pending.splice(0)) effect();
  };
  const hook = {
    render,
    /** `inside`: what happens in the panel before the trap is armed. */
    attach: (panel: FakeElement | null, inside = () => {}) => { callback(panel as unknown as HTMLElement | null); inside(); render(); },
    unmount: () => {
      for (const slot of instance.slots) {
        const effect = slot as Effect | undefined;
        effect?.cleanup?.();
        if (effect?.cleanup) effect.cleanup = undefined;
      }
    },
  };
  instances.push(hook);
  render();
  return hook;
}

afterEach(() => {
  for (const instance of instances.splice(0).reverse()) instance.unmount();
  listeners.clear();
  focusListeners.clear();
  hooks.current = null;
  vi.unstubAllGlobals();
});

describe("dialog focus hook behavior", () => {
  it("arms when a panel appears after initial absence and removes its listener on close", () => {
    installDocument();
    const opener = activeElement;
    const close = vi.fn();
    const hook = createHook(close);
    expect(listeners.size).toBe(0);
    const panel = new FakeElement();
    hook.attach(panel);
    expect(activeElement).toBe(panel);
    expect(listeners.size).toBe(1);
    expect(dispatch("Escape").preventDefault).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    hook.attach(null);
    expect(listeners.size).toBe(0);
    expect(activeElement).toBe(opener);
    dispatch("Escape");
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes only the topmost deployment panel, then returns Escape to its service panel", () => {
    installDocument();
    const closeService = vi.fn();
    const service = createHook(closeService);
    const servicePanel = new FakeElement();
    const deploymentOpener = new FakeElement();
    servicePanel.children = [deploymentOpener];
    service.attach(servicePanel);
    deploymentOpener.focus();
    const closeDeployment = vi.fn();
    const deployment = createHook(closeDeployment);
    deployment.attach(new FakeElement());
    dispatch("Escape");
    expect(closeDeployment).toHaveBeenCalledOnce();
    expect(closeService).not.toHaveBeenCalled();
    deployment.unmount();
    expect(activeElement).toBe(deploymentOpener);
    dispatch("Escape");
    expect(closeService).toHaveBeenCalledOnce();
  });

  it("gives the focus back to its opener when a headline in the panel has taken it at once", () => {
    installDocument();
    const opener = activeElement;
    const hook = createHook(vi.fn());
    const panel = new FakeElement(), headline = new FakeElement();
    panel.children = [headline];
    hook.attach(panel, () => headline.focus());
    expect(activeElement).toBe(panel);
    hook.attach(null);
    expect(activeElement).toBe(opener);
  });

  it("uses the latest close handler and leaves inline-editor Escape handling intact", () => {
    installDocument();
    const first = vi.fn();
    const latest = vi.fn();
    const hook = createHook(first);
    const panel = new FakeElement();
    hook.attach(panel);
    hook.render(latest);
    expect(listeners.size).toBe(1);
    const editor = new FakeElement();
    editor.escapeHandled = true;
    expect(dispatch("Escape", editor).preventDefault).not.toHaveBeenCalled();
    expect(latest).not.toHaveBeenCalled();
    dispatch("Escape", panel);
    expect(latest).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
  });

  it("wraps keyboard focus at both tab boundaries", () => {
    installDocument();
    const hook = createHook(vi.fn());
    const panel = new FakeElement();
    const first = new FakeElement();
    const last = new FakeElement();
    panel.children = [first, last];
    hook.attach(panel);
    dispatch("Tab");
    expect(activeElement).toBe(first);
    dispatch("Tab", first, true);
    expect(activeElement).toBe(last);
    dispatch("Tab");
    expect(activeElement).toBe(first);
  });

  describe("when what had the focus is switched off or gone", () => {
    const body = new FakeElement();
    const open = () => {
      installDocument();
      const panel = new FakeElement();
      const [resize, name, save, remove, last] = panel.children = Array.from({ length: 5 }, () => new FakeElement());
      createHook(vi.fn()).attach(panel);
      save.focus();
      return { panel, resize, name, save, remove, last };
    };
    type Parts = Record<string, FakeElement>;
    /** Where Tab, or Shift and Tab, goes after the browser has taken the focus away without a word. */
    const tab = (parts: Parts, back = false) => {
      activeElement = body;
      dispatch("Tab", activeElement, back);
      return Object.keys(parts).find((name) => parts[name] === activeElement);
    };

    it("goes on from a button that is off while it saves, not from the top", () => {
      const parts = open();
      parts.save.disabled = true;
      expect(tab(parts)).toBe("remove");
      parts.save.focus();
      expect(tab(parts, true)).toBe("name");
    });

    it("does so once it is on again too, and leaves out others that are off", () => {
      const parts = open();
      parts.remove.disabled = parts.name.disabled = true;
      expect(tab(parts)).toBe("last");
      parts.save.focus();
      expect(tab(parts, true)).toBe("resize");
    });

    it("goes to what took the place of something that is gone", () => {
      const parts = open();
      const form = new FakeElement();
      parts.panel.children.splice(2, 1, form);
      expect(tab({ ...parts, form })).toBe("form");
      parts.panel.children.splice(2, 1);
      expect(tab(parts, true)).toBe("name");
    });

    it("never leaves the dialog", () => {
      const parts = open();
      parts.last.focus();
      parts.last.disabled = true;
      expect(tab(parts)).toBe("resize");
      parts.resize.disabled = true;
      expect(tab(parts, true)).toBe("remove");
      parts.panel.children = [];
      expect(tab(parts)).toBe("panel");
      expect(tab(parts, true)).toBe("panel");
    });
  });
});
