import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityEntry } from "@/agent/lib/core/types";

const page = vi.hoisted(() => ({ address: "", info: null as { name: string; waiting: number; wrong: number } | null }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useSearchParams: () => new URLSearchParams(page.address),
}));
vi.mock("@/agent/components/shell/live", () => ({ useLive: () => {} }));
vi.mock("@/agent/components/shell/assistant", () => ({ useAssistant: () => ({ info: page.info }) }));

import { ActivityPage } from "./ActivityPage";
import { EntryLine } from "./EntryLine";

const ME = ["owner@example.test", "Sam"];
const shop = { kind: "application", id: "a1", name: "shop" } as const;
const line = (more: Partial<ActivityEntry>) => renderToStaticMarkup(createElement(EntryLine, {
  entry: { id: "act_1", at: Date.parse("2026-12-26T08:43:00Z"), actor: { kind: "agent", name: "Claude Code" }, action: "assistant.app_power", title: "Restarted shop", detail: "", target: shop, result: "done", error: null, ms: 12_000, approvalId: null, ...more },
  me: ME, fresh: false, gone: false,
}));
/** What a screen reader gets, without the time of day. */
const heard = (html: string) => html
  .replace(/<span class="[^"]*"><\/span>/g, "").replace(/<span aria-hidden="true"[^>]*>(<svg.*?<\/svg>|[^<]*)<\/span>/g, "").replace(/<time.*?<\/time>/g, "")
  .replace(/<svg[^>]*aria-label="([^"]*)".*?<\/svg>/g, " $1 ").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

beforeEach(() => { page.address = ""; page.info = { name: "Friday", waiting: 0, wrong: 0 }; });

describe("a line", () => {
  it.each([
    ["what an assistant did", {}, "Restarted shop by Claude Code Done 12 s"],
    ["what you did", { actor: { kind: "owner", name: "Sam" }, ms: null }, "Restarted shop by You Done"],
    ["what somebody else did", { actor: { kind: "owner", name: "Alex" } }, "Restarted shop by Alex Done 12 s"],
    ["a failure, with its reason", { result: "failed", error: "It ran out of memory.", title: "Restart shop" }, "Restart shop It ran out of memory. by Claude Code Failed 12 s"],
    ["a problem that was noticed", { result: "failed", action: "incident.open", title: "“shop” keeps stopping", actor: { kind: "system", name: "Switchyard" }, ms: null }, "“ shop ” keeps stopping by Switchyard Problem"],
    ["what nobody allowed", { result: "refused", title: "Delete “shop”", ms: null }, "Delete “ shop ” by Claude Code Not done"],
    ["what still runs", { result: "waiting", ms: null }, "Restarted shop by Claude Code Under way"],
    ["what nobody saw the end of", { result: "unknown", error: "Open the app to look.", ms: null }, "Restarted shop Open the app to look. by Claude Code Not known"],
    ["a mere look", { action: "look.read_logs", title: "Read the log of shop" }, "Only looked: Read the log of shop by Claude Code Done 12 s"],
    ["the app also when the title doesn't name it", { title: "Changed 2 settings" }, "Changed 2 settings · shop by Claude Code Done 12 s"],
  ] as [string, Partial<ActivityEntry>, string][])("tells %s", (_, entry, words) => {
    expect(heard(line(entry))).toBe(words);
  });

  it("is red only when something failed", () => {
    expect(line({ result: "failed" })).toContain("--color-danger");
    for (const result of ["done", "refused", "waiting", "unknown"] as const) expect(line({ result, error: "Look." })).not.toContain("--color-danger");
  });

  it("shows what others wrote as text", () => {
    expect(line({ title: "Put shop online: “<img src=x onerror=alert(1)>”" })).not.toContain("<img");
  });
});

describe("the page", () => {
  const render = () => renderToStaticMarkup(createElement(ActivityPage));

  it.each([
    [0, 0, "Nothing needs you right now."], [1, 0, "One thing waits for your OK."], [2, 1, "2 things wait for your OK, and one is wrong."],
  ])("says first whether anything needs you: %i waiting, %i wrong", (waiting, wrong, words) => {
    page.info = { name: "Friday", waiting, wrong };
    const html = render();
    expect(html).toContain(words);
    expect(html.includes("Waits for your OK")).toBe(waiting > 0);
    expect(html.includes("Wrong right now")).toBe(wrong > 0);
  });

  it("shows what the address asks for", () => {
    const pressed = () => [...render().matchAll(/aria-pressed="(true|false)"/g)].map((match) => match[1]);
    expect(pressed()).toEqual(["false", "false"]);
    page.address = "who=agent%3ACodex&app=a1&failed=1";
    expect(pressed()).toEqual(["true", "false"]);
    // Also somebody and something that isn't in the lists to choose from.
    expect([...render().matchAll(/<option value="([^"]*)" selected="">([^<]*)</g)].map((match) => match.slice(1))).toEqual([["agent:Codex", "Codex"], ["a1", "One app"]]);
  });

  it("has a second view with its own address", () => {
    expect(render()).toContain('href="/agent/activity"');
    expect(render()).toContain('href="/agent/activity?view=sites"');
    const current = () => /<a [^>]*aria-current="page"[^>]*>([^<]*)</.exec(render())![1];
    expect(current()).toBe("What was done");
    page.address = "view=sites";
    expect(current()).toBe("Sites Friday asked for");
  });
});
