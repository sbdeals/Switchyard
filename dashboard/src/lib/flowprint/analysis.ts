import type { FlowEvent, FlowStats, Handoff, Journey, RouteGroup } from "./types";

/** Group normalized events in first-seen case order. Sort only the new arrays,
 * preserving source order where a clock recorded two identical timestamps. */
export function buildJourneys(events: FlowEvent[]): Journey[] {
  const groups = new Map<string, FlowEvent[]>();
  for (const event of events) {
    const group = groups.get(event.id);
    if (group) group.push(event);
    else groups.set(event.id, [event]);
  }
  return Array.from(groups, ([id, entries]) => {
    entries.sort((a, b) => a.at - b.at);
    return {
      id,
      events: entries,
      duration: entries[entries.length - 1].at - entries[0].at,
      repeated: new Set(entries.map((event) => event.stage)).size < entries.length,
    };
  });
}

/** Only called with temporary arrays of elapsed times. */
function median(values: number[]): number {
  if (!values.length) return 0;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

interface Intervals extends Handoff {
  ids: Set<string>;
  times: number[];
  total: number;
}

/** The caller chooses the cohort. All results, including on-time counts, refer
 * to that same cohort. A loop counts once per case but contributes each wait. */
export function summarize(journeys: Journey[], targetMs: number): FlowStats {
  const routes = new Map<string, RouteGroup>();
  const pairs = new Map<string, Intervals>();
  let onTime = 0;
  let repeated = 0;
  for (const journey of journeys) {
    if (journey.duration <= targetMs) onTime++;
    if (journey.repeated) repeated++;
    // Encode arrays so even user-defined stage labels containing delimiters
    // never merge unrelated routes or handoffs.
    const stages = journey.events.map((event) => event.stage);
    const routeKey = JSON.stringify(stages);
    let route = routes.get(routeKey);
    if (!route) {
      route = { stages, journeys: [], median: 0 };
      routes.set(routeKey, route);
    }
    route.journeys.push(journey);

    for (let i = 1; i < stages.length; i++) {
      const from = stages[i - 1];
      const to = stages[i];
      const key = JSON.stringify([from, to]);
      let pair = pairs.get(key);
      if (!pair) {
        pair = { from, to, ids: new Set(), times: [], total: 0 };
        pairs.set(key, pair);
      }
      const elapsed = journey.events[i].at - journey.events[i - 1].at;
      pair.ids.add(journey.id);
      pair.times.push(elapsed);
      pair.total += elapsed;
    }
  }
  for (const route of routes.values()) {
    route.median = median(route.journeys.map((journey) => journey.duration));
  }
  return {
    journeys,
    routes: [...routes.values()].sort((a, b) => b.journeys.length - a.journeys.length),
    handoffs: Array.from(pairs.values(), ({ from, to, ids, times, total }) => ({
      from, to, cases: ids.size, count: times.length, median: median(times), total,
    })).sort((a, b) => b.total - a.total),
    median: median(journeys.map((journey) => journey.duration)),
    onTime,
    repeated,
  };
}

const boundedCut = (percent: number) => Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0;

/** Shorten just the selected directed intervals. A case crosses the target
 * at most once, even when it took the selected handoff multiple times. */
export function project(journeys: Journey[], handoff: Handoff, cutPercent: number, targetMs: number) {
  const cut = boundedCut(cutPercent);
  let saved = 0;
  let affected = 0;
  let onTime = 0;
  let rescued = 0;
  const projected = journeys.map(({ events, duration }) => {
    let elapsed = 0;
    for (let i = 1; i < events.length; i++) {
      if (events[i - 1].stage === handoff.from && events[i].stage === handoff.to) {
        elapsed += events[i].at - events[i - 1].at;
      }
    }
    const saving = elapsed * cut / 100;
    saved += saving;
    if (saving > 0) affected++;
    const result = duration - saving;
    if (result <= targetMs) {
      onTime++;
      if (duration > targetMs) rescued++;
    }
    return result;
  });
  return { saved, affected, onTime, rescued, median: median(projected) };
}

/** Which late cases cross the target if each possible handoff is accelerated
 * in isolation? Index once per case so loops combine and costs scale with the
 * number of events, even with many distinct handoffs. */
export function compareGains(stats: FlowStats, cutPercent: number, targetMs: number) {
  const cut = boundedCut(cutPercent);
  const index = new Map(stats.handoffs.map((pair) => [JSON.stringify([pair.from, pair.to]), pair]));
  const gains = new Map(stats.handoffs.map((pair) => [pair, [] as Journey[]]));
  for (const journey of stats.journeys) {
    if (journey.duration <= targetMs) continue;
    const times = new Map<string, number>();
    journey.events.forEach((event, i, events) => {
      if (i === 0) return;
      const prev = events[i - 1];
      const key = JSON.stringify([prev.stage, event.stage]);
      times.set(key, (times.get(key) ?? 0) + (event.at - prev.at));
    });
    for (const [key, elapsed] of times) {
      if (journey.duration - elapsed * cut / 100 <= targetMs) {
        gains.get(index.get(key)!)!.push(journey);
      }
    }
  }
  return gains;
}
