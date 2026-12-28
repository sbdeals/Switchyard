import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Step } from "@/agent/lib/core/types";
import { Steps } from "./Steps";

const step = (id: string, change: Partial<Step> = {}): Step => ({ id, title: `Step ${id}`, state: "done", startedAt: 0, ms: 1_000, ...change });
const helper = (change: Partial<Step> = {}) => step("h", { helper: "h", state: "running", ms: null, ...change });
const page = (steps: Step[], onStop?: (id: string) => void) => renderToStaticMarkup(createElement(Steps, { steps, finished: true, onStop }));
const seen = (steps: Step[]) => [...page(steps).matchAll(/Step (\w+)/g)].map(([, id]) => id).join(" ");

describe("what its helpers do", () => {
  it("stands under the helper, whoever did something in between", () => {
    expect(seen([helper(), step("b"), step("c", { helper: "h" })])).toBe("h c b");
  });

  it("folds into one line when the helper is back, unless it still waits for an OK", () => {
    const back = helper({ state: "done", ms: 9_000 });
    expect(seen([back, step("c", { helper: "h" })])).toBe("h");
    expect(seen([back, step("c", { helper: "h", state: "waiting", ms: null })])).toBe("h c");
  });

  it("leads to the page of an app that was put online, as long as the app has that address", () => {
    const line = (title: string, change: Partial<Step> = {}) => renderToStaticMarkup(createElement(Steps, {
      steps: [step("a", { title, ...change })], finished: true, pages: new Map([["shop.localhost", "http://shop.localhost:8080"]]),
    }));
    expect(line("Put shop online: it opens at shop.localhost")).toMatch(/<a href="http:\/\/shop\.localhost:8080" target="_blank"[^>]*>Open/);
    expect(line("Put shop online: it opens at old.localhost")).not.toContain("<a ");
    expect(line("Put evil.shop.localhost online")).not.toContain("<a ");
    expect(line("Putting it online at shop.localhost", { state: "running" })).not.toContain("<a ");
  });

  it("can be stopped as long as it goes on", () => {
    expect(page([helper()], () => {})).toContain("Stop");
    expect(page([helper({ state: "done" })], () => {})).not.toContain("Stop");
    // Its calls and all other steps end with the answer or with the helper.
    expect(page([step("a", { state: "running", ms: null })], () => {})).not.toContain("Stop");
  });

  it("never folds away what still goes on", () => {
    const later = ["a", "b", "c", "d", "e", "f"].map((id) => step(id));
    expect(seen([helper(), ...later])).toBe("h b c d e f");
    expect(page([helper(), ...later])).toContain("1 earlier step<");
    expect(seen([helper({ state: "done" }), ...later])).toBe("b c d e f");
  });
});
