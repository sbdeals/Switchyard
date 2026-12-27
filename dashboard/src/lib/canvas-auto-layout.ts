import type { Positions } from "./canvas-layout";

export type LayoutNode = {
  id: string;
  name: string;
  kind?: string;
  width?: number;
  height?: number;
};

const COLUMN_GAP = 140;
const ROW_GAP = 40;
const GROUP_GAP = 96;
const CLEARANCE = 8;
const STEP = 20;
/** Width over height of a typical canvas. */
const SCREEN_SHAPE = 1.8;

/** Lay out services without reading or changing the canvas's saved positions. */
export function canvasAutoLayout(
  nodes: readonly LayoutNode[],
  edges: readonly { source: string; target: string }[]
): Positions {
  const ordered = [...nodes].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  );
  const byId = new Map(ordered.map((node) => [node.id, node]));
  const outgoing = new Map(ordered.map((node) => [node.id, new Set<string>()]));
  const connected = new Set<string>();
  for (const edge of edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    outgoing.get(edge.source)!.add(edge.target);
    connected.add(edge.source);
    connected.add(edge.target);
  }

  // Tarjan's strongly connected components keep cycles in a single layer.
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const component = new Map<string, number>();
  let componentCount = 0;
  function visit(id: string) {
    indices.set(id, indices.size);
    low.set(id, indices.get(id)!);
    stack.push(id);
    onStack.add(id);
    for (const target of outgoing.get(id)!) {
      if (!indices.has(target)) {
        visit(target);
        low.set(id, Math.min(low.get(id)!, low.get(target)!));
      } else if (onStack.has(target)) {
        low.set(id, Math.min(low.get(id)!, indices.get(target)!));
      }
    }
    if (low.get(id) !== indices.get(id)) return;
    let member: string;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.set(member, componentCount);
    } while (member !== id);
    componentCount++;
  }
  for (const node of ordered) {
    if (!indices.has(node.id)) visit(node.id);
  }

  // Longest-path ranks on the acyclic component graph put dependents to the right.
  const successors = Array.from({ length: componentCount }, () => new Set<number>());
  const incoming = Array<number>(componentCount).fill(0);
  const ranks = Array<number>(componentCount).fill(0);
  for (const [source, targets] of outgoing) {
    for (const target of targets) {
      const from = component.get(source)!;
      const to = component.get(target)!;
      if (from !== to && !successors[from].has(to)) {
        successors[from].add(to);
        incoming[to]++;
      }
    }
  }
  const ready = incoming.flatMap((count, index) => (count === 0 ? [index] : []));
  for (let index = 0; index < ready.length; index++) {
    const from = ready[index];
    for (const to of successors[from]) {
      ranks[to] = Math.max(ranks[to], ranks[from] + 1);
      if (--incoming[to] === 0) ready.push(to);
    }
  }

  const width = (node: LayoutNode) => Math.max(1, node.width ?? 240);
  const height = (node: LayoutNode) => Math.max(1, node.height ?? 80);
  const positions: Positions = {};
  const layers = new Map<number, LayoutNode[]>();
  const isolated: LayoutNode[] = [];
  const databases: LayoutNode[] = [];
  // Connected databases share the last column, so every arrow points right.
  const lastRank = Math.max(1, ...ranks);
  const rankOf = (id: string) => byId.get(id)!.kind === "database" ? lastRank : ranks[component.get(id)!];
  // A service nothing points at sits right beside the first thing it uses.
  const pointedAt = new Set([...outgoing.values()].flatMap((targets) => [...targets]));
  for (const node of ordered) {
    const targets = [...outgoing.get(node.id)!];
    if (node.kind === "database" || pointedAt.has(node.id) || !targets.length) continue;
    ranks[component.get(node.id)!] = Math.max(0, Math.min(...targets.map(rankOf)) - 1);
  }
  for (const node of ordered) {
    if (!connected.has(node.id)) {
      (node.kind === "database" ? databases : isolated).push(node);
    } else {
      const layer = layers.get(rankOf(node.id)) ?? [];
      layer.push(node);
      layers.set(rankOf(node.id), layer);
    }
  }
  const columns = [...layers.entries()].sort(([a], [b]) => a - b).map(([, layer]) => layer);

  let bottom = 0;
  let x = 0;
  const rows = new Map<string, number>();
  for (const layer of columns) {
    // Line each service up with whatever points at it; the rest go below.
    const pull = (node: LayoutNode) => {
      const from = [...outgoing].flatMap(([id, targets]) => targets.has(node.id) && rows.has(id) ? [rows.get(id)!] : []);
      return from.length ? from.reduce((sum, row) => sum + row, 0) / from.length : Number.MAX_SAFE_INTEGER;
    };
    layer.sort((a, b) => pull(a) - pull(b));
    let y = 0;
    layer.forEach((node, row) => {
      rows.set(node.id, row);
      positions[node.id] = { x, y };
      y += height(node) + ROW_GAP;
    });
    x += Math.max(...layer.map(width)) + COLUMN_GAP;
  }

  // An arrow that skips a column would run behind the cards in it, so those cards step down.
  const arrows = [...outgoing].flatMap(([source, targets]) => [...targets].map((target) => [source, target]))
    .filter(([source, target]) => rankOf(target) - rankOf(source) > 1);
  const hides = (node: LayoutNode, y: number) => arrows.some(([source, target]) => {
    if (source === node.id || target === node.id) return false;
    const from = positions[source], to = positions[target];
    const x1 = from.x + width(byId.get(source)!), y1 = from.y + height(byId.get(source)!) / 2;
    const x2 = to.x, y2 = to.y + height(byId.get(target)!) / 2;
    const left = positions[node.id].x;
    if (x2 <= left || x1 >= left + width(node)) return false;
    // The same curve React Flow draws, sampled along its length.
    return Array.from({ length: 41 }, (_, step) => step / 40).some((t) => {
      const px = x1 + (x2 - x1) * (1.5 * t * (1 - t) + t ** 3), py = y1 + (y2 - y1) * (3 * t ** 2 - 2 * t ** 3);
      return px > left && px < left + width(node) && py > y - CLEARANCE && py < y + height(node) + CLEARANCE;
    });
  });
  for (let pass = 0; pass < 3; pass++) {
    for (const layer of columns) {
      let y = 0;
      for (const node of layer) {
        for (let tries = 0; tries < 60 && hides(node, y); tries++) y += STEP;
        positions[node.id].y = y;
        y += height(node) + ROW_GAP;
      }
    }
  }
  for (const node of columns.flat()) bottom = Math.max(bottom, positions[node.id].y + height(node));

  function placeGrid(group: LayoutNode[]) {
    if (!group.length) return;
    const columns = Math.ceil(Math.sqrt(group.length));
    const widths = Array<number>(columns).fill(0);
    group.forEach((node, index) => {
      const column = index % columns;
      widths[column] = Math.max(widths[column], width(node));
    });
    let y = bottom ? bottom + GROUP_GAP : 0;
    for (let row = 0; row < group.length; row += columns) {
      let x = 0;
      let rowHeight = 0;
      for (let column = 0; column < columns && row + column < group.length; column++) {
        const node = group[row + column];
        positions[node.id] = { x, y };
        rowHeight = Math.max(rowHeight, height(node));
        x += widths[column] + COLUMN_GAP;
      }
      bottom = y + rowHeight;
      y = bottom + ROW_GAP;
    }
  }
  placeGrid(isolated);
  placeGrid(databases);
  return positions;
}

/** The first view: each project laid out on its own, then packed into rows shaped like a screen. */
export function canvasGroupedLayout(
  groups: readonly (readonly LayoutNode[])[],
  edges: readonly { source: string; target: string }[]
): Positions {
  const blocks = groups.filter((nodes) => nodes.length).map((nodes) => {
    const positions = canvasAutoLayout(nodes, edges);
    const width = Math.max(...nodes.map((node) => positions[node.id].x + (node.width ?? 240)));
    const height = Math.max(...nodes.map((node) => positions[node.id].y + (node.height ?? 80)));
    return { positions, width, height };
  });
  // Try every sensible row width and keep the one that needs the least zooming out.
  const pack = (rowWidth: number) => {
    let left = 0;
    let top = 0;
    let right = 0;
    let rowHeight = 0;
    const corners = blocks.map(({ width, height }) => {
      if (left && left + width > rowWidth) {
        left = 0;
        top += rowHeight + GROUP_GAP;
        rowHeight = 0;
      }
      const corner = { x: left, y: top };
      right = Math.max(right, left + width);
      left += width + GROUP_GAP;
      rowHeight = Math.max(rowHeight, height);
      return corner;
    });
    return { corners, size: Math.max(right, (top + rowHeight) * SCREEN_SHAPE) };
  };
  let rowWidth = -GROUP_GAP;
  let best = pack(0);
  for (const block of blocks) {
    const next = pack(rowWidth += block.width + GROUP_GAP);
    if (next.size < best.size) best = next;
  }
  return Object.fromEntries(blocks.flatMap(({ positions }, index) => (
    Object.entries(positions).map(([id, { x, y }]) => (
      [id, { x: best.corners[index].x + x, y: best.corners[index].y + y }]
    ))
  )));
}
