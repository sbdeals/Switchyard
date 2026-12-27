import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReplayMap } from "@/components/replay/ReplayMap";
import { interrupted, replayFrames, traceImpact } from "./engine";
import { exampleReplay } from "./example";
import type { ReplayGraph } from "./types";

const frames = replayFrames(exampleReplay);
function render(index: number, simulated = new Set<string>(), graph: ReplayGraph = exampleReplay) {
  const frame = frames[index];
  return renderToStaticMarkup(createElement(ReplayMap, {
    graph, frame, selected: "postgres", onSelect: () => {}, simulated,
    impacts: traceImpact(graph, simulated.size ? simulated : interrupted(frame)),
  }));
}

describe("Replay dependency map", () => {
  it("exposes every service and connection to keyboard and screen reader users", () => {
    const html = render(28);
    expect(html.match(/<button type="button"/g)).toHaveLength(5);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-pressed="true" title="Postgres"/);
    expect(html).toContain("1 configured route");
    expect(html).toContain("Uses Orders API (reference)");
    expect(html).toContain("Uses Redis (inferred)");
    expect(html.match(/stroke-dasharray=/g)).toHaveLength(1);
    expect(html).not.toMatch(/<a |<form |<img |<image |href=|src=/);
  });

  it("keeps possible impact separate from actual runtime and replica counts", () => {
    const html = render(28);
    expect(html.match(/>At risk</g)).toHaveLength(3);
    expect(html.match(/>Running</g)).toHaveLength(4);
    expect(html.match(/>Not running</g)).toHaveLength(1);
    expect(html).toContain(">0/1<");
    expect(html).toContain(">2/2<");
    expect(html).not.toContain("Simulated loss");
    expect(render(24)).toContain("97%");
    expect(render(12)).toContain("Deploy completed");
  });

  it("labels the rehearsal and its inferred path without overwriting recorded health", () => {
    const html = render(39, new Set(["redis"]));
    expect(html.match(/>Simulated loss</g)).toHaveLength(1);
    expect(html.match(/>At risk</g)).toHaveLength(2);
    expect(html.match(/>Possible risk</g)).toHaveLength(1);
    expect(html.match(/>Running</g)).toHaveLength(5);
    expect(html).not.toContain("Not running");
  });

  it("handles missing readings, cycles and unusual opaque ids with no outside targets", () => {
    const html = render(39, new Set(), {
      nodes: [
        { ...exampleReplay.nodes[0], id: "__proto__", name: "<script>", remote: true },
        { ...exampleReplay.nodes[1], id: "constructor" },
      ],
      edges: [
        { source: "__proto__", target: "constructor", kind: "reference" },
        { source: "constructor", target: "__proto__", kind: "reference" },
        { source: "__proto__", target: "outside-graph", kind: "inferred" },
      ],
    });
    expect(html.match(/>Unknown</g)).toHaveLength(2);
    expect(html).toContain("Remote");
    expect(html).toContain("Uses &lt;script&gt; (reference)");
    expect(html.toLowerCase()).not.toContain("<script");
    expect(html).not.toMatch(/__proto__|outside-graph|NaN|undefined/);
  });
});
