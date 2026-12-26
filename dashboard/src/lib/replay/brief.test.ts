import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReplayBrief } from "@/components/replay/ReplayBrief";
import { investigationBrief, type BriefInput } from "./brief";
import { interrupted, replayFrames, traceImpact } from "./engine";
import { exampleReplay } from "./example";

function example(index: number, simulated = new Set<string>()): BriefInput {
  const graph = structuredClone(exampleReplay);
  const frame = replayFrames(graph)[index];
  return { graph, frame, simulated, example: true, impacts: traceImpact(graph, simulated.size ? simulated : interrupted(frame)) };
}

describe("Investigation brief", () => {
  it("records the selected time and checks without presenting a possible impact as evidence", () => {
    const text = investigationBrief(example(28));
    expect(text).toContain("fictional example");
    expect(text).toContain("2026-05-15T15:28:00.000Z to 2026-05-15T15:29:00.000Z");
    expect(text).toContain("S4 (database) · Not running, 0/1 running");
    expect(text).toContain("32 error lines");
    expect(text).toContain("S1 references S2");
    expect(text).toContain("S3 may use S5");
    expect(text).toContain("Configured routes on S1");
    expect(text).toContain("Actual impact is unconfirmed");
    expect(text).toContain("Check replica state");
    expect(text).not.toMatch(/Rehearsal|deploy succeeded|97%/);
    expect(investigationBrief(example(12))).toContain("deploy succeeded");
    expect(investigationBrief(example(24))).toContain("peak memory 97%");
  });

  it("distinguishes a simulated loss and inferred impact from observed health", () => {
    const text = investigationBrief(example(39, new Set(["redis"])));
    expect(text).toContain("S5 (database) · Running");
    expect(text).toContain("Rehearsal only · assume loss of S5");
    expect(text).toContain("At risk through inferred links · S3");
    expect(text).toContain("At risk through references · S2, S1");
    expect(text).toContain("timeouts and retries");
    expect(text).not.toMatch(/Not running|observed interruptions/);
  });

  it("excludes raw identifiers, labels, hidden services and untrusted runtime data from the export", () => {
    const input = example(28, new Set(["postgres", "SECRET"]));
    input.example = false;
    const reading = input.frame.readings.get("api")!;
    Object.assign(reading, {
      id: "SECRET", health: "__proto__", running: "1 SECRET", total: NaN, errors: -1, cpu: Infinity, memory: "SECRET",
      deploys: [{ mark: "SECRET" }, { mark: "failed", title: "SECRET" }],
    });
    Object.assign(input.graph.nodes[0], { name: "https://user:SECRET@test", routes: "SECRET", kind: "SECRET" });
    input.graph.edges.push({ source: "api", target: "SECRET", kind: "reference" });
    input.impacts.set("SECRET", { ids: ["SECRET", "postgres"], inferred: false });
    input.frame.readings.set("SECRET", { ...reading, errors: 4444 });
    input.frame.start = Infinity;
    const text = investigationBrief(input);
    expect(text).toContain("S2 (app) · Unknown, deploy failed");
    expect(text).toContain("Check the failed build");
    expect(text).not.toMatch(/Storefront|api|worker|Postgres|Redis|SECRET|https?:|__proto__|Infinity|NaN|undefined|4444|fictional/i);
  });

  it("produces the same brief after every service identity and private field changes", () => {
    const input = example(28, new Set(["postgres"]));
    input.example = false;
    const before = investigationBrief(input);
    const rename = (id: string) => `private-${id}-id`;
    for (const node of input.graph.nodes) {
      Object.assign(node, {
        id: rename(node.id), name: "private-name", host: "private.example.test",
        env: "PRIVATE_KEY=private-value", logs: ["private log text"],
      });
    }
    for (const edge of input.graph.edges) {
      edge.source = rename(edge.source);
      edge.target = rename(edge.target);
    }
    input.frame.readings = new Map([...input.frame.readings].map(([id, reading]) =>
      [rename(id), { ...reading, id: rename(id) }]));
    input.simulated = new Set([...input.simulated].map(rename));
    input.impacts = traceImpact(input.graph, input.simulated);
    expect(investigationBrief(input)).toBe(before);
  });

  it("keeps the local key out of the preview and renders a selectable manual fallback", () => {
    const html = renderToStaticMarkup(createElement(ReplayBrief, example(28)));
    expect(html).toContain("Investigation brief");
    expect(html).toContain("Copy brief");
    const preview = html.match(/<textarea[^>]+>([\s\S]*?)<\/textarea>/)?.[1];
    expect(preview).toContain("S4 (database)");
    expect(preview).not.toMatch(/Storefront|Orders API|Postgres|Redis/);
    expect(html.slice(html.indexOf("</textarea>"))).toContain("Postgres");
    expect(html).not.toMatch(/href=|src=|<form/);
  });
});
