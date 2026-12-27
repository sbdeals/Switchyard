import { describe, expect, it } from "vitest";
import { fitWireView, isWireDrag, moveWireView, wirePath, zoomWireView } from "./service-wire-viewport";

describe("service wire viewport", () => {
  it.each([[0.1, 0.45], [1.25, 1.25], [5, 2.2]])("anchors zoom to the cursor at a requested scale of %s", (requested, expected) => {
    const view = { ...fitWireView(), zoom: 1.5, pan: { x: -36, y: 21 } };
    const cursor = { x: 154, y: 80 };
    const next = zoomWireView(view, requested, cursor);
    expect(next.zoom).toBe(expected);
    for (const axis of ["x", "y"] as const) {
      const point = (cursor[axis] - view.pan[axis]) / view.zoom;
      expect(next.pan[axis] + point * next.zoom).toBeCloseTo(cursor[axis]);
    }
  });

  it("pans in screen pixels and moves each node independently in diagram coordinates", () => {
    const initial = { ...fitWireView(), zoom: 0.5, pan: { x: 10, y: 20 } };
    let view = moveWireView(initial, "upstream:peer", { x: 8, y: -4 });
    view = moveWireView(view, "downstream:peer", { x: -2, y: 6 });
    view = moveWireView(view, "focal", { x: 0, y: 12 });
    view = moveWireView(view, null, { x: 9, y: -3 });
    view = moveWireView(view, "upstream:peer", { x: -3, y: 1 });
    expect(view).toEqual({
      zoom: 0.5, pan: { x: 19, y: 17 },
      offsets: {
        "upstream:peer": { x: 10, y: -6 },
        "downstream:peer": { x: -4, y: 12 },
        focal: { x: 0, y: 24 },
      },
    });
    expect(initial.offsets).toEqual({});
  });

  it("keeps moved nodes at 100% zoom and clears all adjustments on fit", () => {
    const zoomed = zoomWireView(fitWireView(), 2, { x: 50, y: 30 });
    const moved = moveWireView(zoomed, "focal", { x: 10, y: 8 });
    const actualSize = zoomWireView(moved, 1, { x: 70, y: 40 });
    expect(actualSize).toEqual({ zoom: 1, pan: { x: 10, y: 5 }, offsets: { focal: { x: 5, y: 4 } } });
    expect(fitWireView()).toEqual({ zoom: 1, pan: { x: 0, y: 0 }, offsets: {} });
  });

  it("treats movement below five screen pixels as a click and counts diagonal drags", () => {
    expect(isWireDrag({ x: 3, y: -3 })).toBe(false);
    expect(isWireDrag({ x: 0, y: 4.99 })).toBe(false);
    expect(isWireDrag({ x: -3, y: 4 })).toBe(true);
    expect(isWireDrag({ x: -6, y: 0 })).toBe(true);
    expect(isWireDrag({ x: 0, y: 0 }, true)).toBe(true);
  });
});

describe("service wire paths", () => {
  it.each([
    { stacked: false, input: { x: 100, y: 96 }, output: { x: 0, y: 96 } },
    { stacked: true, input: { x: 88, y: 192 }, output: { x: 12, y: 0 } },
  ])("connects row midpoints to the moving focal ports (stacked=$stacked)", ({ stacked, input, output }) => {
    const lane = { width: 100, height: 192, stacked };
    const peer = { x: 14, y: -6 };
    const focal = { x: 8, y: -12 };
    expect(wirePath(lane, true, 0, 3)).toMatch(new RegExp(`^M0 32 H.* C.* ${input.x} ${input.y}$`));
    expect(wirePath(lane, false, 2, 3)).toMatch(new RegExp(`^M${output.x} ${output.y} C.* 160 H100$`));
    expect(wirePath(lane, true, 0, 3, peer, focal))
      .toMatch(new RegExp(`^M14 26 H.* C.* ${input.x + 8} ${input.y - 12}$`));
    expect(wirePath(lane, false, 2, 3, peer, focal))
      .toMatch(new RegExp(`^M${output.x + 8} ${output.y - 12} C.* 154 H114$`));
  });
});
