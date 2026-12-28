import type { FitViewOptions, Node, Rect, Viewport } from "@xyflow/react";

export type Point = { x: number; y: number };
export type Positions = Record<string, Point>;

// v2 only persists positions explicitly chosen by the user, leaving the default
// grid free to improve for services that have never been placed or dragged.
export const CANVAS_POSITIONS_KEY = "switchyard:positions:v2";

/** Room at the edges when everything is brought into view. On a phone the zoom buttons stand at the left one. */
export const CANVAS_FIT: FitViewOptions = { padding: { left: "64px", right: 0.1, y: 0.3 }, maxZoom: 1 };

export function isCanvasCreateShortcut(
  event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; repeat: boolean },
  canvasFocused: boolean,
): boolean {
  return canvasFocused && event.key.toLowerCase() === "n" &&
    !event.ctrlKey && !event.metaKey && !event.altKey && !event.repeat;
}

export function screenToFlowPosition(
  point: Point,
  bounds: { left: number; top: number },
  viewport: Point & { zoom: number },
): Point {
  return {
    x: (point.x - bounds.left - viewport.x) / viewport.zoom,
    y: (point.y - bounds.top - viewport.y) / viewport.zoom,
  };
}

export function canvasCenter(bounds: {
  left: number;
  top: number;
  width: number;
  height: number;
}): Point {
  return {
    x: bounds.left + bounds.width / 2,
    y: bounds.top + bounds.height / 2,
  };
}

export function anchoredMenuPosition(
  point: Point,
  viewport: { width: number; height: number },
  menu: { width: number; height: number },
  margin = 8,
): Point {
  return {
    x: Math.max(margin, Math.min(point.x, viewport.width - menu.width - margin)),
    y: Math.max(margin, Math.min(point.y, viewport.height - menu.height - margin)),
  };
}

export function placeService(positions: Positions, id: string, point: Point): Positions {
  return { ...positions, [id]: { x: point.x, y: point.y } };
}

export function parsePositions(raw: string | null): Positions {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).flatMap(([id, point]) => {
        if (
          !point || typeof point !== "object" || Array.isArray(point) ||
          typeof point.x !== "number" || !Number.isFinite(point.x) ||
          typeof point.y !== "number" || !Number.isFinite(point.y)
        ) return [];
        return [[id, { x: point.x, y: point.y }]];
      }),
    );
  } catch {
    return {};
  }
}

export type CanvasSize = { width: number; height: number };

export const CANVAS_ROW_HEIGHT = 104;
const NODE_GAP = 24;

function nodeRect(node: Node): Rect {
  return {
    ...node.position,
    // ServiceNode is w-60; use its measured size once React Flow has it.
    width: node.measured?.width ?? node.width ?? 240,
    // Pending-change controls can appear before React Flow remeasures a node.
    height: Math.max(node.measured?.height ?? node.height ?? 80, node.initialHeight ?? 0),
  };
}

function overlaps(a: Rect, b: Rect, gap = 0): boolean {
  return (
    a.x < b.x + b.width + gap && a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap && a.y + a.height + gap > b.y
  );
}

/** Saved drags beat hydrated defaults; only an ongoing drag takes precedence. */
export function mergeNodePositions<T extends Node>(
  defaults: T[],
  saved: Positions,
  current: T[] = []
): T[] {
  const previous = new Map(current.map((node) => [node.id, node]));
  const positions = new Map<string, Point>();
  const occupied: Rect[] = [];

  // Reserve saved/dragged positions first, even if a new service sorts ahead
  // of them. Deleted services' saved positions do not reserve space.
  for (const node of defaults) {
    const prior = previous.get(node.id);
    const stored = saved?.[node.id];
    const validStored = stored && Number.isFinite(stored.x) && Number.isFinite(stored.y);
    const position = prior?.dragging
      ? prior.position
      : validStored ? stored : undefined;
    if (position) {
      positions.set(node.id, position);
      occupied.push(nodeRect({ ...prior, ...node, position }));
    }
  }

  const automatic = defaults.filter((node) => !positions.has(node.id));
  const existing = automatic.filter((node) => previous.has(node.id));
  const added = automatic.filter((node) => !previous.has(node.id));
  // Prefer existing automatic positions before placing new services. A saved
  // drag can occupy a hydrated default, so check those for collisions too.
  for (const node of [...existing, ...added]) {
    const prior = previous.get(node.id);
    const rect = nodeRect({ ...prior, ...node, position: prior?.position ?? node.position });
    // Keep the group's column, moving down to the next unoccupied grid slot.
    while (occupied.some((other) => overlaps(rect, other, NODE_GAP))) {
      rect.y += CANVAS_ROW_HEIGHT;
    }
    positions.set(node.id, { x: rect.x, y: rect.y });
    occupied.push(rect);
  }

  // A card gets taller once it shows undeployed changes. Move the cards down that it would cover.
  const pushing: Rect[] = [];
  const topDown = defaults.map((node) => {
    const prior = previous.get(node.id);
    return { node, prior, rect: nodeRect({ ...prior, ...node, position: positions.get(node.id)! }) };
  }).sort((a, b) => a.rect.y - b.rect.y);
  for (const { node, prior, rect } of topDown) {
    const { y } = rect;
    const covers = () => prior?.dragging ? undefined : pushing.find((above) => overlaps(above, rect));
    for (let above = covers(); above; above = covers()) rect.y = above.y + above.height + NODE_GAP;
    if (rect.y !== y) positions.set(node.id, { x: rect.x, y: rect.y });
    if (rect.y !== y || (prior && (node.initialHeight ?? 0) > (prior.initialHeight ?? 0))) pushing.push(rect);
  }

  // Keep measurements, selection and dragging state during data refreshes.
  return defaults.map((node) => ({
    ...previous.get(node.id),
    ...node,
    position: positions.get(node.id)!,
  }));
}

export function hasSignificantCanvasResize(previous: CanvasSize, next: CanvasSize): boolean {
  return (
    previous.width > 0 && previous.height > 0 && next.width > 0 && next.height > 0 &&
    (Math.abs(next.width - previous.width) >= Math.max(120, previous.width * 0.2) ||
      Math.abs(next.height - previous.height) >= Math.max(120, previous.height * 0.2))
  );
}

/** Recover an empty viewport after a large resize without overriding navigation. */
export function shouldRefitCanvas({
  previous,
  next,
  nodes,
  viewport,
  interacting,
}: {
  previous: CanvasSize;
  next: CanvasSize;
  nodes: Node[];
  viewport: Viewport;
  interacting: boolean;
}): boolean {
  if (interacting || !hasSignificantCanvasResize(previous, next)) return false;
  const visibleNodes = nodes.filter((node) => !node.hidden);
  if (visibleNodes.length === 0) return false;
  const view = {
    x: -viewport.x / viewport.zoom,
    y: -viewport.y / viewport.zoom,
    width: next.width / viewport.zoom,
    height: next.height / viewport.zoom,
  };
  // Test individual cards: the space between distant groups can be empty even
  // when the viewport intersects the overall graph bounds.
  return !visibleNodes.some((node) => overlaps(nodeRect(node), view));
}
