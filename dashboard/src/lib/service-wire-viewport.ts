export type Point = { x: number; y: number };
export type WireView = {
  pan: Point;
  zoom: number;
  offsets: Record<string, Point>;
};

export const MIN_ZOOM = 0.45;
export const MAX_ZOOM = 2.2;
const origin = { x: 0, y: 0 };

// The responsive grid fits the drawer at its natural size. Store only changes
// to that layout, so a resize or a longer list can still reflow underneath.
export function fitWireView(): WireView {
  return { pan: origin, zoom: 1, offsets: {} };
}

export function zoomWireView(view: WireView, requested: number, anchor: Point): WireView {
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, requested));
  if (zoom === view.zoom) return view;
  const ratio = zoom / view.zoom;
  return {
    ...view, zoom,
    pan: {
      x: anchor.x - (anchor.x - view.pan.x) * ratio,
      y: anchor.y - (anchor.y - view.pan.y) * ratio,
    },
  };
}

// Returning to the press point after moving still counts as a drag.
export function isWireDrag(delta: Point, alreadyMoved = false) {
  return alreadyMoved || Math.hypot(delta.x, delta.y) >= 5;
}

// Pan is in screen pixels. Node offsets and wire endpoints share the grid's
// unscaled coordinates, even when dragging at a fractional zoom.
export function moveWireView(view: WireView, node: string | null, delta: Point): WireView {
  if (node === null) {
    return { ...view, pan: { x: view.pan.x + delta.x, y: view.pan.y + delta.y } };
  }
  const start = view.offsets[node] ?? origin;
  const offset = { x: start.x + delta.x / view.zoom, y: start.y + delta.y / view.zoom };
  return { ...view, offsets: { ...view.offsets, [node]: offset } };
}

export type WireLane = { width: number; height: number; stacked: boolean };

// Each SVG spans the gap beside a list. In a narrow drawer the focal card
// meets the bottom of the inputs and the top of the outputs.
export function wirePath(
  { width, height, stacked }: WireLane, upstream: boolean, row: number, count: number,
  peer: Point = origin, focal: Point = origin,
) {
  const x = (upstream ? 0 : width) + peer.x;
  const y = (row + 0.5) * height / count + peer.y;
  const inset = stacked ? width * 0.12 : 0;
  const fx = (upstream ? width - inset : inset) + focal.x;
  const fy = (stacked ? (upstream ? height : 0) : height / 2) + focal.y;
  // Keep the curve leaving the card through its pill, even when a drag
  // closes the gap or takes the peer past the focal port.
  const direction = upstream ? 1 : -1;
  const reach = direction * Math.max(64, (fx - x) * direction);
  const lead = x + reach * 0.42;
  const bend = stacked ? fx : x + reach * 0.72;
  const control = stacked ? `${fx} ${(y + fy) / 2}` : `${fx - reach * 0.28} ${fy}`;
  return upstream
    ? `M${x} ${y} H${lead} C${bend} ${y} ${control} ${fx} ${fy}`
    : `M${fx} ${fy} C${control} ${bend} ${y} ${lead} ${y} H${x}`;
}
