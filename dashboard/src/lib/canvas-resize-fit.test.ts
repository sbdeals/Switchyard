import { expect, it, vi } from "vitest";
import { CanvasResizeFit } from "../components/canvas/CanvasResizeFit";

const flow = vi.hoisted(() => ({
  refs: [] as { current: unknown }[], cursor: 0,
  state: { width: 900, height: 600, paneDragging: false, nodes: [{ type: "service" }] },
  fitView: vi.fn(),
}));

vi.mock("react", () => ({
  useState: (initial: unknown) => [initial, vi.fn()],
  useRef: (initial: unknown) => flow.refs[flow.cursor++] ??= { current: initial },
  useEffect: (effect: () => void) => effect(),
}));

vi.mock("@xyflow/react", () => ({
  useNodesInitialized: () => true,
  useOnViewportChange: vi.fn(),
  useReactFlow: () => ({ viewportInitialized: true, fitView: flow.fitView }),
  useStore: (select: (state: typeof flow.state) => unknown) => select(flow.state),
  useStoreApi: () => ({ getState: () => flow.state }),
}));

it("fits late AI nodes once after a drag ends, without refitting on each refresh", () => {
  vi.stubGlobal("window", { setTimeout: vi.fn() });
  const render = () => {
    flow.cursor = 0;
    CanvasResizeFit();
  };
  try {
    render();
    flow.state.paneDragging = true;
    flow.state.nodes.push({ type: "ai" });
    render();
    expect(flow.fitView).not.toHaveBeenCalled();
    flow.state.paneDragging = false;
    render();
    expect(flow.fitView).toHaveBeenCalledExactlyOnceWith({ padding: 0.3, maxZoom: 1 });
    render();
    expect(flow.fitView).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
