import type { Handoff, Journey } from "./types";

export interface Station {
  step: number;
  rank: number;
  label: string;
  grouped: boolean;
  count: number;
  x: number;
  y: number;
  height: number;
}

export interface Ribbon {
  start: Station;
  end: Station;
  count: number;
  y1: number;
  y2: number;
  thickness: number;
}

/**
 * Unroll visits by ordinal, so a return to the same stage never introduces
 * a cycle. Each job uses the same vertical space through the entire drawing.
 * Short journeys stop at their last observation, with no inferred final step.
 */
export function layout(journeys: Journey[], selected: Handoff) {
  const columns: Map<string, number>[] = [];
  for (const journey of journeys) {
    journey.events.forEach(({ stage }, i) => {
      const counts = columns[i] ??= new Map();
      counts.set(stage, (counts.get(stage) ?? 0) + 1);
    });
  }

  const width = Math.max(920, columns.length * 175);
  const unit = 166 / Math.max(1, journeys.length);
  const stations: Station[][] = [];
  const byStep = columns.map((counts, step) => {
    const nodes: Station[] = [];
    const index = new Map<string, Station>();
    const node = (label: string, grouped = false) => {
      const station = {
        label, grouped, step, rank: nodes.length, y: 0, height: 0, count: 0,
        x: 78 + (width - 156) * step / Math.max(1, columns.length - 1),
      };
      nodes.push(station);
      return station;
    };
    // Bound the number of SVG marks for noisy data. Always break the chosen
    // pair out separately. The path list and statistics use the full cohort.
    const entries = [...counts].sort((a, b) => b[1] - a[1]);
    const others: [string, number][] = [];
    for (const [label, n] of entries) {
      if (entries.length > 6 && nodes.length >= 5 && label !== selected.from && label !== selected.to) {
        others.push([label, n]);
      } else {
        const station = node(label);
        station.count = n;
        index.set(label, station);
      }
    }
    if (others.length) {
      const group = node(`+${others.length} other${others.length > 1 ? "s" : ""}`, true);
      for (const [label, n] of others) {
        group.count += n;
        index.set(label, group);
      }
    }
    stations.push(nodes);
    return index;
  });

  const height = 356 + 76 * Math.max(0, ...stations.map((nodes) => nodes.length - 3));
  for (const nodes of stations) {
    const gap = nodes.length === 2 ? 102 : 64;
    const span = nodes.reduce((sum, node) => sum + unit * node.count, 0) + gap * (nodes.length - 1);
    let cursor = (height - span) / 2 + 15;
    for (const node of nodes) {
      node.y = cursor;
      node.height = node.count * unit;
      cursor += node.height + gap;
    }
  }

  const links = new Map<Station, Map<Station, number>>();
  for (const journey of journeys) {
    let previous: Station | undefined;
    journey.events.forEach(({ stage }, index) => {
      const current = byStep[index].get(stage)!;
      if (previous) {
        const next = links.get(previous) ?? new Map<Station, number>();
        next.set(current, (next.get(current) ?? 0) + 1);
        links.set(previous, next);
      }
      previous = current;
    });
  }

  // Allocate incoming and outgoing ports independently in vertical order.
  const ribbons: Ribbon[] = [];
  const incoming = new Map<Station, number>();
  for (const start of stations.flat()) {
    const linksOut = links.get(start);
    if (!linksOut) continue;
    let y1 = start.y;
    for (const [end, n] of [...linksOut].sort(([a], [b]) => a.rank - b.rank)) {
      const y2 = incoming.get(end) ?? end.y;
      const thickness = n * unit;
      ribbons.push({ start, end, y1, y2, thickness, count: n });
      incoming.set(end, y2 + thickness);
      y1 += thickness;
    }
  }
  return { width, height, stations: stations.flat(), ribbons };
}
